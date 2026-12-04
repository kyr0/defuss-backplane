# Single-host Hetzner deployment

`make deploy` provisions one Ubuntu 26.04 LTS x86_64 VM, builds the checked-out backplane and copies a self-contained Linux/glibc release over SSH. systemd runs Bun directly. The default `cx23` in Nuremberg has two shared vCPUs, 4 GB RAM and 40 GB local NVMe. The live directory is `/srv/backplane/data` on an encrypted S3QL mount of Hetzner Object Storage. The same daemon serves RPC, MCP, files, auth and metrics.

For public applications, including the bundled Linear clone, configure the app domains and DNS token before the first deploy. [Public domains, HTTPS and sign-in](DOMAINS.md)

## First deployment

From the repository root, use a Linux or macOS controller with Make, uv, the Node and Bun versions in `mise.toml`, OpenSSH with `mlkem768x25519-sha256`, and OpenSSL 3.5+ with ML-DSA TLS support. On macOS, Homebrew OpenSSH and OpenSSL may need to precede the system binaries on PATH. The controller checks its SSH and TLS algorithms before provisioning. uv installs the hash-locked Python dependencies and Ansible installs the pinned Galaxy collection. The VM only needs the release and distro packages.

```sh
umask 077
mkdir -p .deployment
cp infra/.env.example .deployment/env
chmod 600 .deployment/env
${EDITOR:-vi} .deployment/env
make deploy
```

The example is a shell environment file. Set the following values there or export them directly before running Make. Use a dedicated Hetzner project.

| Variable | Value |
|---|---|
| `HCLOUD_TOKEN` | Read/write Cloud API token for the project. Stays on the controller. |
| `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` | Separate Hetzner **Object Storage** access and secret key. The controller needs bucket creation and management. The VM uses these credentials for live objects and backups. |
| `S3_BUCKET` | Globally unique lowercase bucket name. The first run creates a private bucket or claims an empty, unversioned one. Enrollment enables versioning. |
| `SSH_CIDRS` | Source IPv4 CIDRs allowed on SSH, e.g. the operator's address with `/32`; comma-separated. Empty allows every IPv4 address, which suits an operator without a fixed address: SSH then still takes only the operator's key. |
| `APP_CIDRS` | Allowed client IPv4 CIDRs on TCP 43127, which also requires a client certificate of the deployment CA. Defaults to `SSH_CIDRS`. |
| `DEPLOY_NAME`, `HCLOUD_SERVER_TYPE`, `HCLOUD_LOCATION` | Default `defuss-backplane`, `cx23`, `nbg1`. Select another offered x86 type, e.g. `cpx22`, before creating the host. Existing names, IDs, types, locations and installation labels are checked before reconciliation. |
| `S3_REGION` | `nbg1` by default. Also supports `fsn1` and `hel1`. Choose the same region as the VM for lowest storage latency. |
| `APPS_FILE`, `ACME_EMAIL`, `HETZNER_DNS_TOKEN`, `WEB_CIDRS` | Optional public apps. The manifest defaults to `.deployment/apps.yml`. Configure delegated DNS zones and a certificate contact. [Public domains](DOMAINS.md) |
| `TLS_PROFILE` | `pq` by default. Choose `hybrid` on first deployment for clients with classical certificate support. Both profiles require hybrid key exchange. |
| `UBUNTU_PRO_TOKEN` | Optional Canonical entitlement for Livepatch. |
| `SSH_HOST_FINGERPRINT` | Optional independently verified `SHA256:…` ED25519 host fingerprint for unattended enrollment. |
| `BACKPLANE_AUTH_MASTER_KEY` | Optional on first enrollment for restoring an existing dataset. Exactly 32 bytes, canonical unpadded base64url. Its fingerprint is bound to the bucket. |

Enter a passphrase when SSH prompts. During the first run, open the **Hetzner VM console**. cloud-init prints the public ED25519 host fingerprint there and appends it to the login banner. Enter that fingerprint at the controller prompt. A trusted console can also run `ssh-keygen -E sha256 -lf /etc/ssh/ssh_host_ed25519_key.pub`. The controller pins the matching host key. Later deploys use the saved pin.

Keep an encrypted offline copy of **`.deployment/hosts/<DEPLOY_NAME>/`**, especially `secrets.json`, `s3ql-recovery.txt`, the CA and SSH keys. Protect the controller disk and `.deployment/env`. Controller state and infrastructure credentials stay outside the release. For unattended deployment, restore the saved per-host directory and load its encrypted SSH identity into an agent. The controller probes the public TLS endpoint when the operator's source address is in `APP_CIDRS`.

## Operate

