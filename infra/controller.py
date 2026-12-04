# /// script
# requires-python = ">=3.13,<3.14"
# dependencies = [
#     "ansible-core==2.21.7",
#     "PyYAML==6.0.4",
#     "requests==2.34.2",
#     "python-dateutil==2.9.0.post0",
#     "boto3==1.44.18",
# ]
# ///
"""Coordinate one VM using a pinned SSH identity and a per-host state directory.

VERIFIED: deploy-check builds from a clean source ZIP without cloud credentials. The cloud path first enrolls the host, then publishes apps after the writer is ready.
"""
import argparse
import base64
import fcntl
import hashlib
import ipaddress
import json
import os
import platform
from pathlib import Path
import re
import secrets
import socket
import tarfile
import shlex
import subprocess
import sys
import tempfile
import time

from apps import build_app, load_apps
from bucket import prepare
from bundle import build

ROOT = Path(__file__).resolve().parents[1]
BASE = ROOT / ".deployment"
NAME = os.environ.get("DEPLOY_NAME", "defuss-backplane")
SSH_OPTIONS = ["-F", "/dev/null", "-oStrictHostKeyChecking=yes", "-oIdentitiesOnly=yes",
               "-oControlMaster=no", "-oControlPath=none", "-oBatchMode=yes", "-oConnectTimeout=10",
               "-oHostKeyAlgorithms=ssh-ed25519", "-oKexAlgorithms=mlkem768x25519-sha256",
               "-oCiphers=aes256-gcm@openssh.com,chacha20-poly1305@openssh.com"]


def run(*args, **kw):
    return subprocess.run(list(map(str, args)), check=True, **kw)


def require(name):
    value = os.environ.get(name)
    if not value:
        raise SystemExit(f"Set {name}. See infra/README.md.")
    return value


def check_transport(profile):
    if profile not in ("hybrid", "pq"):
        raise ValueError("TLS_PROFILE must be pq or hybrid")
    if "mlkem768x25519-sha256" not in run("ssh", "-Q", "kex", capture_output=True, text=True).stdout.split():
        raise SystemExit("Install OpenSSH with mlkem768x25519-sha256 on the controller.")
    group, signature = (("SecP384r1MLKEM1024", "mldsa87") if profile == "pq"
                        else ("X25519MLKEM768", "ecdsa_secp384r1_sha384"))
    for option, required in (("-tls-groups", group), ("-tls-signature-algorithms", signature)):
        offered = run("openssl", "list", "-tls1_3", option, capture_output=True, text=True).stdout.strip()
        if required not in offered.split(":"):
            raise SystemExit(f"The controller's OpenSSL must support {required} for TLS_PROFILE={profile}.")


def store(path, content):
    with tempfile.NamedTemporaryFile(mode="w", dir=path.parent, delete=False) as out:
        out.write(content)
        out.flush()
        os.fsync(out.fileno())
    os.replace(out.name, path)


def load(path):
    return json.loads(path.read_text())


def cidrs(value):
    """Source CIDRs for SSH and the backplane's TLS port. Empty allows every IPv4 address (operator decision,
    2026-12-03): the VM has no IPv6, and SSH takes keys only while port 43127 takes client certificates."""
    if not value.strip():
        return ["0.0.0.0/0"]
    return [str(ipaddress.IPv4Network(item.strip(), strict=True)) for item in value.split(",")]


def keyfile(path):
    if not path.exists():
        if not sys.stdin.isatty():
            raise SystemExit(f"Create the encrypted identity {path} interactively or supply it from your secret store.")
        run("ssh-keygen", "-q", "-t", "ed25519", "-a", "128", "-Z", "aes256-gcm@openssh.com",
            "-C", NAME, "-f", path)
    path.chmod(0o600)
    if subprocess.run(["ssh-keygen", "-y", "-P", "", "-f", path], stdout=subprocess.DEVNULL,
                      stderr=subprocess.DEVNULL).returncode == 0:
        raise SystemExit(f"Set a passphrase with ssh-keygen -p -a 128 -Z aes256-gcm@openssh.com -f {path}")
    pub = path.with_suffix(".pub")
    if not pub.exists():
        store(pub, run("ssh-keygen", "-y", "-f", path, capture_output=True, text=True).stdout)
    # Test the public half against agent identities, without clearing any other keys.
    if subprocess.run(["ssh-add", "-T", pub], stderr=subprocess.DEVNULL).returncode:
        run("ssh-add", "-t", "1h", path)
    return pub.read_text().strip()


