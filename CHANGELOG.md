# Changelog

## Unreleased

Added `bun run members [--remote] create|update-scopes|disable|enable|reset-password|list` for the console's people, with `--scopes admin` or `app:<name>`; the package runs it as `defuss-backplane members …` (`dist/cli.js`), and `infra/deploy members …` runs it on the VM with the root key there. `make admin` is gone: use `bun run members create <email> --scopes admin`. Added `admins.setStatus(id, status)` to disable and enable a person, `auth.setClaims(subjectId, claims)` to replace a member's claims, and one log line per account change naming who made it.

Added WebRTC signaling rooms per tenant, on by default: room protocol v1 of defuss-webrtc over HTTP through an app's proxy (`shopApp.webrtc.proxy({ tenant, path?, serverPassword? })`), the RPC namespace `webrtc` (`acme.webrtc.rooms`, `create`, `join`, `state`, `inspect`, `offer`, `answer`, `leave`), and the read-only MCP tools `webrtc.rooms` and `webrtc.inspect`. Rooms live in memory. `BACKPLANE_WEBRTC=0` switches the service off, with no namespace, tool or route. The daemon's `/apps` plugin is now named `hosted`, as it carries sign-in and signaling: `serve` diagnostics and the `endpoint` label of `http_server_request_duration` say `hosted` where they said `auth`.

Added the Hetzner deployment in `infra/`: `make deploy` provisions one VM and releases this checkout to it, with the data on encrypted object storage, and `deploy-rollback`, `deploy-rotate-key`, `deploy-tunnel`, `deploy-backup`, `deploy-ssh`, `deploy-acme-check` and `deploy-check` operate it. Public apps get HTTPS for each of their hostnames ([infra/DOMAINS.md](infra/DOMAINS.md)). Deployment state lives in `.deployment/`, which git ignores.

Added app aliases: `auth.configure` takes `origins`, the exact origins an app is served under, and `forwardedHops: 1` for an app behind one more proxy that overwrites the forwarding fields. `auth.status` reports both, app images carry them, and the console's sign-in form edits the whole list. A saved registration that no longer reads leaves its app unconfigured, with a warning, instead of opening it. linear-clone reads `PUBLIC_ORIGINS` and `TRUST_LOOPBACK_PROXY`, serves every listed hostname, and ships its language flags instead of loading them from a CDN.

Added search: `db.createSearchIndex`, `db.search`, `db.searchIndexes` and `db.dropSearchIndex` rank a bucket's documents by words, by meaning or both with defuss-db's lexical, vector and hybrid indexes, over RPC and MCP. An index follows every write; the app supplies the vectors.

Added member management: `auth.setStatus(subjectId, "disabled" | "active")` switches a member's account off and on, ending its sign-ins at once. linear-clone's `bun run members` creates, disables, enables, resets the password of and lists members, locally or with `--remote` on the Hetzner deployment through the new `infra/deploy admin APP COMMAND...`. linear-clone's `admin.ts member` now takes a subcommand: `member create <email> <person> [name]` replaces `member <email> <person> [name]`.

Added `examples/webrtc-signaling`: a signaling server that answers like defuss-webrtc's reference server at the root of its own origin, on the backplane's rooms, deployable as an app of the Hetzner deployment. defuss-webrtc's conformance suite passes against its bundle in the gate.

Fixed: an app image that ended inside a file could crash the daemon. The import removed its staging directory while the file it was writing was still opening, and that open's error (ENOENT or EINVAL) had no listener. The import now closes the file first and answers 400.

## 0.4.0

The daemon's root URL `/` redirects to the admin console at `/admin/`; it answered 404 before.

Fixed: an app's sign-in that a development build after 0.3.0 made, while defuss-auth still put every account into tenant `default`, did not open ("Authority configuration mismatch"), so the app failed to start; the daemon now migrates it. A schedule written by 0.3.0 had no name in the catalog, so a tenant rename left it behind. On defuss-scheduler 0.4.0 the daemon now names every scope the scheduler lists at start, and app delete, export and tenant rename read an app's schedules from the scheduler.

Added the console's Details panel on the right: a row clicked in any table shows its whole record there, as a property grid when it is flat and as a property tree when it is nested. The logs' Details column is gone; a log entry's arguments and context show in the panel.

