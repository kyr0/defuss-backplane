# WebRTC signaling and room management service

Status: approved 2026-12-03 with every recommendation (D1–D8). M0–M6 and M8 are done; M5 and M7 wait for defuss-webrtc 0.2.0 on npm. Tick `- [x]` when a milestone's proof passes, then run `verify` on its scope.

## Requirement (human, 2026-12-03)

1. An optional new backplane service for WebRTC signaling and room management.
2. It implements the features of the defuss-webrtc room server (`kyr0/defuss-webrtc`, `server/`), with RPC and MCP.
3. Its endpoints exist only while the service is enabled. It is enabled by default.

## Facts

VERIFIED by reading `kyr0/defuss-webrtc` at commit `220508f` (cloned into this session's scratchpad on 2026-12-03):

- `server/PROTOCOL.md` is the normative spec, protocol v1, HTTP + JSON under `/v1`. It has seven endpoints: list rooms, create, join, poll members (the poll doubles as the presence heartbeat), late offer, answer and leave. It fixes the error codes and statuses (§5), the atomicity rules (§8) and the presence rules: members silent for more than 90 s are dropped, and signals older than 120 s are deleted. When the moderator leaves, the oldest remaining member becomes moderator, and an empty room is deleted.
- `server/src/store.ts` (`RoomStore`, 322 lines) holds the logic in memory with an injectable clock. `server/src/auth.ts` adds the optional server password (`X-Server-Password`) and room passwords (`X-Room-Password`). Room passwords are stored as salted HMAC-SHA256 and compared in constant time, and header values are percent-encoded. `server/src/index.ts` is the Express routing, with CORS `*`, a 256 KB body limit and a sweep every 30 s.
- Signal bundles are opaque, apart from shape checks on `kind`, `sessionId` and `peerId` (§3.3). They carry complete SDP with ICE candidates, which include the peers' IP addresses.
- The package `defuss-webrtc` 0.1.0 is on npm (`npm view`), but it has no room client. Browsers call `/v1` with plain `fetch` against a base URL (README "Through a room server", `docs/demo/app.js:436-467`). Its `files` exclude `e2e/`.
- `e2e/signaling.test.mjs` (449 lines) is a target-agnostic conformance suite. It runs with `E2E_BASE_URL` and `E2E_SERVER_PASSWORD`, against an open server or one with a server password. It covers transport (CORS, OPTIONS 204, 404s, malformed JSON, 413), passwords, the room lifecycle, concurrency, input validation and room passwords. `e2e/browser/chat.spec.mjs` runs real peers in Playwright.

VERIFIED by reading this repository:

- Browser-facing routes go through the app's own server. `connectBackplane(...).auth.proxy()` is defuss-serve's `proxyPlugin` (`src/client.ts:192`), which forwards a fixed subtree to `/apps/<app>/auth` with `X-Backplane-Key`. The daemon's `hosted` plugin (`src/daemon/server.ts`) checks that key against the app's claim. That plugin answers 404 for every `/apps` path while auth is off. `proxyPlugin` takes one fixed target (`defuss-serve/dist/plugins.d.mts:34`).
- An RPC namespace without a `NEEDS` entry needs the claim of the scope's app (`src/daemon/server.ts:needed`). MCP reaches RPC through `rpc.fetch`, so the guard covers MCP too. `makeTools` (`src/daemon/tools.ts:140`) declares the tools. The packed e2e checks that RPC and MCP are equivalent, and the deep suite has a coverage step for every method.
- `flag()` in `src/core/config.ts:16` accepts `""`, `"0"` or `"1"`, with unset meaning off. The gate requires every key the code reads to be listed in `.env.example`.

## Design

### One owner: `src/webrtc/rooms.ts`

A port of `RoomStore` that keeps its rules and messages. Rooms are keyed by `(app, tenant, room)` (D1), so one app's or tenant's rooms never see another's. A single store with a sweep timer replaces the reference's process-wide one. The timer is unref'd and stops at daemon close. Errors are a `RoomError` carrying the protocol's status, code and message.

Why port and not import: the reference server is not published (`server/package.json` is `private`), and it is Express. Why in memory: signaling state lives at most 120 s by protocol, and a restart only makes peers rejoin, which the protocol already handles (§7).

### Three faces of one store

1. **RPC namespace `webrtc`** (registered only when enabled). The scope is `{ app, tenant }`, then the protocol's body, plus `password` for protected rooms (the RPC form of `X-Room-Password`). Methods: `rooms`, `create`, `join`, `state`, `inspect`, `offer`, `answer`, `leave`. `inspect` returns members and signal counts without a heartbeat, for the MCP tool and the console. Each `RoomError` becomes a `BackplaneError`: 400 maps to INVALID_ARGUMENT, 401 to UNAUTHORIZED, 404 to NOT_FOUND and 409 to ALREADY_EXISTS. The message starts with the protocol code (`ROOM_NOT_FOUND: …`), so a client can still tell ROOM_NOT_FOUND from NOT_A_MEMBER. The typed client gets `tenant(t).webrtc.*`, and `BackplaneApi` gains `webrtc`.
2. **MCP tools** `webrtc.*` over the same RPC methods; their scope depends on D4.
3. **HTTP protocol v1** at `/apps/<app>/webrtc/<tenant>/v1/...` (D3). It sits behind the app's proxy key, as the auth routes do. It answers byte-for-byte as PROTOCOL.md requires: the statuses, the `{ error, message }` envelope, CORS `*`, OPTIONS 204 and a 256 KB limit. That way existing defuss-webrtc clients work unchanged against the app's origin. The client package adds `webrtc.proxy(...)` for the app's server. With a `serverPassword` it also checks `X-Server-Password` before forwarding, which is the server-password feature (§2.1).

### Enable switch

`BACKPLANE_WEBRTC`: unset or `1` enables the service, `0` disables it, and anything else stops startup. Disabled, the daemon registers no `webrtc` namespace, no `webrtc.*` MCP tools and no `/apps/<app>/webrtc` route. Calls then get NOT_FOUND, MCP lists no such tools, and HTTP answers 404 (D2). Why absent and not UNAVAILABLE as auth does: the requirement says the endpoints exist only while the service is enabled.

## Milestones

- [x] **M0 Decisions D1–D8** answered by the human.
- [x] **M1 Store** `src/webrtc/rooms.ts:createRooms({ now?, memberTtlMs?, signalTtlMs? })`: a port of `RoomStore` plus `auth.ts`'s hashing (`node:crypto`, no new dependency), keyed per `(app, tenant)`. Proof: `tests/webrtc.test.ts`, the reference's `store.test.mjs` cases ported to `bun test` with an injected clock. They cover create/conflict/names, an atomic join with no half-joined member, answers that consume their offer and are idempotent, late offers, cascading leave, moderator handover, the TTL sweep, protected rooms that never leak salt or hash, and two tenants with rooms of the same name that stay apart. Why-doc: the file comment says why it's a port and why in memory.
- [x] **M2 Switch** `src/core/config.ts:webrtcEnabled()` plus `.env.example` `BACKPLANE_WEBRTC=`, and the README settings table. Proof: a test in which `BACKPLANE_WEBRTC=2` fails startup with a message naming the variable.
- [x] **M3 RPC + client** in `src/daemon/server.ts` (the namespace and the error mapping, metered like the other services), `src/api.ts:BackplaneApi.webrtc`, and `src/client.ts:tenant().webrtc`. Proof: `tests/webrtc.test.ts` on a throwaway daemon. Three peers form a full set of offers and answers through the typed client, without a real WebRTC connection, because bundles are opaque. Another app's bot gets FORBIDDEN, and a wrong room password gets UNAUTHORIZED with `BAD_ROOM_PASSWORD:` in the message.
- [x] **M4 MCP** tools in `src/daemon/tools.ts` per D4, with `destructiveHint` on `leave`. Proof: the MCP test in `tests/webrtc.test.ts` (list and state equal the RPC answers, and no bundle or password reaches an agent if D4 says so), `scripts/consumer-equivalence.ts`, and a `scripts/deep/webrtc.ts` step for each new method, which the coverage step requires.
- [x] **M5 HTTP protocol + proxy**. The `hosted` plugin in `src/daemon/server.ts` routes `/apps/<app>/auth/*` and `/apps/<app>/webrtc/<tenant>/*` separately, so a webrtc call works while auth is off. The protocol handler goes in `src/webrtc/routes.ts`, and `src/client.ts` gains `webrtc.proxy({ tenant, path?, serverPassword? })`. Proof: the HTTP tests in `tests/webrtc.test.ts` through a real app listener. Then `make e2e` runs defuss-webrtc's conformance suite (D8) against a packed consumer app that mounts the proxy, once open and once with a non-ASCII server password, with zero failures each.
- [x] **M6 Disabled mode**. Proof: a test daemon with `BACKPLANE_WEBRTC=0`. `/rpc/schema` lacks `webrtc`, MCP `tools/list` has no `webrtc.*`, `/apps/<app>/webrtc/<t>/v1/rooms` answers 404, and the other services work. With the variable unset, all three are present.
- [x] **M7 Real peers**. The packed e2e opens two Chromium pages that use the consumer's `defuss-webrtc` 0.2.0 `ManualPeer` and signal through the consumer app's proxy. A message crosses the opened data channel both ways, and `leave` removes the room. Proof: `make e2e`.
- [x] **M8 Docs**:
  - README section "WebRTC signaling": the switch, the RPC methods and MCP tools, the proxy, and how a browser client points `defuss-webrtc` at the app's origin.
  - ARCH section: why a port, why in memory, why protocol v1 is unchanged, and why the HTTP route sits behind the proxy key. Security: passwords are shared secrets, `peerId` is self-asserted, there is no rate limit on room-password guesses, and TLS is the app's job. Privacy: bundles hold peers' IP addresses, are kept in memory for at most 120 s, are never logged, and are handled per D4.
  - CHANGELOG entry.
  - Proof: `vae.py prose`, plus the gate's docs check.
- [ ] **M9 (only if D6 = yes) Console page**: a tenant's "Rooms", read-only (rooms, members, roles, last seen). Proof: a `scripts/e2e-admin.ts` step.

## Decisions for the human

- **D1 Scope.** Rooms per `(app, tenant)` (recommended), per `(app, tenant, bucket)`, or per app only.
- **D2 Disabled.** The namespace, tools and route are absent (recommended, per the requirement), or present but answering UNAVAILABLE like auth without a master key.
- **D3 Browser path.** `webrtc.proxy({ tenant })` with a fixed tenant per mount, via `proxyPlugin` (smallest), or `tenant: (request) => string` chosen per request from the app's own session. The second needs a small forwarding plugin of our own, because `proxyPlugin` has a fixed target. Recommended: both, a string or a function.
- **D4 MCP scope.**
  - (a) Every operation as a tool. An agent could then act as a signaling peer, and receive bundles with peers' IP addresses.
  - (b) Read-only tools only: `webrtc.rooms`, and `webrtc.inspect` with members and pending-signal counts but no bundles.
  - (c) Option (b) plus moderation: `webrtc.remove` (drop a member) and `webrtc.close` (end a room) for the app's key holders, without the room password.
  - Recommended: (b). An agent cannot complete WebRTC itself, and it keeps IP addresses out of agent transcripts.
- **D5 Durability.** In memory, as the reference does (recommended), or durable. Durable would contradict the protocol's TTLs and gain nothing after a restart.
- **D6 Console.** A read-only Rooms page per tenant now (M9), or later. Recommended: later.
- **D7 Room password for key holders.** RPC calls by an app's bot or an admin need the room password like browsers do (recommended: the same rule on every face), or skip it.
- **D8 Conformance suite source.** Three options:
  - (a) Export the suite from defuss-webrtc (for example `defuss-webrtc/conformance`) in a new release, and run that version here. This gives one source of truth, at the cost of a release of your other repo.
  - (b) A TypeScript port in `scripts/webrtc-conformance.ts`, pinned to `220508f`. The backplane's `scripts/` must stay TypeScript (`backplane.typescript`).
  - Recommended: (a).

## Progress

- VERIFIED[M1–M4, M6] BC `bun test tests/webrtc.test.ts`: 7 pass (store rules with an injected clock, a three-peer mesh over RPC, FORBIDDEN for another app's key, BAD_ROOM_PASSWORD, MCP equal to RPC without signals, the HTTP face through a real app proxy, and the switch off).
- VERIFIED[M5, M7 on macOS] BC a probe consumer with the packed backplane and a packed defuss-webrtc 0.2.0 ran `scripts/consumer-webrtc.ts`: conformance 22/22 open and 24/24 with a server password, and two Chromium pages exchanged messages.
- VERIFIED[M5, M7 in `make e2e` with a local 0.2.0 tarball] BC a probe run of `make e2e` with the consumer pointed at the packed defuss-webrtc 0.2.0: conformance 22/22 open and 24/24 with a server password against the Node, Bun and Node daemon phases, the two Chromium peers paired, and the deep suite ran 132 steps without failure or gap.
- VERIFIED[M5, M7 from npm] BC `make e2e` on 2026-12-03 with `defuss-webrtc@0.2.0` installed from npm: conformance 22/22 open and 24/24 with a server password in the node-first, bun-second and node-last phases, and the two Chromium peers paired in node-first.
- VERIFIED[pre-existing] BC the released 0.4.0 logs `WARN serve static-shadow plugin=auth` for `/apps/a/auth/%E0%A4%A`: defuss-serve 0.5.0 emits it for a malformed percent-encoding under a plugin prefix; the conformance suite's malformed-name test triggers it on the signaling route too.

## Risks

- Polling every 2 s per peer turns into RPC calls through the app proxy. VERIFIED: the RPC guard logs only calls by people, so bots' polls write no log lines; the metrics count them. HYPOTHESIS[load]: the pool and the guard cost about a millisecond per poll; falsifier=`make bench` with 100 simulated peers polling for 60 s.
- Rooms per tenant are unbounded, as in the reference. A key holder could fill the daemon's memory. Members time out, but rooms with active pollers stay. Mitigation if wanted: a cap per tenant (not planned, YAGNI until asked).
- UNKNOWN[real data channels in headless Chromium on CI]: `chat.spec.mjs` exercises this in defuss-webrtc's own e2e, but on this runner it is not yet observed. probe=M7 on CI (the Ubuntu runner now has the browser libraries from 08d5794).
