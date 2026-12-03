"""Validate one manifest for systemd, DNS, TLS routing and browser origins.

VERIFIED: test_domains.py checks that aliases enter the release environment and that adding an alias changes its digest.
"""
import json
import re
import shutil
import subprocess
import tarfile
import tempfile
from pathlib import Path

import yaml
from bundle import build_environment, pack


def hostname(value):
    if not isinstance(value, str) or len(value) > 253 or "." not in value:
        raise ValueError(f"Expected a fully qualified ASCII DNS hostname: {value!r}")
    labels = value.split(".")
    if labels[-1].isdigit() or any(not re.fullmatch(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?", s) for s in labels):
        raise ValueError(f"Use lowercase DNS hostnames or IDNA A-labels: {value!r}")
    return value


def load_apps(path, root):
    doc = yaml.safe_load(path.read_text())
    if not isinstance(doc, dict) or set(doc) != {"apps"} or not isinstance(doc["apps"], list):
        raise ValueError("The apps manifest must contain an apps list")
    apps, names, ports, domains = [], set(), set(), set()
    for spec in doc["apps"]:
        if not isinstance(spec, dict) or set(spec) - {"name", "port", "domains", "artifact", "env"}:
            raise ValueError("Unknown app manifest field")
        name, port, hosts = (spec.get(k) for k in ("name", "port", "domains"))
        if not isinstance(name, str) or not re.fullmatch(r"[a-z0-9][a-z0-9_-]{0,47}", name) or name in names:
            raise ValueError(f"Invalid or duplicate app name: {name!r}")
        if type(port) is not int or not 1024 <= port <= 65535 or port == 43127 or port in ports:
            raise ValueError(f"Invalid or shared app port: {port!r}")
        if not isinstance(hosts, list) or not 1 <= len(hosts) <= 100:
            raise ValueError(f"{name} needs 1 to 100 hostnames")
        hosts = [hostname(h) for h in hosts]
        if len(set(hosts)) != len(hosts) or domains.intersection(hosts):
            raise ValueError("A hostname can belong to exactly one app")
        extras = spec.get("env", {})
        owned = {"PORT", "PUBLIC_ORIGIN", "PUBLIC_ORIGINS", "TRUST_LOOPBACK_PROXY", "BACKPLANE_PORT", "BACKPLANE_API_KEY", "API_KEY"}
        if not isinstance(extras, dict) or any(not isinstance(k, str) or not re.fullmatch(r"[A-Z][A-Z_0-9]*", k)
                or k in owned or not isinstance(v, str) or "\0" in v for k, v in extras.items()):
            raise ValueError(f"{name}: env must contain string settings and must not override deployment keys")
        artifact = spec.get("artifact")
        if artifact is None and name != "linear-clone":
            raise ValueError(f"{name} needs an artifact directory containing dist/server.js")
        if artifact is not None:
            if not isinstance(artifact, str) or not artifact:
                raise ValueError("artifact must be a directory path")
            artifact = (root / artifact).resolve(strict=True)
            if not (artifact / "dist/server.js").is_file():
                raise ValueError(f"{name}: missing dist/server.js in {artifact}")
        origins = ["https://" + d for d in hosts]
        env = dict(extras, PORT=str(port), PUBLIC_ORIGIN=origins[0], PUBLIC_ORIGINS=",".join(origins),
                   TRUST_LOOPBACK_PROXY="1", BACKPLANE_PORT="43127")
        apps.append(dict(name=name, port=port, domains=hosts, env=env, artifact=artifact))
        names.add(name)
        ports.add(port)
        domains.update(hosts)
    return apps


def build_app(root, cache, runtime, app):
    with tempfile.TemporaryDirectory(dir=cache) as tmp:
        tmp = Path(tmp)
        stage = tmp / "release"
        stage.mkdir()
        source = app["artifact"]
        if source is None:
            example = root / "examples/linear-clone"
            source = tmp / "source"
            for part in ("src", "scripts", "input"):
                shutil.copytree(example / part, source / part)
            for part in ("package.json", "tsconfig.json", "bun.lock"):
                shutil.copyfile(example / part, source / part)
            dep = source / "deps/defuss-backplane"
            dep.mkdir(parents=True)
            with tarfile.open(runtime, "r:gz") as tar:
                tar.extractall(dep, members=[m for m in tar if m.name == "package.json" or m.name.startswith("dist/")], filter="data")
            env = build_environment()
            subprocess.run(["bun", "install", "--frozen-lockfile", "--ignore-scripts"], cwd=source, env=env, check=True)
            subprocess.run(["bun", "run", "build"], cwd=source, env=env, check=True)
        for part in ("dist", "input"):
            directory = source / part
            if not directory.exists():
                continue
            if directory.is_symlink() or any(p.is_symlink() or not (p.is_dir() or p.is_file()) for p in directory.rglob("*")):
                raise ValueError(f"{directory} must contain only regular files and directories")
            shutil.copytree(directory, stage / part)
        (stage / "env.json").write_text(json.dumps(app["env"], sort_keys=True))
        packed = pack(stage, tmp, cache)
        return {k: app[k] for k in ("name", "port", "domains")} | {"bundle": str(packed), "digest": packed.stem}