Added tenant structure mirroring: every tenant of an app gets the structure of its tenant `default`: collections with their options and indexes, vfs and cache buckets, and CRON schedules, never data. A new tenant gets it before its first write, and a change in `default` reaches every tenant, a dropped collection included. A structural change in another tenant works but logs WARN `structure departure`, and the console asks first. A collision skips that one change for that one tenant and logs an error `ALERT structure collision` with both definitions. New RPC: `tenants.create`, `tenants.rename` (admin), `structure.status` (also MCP) and `structure.reconcile`. The client has `app.tenants.create`, `app.tenants.rename` and `tenant.structure()`. The console has New tenant, Rename and a Structure card per tenant, and marks ALERT log entries.

Added tenant rename: `tenants.rename` moves a tenant's data, logs, schedules, people and agents to a new name. Agents get new API keys, returned once.

Changed: defuss-auth no longer puts every new account into its own tenant `default` (`defaultTenant.autoJoin: false`). Before, a person added to any tenant was also a member of tenant `default`. An app's authority made by 0.3.0 migrates to this setting when it opens, and its accounts keep that grant.

Changed: the linear-clone example's tenant is `default` instead of `vector`.

Added the Database Explorer to the admin console: a clone of defuss-shadcn's explorer on the new `explorer` RPC namespace, which ports its operations to the daemon. Every edit keeps the documents' revision stamps, turning timestamps on and merging a database refresh them, and a console save refuses a document an app changed meanwhile (`REVISION_CONFLICT`). Collections, databases (`.defussdb`) and their documents (JSON, NDJSON, CSV) travel through `/admin/db/transfer`.

Added app delete, export and import at Backplane scope: `apps.remove`, and `/admin/apps/image` for a whole app as one Brotli-compressed `.backplane` image (databases, files, caches, logs, sign-in data, schedules and names). An import refuses an image from a daemon with another auth master key, and a failed import puts the old app back. While an app is deleted, exported or imported, its calls wait for up to 30 seconds and then fail with `BUSY`, and `auth.configure` answers `UNAVAILABLE`. `scheduler.create` and `submit` now fail when the catalog cannot record their scope.

The collection page's toolbar has Import and Export first, and at its end an **Enable features** menu (auto-timestamping, history tracking) and Drop collection. Insert document sits in the collection's header, the revision badge beside its name, and a collection's row in the sidebar shows a "+" on hover that opens Insert document.

Fixed: a new scheduler queue did not show in the sidebar. The scheduler has no empty queues and the catalog records a queue with its first schedule or job, so New queue now asks for the queue's first CRON job. A queue's row in the sidebar shows a "+" on hover for New CRON job.

Fixed: a double-click on the sidebar's edge gave the sidebar a fixed height of at most 520 px. The resizer's reset writes both axes; the console now runs it controlled, sets only the width, and resets it to the stylesheet's width.

The console's sidebar has one level per tenant service (DB Collections, Storage Buckets, Cache Buckets, Scheduler Queues): each label opens its page, a "+" on hover creates a bucket, and the "All ..." entries are gone.

Databases open with a transaction budget of 500,000 operations and 512 MiB, so an index builds over a collection of more than 10,000 documents.

Added `admin/Makefile`: `make start` there builds and starts the daemon, then opens the console in the browser (`$BROWSER`, else `open` or `xdg-open`); `stop`, `status`, `restart` and `log` drive the same daemon as at the root.

Rebuilt the admin UI as a console laid out like Firebase's. The header selects the app, with Backplane first for an admin, and inside an app the tenant, through an autocomplete over the app's tenants. The sidebar is a resizable tree for that scope. Every list is a data grid that pages from the daemon, and folders and schemas are tree grids. A tenant now shows its users, API keys, collections with a Database explorer (MongoDB-style query bar, Extended JSON editor, inferred schema), storage buckets with a file tree (upload, download, delete), cache keys and scheduler queues. Aggregations, indexes, import and export of the explorer are not ported. The console ships defuss-shadcn's full component bundle instead of the admin-dashboard bundle.

Added the catalog of names that hold data, because directory names on disk are one-way: `catalog.apps`, `catalog.tenants` and `catalog.buckets` over RPC and as read-only MCP tools, cut to the caller's apps. Writes, reads that find data, and new users and API keys record their scope; at start the daemon names older directories whose slug is the exact name. Names starting with `_` are never listed.

Added `cache.list`, `db.count`, `db.find` (MongoDB-style filter, sort and projection, translated on the daemon by defuss-db/mongo), `db.replace` and `db.schema` (an inferred JSON Schema) over RPC and MCP, and `delimiter: "/"` for `vfs.list`, which lists one folder level and skips past a folder's keys. MCP lists 44 tools. A signed-in person streams objects through `/admin/vfs/object`, which checks their claims like `/admin/rpc`.