def enroll(state, ip):
    hosts = state / "known_hosts"
    if hosts.exists():
        if subprocess.run(["ssh-keygen", "-F", ip, "-f", hosts], stdout=subprocess.DEVNULL).returncode:
            raise ValueError("Host IP changed. Verify the replacement VM in the Hetzner Console first.")
        return
    fingerprint = os.environ.get("SSH_HOST_FINGERPRINT")
    if not fingerprint:
        print(f"VM {NAME} ({ip}): read the ED25519 SHA256 host fingerprint from the Hetzner console "
              "or its cloud-init console output.", file=sys.stderr)
        fingerprint = input("Verified SHA256 fingerprint: ").strip()
    if not re.fullmatch(r"SHA256:[A-Za-z0-9+/]{43}", fingerprint):
        raise ValueError("Invalid SSH host fingerprint")
    for _ in range(45):
        scan = subprocess.run(["ssh-keyscan", "-4", "-T", "3", "-t", "ed25519", ip],
                              capture_output=True, text=True)
        for line in scan.stdout.splitlines():
            fields = line.split()
            if len(fields) != 3 or fields[:2] != [ip, "ssh-ed25519"]:
                continue
            actual = base64.b64encode(hashlib.sha256(base64.b64decode(fields[2], validate=True)).digest())
            if "SHA256:" + actual.decode().rstrip("=") != fingerprint:
                raise ValueError("SSH host fingerprint mismatch")
            store(hosts, line + "\n")
            return
        time.sleep(2)
    raise RuntimeError("No ED25519 host key from the selected VM")


def known_hosts_option(state):
    # ssh_config parses the value a second time and permits several file names.
    value = str(state / "known_hosts").replace("\\", "\\\\").replace('"', '\\"').replace("%", "%%")
    return f'UserKnownHostsFile="{value}"'


def ssh(state, key, ip):
    return ["ssh", *SSH_OPTIONS, "-o", known_hosts_option(state),
            "-oGlobalKnownHostsFile=/dev/null", "-i", str(key), f"deploy@{ip}"]


def admin_command(app, args):
    """The VM-side line for `admin APP ARGS...`: the app's packaged admin entry under its scoped bot, as DOMAINS.md runs it
    by hand, with stdin and stdout passed through. ssh hands the line to the remote shell, so every word is quoted; the
    app name is checked as appctl checks it."""
    if not re.fullmatch(r"[a-z0-9][a-z0-9_-]{0,47}", app):
        raise ValueError("Invalid app name")
    return shlex.join(["sudo", "systemd-run", "--quiet", "--collect", "--wait", "--pipe", "-p", "DynamicUser=yes",
                       "-p", f"EnvironmentFile=/etc/backplane-apps/{app}.bot",
                       "/usr/local/sbin/backplane-app", "admin", app, *args])


def members_command(args):
    """The VM-side line for `members ARGS...`: the console's account command (`dist/cli.js members` of the active
    release, through backplane-manage) as the daemon's user, with the daemon's root key from /etc/backplane/app.env, so
    the key never leaves the VM; stdin and stdout are passed through. Every word is quoted for the remote shell."""
    return shlex.join(["sudo", "systemd-run", "--quiet", "--collect", "--wait", "--pipe",
                       "-p", "User=backplane", "-p", "Group=backplane",
                       "-p", "EnvironmentFile=/etc/backplane/app.env", "-p", "Environment=PORT=43127",
                       "/usr/local/sbin/backplane-manage", "members", *args])


