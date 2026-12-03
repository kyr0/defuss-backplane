# Tenant structure mirroring from the `default` tenant

Status: implemented 2026-12-01 after the human approved it; decisions D1–D4 answered 2026-12-01. Tick `- [x]` when a milestone's proof passes, then run `verify` on its scope.

## Requirement (human, 2026-12-01)

1. Creating a tenant creates the `default` tenant's structure in it: every DB collection, every VFS and cache bucket, every CRON schedule. It never copies data.
2. A structural change in `default` lands in every existing tenant of the app. A collection dropped in `default` is dropped in every other tenant.
3. A structural change made in any other tenant is a *custom tenant structural departure*: the user is warned, because it is normally a bad idea.
4. IF mirroring a `default` change collides with a tenant's own structure (for example the collection name exists) THEN the mirror stops atomically for that tenant and that operation only, everything else continues, and an ALERT with full details goes into that tenant's log.
5. The linear-clone example's tenant `vector` becomes `default`.
6. ARCH.md and README.md document this prominently; the e2e covers it through the API and the admin UI.

## Facts (VERIFIED by reading the code, 2026-12-01)

- A tenant and its buckets exist once written: `src/daemon/services.ts:noted` records `t[...]`/`b[...]` keys in the catalog after a successful write or a read that found data; the scheduler notes before `create`/`submit`. No `tenants.create` exists.
- `src/catalog/catalog.ts` lists apps, tenants and buckets per service and has `forget`; it has no notion of "first sighting" visible to callers.
- DB structure is reachable through `src/db/explorer.ts`: `collections`, `collectionOptions`, `createCollection`, `enableOption` (one way: history, timestamps), `dropCollection`, `indexes`, `createIndex`, `dropIndex`.
- VFS and cache have no bucket create or drop: a bucket is a lazily opened store (`src/vfs/vfs.ts`, `src/cache/cache.ts`), named only in the catalog.
- Scheduler structure is a queue's schedules: `scheduler.list/create/update/remove` (`src/scheduler/scheduler.ts`). One-off jobs cannot be listed (noted in the app-image work), so they are runs, not structure.
- An `_rpc` callback's token verifies to `{ app, tenant, ... }` (README, callbacks), so a schedule copied verbatim into another tenant calls back as that tenant.
- defuss-logs levels are `trace debug info warn error fatal` (`node_modules/defuss-logs`): there is no `alert` level.
- `vector` is the linear-clone default `WORKSPACE` (`examples/linear-clone/src/server/config.ts:43`, `.env.example:9`, README, tests). `vector:*` localStorage keys are the product's name, not the tenant, and stay.

## Design

### Structure (one owner: `src/structure/structure.ts`)

A tenant's structure is a snapshot, read only through the owning services:

| Service | Element | Definition compared |
|---|---|---|
| db | collection by name | options `{ history, timestamps }` + index specs |
| vfs | bucket by name | existence |
| cache | bucket by name | existence |
| scheduler | schedule by `(queue, id)` | `{ cron, handler, timezone, payload }` (not its state, D4) |

Not structure: documents, files, cache values, one-off jobs, runs, a schedule's state (active or paused), auth members and keys, logs. Why (human, D4): live state is never changed by a mirror; only the configuration of upcoming runs is.

### Inherited ledger

A defuss-dbsonl store `<data root>/_backplane/structure` records, per `(app, tenant, element)`, that the element came from `default` and the definition it came with. Why a ledger instead of diffing two snapshots: a diff cannot tell "dropped in default" from "the tenant's own collection", and requirement 2 drops only the former. Data loss is limited to inherited elements.

### Reconcile (level-triggered, idempotent)

`reconcile(app, tenant)` compares `default`'s snapshot, the tenant's snapshot and the ledger, and applies one operation per element:

- **add**: in default and absent in the tenant: create it (collection + options + indexes; bucket name into the catalog; schedule `create` with the same id), then record it inherited.
- **adopt**: in default, present in tenant, not inherited, with an identical definition: record it inherited and change nothing. This also makes a crash between "apply" and "record" harmless.
- **update**: inherited, default's definition differs from the one the ledger recorded: apply the difference (enable an option, create or drop an index, `scheduler.update`), then record the new definition. Why compare with the ledger and not with the tenant: a tenant's own change to an inherited element (a departure, such as another cron on its copy of a schedule) stays until `default` changes that element again.
- **diverged**: inherited, and both the tenant and default changed it since the ledger recorded it: a collision, below.
- **remove**: inherited and gone from default: drop the collection, remove the schedule, forget the ledger entry. VFS and cache buckets cannot be dropped and stay.
- **collision**: present in tenant, not inherited, a different definition, or diverged: change nothing and write an ALERT in the tenant's log with the element, both definitions and the default operation (D1: level `error`, message `ALERT structure collision`, `context.alert = true` with the details).

Each operation runs under a per-`(app, tenant)` lock and is atomic: when a later step fails (for example an index), the steps it already made are undone (a created collection is dropped) and the result is an ALERT, not a half-made element. Other operations and tenants continue.

Why level-triggered instead of replaying a journal of operations: the same function serves new tenants, `default` changes, restarts after a crash, and a manual "reconcile" button, and it cannot apply an operation twice.

### Triggers