Moved `src/` into one folder per service, with `core/` and `daemon/` beside them; the package entries keep their names.

Breaking: sign-in uses tokens only, on defuss-auth 0.3.0, which removed cookie mode. `auth.configure` refuses a `mode` field, `auth.status` no longer reports one, and registrations saved with a mode open by their origin. `BACKPLANE_ADMIN_AUTH_MODE` is gone, and `/admin/config.json` answers `{ auth }`. The admin UI keeps the refresh token in localStorage through defuss-store, so a reload and a second tab stay signed in in every browser, WebKit over plain HTTP included; the packed e2e checks both in Chromium, Firefox and WebKit. linear-clone drops `AUTH_MODE` and keeps its token the same way, and its e2e runs WebKit against the one instance.

Added the admin UI at `/admin`: the defuss-shadcn admin dashboard with an overview, apps with their members and API keys, the scheduler, logs, bots and admin users, in English and German. People sign in there as admin users, which the new `admins` RPC namespace manages (`create`, `list`, `setAccess`, `setPassword`, `remove`) and `make admin EMAIL=…` creates from the command line. MCP gained the read-only `admins.list`. `account.me()` and `account.apps()` tell any caller who it is and which apps it reaches. New settings: `BACKPLANE_ADMIN_ORIGINS` and `BACKPLANE_ADMIN_AUTH_MODE`.

Permissions come from claims in one place: the RPC guard names the claim each call needs. `Caller` carries its claims instead of `apps` and `admin`, and FORBIDDEN messages name the missing claim.

Fixed: `bots.list` listed revoked bots, because defuss-auth keeps deleted service accounts. `make bot` printed the bot as DSON instead of JSON.

Added one-off jobs on defuss-scheduler 0.3.0: `scheduler(bucket).submit(job)` and `getJob(id)` over RPC, and the MCP tools `scheduler.submit` and `scheduler.getJob`. A job can have a deadline and a follow-up per ending. A follow-up with handler `_rpc` calls the app's RPC function, a hook, and its callback token's `verify` answer carries the `cause`. `CallbackCall` gained `job` and `cause`, and its `schedule` is null for jobs. Callbacks for jobs send `X-Backplane-Job` and no `X-Backplane-Schedule`.

