#!/usr/bin/python3
"""Start the native app from its committed release or the current trial in /run.

VERIFIED: test_domains.py checks replacement of the current pointer while the previous release remains readable. A successful health response must come from the service PID.
"""
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
import time
import urllib.request

TOOLS = Path("/opt/backplane-apps")
ROOT = TOOLS / "services"
ETC = Path("/etc/backplane-apps")
CORE = Path("/opt/defuss-backplane")
CACHE = Path("/var/cache/backplane")
HTTP = urllib.request.build_opener(urllib.request.ProxyHandler({}))


def command(*args, **kw):
    return subprocess.run(args, check=True, **kw)


def pointer(path, target):
    tmp = path.with_suffix(".next")
    tmp.unlink(missing_ok=True)
    tmp.symlink_to(target)
    os.replace(tmp, path)
    fd = os.open(path.parent, os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def ready(unit, release):
    port = json.loads((release / "env.json").read_text())["PORT"]
    deadline = time.monotonic() + 60
    while time.monotonic() < deadline:
        pid = command("systemctl", "show", unit, "-p", "MainPID", "--value", text=True, capture_output=True).stdout.strip()
        listening = command("ss", "-H", "-lntp", "sport = :" + port, text=True, capture_output=True).stdout
        if pid.isdigit() and any("127.0.0.1:" + port in line and f"pid={pid}," in line for line in listening.splitlines()):
            try:
                with HTTP.open(f"http://127.0.0.1:{port}/readyz", timeout=2) as reply:
                    if reply.status == 200:
                        return
            except OSError:
                pass
        time.sleep(0.4)
    raise RuntimeError(f"{unit} failed readiness on its assigned loopback port {port}")


def bot(name, action="ensure"):
    slots = json.loads((CORE / "slots.json").read_text())
    client = CORE / "releases" / slots[slots["active"]] / "dist/client.js"
    res = command(TOOLS / "bun", TOOLS / "app-bot.mjs", client, name, ETC / (name + ".bot"),
                  "/etc/backplane/app.env", action, text=True, stdout=subprocess.PIPE)
    return res.stdout.strip() == "changed"


def activate(name, digest):
    app = ROOT / name
    release = app / digest
    current = app / "current"
    trial = Path("/run/backplane-app-" + name)
    unit = "backplane-app@" + name + ".service"
    archive = CACHE / ("app-" + digest + ".tgz")
    if not release.is_dir():
        with archive.open("rb") as stream:
            if hashlib.file_digest(stream, "sha256").hexdigest() != digest:
                raise ValueError("App release checksum mismatch")
        with tempfile.TemporaryDirectory(dir=app) as scratch:
            tree = Path(scratch) / "tree"
            tree.mkdir()
            previous_umask = os.umask(0o022)
            try:
                with tarfile.open(archive, "r:gz") as tar:
                    tar.extractall(tree, filter="data")
            finally:
                os.umask(previous_umask)
            if not (tree / "dist/server.js").is_file() or not (tree / "env.json").is_file():
                raise ValueError("Incomplete app release")
            tree.chmod(0o755)
            tree.rename(release)
    archive.unlink(missing_ok=True)
    changed_key = bot(name)
    if trial.is_symlink():
        command("systemctl", "stop", unit)
        trial.unlink()
    old = current.resolve() if current.is_symlink() else None
    if old == release:
        command("systemctl", "restart" if changed_key else "start", unit)
        ready(unit, release)
        return
    pointer(trial, release)
    try:
        command("systemctl", "restart", unit)
        ready(unit, release)
        pointer(current, release)
    except BaseException:
        command("systemctl", "stop", unit)
        raise
    finally:
        trial.unlink(missing_ok=True)
        if old and current.resolve() != release:
            command("systemctl", "start", unit)
            ready(unit, old)
    for p in app.iterdir():
        if p.is_dir() and re.fullmatch(r"[0-9a-f]{64}", p.name) and p not in (old, release):
            shutil.rmtree(p)


def main():
    action, name, *args = sys.argv[1:]
    if not re.fullmatch(r"[a-z0-9][a-z0-9_-]{0,47}", name):
        raise ValueError("Invalid app name")
    if action in ("run", "admin"):
        if action == "admin" and (not args or args[0] not in ("member", "apikey")):
            raise ValueError("Use admin APP member EMAIL PERSON [NAME] or admin APP apikey NAME [PERSON]")
        trial = Path("/run/backplane-app-" + name)
        release = (trial if action == "run" and trial.is_symlink() else ROOT / name / "current").resolve(strict=True)
        os.chdir(release)
        env = dict(os.environ, **json.loads(Path("env.json").read_text()))
        entry = "dist/server.js" if action == "run" else "dist/admin.js"
        os.execve(TOOLS / "bun", ["bun", entry, *args], env)
    with open("/run/lock/backplane-app-" + name + ".lock", "a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if action == "activate" and len(args) == 1 and re.fullmatch(r"[0-9a-f]{64}", args[0]):
            return activate(name, args[0])
        if action == "revert" and len(args) == 1 and re.fullmatch(r"[a-f0-9]{64}", args[0]):
            return activate(name, args[0])
        if action == "retire" or (action == "revert" and args == ["-"]):
            command("systemctl", "disable", "--now", "backplane-app@" + name + ".service")
            bot(name, "retire")
            (ETC / (name + ".bot")).unlink(missing_ok=True)
            (ROOT / name / "current").unlink(missing_ok=True)
            return
        if action == "renew-key":
            if bot(name):
                unit = "backplane-app@" + name + ".service"
                command("systemctl", "restart", unit)
                ready(unit, (ROOT / name / "current").resolve())
            return
        raise ValueError("Unknown app action")


if __name__ == "__main__":
    main()
