"""Stage the Linux release from the checkout and its frozen dependency lock.

VERIFIED: clean extractions produced identical backplane and example archive digests. Normalized tar metadata makes the slot identity independent of controller umask and time.
"""
import gzip
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import tarfile
import tempfile
import urllib.request

BUN = "1.4.5"
RUNTIME_SHA256 = "c18ff4130882eaa8209f0b3e66a202abd1e07a137f38a254d0b7431bc6a03827"
URL = f"https://registry.npmjs.org/@oven/bun-linux-x64-baseline/-/bun-linux-x64-baseline-{BUN}.tgz"


def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def build(root, cache):
    if (json.loads((root / "package.json").read_text())["packageManager"] != f"bun@{BUN}"
            or subprocess.check_output(["bun", "--version"], text=True).strip() != BUN):
        raise SystemExit(f"Use Bun {BUN} from mise.toml. Review the runtime checksum when upgrading.")
    cache.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=cache) as tmp:
        tmp = Path(tmp)
        source = tmp / "source"
        source.mkdir()
        # The package's build script: pkgroll over src/, then scripts/build-admin.ts bundles the admin console from admin/.
        shutil.copytree(root / "src", source / "src")
        shutil.copytree(root / "admin", source / "admin")
        (source / "scripts").mkdir()
        shutil.copyfile(root / "scripts/build-admin.ts", source / "scripts/build-admin.ts")
        for name in ("package.json", "bun.lock", "tsconfig.json", "LICENSE"):
            shutil.copyfile(root / name, source / name)
        build_env = build_environment()
        stage = tmp / "release"
        stage.mkdir()
        # Build dependencies never enter the deployment tar. Never copy a checkout's .env.
        subprocess.run(["bun", "install", "--frozen-lockfile", "--ignore-scripts"], cwd=source, env=build_env, check=True)
        subprocess.run(["bun", "run", "build"], cwd=source, env=build_env, check=True)
        for name in ("package.json", "bun.lock", "LICENSE"):
            shutil.copyfile(root / name, stage / name)
        shutil.copytree(source / "dist", stage / "dist")
        subprocess.run(["bun", "install", "--frozen-lockfile", "--production", "--ignore-scripts",
                        "--os=linux", "--cpu=x64", "--libc=glibc", "--linker=hoisted"],
                       cwd=stage, env=build_env, check=True)
        archive = cache / f"bun-{BUN}.tgz"
        if not archive.exists() or digest(archive) != RUNTIME_SHA256:
            download = tmp / "download"
            with urllib.request.urlopen(URL, timeout=120) as src, download.open("wb") as dst:
                shutil.copyfileobj(src, dst)
            if digest(download) != RUNTIME_SHA256:
                raise ValueError("Linux x86_64 glibc Bun checksum mismatch")
            os.replace(download, archive)
        with tarfile.open(archive, "r:gz") as runtime:
            with runtime.extractfile("package/bin/bun") as src, (stage / "bun").open("wb") as dst:
                shutil.copyfileobj(src, dst)
        (stage / "bun").chmod(0o755)
        return pack(stage, tmp, cache)


def build_environment():
    return {k: v for k, v in os.environ.items() if k in
                     {"PATH", "HOME", "TMPDIR", "LANG", "BUN_INSTALL_CACHE_DIR", "XDG_CACHE_HOME",
                      "SSL_CERT_FILE", "NODE_EXTRA_CA_CERTS", "HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY",
                      "https_proxy", "http_proxy", "no_proxy"}}


def pack(stage, tmp, cache):
    # Normalize mtimes, owners and umask. Python's portable tar works with BSD and GNU hosts.
    def normalize(info):
        info.mtime = info.uid = info.gid = 0
        info.uname = info.gname = ""
        info.pax_headers = {}
        info.mode = 0o755 if info.isdir() or info.mode & 0o111 else 0o644
        return info
    packed = tmp / "release.tgz"
    with packed.open("wb") as dst, gzip.GzipFile(filename="", fileobj=dst, mode="wb", mtime=0,
                                                 compresslevel=3) as gz, tarfile.open(fileobj=gz, mode="w") as tar:
        for path in sorted(stage.iterdir()):
            tar.add(path, arcname=path.name, filter=normalize)
    target = cache / (digest(packed) + ".tgz")
    os.replace(packed, target)
    return target
