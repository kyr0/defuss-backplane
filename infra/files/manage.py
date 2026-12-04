#!/usr/bin/python3
"""Keep one production writer and persist the last healthy slot across cutovers.

VERIFIED: the process-level rollout test retained a committed cache value during a switch, failed activation and rollback. Recovery data stays on the mounted filesystem.
"""
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import subprocess
import sys
import tarfile
import tempfile
import time
import urllib.error
import urllib.request

ROOT = Path("/opt/defuss-backplane")
RELEASES = ROOT / "releases"
SLOTS = ROOT / "slots.json"
TRIAL = Path("/run/backplane-trial")
MOUNT = Path("/srv/backplane")
DATA = MOUNT / "data"
COPY = MOUNT / ".backup" / "data"
UNIT = "backplane.service"
SCRIPTPATH = "/usr/local/sbin/backplane-manage"
HTTP = urllib.request.build_opener(urllib.request.ProxyHandler({}))


def run(*args, **kw):
    return subprocess.run(list(map(str, args)), check=True, **kw)


def atomic(path, value, mode=0o644):
    with tempfile.NamedTemporaryFile(mode="w", dir=path.parent, delete=False) as out:
        out.write(value)
        out.flush()
        os.fchmod(out.fileno(), mode)
        os.fsync(out.fileno())
    os.replace(out.name, path)
    fd = os.open(path.parent, os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def store_ready():
    run("findmnt", "--noheadings", "--mountpoint", MOUNT, "--types", "fuse.s3ql",
        "--source", (ROOT / "volume").read_text().strip(), stdout=subprocess.DEVNULL)
    if not DATA.is_dir():
        raise RuntimeError("Missing data directory on the S3QL mount")


def slots():
    return json.loads(SLOTS.read_text()) if SLOTS.exists() else {}


def release_path(digest):
    if not re.fullmatch(r"[a-f0-9]{64}", digest):
        raise ValueError("Invalid release digest")
    return RELEASES / digest


def readiness(port=43127, process=None, api=None, release=None):
    until = time.monotonic() + 40
    url = f"http://127.0.0.1:{port}"
    while time.monotonic() < until:
        if process and process.poll() is not None:
            raise RuntimeError("Candidate exited")
        try:
            with HTTP.open(url + "/readyz", timeout=2) as res:
                if res.status != 200:
                    raise RuntimeError("Readiness failed")
            if api:
                req = urllib.request.Request(url + "/metrics", headers={"Authorization": "Bearer " + api})
                with HTTP.open(req, timeout=2) as res:
                    if res.status != 200:
                        raise RuntimeError("Authenticated probe failed")
            if release:
                pid = run("systemctl", "show", UNIT, "-p", "MainPID", "--value",
                          capture_output=True, text=True).stdout.strip()
                listeners = run("ss", "-H", "-lntp", "sport = :43127", capture_output=True, text=True).stdout
                if Path(f"/proc/{pid}/exe").resolve() != release / "bun" or not any(
                        "127.0.0.1:43127" in line and f"pid={pid}," in line for line in listeners.splitlines()):
                    time.sleep(0.25)
                    continue
            return
        except (OSError, urllib.error.URLError):
            time.sleep(0.25)
    raise RuntimeError("Backplane did not become ready in 40 seconds")


def smoke(path, port=43127, parent=None):
    # On the VM the probe account owns a disposable tree on the actual volume.
    with tempfile.TemporaryDirectory(dir=parent) as work:
        old, new = Path(work) / "old", Path(work) / "new"
        with old.open("x+b") as held, old.open("rb") as rival:
            held.write(b"old")
            held.flush()
            os.fsync(held.fileno())
            fcntl.flock(held, fcntl.LOCK_EX | fcntl.LOCK_NB)
            try:
                fcntl.flock(rival, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                pass
            else:
                raise RuntimeError("The live filesystem accepted two exclusive owners")
            new.write_bytes(b"new")
            new.replace(old)
            if rival.read() != b"old" or old.read_bytes() != b"new":
                raise RuntimeError("The filesystem failed open-file replacement")
        api = secrets.token_hex(32)
        env = dict(PATH="/usr/bin:/bin", HOME=work, PORT=str(port), API_KEY=api,
                   BACKPLANE_DATA_DIR=work, BACKPLANE_AUTH_MASTER_KEY=secrets.token_urlsafe(32))
        proc = subprocess.Popen([path / "bun", "dist/cli.js"], cwd=path, env=env)
        try:
            readiness(port=port, process=proc, api=api)
            run(path / "bun", "--eval", """
                import {connectBackplane} from './dist/client.js';
                const app = await connectBackplane({app: 'deploy-check'});
                const cache = app.tenant('probe').cache('probe');
                await cache.set('roundtrip', 42);
                if ((await cache.get('roundtrip')).value !== 42) process.exit(1);
            """, cwd=path, env=env, timeout=30)
        finally:
            proc.terminate()
            try:
                status = proc.wait(12)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait()
                raise
            if status:
                raise RuntimeError(f"Candidate shutdown returned {status}")


def install(archive, digest):
    dest = release_path(digest)
    if dest.exists():
        return dest
    with archive.open("rb") as src:
        if hashlib.file_digest(src, "sha256").hexdigest() != digest:
            raise ValueError("Release upload checksum mismatch")
    with tempfile.TemporaryDirectory(dir=RELEASES) as tmp:
        tree = Path(tmp) / "tree"
        tree.mkdir(mode=0o755)
        mask = os.umask(0o022)
        try:
            with tarfile.open(archive, "r:gz") as tar:
                tar.extractall(tree, filter="data")
        finally:
            os.umask(mask)
        tree.chmod(0o755)
        if not (tree / "dist/cli.js").is_file() or not os.access(tree / "bun", os.X_OK):
            raise ValueError("Incomplete release")
        os.rename(tree, dest)
    return dest


def quiesce():
    run("systemctl", "stop", UNIT)
    result = run("systemctl", "show", UNIT, "-p", "Result", "--value", capture_output=True, text=True)
    if result.stdout.strip() != "success":
        raise RuntimeError("Daemon failed to shut down cleanly")


def switch(action, digest=None):
    state = slots()
    old = state.get("active")
    other = "green" if old == "blue" else "blue"
    if action == "rollback":
        if other not in state:
            raise ValueError("No previous successful release")
        digest = state[other]
    dest = release_path(digest)
    if TRIAL.exists():
        # A killed rollout leaves its tentative choice in /run. The committed choice wins on retry.
        run("systemctl", "stop", UNIT)
        TRIAL.unlink()
        if old:
            run("systemctl", "reset-failed", UNIT)
            run("systemctl", "start", UNIT)
            readiness(release=release_path(state[old]))
    if action == "deploy":
        archive = Path("/var/cache/backplane") / (digest + ".tgz")
        install(archive, digest)
        archive.unlink(missing_ok=True)
    app_env = Path("/etc/backplane/app.env").read_bytes()
    config_hash = hashlib.sha256(app_env).hexdigest()
    api = next(line[8:] for line in app_env.decode().splitlines() if line.startswith("API_KEY="))
    if old and state[old] == digest:
        run("systemctl", "start" if state.get("config") == config_hash else "restart", UNIT)
        readiness(release=dest, api=api)
        if state.get("config") != config_hash:
            atomic(SLOTS, json.dumps({**state, "config": config_hash}))
        return
    run("systemd-run", "--quiet", "--collect", "--wait", "-p", "User=backplane-probe",
        "-p", "ReadWritePaths=/srv/backplane/.probe",
        "-p", "PrivateNetwork=yes", "-p", "PrivateTmp=yes", "-p", "ProtectSystem=strict",
        "-p", "ProtectHome=yes", "-p", "NoNewPrivileges=yes", SCRIPTPATH, "smoke", digest)
    snapshot = None
    try:
        if old:
            quiesce()
            snapshot = COPY.parent / ("pre-release-" + secrets.token_hex(8))
            run("s3qlcp", DATA, snapshot)
            atomic(ROOT / "last-snapshot", snapshot.name)
        else:
            run("systemctl", "stop", UNIT)
        atomic(TRIAL, digest)
        run("systemctl", "reset-failed", UNIT)
        run("systemctl", "start", UNIT)
        readiness(release=dest, api=api)
        atomic(SLOTS, json.dumps({**state, other: digest, "active": other, "config": config_hash}))
    except BaseException:
        run("systemctl", "stop", UNIT)
        raise
    finally:
        TRIAL.unlink(missing_ok=True)
        if old and slots().get("active") == old:
            run("systemctl", "reset-failed", UNIT)
            run("systemctl", "start", UNIT)
            readiness(release=release_path(state[old]), api=api)
    # Both healthy slots survive a failed upgrade. Keep disk use bounded after success.
    keep = set(slots().values())
    for directory in RELEASES.iterdir():
        if re.fullmatch(r"[0-9a-f]{64}", directory.name) and directory.name not in keep:
            shutil.rmtree(directory)
    if snapshot:
        for older in COPY.parent.glob("pre-release-*"):
            if older != snapshot:
                run("s3qlrm", older)
    print(f"Active {other} {digest}", flush=True)


def backup():
    # Keep one read-only-to-the-app snapshot at a stable path so restic can reuse its parent.
    # A previous interrupted backup leaves the prior snapshot for manual inspection.
    with open("/run/lock/backplane-maintenance.lock", "a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if COPY.exists():
            run("s3qlrm", COPY)
        try:
            quiesce()
            run("s3qlcp", DATA, COPY)
        finally:
            run("systemctl", "start", UNIT)
            readiness()
    # Snapshot's parent is root-only. Copy includes the exact application keys required for recovery.
    run("restic", "backup", "--host", "backplane", "--tag", "backplane", COPY, "/etc/backplane/app.env")
    run("restic", "check")
    if time.gmtime().tm_wday == 6:
        run("restic", "forget", "--host", "backplane", "--tag", "backplane", "--keep-daily", "7",
            "--keep-weekly", "4", "--keep-monthly", "6", "--prune")
    run("s3qlrm", COPY)
    atomic(ROOT / "backup-ok", str(int(time.time())))


def remount():
    desired = Path("/etc/backplane/s3ql")
    previous = Path("/run/backplane-mounted-auth").read_text()
    if previous == desired.read_text():
        return
    running = subprocess.run(["systemctl", "is-active", "--quiet", UNIT]).returncode == 0
    if running:
        quiesce()
    try:
        # umount.s3ql uses its already-open credentials while flushing pending data.
        run("systemctl", "stop", "backplane-storage.service")
        try:
            run("systemctl", "start", "backplane-storage.service")
            store_ready()
        except BaseException:
            atomic(desired, previous, 0o600)
            run("systemctl", "restart", "backplane-storage.service")
            raise
    finally:
        if running:
            run("systemctl", "start", UNIT)
            readiness()


def main():
    action, *args = sys.argv[1:]
    if action == "smoke":
        return smoke(release_path(args[0]), parent=MOUNT / ".probe")
    if action == "members":
        # The console's account command against the running daemon, from the active release; the controller runs it
        # as the daemon's user with the root key of /etc/backplane/app.env.
        state = slots()
        release = release_path(state[state["active"]])
        os.chdir(release)
        os.execv(release / "bun", ["bun", "dist/cli.js", "members", *args])
    store_ready()
    if action == "start":
        state = slots()
        digest = TRIAL.read_text() if TRIAL.exists() else state[state["active"]]
        release = release_path(digest)
        os.chdir(release)
        os.execv(release / "bun", ["bun", "dist/cli.js"])
    if action in {"backup", "remount"}:
        # A remount waits for restic to finish reading its snapshot. A release only waits for its creation.
        with open("/run/lock/backplane-volume.lock", "a") as volume:
            fcntl.flock(volume, fcntl.LOCK_EX)
            if action == "backup":
                return backup()
            with open("/run/lock/backplane-maintenance.lock", "a") as lock:
                fcntl.flock(lock, fcntl.LOCK_EX)
                return remount()
    if action not in {"deploy", "rollback"}:
        raise ValueError("Unknown action")
    with open("/run/lock/backplane-maintenance.lock", "a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        switch(action, *args)


if __name__ == "__main__":
    main()