def rotate(state, key, ip):
    # A surviving pending key makes every interruption before/after revocation retryable.
    pending = state / "next-key"
    if not pending.exists():
        store(pending, "ssh-" + secrets.token_hex(8))
    new = state / pending.read_text()
    pub = keyfile(new)
    next_ssh = ssh(state, new, ip)
    if subprocess.run([*next_ssh, "true"], stderr=subprocess.DEVNULL).returncode:
        keyfile(key)
        run(*ssh(state, key, ip),
            'umask 077; read -r k && { grep -qxF "$k" ~/.ssh/authorized_keys || printf "%s\\n" "$k" >> ~/.ssh/authorized_keys; }',
            input=pub + "\n", text=True)
    run(*next_ssh, "true")
    # Dedicated deploy account. Write only the proved key, atomically, through that same identity.
    run(*next_ssh, 'umask 077; t=$(mktemp ~/.ssh/authorized_keys.XXXXXX) && cat > "$t" && mv "$t" ~/.ssh/authorized_keys',
        input=pub + "\n", text=True)
    run(*next_ssh, "true")
    store(state / "active-key", new.name)
    pending.unlink()
    if key != new:
        subprocess.run(["ssh-add", "-d", key], stderr=subprocess.DEVNULL)
        key.unlink(missing_ok=True)
        key.with_suffix(".pub").unlink(missing_ok=True)


def play(book, state, values, inventory):
    params = state / "run.json"
    store(params, json.dumps(values))
    try:
        run("ansible-playbook", "-i", inventory, ROOT / "infra" / book, "-e", "@" + str(params))
    finally:
        params.unlink(missing_ok=True)


def apps_path():
    value = os.environ.get("APPS_FILE")
    path = Path(value).expanduser() if value else BASE / "apps.yml"
    if value and not path.is_file():
        raise ValueError(f"APPS_FILE does not exist: {path}")
    return path