| Command | Effect |
|---|---|
| `make deploy-check` | Check controller SSH and TLS support, install pinned tools, syntax-check all three playbooks, build the release, then smoke-test it on a Linux x86_64 controller. Works without cloud credentials. |
| `make deploy` | Reconcile the named host, test the candidate, activate it, and establish the first checked backup. Repeating an unchanged release keeps its process running. |
| `make deploy-rollback` | Select the previous successfully activated binary against the current data. |
| `make deploy-tunnel` | Forward operator localhost:43127 to the daemon. The upstream typed client works unchanged. Keep this terminal open. |
| `make deploy-ssh` | Open the pinned operator shell. Use `sudo journalctl -u backplane.service` for application logs. |
| `infra/deploy admin APP COMMAND...` | Run the app's packaged account command (`dist/admin.js`) on the VM under its scoped bot, stdin and stdout passed through. linear-clone's `bun run members --remote` uses it. |
| `infra/deploy members COMMAND...` | Run the console's account command (`dist/cli.js members` of the active release) on the VM as the daemon's user with its root key from `/etc/backplane/app.env`, which never leaves the VM; stdin and stdout passed through. `bun run members --remote` uses it. |
| `make deploy-rotate-key` | Add a fresh encrypted SSH key, prove a new connection, replace the operator's authorized keys, prove another connection, then retire the old key. Rerun after interruption. |
| `make deploy-acme-check` | Exercise certificate renewal for each published hostname against the ACME staging service. |
| `make deploy-backup` | Wait for a quiescent snapshot, encrypted restic backup and repository check. |

The free port on the operator computer for `deploy-tunnel` is 43127. Local apps on the VM use `http://127.0.0.1:43127`. Remote HTTP clients use **`https://<VM IPv4>:43127`**, the deployment CA, and the provisioned client certificate and key. Backplane authentication still applies. The operator root key is the `api` field in `secrets.json`. Issue a scoped bot key for each app. Keep the SSH operator identity separate from application credentials.

For the default PQ profile, this probes the public endpoint from an allowed client using OpenSSL. Run from the repository root.

```sh
d=".deployment/hosts/${DEPLOY_NAME:-defuss-backplane}"
ip=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["ip"])' "$d/host.json")
printf 'GET /readyz HTTP/1.1\r\nHost: %s\r\nConnection: close\r\n\r\n' "$ip" |
  openssl s_client -quiet -connect "$ip:43127" -verify_ip "$ip" -verify_return_error \
    -tls1_3 -groups SecP384r1MLKEM1024 -sigalgs mldsa87 \
    -CAfile "$d/ca.crt" -cert "$d/client.crt" -key "$d/client.key"
```

## Handoff and failure behavior

The controller builds in a temporary directory, verifies the pinned glibc x86_64 Bun binary, and installs Linux production dependencies from `bun.lock`. Ansible transfers the content-addressed release. Candidate validation runs as a separate user in a private systemd network namespace. It checks exclusive locking, fsync and rename on a disposable directory on the actual S3-backed volume. The candidate must answer readiness and authenticated metrics, round-trip a value through the typed cache client, and shut down cleanly.

The scheduler takes an exclusive lock on its data directory. At cutover the operator process stops the writer, takes an S3QL copy-on-write snapshot, and starts the candidate on the same production mount and loopback port. It checks readiness, authentication, and that the listener PID owns the candidate executable before committing the slot. The previous binary resumes on failed activation. The committed choice survives reboot. The two good code slots share one copy of the live data.

Expect a brief connection gap during production shutdown, snapshot and startup. In-flight requests can end, and retries of writes require the caller's usual idempotency controls. The service's startup time and S3 metadata latency determine the gap. A binary rollback preserves acknowledged writes. Before an incompatible migration, take a backup and test restoring the data with the previous release. `/opt/defuss-backplane/last-snapshot` identifies the latest pre-cutover tree under `/srv/backplane/.backup/`.

## Storage and recovery

