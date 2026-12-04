# App deployments through the backplane

Status: draft for human review. Nothing here is built yet. Tick a milestone `- [x]` only when its proof passes, then run `verify` on its scope.

## Requirements

VERIFIED (human, 2026-12-04):

- A backplane deploys and redeploys apps on its own host, both on the operator's machine and on a Hetzner VM.
- A backplane deploys to remote backplanes, from local to remote and from remote to remote. Both directions are required.
- Never from remote to local. A remote backplane never deploys to the operator's machine, calls into it or controls it.
- App sources: today a directory on disk. Later a GitHub repository, which a schedule polls; a new revision is deployed automatically.
- Every deployment is written to the backplane log, can be inspected in the console, and runs over both RPC and MCP.
- A schedule collects health and metrics of every app instance, local and remote.
- Provisioning stays in `infra/`: the VM, DNS, TLS, firewall and OS.

## Facts this plan rests on

- VERIFIED: the daemon has no deploy API. `src/apps/apps.ts` exports and imports an app's data as an image; it does not handle code or releases.
- VERIFIED: on the VM, releases are switched by `infra/files/appctl.py activate APP DIGEST`, running as root. It:
  - points `/run/backplane-app-APP` at the trial,
  - restarts `backplane-app@APP`,
  - waits for `/readyz` from that unit's own PID,
  - then promotes the trial to `current` or restarts the old release.
- VERIFIED: Ansible runs that activation on every `make deploy` (`infra/tasks/app.yml`).
- VERIFIED: the VM's daemon (`infra/files/backplane.service`) runs as user `backplane` with `NoNewPrivileges=yes` and no capabilities, so it cannot start or stop app units itself. Apps run as `DynamicUser` with their scoped bot key from `/etc/backplane-apps/APP.bot`.
- VERIFIED: the daemon listens on 127.0.0.1 only (`src/daemon/server.ts:414`, checked at `:474`). On the VM, nginx exposes it on port 43127 with mTLS: TLS 1.3, `SecP384r1MLKEM1024`, ML-DSA-87 signatures, and the operator's client certificate pinned by its serial (`infra/templates/nginx.conf.j2`).
- VERIFIED by probe on 2026-12-04:
  - Node 26.13.1 with OpenSSL 4.1.0 reaches the VM's `/readyz` through that mTLS port. It needs `ecdhCurve: "SecP384r1MLKEM1024"` and `sigalgs: "mldsa87"`.
  - Bun 1.4.5's `fetch` with the same certificates fails with `FailedToOpenSocket`.
  - The local daemon runs on Node (`Makefile` `RUNTIME ?= node`). The VM's daemon runs on Bun (`infra/files/manage.py:120`).
- VERIFIED: scheduler callbacks may target loopback or `BACKPLANE_CALLBACK_ORIGINS` (`src/scheduler/callbacks.ts:100`).
- VERIFIED: admin-only operations use `demand("admin")` (`src/core/access.ts`). MCP tools carry `readOnlyHint` and `destructiveHint` (`src/daemon/tools.ts:261`).

## Design

```mermaid
flowchart LR
  subgraph W[Operator machine]
    LB[local backplane<br/>loopback only] --> LX[process executor]
    LX --> LA[local apps]
  end
  subgraph A[VM A]
    BA[backplane A] -->|spool request| HA[root helper<br/>appctl apply]
    HA --> AA[apps on A]
  end
  subgraph B[VM B]
    BB[backplane B] --> HB[root helper] --> AB[apps on B]
  end
  LB -->|mTLS 43127, deploy key| BA
  BA -->|egress via nginx, mTLS| BB
  BA -.->|no path, refused| LB
```

**Slots and releases.** `infra/` defines a slot per app: name, port, domains, env and bot. A release is an artifact (`dist/` as a tgz) named by its sha256 digest. After a slot's first release, each host's backplane is the only owner of its slot's current release. `make deploy` stops re-activating releases in slots that already have one, so a backplane deployment can't be rolled back by the next infra run.

**One module per concern**, all in `src/deploy/`:

| Module | Owns |
| --- | --- |
| `releases.ts` | Artifacts by digest, release and deployment history, activate and rollback through the host's executor, one log line per step under `{ app }`. |
| `executor.ts` | `process` (on the operator's machine: supervised child processes under the data dir) and `systemd` (VM: writes a request to `/var/lib/backplane-deploy/` for the root helper, waits for its result file). These are the only two executors. |
| `targets.ts` | Outbound remote backplanes: name, URL, key and TLS material, stored encrypted with a key derived from `BACKPLANE_AUTH_MASTER_KEY`. Forwards a call to its target. |
| `probes.ts` | Health of every instance: `/readyz` and `/livez` latency, restart count; remote targets read through their `deploy.instances`. |
| `sources.ts` | `dir` (tars `dist/` the way `infra/apps.py:build_app` does) and later `github`. |

**Never remote to local, in three layers:**

1. VERIFIED: the local daemon listens on loopback only, and no remote holds a key for it. Targets are stored only on the forwarding side and point outward.
2. New, default off: `BACKPLANE_DEPLOY_RECEIVE=1` lets a daemon accept forwarded deployments. Forwarded calls carry `X-Backplane-Forwarded-By`, and a daemon without the setting refuses them with 403. `infra/` sets it on VMs only, so an SSH reverse tunnel or a misconfigured target can't make the operator's machine a receiver. This guards against mistakes, not against a remote that already holds a local key; layer 1 covers that case.
3. Observability pulls data only, from local to remote. Remote data is rendered as text.

**Least privilege.**

- A target holds a deploy key on the remote, not its root key: a bot with a new `deploy` right for the apps it names.
- The VM's root helper accepts only `{app, digest}` for an existing slot (its `.bot` file exists) and an artifact whose sha256 matches.
- A daemon can therefore switch the releases of the slots `infra/` made, nothing more. Its worst case is code running as that app's sandboxed `DynamicUser`, never as root.

**Transport.**

- On Node, a target URL is `https://IP:43127` with TLS material (VERIFIED by probe).
- On Bun, a target URL is `http://127.0.0.1:PORT` of an nginx egress block that `infra/` writes per peer, with `proxy_ssl_certificate` and the post-quantum settings. Whether that works on the VM is still UNKNOWN; see M0.
- For remote to remote, `infra/` adds A's client certificate to B's trust. Today B pins one serial; that becomes a list of peer serials.

**RPC namespace `deploy`.** Every call takes an optional `target`: absent means this host, a name means forward to that target.

| Call | Who | Does |
| --- | --- | --- |
| `releases(app)` | admin, deploy | Releases with digest, source, time and the current one. |
| `run(app, { source })` | admin, deploy | Upload or reference the artifact, activate it, return the deployment ID. |
| `rollback(app)` | admin, deploy | Activate the previous good release. |
| `history({ app?, page })` | admin, deploy | Deployments with each step and outcome. |
| `instances()` | admin, deploy | Each app's current release, state and latest probes. |
| `targets.list/add/remove` | root, admin | Outbound targets only; keys are never returned. |
| `slots.set(app, { port, env })` | root, admin, `process` executor only | Slots on the operator's machine. VM slots come from `infra/`. |

**MCP:**

- Read-only tools: `deploy.instances`, `deploy.history` and `deploy.releases`.
- Write tools: `deploy.run` and `deploy.rollback`, marked `destructiveHint`.
- Every tool requires admin or the deploy right; bots without the right get 403.

**Console.** A Deployments page in `admin/deploy/views.tsx`:

- Instances per host: status, release and last probe.
- History per app.
- A deploy dialog: source and target.
- Rollback.

**Uploads.** Artifacts stream like app images through an admin route (`src/apps/routes.ts` is the pattern) with a digest check, not as one RPC body.

## Decisions (human, 2026-12-04)

1. **GitHub source:** deploy artifacts that CI builds, as release assets with `SHA256SUMS`. The backplane never builds a repository.
2. **MCP write tools:** `deploy.run` and `deploy.rollback` are allowed over MCP for admins, which includes local agent bots: those are always admins.
3. **Probes:** a schedule in the backplane's own scheduler, so CRON and run history show in the console. M0 confirms that a callback can call the daemon itself.
4. **GitHub contract:** parser tests only.

**Provenance (new requirement).** Every deployment logs who triggered it. The same holds for sign-in events: login, logout, a password change or reset, a status change, and members and API keys added or removed. Later security features build on these lines.

- VERIFIED: defuss-auth keeps an audit trail (`listAudit`, `deliverAudit`), whose rows are table changes (`insert`, `put` or `delete` with `before` and `after`, `actorId` and `tenantId`), not named events.
- HYPOTHESIS: each event above is one recognisable change; for example, a login inserts a session and a reset puts a credential. Falsifier: M-audit's probe finds an event with no single change, or a change that cannot be told apart.
- Values such as hashes and tokens are never logged; only the event, the subject, the actor, the tenant and the time are.

**Demonstration app.** defuss-notes (`github.com/kyr0/defuss-notes`), served at `notes.dfs-tech.de`, is the first app deployed from GitHub release assets (see its own plan).

## Milestones

- [ ] **M0 Probes.**
  - (a) Nginx egress on the VM: from the VM, does nginx reach its own `IP:43127` with the post-quantum client settings, and does a Bun `fetch` through that egress port get `/readyz` 200?
  - (b) Can a scheduler callback call the daemon's own loopback RPC with the callback token as its credential?

  Results update this plan: transport (Bun egress or Node on the VM) and decision 3.
- [ ] **M-audit Sign-in and deployment provenance.**
  - The daemon delivers each app's defuss-auth audit rows (`deliverAudit`, resuming after the last delivered ID) into the backplane log under `{ app, tenant }`, as named events with the subject and the actor and no values.
  - Proof:
    - a test signs in, signs out, resets a password, disables a member and revokes a key, then reads each event once from `logs.read`;
    - a test asserts that no line holds a password, hash or token.
- [ ] **M1 Releases on this host, `process` executor.**
  - `src/deploy/{releases,executor,sources}.ts`, RPC `deploy.releases/run/rollback/history/instances` and `slots.set`, with log lines per step.
  - Proof, `tests/deploy.test.ts` with real daemons and real child processes:
    - a `dir` deployment answers with the new build;
    - a trial that never becomes ready leaves the old release serving;
    - rollback restores the previous release;
    - each step appears in `logs.read({ app })` and `history`;
    - a bot without the deploy right gets 403.
- [ ] **M2 `systemd` executor and VM helper.**
  - `infra/files/appctl.py apply` reads `/var/lib/backplane-deploy/requests/`, checks the slot and digest, calls `activate`, and writes a result.
  - A `backplane-deploy.path` unit triggers it.
  - `backplane.service` gets `ReadWritePaths` for the spool and `BACKPLANE_DEPLOY_RECEIVE=1`.
  - `infra/tasks/app.yml` activates only empty slots.
  - Proof:
    - `infra/test_domains.py` covers apply's refusals (unknown slot, digest mismatch, path traversal);
    - `make deploy-check` smoke-tests the helper on the release;
    - a live run against the VM deploys linear-clone through the daemon.
- [ ] **M3 Targets, from local to remote and from remote to remote.**
  - `src/deploy/targets.ts`, forwarding, `X-Backplane-Forwarded-By`, `BACKPLANE_DEPLOY_RECEIVE`, the bot `deploy` right, and `infra/` peer trust and egress.
  - Proof, `tests/deploy-targets.test.ts` with three real daemons: W (receive off), A and B (receive on):
    - W deploys to A;
    - A deploys to B;
    - A and B are refused with 403 when they deploy to W;
    - target keys never appear in `targets.list`, logs or MCP output.
  - A `.vae/VERIFY.py` rule checks that `.env.example` leaves receive off and that the VM template sets it.
- [ ] **M4 Observability.**
  - `src/deploy/probes.ts` on the schedule chosen in M0.
  - Gauges `backplane_app_up{app,host}` and `backplane_app_probe_seconds`.
  - One log line per state change, not per probe.
  - Remote instances are pulled through `deploy.instances`.
  - Proof: a test stops an app; its state turns down within one interval with one log line, and turns up again after a restart.
- [ ] **M5 Console and MCP.**
  - The Deployments page and the MCP tools.
  - Proof:
    - `scripts/e2e-admin.ts` drives the page in Chromium: instances, history, a deploy and a rollback;
    - the deep run's coverage guard runs every new RPC method and tool;
    - a packed-package consumer, `scripts/consumer-deploy.ts`, deploys a fixture app.
- [ ] **M6 GitHub source with automatic deployment.** Per decisions 1 and 4.
  - `sources.ts` `github`: poll releases on a schedule, download the asset, check `SHA256SUMS`, deploy once per new revision.
  - Private repositories use a token stored like target keys.
  - Proof: parser and checksum tests, plus the contract test chosen in decision 4.
- [ ] **M7 Docs.**
  - README (`deploy` API and MCP).
  - ARCH (security: the deploy surface runs code; the three layers; least privilege).
  - `infra/DOMAINS.md` (slots versus releases, peers).
  - CHANGELOG.
  - Proof: `vae.py prose` clean, and the gate.

Run the milestones one after another: each one builds on the previous one's interfaces.

## Risks

- `deploy.run` executes code by design. Admin or deploy right only, never a plain bot, and every call logged with its caller.
- The two owners of a slot's release, `infra/` and the backplane, must not both activate. M2's `app.yml` change is the guard; until it lands, `make deploy` can roll back a backplane deployment.
- Bun lacks post-quantum TLS today (VERIFIED). If M0's egress probe fails, remote to remote needs the VM's daemon on Node, which changes `infra/bundle.py` and `manage.py`.