def deploy(state, key):
    manifest = apps_path()
    manage_domains = manifest.is_file()
    if not manage_domains and (state / "domains-managed").exists():
        raise ValueError("Restore the apps manifest, or explicitly set apps: [] to retire all public apps")
    specs = load_apps(manifest, ROOT) if manage_domains else []
    email = os.environ.get("ACME_EMAIL", "")
    if manage_domains:
        if specs and not re.fullmatch(r"[^@\s]+@[^@\s]+\.[^@\s]+", email):
            raise ValueError("Set ACME_EMAIL for the certificate account")
        if not re.fullmatch(r"[a-zA-Z0-9_-]+", require("HETZNER_DNS_TOKEN")):
            raise ValueError("Invalid Hetzner DNS project token")
    web_cidrs = [str(ipaddress.IPv4Network(c.strip())) for c in
                 (os.environ.get("WEB_CIDRS") or "0.0.0.0/0").split(",")] if specs else []
    network = cidrs(os.environ.get("SSH_CIDRS", ""))
    apps = cidrs(os.environ["APP_CIDRS"]) if os.environ.get("APP_CIDRS") else network
    bucket = require("S3_BUCKET")
    region = os.environ.get("S3_REGION", "nbg1")
    if not re.fullmatch(r"[a-z0-9][a-z0-9-]{1,61}[a-z0-9]", bucket) or region not in ("fsn1", "nbg1", "hel1"):
        raise ValueError("Use a DNS-safe dedicated bucket and a Hetzner Object Storage region")
    for var in ("AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"):
        if not re.fullmatch(r"[A-Za-z0-9/+=_.-]+", require(var)):
            raise ValueError(f"Unexpected characters in {var}")
    require("HCLOUD_TOKEN")
    secret_path = state / "secrets.json"
    if secret_path.exists():
        secret = load(secret_path)
    else:
        secret = dict(installation=secrets.token_hex(12), api=secrets.token_hex(32),
                      master=os.environ.get("BACKPLANE_AUTH_MASTER_KEY") or secrets.token_urlsafe(32),
                      fs=secrets.token_hex(32), backup=secrets.token_hex(32), bucket=bucket, region=region)
    if (bucket, region) != (secret["bucket"], secret["region"]):
        raise ValueError("Bucket/region mismatch with the saved installation")
    if any(not re.fullmatch(r"[a-f0-9]{64}", secret[k]) for k in ("api", "fs", "backup")):
        raise ValueError("Invalid deployment secret. Restore secrets.json or use a 32-byte hex root API key.")
    master = secret["master"]
    supplied_master = os.environ.get("BACKPLANE_AUTH_MASTER_KEY")
    if supplied_master and supplied_master != master:
        raise ValueError("The supplied master key differs from the enrolled one")
    if not re.fullmatch(r"[A-Za-z0-9_-]{43}", master) or base64.urlsafe_b64encode(
            base64.urlsafe_b64decode(master + "=")).decode().rstrip("=") != master:
        raise ValueError("Invalid BACKPLANE_AUTH_MASTER_KEY in secrets.json")
    profile = os.environ.get("TLS_PROFILE", secret.get("tls_profile", "pq"))
    if profile != secret.get("tls_profile", profile):
        raise ValueError("TLS_PROFILE changed. Follow the CA rotation procedure.")
    check_transport(profile)
    if not secret_path.exists():
        store(secret_path, json.dumps(secret))
    public_key = keyfile(key)
    artifact = build(ROOT, BASE / "build")
    public_apps = [build_app(ROOT, BASE / "build", artifact, app) for app in specs]
    if manage_domains:
        store(state / "domains-managed", "1")
    run("ansible-galaxy", "collection", "install", "-r", ROOT / "infra/requirements.yml")
    values = dict(name=NAME, install_id=secret["installation"], state_dir=str(state), public_key=public_key,
                  expected_id=load(state / "host.json")["id"] if (state / "host.json").exists() else 0,
                  server_type=os.environ.get("HCLOUD_SERVER_TYPE", "cx23"),
                  location=os.environ.get("HCLOUD_LOCATION", "nbg1"), ssh_cidrs=network, app_cidrs=apps, web_cidrs=web_cidrs)
    play("cloud.yml", state, values, "localhost,")
    host = load(state / "host.json")
    ip = str(ipaddress.IPv4Address(host["ip"]))
    enroll(state, ip)
    first, backup_init = prepare(bucket, region, secret["installation"], host["id"], (state / "established").exists(),
                                 hashlib.sha256(master.encode()).hexdigest())
    secret["tls_profile"] = profile
    store(secret_path, json.dumps(secret))
    run(ROOT / "infra/pki", state, ip, profile)
    serial = run("openssl", "x509", "-in", state / "client.crt", "-serial", "-noout",
                 capture_output=True, text=True).stdout.strip().split("=")[1]
    values.update(tls_profile=profile, client_serial=serial)
    values.update(ip=ip, s3_region=region, s3_bucket=bucket, create_fs=first, create_backup=backup_init,
                  release_sha=artifact.stem, bundle=str(artifact), secrets_file=str(secret_path))
    inventory = state / "inventory.json"
    store(inventory, json.dumps({"backplane": {"hosts": {NAME: {
        "ansible_host": ip, "ansible_user": "deploy", "ansible_ssh_private_key_file": str(key),
        "ansible_ssh_common_args": shlex.join(["-F", "/dev/null", "-o", known_hosts_option(state),
                                               "-oGlobalKnownHostsFile=/dev/null"]),
        "ansible_python_interpreter": "/usr/bin/python3"}}}}))
    play("host.yml", state, values, inventory)
    store(state / "established", str(host["id"]))
    if manage_domains:
        routes = []
        for app in public_apps:
            for domain in app["domains"]:
                labels = domain.split(".")
                routes.append(dict(domain=domain, port=app["port"], app=app["name"],
                                   cert="bp-" + hashlib.sha256(domain.encode()).hexdigest()[:32],
                                   suffixes=[".".join(labels[i:]) for i in range(len(labels) - 1)]))
        values.update(public_apps=public_apps, acme_email=email, web_routes=routes,
                      hostnames=[route["domain"] for route in routes])
        try:
            play("domains.yml", state, values, inventory)
        except subprocess.CalledProcessError:
            run(*ssh(state, key, ip), "if test -x /usr/local/sbin/backplane-domains; then sudo /usr/local/sbin/backplane-domains abort; fi")
            raise
    remote = run(*ssh(state, key, ip), 'printf "%s" "$SSH_CONNECTION"', capture_output=True, text=True)
    source = ipaddress.ip_address(remote.stdout.split()[0])
    if not any(source in ipaddress.ip_network(net) for net in apps):
        print(f"Active. External TLS probe skipped: operator address {source} is outside APP_CIDRS.")
        return
    groups = "SecP384r1MLKEM1024" if profile == "pq" else "X25519MLKEM768"
    sigs = ["-sigalgs", "mldsa87"] if profile == "pq" else []
    response = run("openssl", "s_client", "-quiet", "-connect", ip + ":43127", "-verify_ip", ip,
                   "-verify_return_error", "-cert", state / "client.crt", "-key", state / "client.key",
                   "-CAfile", state / "ca.crt", "-tls1_3", "-groups", groups, *sigs,
                   input=f"GET /readyz HTTP/1.1\r\nHost: {ip}\r\nConnection: close\r\n\r\n",
                   capture_output=True, text=True, timeout=30)
    if not response.stdout.startswith("HTTP/1.1 200 "):
        raise RuntimeError("Public mTLS readiness check failed")
    print(f"Ready at https://{ip}:43127")