Added user and API key authentication for apps on [defuss-auth](https://github.com/kyr0/defuss-auth) 0.2.0. Each app gets its own authority in `<data root>/auth/<app>`, registered with `auth.configure` and reopened at startup. The app forwards its browser's `/auth/*` routes to `/apps/<app>/auth/*` with its key in `X-Backplane-Key`, and asks `auth.authenticate` who sent each call. `auth.addMember`, `removeMember`, `setPassword`, `createApiKey`, `listApiKeys` and `revokeApiKey` manage accounts without email. Auth needs `BACKPLANE_AUTH_MASTER_KEY`, which `make env` now writes; without it the methods answer `UNAVAILABLE`.

Added bot users. `bots.create` makes a key (`Authorization: ApiKey <key>`) that reaches only the apps it names, or every app with `admin`, over RPC, MCP, `/vfs/object` and `/files`. The `API_KEY` from `.env` stays the root key. Bots live in the reserved `_backplane` app, apart from every app's users. On `/metrics`, a bot sees only its apps' lines and those that name no app.

Added the read-only MCP tools `auth.status`, `auth.members`, `auth.listApiKeys` and `bots.list`, and the RPC methods `auth.status` and `auth.members`, so agents can debug sign-in. `make env`, which `make setup` runs, now gives an existing `.env` a missing `BACKPLANE_AUTH_MASTER_KEY`.

Changed `_rpc` callbacks: they carry a one-time token in `X-Backplane-Callback` instead of the root key, and the app checks it with `callbacks.verify` using its own key while the call runs.

Added the fault codes `RATE_LIMITED` (429) and `UNAVAILABLE` (503). Moved to defuss-serve 0.5.0. The package bundles defuss-auth and the defuss-db engine code, so installing it adds neither package, nor defuss-db's vector search and its ML runtimes.

Moved to defuss-serve 0.4.0, defuss-rpc 4.4.0 and defuss-mcp 0.6.2. `defuss-backplane/client` runs each connection on a defuss-rpc client context, so the application's `addHook()` and `setHeaders()` cannot reach backplane calls. Every request of a connection still refuses redirects, which would send a call's arguments to another address, and a connection sends one schema request.

Added scheduled RPC callbacks. A schedule with handler `_rpc` makes the daemon call the app's defuss-rpc function named in its payload at each occurrence, with the payload's arguments and the bot key as bearer token, so the app needs no cron or worker of its own. Targets are loopback and the origins in `BACKPLANE_CALLBACK_ORIGINS`. Handler names starting with `_` are reserved. Scheduling is now always on and `BACKPLANE_SCHEDULER` is gone: every daemon serves the twelve scheduler tools. Moved to defuss-scheduler 0.2.0, whose `ready` call lets one dispatcher serve every app.

Changed the on-disk names of apps, tenants and buckets from hex to a readable slug and the first 8 hex digits of the name's SHA-256, such as `acme-gmbh-033aedd8`. The slug keeps letters of every script, which defuss-db 3.3.0 accepts in collection names. This breaks the on-disk layout: the daemon does not read data roots written by earlier versions, and no migration exists. Each DB bucket is now a collection of the tenant's one database, and its revision collection ends in `_rev`. The daemon's own log moved to `_backplane/logs`. Moved to defuss-db 3.3.0.

Added logs on defuss-logs 0.3.0. `logs.write` and `logs.read` over RPC and MCP append to and page through an app's log, or one tenant's log of the app. `client.logs()` and `client.tenant(name).logs()` return handles that a defuss-logs batch sink accepts, so an application's defuss-logs logger writes there. The daemon now writes its own lines through defuss-logs too: each still goes to stdout or stderr and also into the `_backplane` app log, together with calls that fail with a server error. App names starting with `_` are now reserved for the defuss libraries, and every call that uses one fails with `INVALID_ARGUMENT`, except `logs.read` of `{app: "_backplane"}`, which lets any caller read the daemon's log. A data root the daemon cannot write now stops startup.

Added health probes and metrics on defuss-o11y 0.3.0. `/readyz`, `/livez`, `/health` and `/healthz` answer without the bot key; `/metrics` requires it. The scrape times every cache, db, vfs, logs and scheduler call by module, method, app and fault code, and every request by endpoint and status. Gauges report free space on the data root's volume, store handles per module and active transfers. `BACKPLANE_OTLP=1` pushes the same metrics over OTLP/HTTP. Scheduler background faults are now logged as one ERROR line each.

Added `/files/<app>/<tenant>/<bucket>/<key>`, which serves VFS objects to `GET` and `HEAD` with ETags, conditional requests and single byte ranges, behind the bot key. defuss-serve 0.3.0 now owns the listener on both runtimes, and every route is one of its plugins. Downloads carry `X-Size`, which the client reads, because Bun sends streamed bodies without `Content-Length`.

Moved to defuss-rpc 4.0.0. Each daemon creates its own RPC server and closes it on shutdown, instead of registering on the process-wide one and emptying it afterwards. The wire protocol and the client are unchanged.

## 0.3.0

Added opt-in cron scheduling on defuss-scheduler 0.1.0. With `BACKPLANE_SCHEDULER=1`, the daemon opens one scheduler in the data root. `tenant.scheduler(bucket)` returns a queue that defuss-scheduler's `startWorker` accepts, and twelve MCP tools manage schedules, read runs and their histories, and stop work at once.

Added a file service on defuss-vfs 0.3.0. `tenant.vfs(bucket)` and five MCP tools put, get, head, list and delete objects under relative path keys, with the same revision tokens as cache entries and documents. `upload`, `download` and the `/vfs/object` endpoint stream objects larger than the 1 MiB request limit. The README error table now lists every code the service returns.

The listener no longer ends a request after 30 seconds, so long transfers can finish. On shutdown it closes connections that are still open after 3 seconds. A closed daemon unregisters its RPC functions, so a later daemon in the same process serves its own.

Converted the packed-consumer scripts to TypeScript and extended strict type checking to the tests and scripts. The listener check now inspects the daemon's sockets with lsof, so the packed-consumer test also runs on macOS. The built `dist` files are unchanged.

Split the service implementation into scope validation, storage, cache and document modules. The exports and their type declarations are unchanged apart from declaration order.

## 0.2.0

Added versioned point reads and atomic conditional writes for cache entries and documents over RPC and MCP. Existing point reads and unconditional writes retain their result shapes. Cold read misses leave absent shards untouched. Expired cache entries remain until an explicit delete or overwrite.

Added structured service faults, lossless DSON fallback for shared references, tagged bigint document IDs in MCP, and collection-specific TypeScript ID contracts. MCP discovery marks overwrites and deletes as destructive.

## 0.1.0

Added the loopback daemon, authenticated RPC and MCP discovery, persistent cache with TTL, scoped document CRUD and queries, the backend client, and package tests for Node.js and Bun.
