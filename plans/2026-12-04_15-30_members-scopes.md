# One members CLI with scopes: the backplane and its apps

## Requirements (human, 2026-12-04)

- The backplane, `examples/*` and `../defuss-notes` share one command shape: `bun run members [--remote] create <email> --scopes …`, `update-scopes <email> --scopes …`, `disable|enable|reset-password <email>`, `list`.
- `--scopes` is required on create and replaced by `update-scopes`.
- Backplane scopes are generic: `admin` reaches every app; `app:<name>` reaches that app, for any app name the backplane accepts. Inside an app, `member` uses the app and `admin` also manages the workspace's members; an account holding neither is refused.
- `--remote` runs the command on the Hetzner VM; the VM's root key stays there and passwords travel on stdin.
- Every account change is logged with who made it.

## Facts

- VERIFIED (`src/auth/bots.ts:claimsFor`): admin users and bots share the claims `admin` and `app:<name>`; each app name passes `appComponent`, the rule every scope uses.
- VERIFIED (`src/auth/admins.ts`): admins have `create`, `list`, `setAccess`, `setPassword`, `remove`; no status change.
- VERIFIED (`src/client.ts`): a tenant's `auth.addMember` takes `claims`, and `auth.authenticate` takes `anyClaims`; there is no claim change for an existing member.
- VERIFIED (`src/core/config.ts:adminOrigins`): unset, the console accepts `http://127.0.0.1:<port>`, the origin `make deploy-tunnel` gives a browser.
- VERIFIED (`infra/host.yml`): the VM keeps `API_KEY` in `/etc/backplane/app.env`, root-only; `backplane-manage start` runs the active release's `dist/cli.js`.
- VERIFIED (2026-12-04): the VM's console works through the SSH forward with the Host and Origin of `http://127.0.0.1:43127`.
- VERIFIED (tests/audit.test.ts): a change of a member's claims ends their sessions, even one that grants more; they sign in again.

## Design

- Backplane CLI: `dist/cli.js members …` (the published package), reading `API_KEY` and `PORT` from the environment or `.env`, the password from stdin, printing one JSON line. `scripts/members.ts` asks for the password and runs it locally, or on the VM through `infra/deploy members …`, which runs `backplane-manage members …` under the daemon's user with `/etc/backplane/app.env`. `make admin` goes; its README rows point to the CLI.
- Scopes map one to one onto claims, so the CLI, the log and the claims name the same things.
- Admin users get `admins.setStatus`; tenant members get `auth.setClaims`.
- Account changes write one INFO line: admins to the `_backplane` log, members to their tenant's log, with the caller (`root`, `bot:<id>`, `user:<id>`), the target's ID, the operation and the new scopes; never an email or a password.
- Apps: `add` takes scopes, `setScopes` replaces them, `list` shows them, and every call authenticates with `anyClaims: ["member", "admin"]`.

## Milestones

Tick a milestone when its proof passes, then `verify` its scope.

- [x] **M1 Backplane core.** Proof ran: tests/audit.test.ts (3 pass). `admins.setStatus`, tenant `auth.setClaims`, the account log lines. Proof: `tests/admins.test.ts` (a disabled admin's session and sign-in fail, enable restores), `tests/auth.test.ts` (setClaims; `anyClaims` refuses a member without them), log lines read back from the logs service.
- [x] **M2 Backplane CLI.** Proof ran: tests/members.test.ts, infra/test_domains.py (7 pass), `make e2e`. `dist/cli.js members`, `scripts/members.ts`, `infra/deploy members`, `backplane-manage members`. Proof: a test runs every command against a throwaway daemon through the built CLI; `infra/test_domains.py` parses the remote command; `make e2e` runs it from the packed package.
- [x] **M3 Apps.** Proof ran: linear-clone 82 tests and its e2e (61 checks); defuss-notes 12 tests. linear-clone and defuss-notes: scopes in `add`, `update-scopes`, `list` and the per-call check. Proof: their tests and e2e.
- [ ] **M4 Deployment.** Ran 2026-12-04 on dadb74d: remote create, update-scopes, list and disable of a check account in the backplane; console sign-in through the SSH forward (200), its apps only, refused once disabled; linear-clone has no members to migrate. Open: defuss-notes waits for the combined commit with the TypeScript port (session defuss-notes-1f); after its deploy, give every existing notes member a scope with `update-scopes`. Deploy; on the VM, create, update-scopes, disable and list a check account in the backplane and in notes; sign in to the console through `make deploy-tunnel`. Proof: the commands' JSON and the console's sign-in answer.