def check():
    run(sys.executable, ROOT / "infra/test_domains.py")
    check_transport(os.environ.get("TLS_PROFILE", "pq"))
    run("ansible-galaxy", "collection", "install", "-r", ROOT / "infra/requirements.yml")
    for book in ("cloud.yml", "host.yml", "domains.yml"):
        run("ansible-playbook", "--syntax-check", "-i", "backplane,", ROOT / "infra" / book)
    artifact = build(ROOT, BASE / "build")
    manifest = apps_path()
    specs = load_apps(manifest if manifest.exists() else ROOT / "infra/apps.example.yml", ROOT)
    for app in specs:
        bundle = build_app(ROOT, BASE / "build", artifact, app)
        print(f"Checked app bundle {bundle['name']} {bundle['digest']}", flush=True)
    if sys.platform == "linux" and platform.machine() == "x86_64":
        from files.manage import smoke
        with tempfile.TemporaryDirectory() as tmp:
            with tarfile.open(artifact, "r:gz") as tar:
                tar.extractall(tmp, filter="data")
            with socket.socket() as sock:
                sock.bind(("127.0.0.1", 0))
                port = sock.getsockname()[1]
            smoke(Path(tmp), port)
    print(f"Checked release {artifact.stem} for Linux x86_64/glibc")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("action", choices=["deploy", "check", "rotate-key", "rollback", "backup", "tunnel", "ssh", "acme-check", "admin", "members"])
    parser.add_argument("args", nargs=argparse.REMAINDER,
                        help="admin: APP COMMAND..., e.g. linear-clone member list; members: COMMAND..., e.g. list")
    parsed = parser.parse_args()
    action = parsed.action
    if (action in ("admin", "members")) != bool(parsed.args):
        parser.error("admin takes APP COMMAND..., members takes COMMAND..., and no other action takes arguments")
    if action == "check":
        return check()
    if not re.fullmatch(r"[a-z][a-z0-9-]{0,48}[a-z0-9]|[a-z]", NAME):
        raise ValueError("Invalid DEPLOY_NAME")
    os.umask(0o077)
    state = BASE / "hosts" / NAME
    state.mkdir(parents=True, exist_ok=True, mode=0o700)
    # Keep one controller transaction per VM. A tunnel must not hold that lock.
    with (state / "lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        active = state / "active-key"
        if not active.exists() and action == "deploy":
            store(active, "ssh-initial")
        key = state / active.read_text()
        if action == "deploy":
            deploy(state, key)
            return
        ip = str(ipaddress.IPv4Address(load(state / "host.json")["ip"]))
        if action == "rotate-key":
            rotate(state, key, ip)
            return
        keyfile(key)
        conn = ssh(state, key, ip)
        if action == "ssh":
            fcntl.flock(lock, fcntl.LOCK_UN)
            os.execvp("ssh", [*conn[:-1], "-t", conn[-1]])
        if action == "admin":
            # An account command is no controller transaction; a deploy may run beside it.
            fcntl.flock(lock, fcntl.LOCK_UN)
            os.execvp("ssh", [*conn, admin_command(parsed.args[0], parsed.args[1:])])
        if action == "members":
            # The console's people: an account command like admin's, no controller transaction.
            fcntl.flock(lock, fcntl.LOCK_UN)
            os.execvp("ssh", [*conn, members_command(parsed.args)])
        if action == "tunnel":
            fcntl.flock(lock, fcntl.LOCK_UN)
            os.execvp("ssh", [*conn[:-1], "-oExitOnForwardFailure=yes", "-oServerAliveInterval=30",
                              "-N", "-L", "127.0.0.1:43127:127.0.0.1:43127", conn[-1]])
        if action == "acme-check":
            run(*conn, "sudo /usr/local/sbin/backplane-domains dry-run")
        elif action == "backup":
            run(*conn, "sudo systemctl start backplane-backup.service")
        else:
            run(*conn, "sudo systemd-run --quiet --collect --wait /usr/local/sbin/backplane-manage rollback")


if __name__ == "__main__":
    main()
