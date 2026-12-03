#!/usr/bin/python3
"""Publish the verified routes in one nginx reload and renew the active hostname certificates.

VERIFIED: Certbot and the DNS plugin issued separate lineages across two zones in the local ACME test. Saving the certificate fingerprints after a successful reload allows a failed reload to be retried.
"""
import fcntl
import hashlib
import json
import os
import secrets
from pathlib import Path
import subprocess
import sys
import tempfile

STATE = Path("/var/lib/backplane-acme")
NGINX = Path("/etc/nginx/conf.d/backplane-apps.conf")
APP_ROOT = Path("/opt/backplane-apps/services")
LE = "https://acme-v02.api.letsencrypt.org/directory"


def command(*args, **kw):
    return subprocess.run(args, check=True, **kw)


def write(path, data, mode=0o600):
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as out:
        out.write(data)
        out.flush()
        os.fchmod(out.fileno(), mode)
        os.fsync(out.fileno())
    os.replace(out.name, path)
    fd = os.open(path.parent, os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def certbot(action, *args):
    command(STATE / "certbot", action, "--non-interactive", "--config-dir", STATE / "config",
            "--work-dir", STATE / "work", "--logs-dir", STATE / "logs", *args)


def issue(route, email, server=LE, propagation=60):
    certbot("certonly", "--server", server, "--agree-tos", "--email", email, "--keep-until-expiring",
            "--authenticator", "dns-hetzner-cloud", "--dns-hetzner-cloud-credentials", STATE / "dns.ini",
            "--dns-hetzner-cloud-propagation-seconds", str(propagation), "--key-type", "ecdsa",
            "--elliptic-curve", "secp384r1", "--cert-name", route["cert"], "-d", route["domain"])


def reload_nginx():
    command("nginx", "-t")
    command("systemctl", "reload", "nginx")


def verify(plan):
    for route in plan["routes"]:
        domain = route["domain"]
        response = command("curl", "--silent", "--show-error", "--fail", "--noproxy", "*", "--max-time", "12",
                "--retry", "4", "--retry-all-errors", "--resolve", domain + ":443:" + plan["ip"],
                "--output", os.devnull, "--write-out", "%{http_code}", "https://" + domain + "/readyz",
                text=True, capture_output=True)
        if response.stdout != "200":
            raise RuntimeError(f"{domain}/readyz returned HTTP {response.stdout}")


def certificate_state(routes):
    return {r["domain"]: hashlib.sha256((STATE / "config/live" / r["cert"] / "fullchain.pem").read_bytes()).hexdigest()
            for r in routes}


def abort():
    journal = STATE / "pending.json"
    if not journal.exists():
        return
    before = json.loads(journal.read_bytes())
    active = STATE / "active.json"
    committed = active.exists() and json.loads(active.read_bytes()).get("generation") == before["generation"]
    if not committed:
        for name, old in before["apps"].items():
            if (APP_ROOT / name).is_dir():
                command("/usr/local/sbin/backplane-app", "revert", name, old or "-")
        if before["nginx"] is None:
            NGINX.unlink(missing_ok=True)
        else:
            write(NGINX, before["nginx"].encode(), 0o644)
        reload_nginx()
    journal.unlink()


def begin(names):
    abort()
    apps = {}
    for name in names:
        current = APP_ROOT / name / "current"
        apps[name] = current.resolve().name if current.is_symlink() else None
    state = dict(generation=secrets.token_hex(16), apps=apps, nginx=NGINX.read_text() if NGINX.exists() else None)
    write(STATE / "pending.json", json.dumps(state).encode())


def publish():
    plan = json.loads((STATE / "desired.json").read_bytes())
    for route in plan["routes"]:
        issue(route, plan["email"])
    previous = NGINX.read_bytes() if NGINX.exists() else None
    candidate = (STATE / "candidate.conf").read_bytes()
    try:
        write(NGINX, candidate, 0o644)
        reload_nginx()
        verify(plan)
    except BaseException:
        if previous is None:
            NGINX.unlink(missing_ok=True)
        else:
            write(NGINX, previous, 0o644)
        reload_nginx()
        raise
    plan["generation"] = json.loads((STATE / "pending.json").read_bytes())["generation"]
    plan["certificates"] = certificate_state(plan["routes"])
    write(STATE / "active.json", json.dumps(plan).encode())
    for app in APP_ROOT.iterdir():
        if (app / "current").is_symlink() and app.name not in plan["apps"]:
            command("/usr/local/sbin/backplane-app", "retire", app.name)
    (STATE / "pending.json").unlink(missing_ok=True)


def maintain(dry_run=False):
    plan = json.loads((STATE / "active.json").read_bytes())
    failures = []
    for route in plan["routes"]:
        try:
            certbot("renew", "--no-random-sleep-on-renew", "--cert-name", route["cert"], *(["--dry-run"] if dry_run else []))
        except subprocess.CalledProcessError:
            failures.append(route["domain"])
    if not dry_run:
        # A failed reload remains pending even if a later certbot run finds nothing due.
        now = certificate_state(plan["routes"])
        if now != plan.get("certificates"):
            reload_nginx()
            verify(plan)
            plan["certificates"] = now
            write(STATE / "active.json", json.dumps(plan).encode())
        for app in plan["apps"]:
            try:
                command("/usr/local/sbin/backplane-app", "renew-key", app)
            except subprocess.CalledProcessError:
                failures.append(app)
    if failures:
        raise RuntimeError("Maintenance failed for " + ", ".join(failures))


if __name__ == "__main__":
    with open("/run/lock/backplane-domains.lock", "a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if sys.argv[1:2] == ["begin"]:
            begin(sys.argv[2:])
        elif sys.argv[1:] == ["abort"]:
            abort()
        elif sys.argv[1:] == ["publish"]:
            publish()
        elif sys.argv[1:] in (["maintain"], ["dry-run"]):
            maintain(sys.argv[1] == "dry-run")
        else:
            raise SystemExit("use publish, maintain or dry-run")
