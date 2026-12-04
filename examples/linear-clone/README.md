# linear-clone

An issue tracker in the style of Linear, built on [defuss-backplane](https://github.com/kyr0/defuss-backplane). It keeps every issue, comment, attachment, log line and schedule in the backplane under the app name `linear-clone`, so the app process itself holds no state. One listener on 127.0.0.1 serves the browser frontend, the [defuss-rpc](https://github.com/kyr0/defuss-rpc) API and the same API as MCP tools. It has no user authentication yet: every request acts as the configured viewer.

## Run it

The app needs a running [defuss-backplane](https://github.com/kyr0/defuss-backplane) daemon with `BACKPLANE_AUTH_MASTER_KEY` set, which the root's `make env` writes. Start the daemon from the repository root with `make setup` and `make start`.

```sh
make setup                 # tools, the packed backplane, dependencies, the test browsers, a missing .env and the bot key
make start                 # builds dist/ quietly, runs it detached, prints {"state":"running","url":…}
make status                # running | dead | stopped, with pid and URL
make log                   # the last 50 stdout and stderr entries, merged by time
make stop
```

Each verb prints JSON, one object per line; `FORMAT=text` prints readable lines.

Then give a person a sign-in, and an agent a key:

```sh
bun run members create aron@example.com aron "Aron"   # a sign-in for the seeded person aron; asks for the password
make apikey AGENT=triage                              # an agent's API key, acting as person agent-triage
```

Open `http://127.0.0.1:43180/` and sign in. On its first start in an empty workspace, the app seeds `input/seed.json`, the scaffold's team, 15 issues, comments, activity and inbox, with dates moved to today. The seeded people have no sign-in until `bun run members create` gives them one. The app sends no email, so there is no self sign-up and no self-service password reset: an operator manages members.

## Members

`bun run members` manages the people who sign in, on this machine or, with `--remote`, on the [Hetzner deployment](../../infra/DOMAINS.md):

```sh
bun run members [--remote] create <email> <person> [name] --scopes member   # a sign-in for the person, created when the ID is new
bun run members [--remote] update-scopes <email> --scopes member,admin      # replaces what the member may do
bun run members [--remote] disable <email>                  # the account is switched off; its sign-ins end at once
bun run members [--remote] enable <email>                   # switched on again, with the same password
bun run members [--remote] reset-password <email>           # a new password; the member's sign-ins end at once
bun run members [--remote] list                             # every member with scopes, status and person
```

The commands and flags are the backplane's own `bun run members` and defuss-notes'. `--scopes` is required on `create`: `member` uses the workspace, and `admin` also manages its members. A member holding neither is refused on every call, and an agent's key from `make apikey` holds `member`. VERIFIED: tests/cli.test.ts and tests/auth.test.ts.

`create` and `reset-password` ask for the password twice without echo, or read one line from a pipe (`… < pw.txt`). The password goes to the account command on stdin, never in its arguments. Each command prints one JSON line and exits 1 on a refusal. Locally the command uses this directory's `.env`. With `--remote` it runs on the deployed VM, in the active release with the app's scoped bot key, through the repository's `infra/deploy admin` over the operator's pinned SSH connection. That needs the checkout with `.deployment/` and, once an hour, the SSH key's passphrase.

Disabling keeps the account, its password and the person it acts as, so `enable` restores it as it was. The status belongs to the account in the app, so it holds in every workspace of the app. VERIFIED by tests/auth.test.ts and the e2e: a disabled member's existing token fails on its next call and their sign-in answers 401; after a reset the old password and the old tokens fail. `make member EMAIL=… PERSON=… [DISPLAY=…]` is `create` under make.

VERIFIED: the service exits with code 1 and one log line when its configuration is invalid or the backplane's `/readyz` does not answer, and with 0 on `SIGTERM` (tests/cli.test.ts). `make start` then reports `"state":"dead"` with the last stderr lines.

`make setup` runs the repository root's `make env` first, so the daemon's `.env` exists and holds a master key. Then it creates a missing `.env` here from `.env.example` with the daemon's root `API_KEY`. Last, while that `.env` holds no bot key, it replaces the root key with a key of this app's bot user, which reaches only this app. That step needs the daemon running with auth on; otherwise it prints a line with the fix and setup goes on, and the app keeps the root key until you run `make bot`. Otherwise setup leaves an existing `.env` alone. VERIFIED by tests/cli.test.ts. A root key with a character besides letters, digits and `._~+/=-` stops setup with a message, because Bun's `.env` parser changes some of them, such as `$`, `#`, quotes and spaces. You then write `BACKPLANE_API_KEY` yourself. Without `.env`, `make start` reports `"state":"unconfigured"` with `"fix":"make setup"`.

To serve the app over HTTPS under one or more domains, copy `infra/apps.example.yml` to `.deployment/apps.yml` at the repository root and set its hostnames; `make deploy` then configures the app, DNS, certificates and nginx from it. [Hetzner deployment](../../infra/DOMAINS.md)

## Configuration

Bun reads `.env` for the app and for `make metrics`. The app checks every value at startup and reports all problems at once.

| Key | Default | Meaning |
| --- | --- | --- |
| `PORT` | 43180 | The app's listener on 127.0.0.1. |
| `BACKPLANE_PORT` | 43127 | The [defuss-backplane](https://github.com/kyr0/defuss-backplane) daemon on 127.0.0.1. |
| `BACKPLANE_API_KEY` | required | The app's bot key from `make bot`, or the daemon's root `API_KEY`. In `.env`, write a key with `$` or `#` in double quotes and each `$` as `\$`. |
| `WORKSPACE` | `default` | The backplane tenant that holds the workspace and that its people sign in to: 1 to 48 letters, digits, `-` and `_`. |
| `PUBLIC_ORIGIN` | The first of `PUBLIC_ORIGINS`, otherwise `http://127.0.0.1:<PORT>` | The primary origin the browser loads the app from. |
| `PUBLIC_ORIGINS` | `PUBLIC_ORIGIN` | The exact origins the app is served under, comma-separated, the primary included. The app serves each hostname and sign-in accepts writes from these origins only. Each origin keeps its own sign-in. |
| `TRUST_LOOPBACK_PROXY` | `0` | `1` only behind a proxy on 127.0.0.1 that overwrites the forwarding fields, such as the deployment's nginx: sign-in limits then count the browser's address. |
| `AGENT_API_KEY` | empty | An agent's key for `make mcp-config`. The app does not read it. |
| `TIME_ZONE` | `UTC` | The IANA time zone whose calendar decides today, due dates and cycle days. |
| `DIGEST_CRON` | `0 9 * * *` | When the backplane calls the due digest, as cron in `TIME_ZONE`. |
| `ROLLOVER_CRON` | `0 0 * * 1` | When the backplane calls the cycle rollover. |

## API

The browser and agents call the same namespaces. Over RPC they live at `/rpc`, typed by `type Api` from `src/server/api.ts`. Over MCP, at `/mcp`, each method is a tool such as `Issues.update`.

| Namespace | Methods |
| --- | --- |
| `Workspace` | `bootstrap()`: people, teams, projects, cycles, the viewer and today. |
| `Issues` | `list`, `get` (with revision, comments, activity and attachments), `create`, `update(id, patch, ifRevision?)`, `remove`, `comment`, `attachments`, `removeAttachment`. |
| `Inbox` | `list`, `markRead(ids?)`. |
| `Cycles` | `current`, `stats(id)`. |
| `Jobs` | `dueDigest`, `cycleRollover`: the backplane's scheduler calls them with a one-time token, which the app checks with the backplane. MCP does not list them, and any other call answers 403. |

Attachments go through [defuss-rpc](https://github.com/kyr0/defuss-rpc)'s streaming transfers: `upload("attachment", file, { uploadId: "<issue>.<uuid>" })` stores up to 25 MiB per file, and `downloadAsBlob("attachment", …, { downloadId: "<issue>/<name>" })` reads it back.

A failed call answers with a code in its message, such as `REVISION_CONFLICT(issue): …`, and the matching HTTP status: 400 for invalid input, 404, 409 for a revision conflict, 413 for a file that is too large, 503 when the backplane is busy.

## Backplane services

| Service | What the app keeps there |
| --- | --- |
| db | People, teams, projects, cycles, issues, comments, activity events and notifications, one bucket each, in the workspace's tenant. |
| cache | Cycle statistics for 5 minutes, dropped on every change to an issue of that cycle. |
| vfs | Attachments under `<issue>/<file name>`. |
| logs | The app's own log lines in the app log, and workspace audit events (issue created, changed, moved, deleted) in the tenant's log. |
| scheduler | The schedules `due-digest` and `cycle-rollover`, whose RPC callbacks call `Jobs`. After someone removes or terminates one, the next start creates a successor under a fresh ID with the job's name as its `ref`, because the backplane keeps a retired schedule's ID reserved. |

## Verbs

| Verb | Does |
| --- | --- |
| `make test`, `make coverage` | Unit and integration tests against a real backplane daemon in a temporary directory. |
| `make lint` | oxlint and the strict TypeScript check. |
| `make e2e` | Builds `dist/`, runs it with a real backplane and drives Chromium, Firefox and WebKit. Then it calls every RPC function and its MCP tool on the built app and compares the results, and it measures the frontend's line coverage in Chromium against a 60 % floor. Last comes the deep suite on a second instance of the built app. Writes `output/e2e.json` and the coverage report `output/coverage-web/`. |
| `make e2e-live` | Runs the deep suite against the backplane that `.env` names, on a second instance of the built app, and writes `output/deep-live.json`. The app `make start` runs and its workspace stay untouched. |
| `make mcp-config` | Writes the app's MCP entry, `{"type":"http","url":"http://127.0.0.1:<PORT>/mcp","headers":{"Authorization":"ApiKey <AGENT_API_KEY>"}}` under `linear-clone`, into `.mcp.json` here and at the repository root, where the backplane's entry is. Other entries stay. |
| `make bot` | Writes a new key of this app's bot user into `.env` as `BACKPLANE_API_KEY`. It reads the root key from the repository root's `.env` on stdin, so the key shows in no process list. It rotates the key of an existing bot named `linear-clone`, so there is never a second one. Run `make restart` after it. |
| `make member` | `EMAIL=… PERSON=<id> [DISPLAY=<name>]`: `bun run members create`, which asks for the password or reads a pipe. See [Members](#members) for disable, enable, reset-password and list. |
| `make apikey` | `AGENT=<name> [PERSON=<id>]`: an agent's API key, acting as person `agent-<name>` unless `PERSON` is given. Prints the key once. |
| `make bench` | Times `Issues.list` over 1,000 issues and writes `output/bench.json`. |
| `make health`, `make healthz` | Ask the running app's `/readyz` and `/livez` and print the answer as JSON. Readiness also needs the backplane. Each exits 1 unless the probe passes. |
| `make metrics` | Prints the running backplane's metric lines for `app="linear-clone"`. |
| `make verify` | lint, test, coverage and e2e. |

### Deep suite

`scripts/deep.ts` runs every documented behavior once through [defuss-rpc](https://github.com/kyr0/defuss-rpc) and once through MCP. It works in the workspace `_e2e_test_linear-clone`, on an app instance of its own whose two jobs run every second, and it wipes that workspace before and after the run. The wipe refuses any workspace whose name does not start with `_e2e_test_`. The terminated schedules, their run history and the log lines stay, because the backplane deletes none of them.

| Part | What it checks |
| --- | --- |
| Issues | Each invalid field fails with `INVALID_INPUT` and that field's name, and so do an unknown field and a non-object. It also checks defaults, trimming, numbering, the start and completion times, subtasks, an unchanged revision for an empty change, `REVISION_CONFLICT` for a stale one, comments and the activity feed. |
| Inbox | An assignment, a status or priority change and a comment notify the assignee, read from the backplane as an agent would. The viewer's changes to their own issues notify nobody. The scheduler's due digest adds due and overdue items. `markRead` with IDs, with an empty list and without arguments. |
| Cycles | Statistics change with every issue change, although the cache holds them. They cover scope, started, done, percentages, days left and the burn-up's last day. |
| Attachments | Upload, list, download byte for byte, and remove. Exactly 25 MiB round-trips by SHA-256. One byte more, a missing issue and a bad name are refused before the upload. |
| Removal | An issue goes with its comments, activity and files. A stale revision fails. |
| Jobs | MCP lists no `Jobs` tool, and a call without a callback token answers 403. The scheduler calls both jobs at the instance's URL and records their results. With the rollover paused, an ended cycle gets open issues. Resumed, the scheduler closes that cycle and carries the open issues into the next one. |

MCP reports a failed call by its HTTP status only, so the code and field of a refusal are checked over RPC, and the status over both. A full run fails when an MCP tool or RPC function went uncalled.

VERIFIED: one `make e2e` run covered 89.1 % of the lines in `src/web`, 90.1 % of the functions and 65.7 % of the branches.

VERIFIED: one `make bench` run on an Apple Silicon Mac measured `Issues.list` over 1,000 issues at 15.3 ms median and 18.6 ms at the 95th percentile, over 50 calls.

How it is built, and why: [ARCH.md](ARCH.md).