S3QL supplies directory semantics, file locking on this host and random writes to the backplane's native storage engines. It encrypts live objects before upload and keeps a 4 GiB cache on local NVMe. The host retains normal filesystem sync behavior. Light compression, unbuffered HTTP streaming, periodic TRIM, and BBR with fair queueing when the kernel supports them keep the deployment lean. Hetzner's HDD-backed S3 service sets the cold-I/O limit. No throughput benchmark on Hetzner was performed. [Hetzner workload guidance](https://docs.hetzner.com/storage/object-storage/faq/general/)

**Recovery point.** S3QL 5.2.3 flushes a file's dirty blocks to local cache on application fsync. This deployment targets dirty-block upload after 2 seconds and metadata backup every 5 minutes. An S3 outage or loss of the VM/cache can lose acknowledged writes beyond those intervals. Clean unmount waits for remote uploads. A store or identity mismatch blocks initialization. The underlying mountpoint has mode 0000, and the application verifies the exact mounted S3QL source before opening data. [S3QL durability rules](https://www.rath.org/s3ql-docs/durability.html) · [Versioned source](https://github.com/s3ql/s3ql/blob/s3ql-5.2.3/src/s3ql/fs.py)

The first deployment and a daily UTC timer create a separate restic repository snapshot under `backup/`. The daemon pauses for the copy-on-write snapshot and resumes before the network transfer. The backup includes the full data tree and the matching application key file. The job checks repository structure after upload. Sunday maintenance retains 7 daily, 4 weekly and 6 monthly snapshots. A newly configured lifecycle keeps noncurrent S3 object versions for 30 days. Live and backup data share the account and region. Account deletion or loss of that region affects both. An independent recovery domain requires a second destination. Check `systemctl list-timers backplane-backup.timer` and `journalctl -u backplane-backup.service` on the VM.

**Same VM after a crash.** Preserve `/var/cache/backplane-s3ql`. Fence any previous writer first. With the app and filesystem unmounted, run the following in a root shell on the original VM. Inspect fsck's output and resolve any reported recovery decisions before starting services.

```sh
systemctl stop backplane-backup.timer backplane.service backplane-storage.service
fsck.s3ql --authfile /etc/backplane/s3ql --cachedir /var/cache/backplane-s3ql \
  "$(cat /opt/defuss-backplane/volume)"
systemctl start backplane-storage.service backplane.service backplane-backup.timer
```

**Lost VM or cache.** Fence the old VM. Preserve the old bucket and controller keys. Restore the last restic snapshot to a fresh deployment with a fresh bucket and the original `BACKPLANE_AUTH_MASTER_KEY`. This avoids mounting an unclean live prefix with an empty cache. Get the original master and restic password from the offline controller copy (`master` and `backup`). On the replacement, enter a root shell, set `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_DEFAULT_REGION` for the **old** bucket and `RESTIC_REPOSITORY=s3:https://<old-region>.your-objectstorage.com/<old-bucket>/backup`. Then run the recovery commands below.

```bash
read -rsp 'Original restic password: ' RESTIC_PASSWORD; echo
export RESTIC_PASSWORD
restic snapshots --host backplane --tag backplane
findmnt --mountpoint /srv/backplane --types fuse.s3ql --source "$(cat /opt/defuss-backplane/volume)" || exit 1
recovery=$(mktemp -d /srv/backplane/.backup/restore.XXXXXXXX)
restic restore latest --host backplane --tag backplane --target "$recovery" --verify || exit 1
# Compare the two master keys without displaying either one.
cmp -s <(grep '^BACKPLANE_AUTH_MASTER_KEY=' /etc/backplane/app.env) \
       <(grep '^BACKPLANE_AUTH_MASTER_KEY=' "$recovery/etc/backplane/app.env") || exit 1
systemctl stop backplane-backup.timer
(
  set -e
  flock -x 8
  flock -x 9
  systemctl stop backplane.service
  mv /srv/backplane/data "$recovery/displaced-data"
  if ! mv "$recovery/srv/backplane/.backup/data" /srv/backplane/data; then
    mv "$recovery/displaced-data" /srv/backplane/data
    systemctl start backplane.service
    exit 1
  fi
  systemctl start backplane.service
) 8>/run/lock/backplane-volume.lock 9>/run/lock/backplane-maintenance.lock || exit 1
curl --fail http://127.0.0.1:43127/readyz && systemctl start backplane-backup.timer
```

Confirm a known record and an existing bot login before directing clients to the replacement. The replacement keeps its own operator root API key. The restored dataset and original auth master retain app and bot signing state. Keep the displaced directory until the recovery has been verified.

## Cryptography, keys and patching

| Boundary | Configuration |
|---|---|
| SSH / code transfer | Strict host pinning, ML-KEM-768 + X25519 only, AEAD, Ed25519 host and operator signatures. Key-only `deploy` account with sudo. Root SSH and password login disabled. SSH signatures are classical. |
| Remote service, default `pq` | TLS 1.3 mutual authentication, SecP384r1MLKEM1024, ML-DSA-87 CA and leaf signatures, AES-256-GCM or ChaCha20-Poly1305. The gateway also checks the enrolled client certificate serial and the HTTP host. |
| Optional `hybrid` profile | P-384 certificate signatures. Allows X25519MLKEM768 or SecP384r1MLKEM1024. Keeps the same mTLS and CIDR controls. |
| Data | S3QL AES-256 client-side encryption and restic repository encryption. The OS protects the local working cache and key files by permissions. The guest root disk contains plaintext cache and secrets. S3's HTTPS handshake depends on Hetzner's endpoint. |

Backplane's HTTP Host and Origin protections still apply behind the gateway. The service runs as UID/GID 4312, with a read-only system, restricted write path, empty capability set and blocked metadata address. SSH and service ingress are independently allowlisted at the cloud firewall. Application workers receive neither the cloud token nor storage credentials. [OpenSSH PQ](https://www.openssh.org/pq.html) · [OpenSSL TLS groups](https://docs.openssl.org/3.5/man3/SSL_CONF_cmd/) · [FIPS 204](https://csrc.nist.gov/pubs/fips/204/final)

- **SSH.** Run `make deploy-rotate-key` with the original identity available. A pending rotation can be resumed. After a compromise, terminate existing operator sessions as well.
- **S3.** Create the replacement key with equivalent rights, update the controller environment, and run `make deploy`. The old credentials must remain valid while S3QL flushes. The deploy remounts with the replacement, then `make deploy-backup` tests the backup path. Revoke the old key after both succeed.
- **API and bot keys.** Set `api` in the protected per-host `secrets.json` to 32 fresh random bytes encoded as 64 hex digits, then run `make deploy`. A changed API key restarts the writer. Rotate per-app keys through `bots.rotate`. Preserve the auth master with its encrypted stores.
- **TLS.** Move `client.crt` and `client.key` into a protected offline recovery copy, then run `make deploy` and distribute the new client pair. nginx pins the new serial for new connections. The same process renews the server pair. To rotate the CA or change TLS profiles, archive all six CA/server/client files, move them out of the per-host directory together, update `tls_profile` in its `secrets.json` and `TLS_PROFILE` in the environment, then deploy and distribute the new trust anchor. Leaf certificates renew within 30 days of expiry on deployment. CA lifetime is ten years.

Daily unattended upgrades cover Ubuntu security and regular updates. A supplied Ubuntu Pro token enables Canonical Livepatch. Automatic reboot is disabled. Schedule a maintenance reboot when `/run/reboot-required` is present or Livepatch reports an unsupported kernel. A single VM has downtime during that reboot. [Canonical Livepatch limits](https://ubuntu.com/security/livepatch/docs/client/explanation/troubleshooting/do-i-need-to-reboot/)

## Versions and validation

The controller pins [ansible-core 2.21.7](https://pypi.org/project/ansible-core/2.21.7/) (30 November 2026) and [hetzner.hcloud 7.3.0](https://github.com/ansible-collections/hetzner.hcloud/releases/tag/7.3.0) (2 December 2026). The collection vendors its Hetzner SDK. The controller uses boto3 for the separate S3 API. The target uses Ubuntu archive packages so distro fixes can land. The release includes the checksum-verified Bun 1.4.5 glibc x86_64 baseline binary and frozen production dependencies.

Local validation used backplane 0.3.0 at `b3109bbfecc07a2fc4472c6d4099bd575853a445`.

- `make verify` passed on Linux with Node 26.13.1 and Bun 1.4.5. The deep suite completed 108 steps with zero failures or gaps.
- All three playbooks passed syntax checks with the exact pins. Ansible rendered all three target templates, including the cloud-init SSH policy. The packaged daemon passed readiness, authenticated metrics and graceful shutdown. Two builds produced the same release digest.
- An Ubuntu 26.04 nginx binary negotiated both TLS profiles with the real daemon and rejected a missing client cert, an untrusted Origin, a wrong Host and classical-only key exchange.
- A process-level rollout harness exercised the actual daemon and on-disk application data. A committed value survived a switch from blue to green, a rollback, failed production startup and interrupted rollout recovery. The harness supplied the service-manager and snapshot operations.
- A disposable OpenSSH server accepted the replacement identity and rejected the retired one. Against a local S3 API emulator, S3QL 5.2.3 formatted and checked an encrypted store, restic restored byte-identical data, and the controller refused to reinitialize a deleted filesystem header.

The example serves its language icons from the deployed site. The native app and HTTPS validation procedure is documented in [Public domains](DOMAINS.md).

Live Hetzner provisioning, a kernel FUSE mount on the target, Livepatch enrollment, cold-I/O performance, and outage duration still require a real VM. Hetzner's 1 TB is an included usage allowance shared across buckets. Live objects, backups and old versions all count. [Object Storage pricing](https://www.hetzner.com/de/storage/object-storage/) · [Supported S3 operations](https://docs.hetzner.com/storage/object-storage/supported-actions/)