1. **New tenant.** `tenants.create({ app, tenant })` (new RPC + MCP tool + a "New tenant" action in the console header) records the tenant and reconciles it before returning. An implicit tenant also counts: `noted` checks, before a write's call, whether the tenant is known; if not and the app has a `default` tenant, it reconciles first. Why before the call: a first write into `orders` would otherwise make a non-inherited `orders` and collide with default's.
2. **Change in `default`.** After a structural operation succeeds in `default` (explorer: create/drop collection, create/drop index, enable option; scheduler: create, update and remove of a schedule; catalog: first sighting of a new vfs/cache/db bucket), the app's fan-out is queued: every tenant from `catalog.tenants` is reconciled, one at a time per tenant, in the background. `default`'s log gets one INFO line with the counts of added, removed and collided elements.
3. **Restart.** At start, each app with a `default` tenant is reconciled once in the background (crash recovery).
4. **Departure.** A structural operation on any other tenant succeeds, writes WARN `structure departure` with the element into that tenant's log, and is listed by `structure.status`. The console asks before it (D2).

### API

- `tenants.create({ app, tenant })` returns `{ tenant, added, adopted, collisions }`.
- `structure.status({ app, tenant })` returns the inherited elements, departures and collisions. Read-only MCP tool too.
- `structure.reconcile({ app, tenant? })` (admin) returns the reconcile result; without a tenant, the app's fan-out.

## Milestones

- [x] **M0 Rename `vector` to `default`** in `examples/linear-clone`: `src/server/config.ts` default, `.env.example`, README, tests. Proof: `linear-clone.verify` in the gate.
- [x] **M0b Tenant rename (D3)**: `tenants.rename({ app, from, to })` (admin RPC, CLI `backplane tenant rename`, console action) under the app lock (`src/apps/apps.ts:locked`): move the tenant directory (db, vfs, cache, logs) to the new name's directory, rewrite the catalog's `t`/`b` keys, move the tenant's schedules to the new scope (list, create, then remove, keeping ids, cron, payload and state), move the ledger entries, and move auth: every account's claims and API keys of the tenant. Rolls back like `importImage` when a step fails. Sessions of the old tenant end (tokens name the tenant). UNKNOWN[auth rename] BC defuss-auth 0.3.0 may not move API keys between tenants; probe=`a scratch script in tmp/ that creates a key in tenant a, then reads what defuss-auth/host offers to re-home it`; IF it cannot THEN the rename revokes the old keys and lists them for re-issue. Then rename the local `vector` tenant with it. Proof: `tests/tenants.test.ts` renames a tenant holding a document, a file, a cache value, a log entry, a schedule, a member and a key, and finds each under the new name and none under the old; a failure after the move restores the old name.
- [x] **M1 Snapshot** `src/structure/structure.ts:snapshot(app, tenant)` over explorer, catalog and scheduler. Proof: `tests/structure.test.ts` on a throwaway daemon: a tenant with two collections (one with an index and history), a vfs and a cache bucket and a schedule gives exactly that snapshot, and no documents.
- [x] **M2 Ledger + reconcile** with add, adopt, update, remove, collision and per-operation undo. Proof: tests for each branch, including a forced failure of a second step that leaves no element behind, and a rerun after a simulated crash that adopts instead of colliding.
- [x] **M3 Triggers** in `src/daemon/services.ts:noted` (seed before an unknown tenant's first write), the explorer and scheduler wiring in `src/daemon/server.ts` (fan-out after a structural op in `default`, departure WARN elsewhere), and the start-up reconcile. Proof: tests: an implicit tenant from `db.insert` gets default's structure first; a collection added in default reaches two tenants; a drop in default removes the inherited collection and keeps a tenant's own; a collision logs an ALERT in that tenant only and the other tenant still gets the change.
- [x] **M4 API** `tenants.create`, `structure.status`, `structure.reconcile` in `src/api.ts`, client and MCP. Proof: `scripts/deep` steps call each; the coverage step requires every new method.
- [x] **M5 Console**: "New tenant" in the header; the departure confirm on every structural action outside `default` (explorer New/Drop collection, indexes, Enable features; scheduler New CRON job and Remove; New bucket for vfs and cache); a drop in `default` names how many tenants lose the collection; the tenant page shows inherited, departed and colliding elements; ALERT log entries stand out. Proof: `scripts/e2e-admin.ts` drives each.
- [x] **M6 E2E journey** (`scripts/e2e-admin.ts` + `scripts/deep`): in this order:
  1. Build default's structure: a collection with an index and history, a vfs bucket, a cache bucket, a CRON schedule.
  2. Create tenant `b` with New tenant, and tenant `c` implicitly by a first write. Both show the same structure and no data.
  3. Add a collection in default; it reaches `b` and `c`. Drop it in default; it is gone in both.
  4. Pause the schedule in default; both copies stay active. Change its cron in default; both copies get the new cron.
  5. A custom collection in `b` asks for confirmation and logs a departure.
  6. Default adds a collection of that name with another index: `b`'s log shows the ALERT, `c` gets the collection, and default's change succeeds.
  7. The mirrored `_rpc` schedule's callback verifies as tenant `c`.
- [x] **M7 Docs**: ARCH.md section "Tenant structure" near the top (why default + ledger + level-triggered reconcile beats snapshots or journals; data-loss bound; collisions), README section with the rules for developers and agents, CHANGELOG.

## Risks

- Dropping in `default` deletes data in every tenant. Bound: only inherited collections; the console names the tenant count before the drop; app images (`.backplane`) are the backup.
- Fan-out cost grows with tenants × snapshot. HYPOTHESIS: fine for hundreds of tenants per app; falsifier: a test with 500 tenants measuring the fan-out time.

## Decisions

Answered by the human, 2026-12-01:

- **D1 ALERT level**: level `error`, message `ALERT structure collision`, `context.alert = true` with the details; the console highlights it.
- **D2 Departure warning**: the operation succeeds, the tenant log gets WARN, `structure.status` lists it, the console confirms before.
- **D3 `vector` data**: migrate it too, through a tenant-rename operation (M0b).
- **D4 Schedule state**: pause and resume stay per tenant (answered first as mirror, then revised the same day: live state is never changed, only the configuration of upcoming runs).
