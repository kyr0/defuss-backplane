/** VERIFIED: defuss-serve owns the one loopback listener. Every endpoint is a plugin that applies the same Host and
 * Origin checks before it reads a request body; all but the health probes and the auth routes also require the root
 * key or a bot key, and run as that caller (access.ts). The auth routes at /apps take the browser's Origin, which
 * every write from a page carries, and want an app's proxy key in X-Backplane-Key instead. The admin UI's routes at /admin take
 * only the origins of BACKPLANE_ADMIN_ORIGINS and a signed-in person's session, never a key. */
import { createHash, timingSafeEqual } from "node:crypto";
import { existsSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createMcpHttp } from "defuss-mcp/http";
import { createRpcServer } from "defuss-rpc/server";
import { openScheduler, type Page, type Scope } from "defuss-scheduler";
import { createServer, type ServePlugin } from "defuss-serve";
import { always, createServices, noted } from "./services.js";
import { createStructure, mirrored, type Structure } from "../structure/structure.js";
import { catalogApi, createCatalog } from "../catalog/catalog.js";
import { makeTools } from "./tools.js";
import { observeMethods, withFaults, type Recorder } from "../core/faults.js";

/** Signing-key rotation and cleanup of expired sessions and keys, in every app and for the bots. */
const MAINTAIN_MS = 60 * 60 * 1000;
import { statuses, type ErrorCode } from "../core/errors.js";
import { createDaemonLog, reason } from "../core/log.js";
import { openOwnLog } from "../logs/logs.js";
import { schedulerApi } from "../scheduler/scheduler.js";
import { createTelemetry } from "./telemetry.js";
import { createTransfers, fault } from "../vfs/transfer.js";
import { adminOrigins, authMasterKey, callbackOrigins, dataRoot, otlpEnabled, settings, webrtcEnabled } from "../core/config.js";
import { callbackTokens, startCallbacks } from "../scheduler/callbacks.js";
import { type Caller, allowApp, caller, demand, holds, mayUseApp, runAs } from "../core/access.js";
import { ADMIN_AUTH, createAdmins } from "../auth/admins.js";
import { auditAdmins, auditBots, auditMembers, type TenantLine } from "../auth/audit.js";
import { openAuth, PROXY_KEY_HEADER } from "../auth/auth.js";
import { openBots } from "../auth/bots.js";
import { capture } from "../core/faults.js";
import { createExplorer } from "../db/explorer.js";
import { createDbTransfer } from "../db/routes.js";
import { createApps } from "../apps/apps.js";
import { createImageRoute } from "../apps/routes.js";
import { createRooms } from "../webrtc/rooms.js";
import { createRoutes as createSignaling } from "../webrtc/routes.js";
import { appComponent, component } from "../core/scope.js";

const limit = 1024 * 1024;
/** The claim every call of a namespace needs, checked before the call runs; `admin` stands for every claim, and the
 * root key holds them all. Any other namespace works in an app's scope, the first argument, and needs that app's
 * claim. `callbacks.verify` needs the claim of the app its token belongs to, which only the token tells, so it checks
 * that itself. */
const NEEDS = new Map<string, string | null>([
  ["bots", "admin"],
  ["apps", "admin"],
  ["admins", "admin"],
  // A rename moves every service's data of a tenant and its people, so only an admin may.
  ["tenants.rename", "admin"],
  ["account", null],
  ["callbacks", null],
  // Answers only the apps the caller may use, so it needs no claim of its own.
  ["catalog.apps", null],
]);
/** The claim a call needs: its method's entry, else its namespace's; undefined means the app of its scope. */
const needed = (namespace: string, method: string) =>
  NEEDS.has(namespace + "." + method) ? NEEDS.get(namespace + "." + method) : NEEDS.get(namespace);
/** The built admin UI: `dist/public/admin` beside the bundled daemon. A source checkout has none and serves no UI. */
const PUBLIC = fileURLToPath(new URL("./public/", import.meta.url));
/** The admin UI loads only its own scripts. Styles allow attributes, which the defuss-shadcn components set. */
const HEADERS = {
  "Content-Security-Policy":
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
};
const digest = (value: string) => createHash("sha256").update(value).digest();

/** Reads at most 1 MiB of a request body; a larger one gets 413 before the protocol sees it, after the rest of the
 * body was read and dropped. VERIFIED by probe with Node.js on both sides: a 413 sent while the client was still
 * sending closed the socket under it, and up to 9 of 10 clients saw EPIPE or ECONNRESET instead of the answer; a cap
 * on the drain only moved the race to larger bodies. Why reading it all is safe: this runs after the bot key check,
 * and a key holder can stream any size through /vfs/object anyway. */
async function bounded(request: Request) {
  if (!request.body) return Number(request.headers.get("content-length")) > limit ? fault(413, "Body exceeds 1 MiB") : undefined;
  const chunks: Uint8Array[] = [];
  let length = 0;
  for await (const chunk of request.body) {
    length += chunk.length;
    if (length <= limit) chunks.push(chunk);
  }
  return length > limit ? fault(413, "Body exceeds 1 MiB") : Buffer.concat(chunks);
}

/** Starts a daemon with an RPC server of its own, so daemons in one process serve only their own functions. The CLI
 * starts one; the tests start several in turn. */
export async function listen() {
  const config = settings();
  const push = otlpEnabled();
  const origins = callbackOrigins();
  const masterKey = authMasterKey();
  const adminSites = adminOrigins(config.port);
  const signalingOn = webrtcEnabled();
  // A data root the daemon cannot write fails here, before anything listens.
  const ownLog = await openOwnLog(dataRoot());
  const log = createDaemonLog(ownLog);
  const telemetry = createTelemetry({ root: dataRoot(), push, warn: log.warn });
  const credential = digest("Bearer " + config.apiKey);
  /** Times each call, and gives a server-side fault a line in the daemon's log with the error the method threw. BUSY
   * only means a full pool or queue, which the metrics count; a line per rejected call would flood the log. */
  const meter = (module: string): Recorder => {
    const timed = telemetry.meter(module);
    return (method, scope, code, seconds, thrown) => {
      timed(method, scope, code, seconds);
      if (code !== "BUSY" && statuses[code as ErrorCode] >= 500)
        log.error(`call failed module=${module} method=${method} code=${code} error="${reason(thrown)}"`);
    };
  };
  // App directories end with `-` and 8 hex digits (see scope.ts), so none can be named `scheduler` or `_backplane`. The scheduler's file lock makes a
  // second daemon on the same data root fail here, before it registers or listens.
  let scheduler;
  try {
    scheduler = await openScheduler({
      directory: join(dataRoot(), "scheduler"),
      onError(error) {
        telemetry.schedulerFault();
        log.error('scheduler fault error="' + reason(error) + '"');
      },
    });
  } catch (error) {
    await telemetry.obs.shutdown();
    await log.close();
    throw error;
  }
  // defuss-auth refuses a directory path that passes a symlink, such as /var on macOS, so it gets the real path.
  let auth, bots;
  try {
    const root = await realpath(dataRoot());
    bots = await openBots(root, masterKey);
    auth = await openAuth(root, masterKey, log.warn);
  } catch (error) {
    await bots?.close();
    await scheduler.close();
    await telemetry.obs.shutdown();
    await log.close();
    throw error;
  }
  const admins = createAdmins(bots, { origins: adminSites, registered: auth.registered });
  const tokens = callbackTokens();
  const catalog = createCatalog(dataRoot());
  // The services seed through the structure mirror, which needs the explorer over the services' databases.
  let structure: Structure | undefined;
  const services = createServices(dataRoot(), meter, ownLog, catalog, log.warn, (scope) => structure?.seed(scope) ?? Promise.resolve());
  const explorer = createExplorer(services.databases, catalog);
  /** An account change of an app's members, in its tenant's log (auth/audit.ts). */
  const accountLine: TenantLine = (scope, message, context) =>
    services
      .log({ app: scope.app, tenant: scope.tenant }, [{ level: "info", message, context }])
      .then(
        () => undefined,
        (error: unknown) => log.warn(`account log failed app=${JSON.stringify(scope.app)} error="${reason(error)}"`),
      );
  structure = createStructure({ root: dataRoot(), catalog, explorer: explorer.api, scheduler, log: services.log, warn: log.warn });
  const tenants = structure;
  const collection = (args: unknown[]) => "db:" + (args[0] as { bucket: string }).bucket;
  const schedule = (args: unknown[], id: unknown) => `scheduler:${(args[0] as { bucket: string }).bucket}/${String(id)}`;
  const apps = createApps({
    root: dataRoot(),
    catalog,
    scheduler,
    auth,
    masterKey,
    exclusive: services.exclusive,
    ledger: { rename: (app, from, to) => tenants.renameLedger(app, from, to), clear: (app) => tenants.clearLedger(app) },
  });
  // Off, the service has no namespace, no tools and no route: nothing answers for it.
  const rooms = signalingOn ? createRooms() : undefined;
  const signaling = rooms && createSignaling(rooms, (error) => log.error(`signaling failed error="${reason(error)}"`));
  const appImage = createImageRoute(apps, (code, thrown) => {
    if (statuses[code] >= 500) log.error(`transfer failed route=image code=${code} error="${reason(thrown)}"`);
  });
  const dbTransfer = createDbTransfer(explorer.files, (code, thrown) => {
    if (statuses[code] >= 500) log.error(`transfer failed route=db code=${code} error="${reason(thrown)}"`);
  });
  // In the background: names of data written before the catalog existed, where the directory tells them exactly.
  // Schedules have no directory: the scheduler lists the scopes that hold one, so a scope from before the catalog
  // gets its name too, and the mirror and the console see its schedules.
  async function scheduleScopes() {
    let named = 0;
    for (let cursor: string | null = null; ; ) {
      const page: Page<Scope> = await scheduler!.listScopes({ limit: 500, ...(cursor ? { cursor } : {}) });
      for (const scope of page.items) await catalog.note("scheduler", scope);
      named += page.items.length;
      if (!(cursor = page.cursor)) return named;
    }
  }
  const backfilled = catalog
    .backfill()
    .then(({ named, unnamed }) => named + unnamed > 0 && log.info(`catalog backfill named=${named} unnamed=${unnamed}`))
    .catch((error: Error) => log.warn(`catalog backfill failed error="${error.message}"`))
    .then(() => scheduleScopes())
    .catch((error: Error) => log.warn(`catalog backfill of schedule scopes failed error="${error.message}"`));
  // Then every app with a default tenant reconciles its tenants, which finishes a fan-out a crash cut off.
  const recovered = backfilled.then(() => tenants.recover()).catch((error: Error) => log.warn(`structure recovery failed error="${error.message}"`));
  const rpc = createRpcServer({
    ...services.api,
    scheduler: observeMethods(
      mirrored(
        noted(schedulerApi(scheduler, origins), "scheduler", { create: always, submit: always }, catalog, log.warn, ["create", "submit"], (scope) => tenants.seed(scope)),
        tenants,
        [],
        {
          create: (args) => [schedule(args, (args[1] as { id?: unknown })?.id), "create"],
          update: (args) => [schedule(args, args[1]), "update"],
          remove: (args) => [schedule(args, args[1]), "remove"],
          // Terminating a schedule ends it for good, as a remove does; a run or job is no structure.
          terminate: (args) => {
            const target = args[1] as { schedule?: unknown } | undefined;
            return typeof target?.schedule === "string" ? [schedule(args, target.schedule), "remove"] : null;
          },
        },
      ),
      meter("scheduler"),
    ),
    catalog: observeMethods(catalogApi(catalog, (app) => mayUseApp(app)), meter("catalog")),
    explorer: observeMethods(
      mirrored(explorer.api, tenants, ["createCollection", "insert", "insertMany", "put", "update"], {
        // On a collection that exists, options turn on through createCollection too; a new one is named by the catalog.
        createCollection: (args) => {
          const options = args[1] as { history?: unknown; timestamps?: unknown } | undefined;
          return options?.history || options?.timestamps ? [collection(args), "enable options"] : null;
        },
        createIndex: (args) => [collection(args), "create index " + String((args[1] as { name?: unknown })?.name)],
        dropIndex: (args) => [collection(args), "drop index " + String(args[1])],
        enableOption: (args) => [collection(args), "enable " + String(args[1])],
        dropCollection: (args) => [collection(args), "drop"],
      }),
      meter("explorer"),
    ),
    tenants: observeMethods({ create: tenants.api.create, rename: apps.renameTenant }, meter("tenants")),
    structure: observeMethods({ status: tenants.api.status, reconcile: tenants.api.reconcile }, meter("structure")),
    apps: observeMethods(apps.api, meter("apps")),
    // A tenant with people but no data yet is a tenant too, so the console lists it.
    auth: observeMethods(
      noted(auditMembers(auth.api, accountLine), "auth", { addMember: always, createApiKey: always, members: (r: { items: unknown[] }) => r.items.length > 0 }, catalog, log.warn, [], (scope) => tenants.seed(scope)),
      meter("auth"),
    ),
    bots: observeMethods(auditBots(bots.api, log.info), meter("bots")),
    admins: observeMethods(auditAdmins(admins.api, log.info), meter("admins")),
    account: observeMethods(admins.account, meter("account")),
    callbacks: observeMethods(tokens.api, meter("callbacks")),
    ...(rooms && { webrtc: observeMethods(rooms.api, meter("webrtc")) }),
  });
  // The claim check of every RPC call; MCP tools reach the same functions through rpc.fetch, so this covers both. Each
  // call by a person gets a line in the daemon's log, without its arguments.
  rpc.addHook({
    phase: "guard",
    fn: (namespace, method, args) => {
      const app = (args[0] as { app?: unknown } | null | undefined)?.app;
      let allowed = true;
      try {
        const claim = needed(namespace, method);
        if (claim === undefined) allowApp(app);
        else if (claim !== null) demand(claim);
      } catch (error) {
        capture(error);
        allowed = false;
      }
      const who = caller();
      if (who.kind === "user")
        log.info(`admin call user=${who.id} method=${namespace}.${method} app=${JSON.stringify(typeof app === "string" ? app : null)} allowed=${allowed}`);
      return allowed;
    },
  });
  const mcp = createMcpHttp(makeTools(rpc, { webrtc: signalingOn }), {
    mode: "json",
    maxBodyBytes: limit,
    allowedOrigins: [],
  });
  const transfers = createTransfers(services, (route, code, thrown) => {
    if (code !== "BUSY" && statuses[code] >= 500)
      log.error(`transfer failed route=${route} code=${code} error="${reason(thrown)}"`);
  });
  const accepted = new Set([
    "127.0.0.1:" + config.port,
    "localhost:" + config.port,
  ]);
  type Endpoint = (request: Request) => Response | Promise<Response>;
  /** Wraps an endpoint in the Host and Origin checks. defuss-serve already limits Host names, but not the port or
   * Origin, so a page in a browser cannot read even the probes through DNS rebinding. */
  function local(name: string, routes: ServePlugin["routes"], endpoint: Endpoint): ServePlugin {
    return {
      name,
      routes,
      fetch: (request) =>
        !accepted.has(request.headers.get("host") ?? "") || request.headers.has("origin")
          ? fault(403, "Forbidden origin or host")
          : endpoint(request),
    };
  }
  /** The root key as `Bearer <API_KEY>`, or a bot's as `ApiKey <key>`; null for anything else. */
  async function identify(authorization: string): Promise<Caller | null> {
    if (timingSafeEqual(credential, digest(authorization))) return { kind: "root" };
    return /^ApiKey /i.test(authorization) ? bots!.authenticate(authorization) : null;
  }
  /** Adds the key check and runs the endpoint as the caller. The routes declare no methods, so an unauthenticated
   * request gets 401 rather than 405 and learns nothing about them. */
  function guarded(name: string, routes: ServePlugin["routes"], endpoint: Endpoint) {
    return local(name, routes, async (request) => {
      let who: Caller | null;
      try {
        who = await identify(request.headers.get("authorization") ?? "");
      } catch (error) {
        log.error(`bot check failed error="${reason(error)}"`);
        return fault(503, "Bot keys cannot be checked now");
      }
      return who
        ? runAs(who, () => endpoint(request))
        : fault(401, "Bot key required", { "WWW-Authenticate": 'Bearer realm="defuss-backplane"' });
    });
  }
  /** The routes of every app at /apps/<app>/ for the app's own server: sign-in at /apps/<app>/auth and signaling
   * rooms at /apps/<app>/webrtc/<tenant>. The proxy sends its key in X-Backplane-Key because Authorization carries the
   * end user's credential. The key must be the root key, an admin bot's or the bot key of the app in the path, so one
   * app's key cannot drive another app's logins or rooms, or choose its rate keys. */
  const hosted: ServePlugin = {
    name: "hosted",
    routes: [{ path: "/apps", prefix: true }],
    async fetch(request) {
      if (!accepted.has(request.headers.get("host") ?? "")) return fault(403, "Forbidden origin or host");
      const path = new URL(request.url).pathname;
      const [, , rawApp = "", service, rawTenant = ""] = path.split("/");
      const rtc = service === "webrtc";
      if (rtc && !signaling) return fault(404, "WebRTC signaling is off: BACKPLANE_WEBRTC=0");
      if (!rtc && !auth!.enabled()) return fault(404, "Auth is off: set BACKPLANE_AUTH_MASTER_KEY");
      const key = request.headers.get(PROXY_KEY_HEADER) ?? "";
      let app: string, tenant: string, who: Caller | null;
      try {
        app = decodeURIComponent(rawApp);
        // Only signaling has a tenant segment; an auth path's rest is defuss-auth's to read.
        tenant = rtc ? decodeURIComponent(rawTenant) : "";
      } catch {
        return fault(400, "Malformed percent-encoding in the path");
      }
      try {
        // The header carries the bare key: the root key, or a bot's.
        who = key ? ((await identify("Bearer " + key)) ?? (await identify("ApiKey " + key))) : null;
      } catch (error) {
        log.error(`bot check failed error="${reason(error)}"`);
        return fault(503, "Bot keys cannot be checked now");
      }
      if (!who || !mayUseApp(app, who)) return fault(403, "A proxy key for this app is required");
      if (!rtc) return auth!.fetch(request);
      try {
        appComponent(app);
        component(tenant);
      } catch (error) {
        return fault(400, (error as Error).message);
      }
      return signaling!(request, { app, tenant }, path.slice(`/apps/${rawApp}/webrtc/${rawTenant}`.length));
    },
  };
  /** The admin UI's sign-in and RPC. A page may send writes only from an origin in BACKPLANE_ADMIN_ORIGINS; a browser
   * sends no Origin with a same-origin GET, so one is needed only when present. /admin/rpc and /admin/vfs/object take a
   * signed-in person's access token and refuse the root key and bot keys, so no page ever holds a key. */
  const adminRoutes: ServePlugin = {
    name: "admin",
    routes: [
      { path: ADMIN_AUTH, prefix: true },
      { path: "/admin/rpc" },
      { path: "/admin/rpc/schema" },
      { path: "/admin/config.json" },
      { path: "/admin/vfs/object" },
      { path: "/admin/db/transfer" },
      { path: "/admin/apps/image" },
    ],
    async fetch(request) {
      if (!accepted.has(request.headers.get("host") ?? "")) return fault(403, "Forbidden origin or host");
      const origin = request.headers.get("origin");
      const reading = request.method === "GET" || request.method === "HEAD";
      if (origin === null ? !reading : !adminSites.has(origin)) return fault(403, "Forbidden origin: see BACKPLANE_ADMIN_ORIGINS");
      const path = new URL(request.url).pathname;
      if (path === "/admin/config.json") return Response.json({ auth: bots!.enabled() });
      if (!bots!.enabled()) return fault(404, "Auth is off: set BACKPLANE_AUTH_MASTER_KEY");
      if (path.startsWith(ADMIN_AUTH + "/")) return admins.signIn(request);
      let who: Caller | null;
      try {
        who = await admins.authenticate(request.headers.get("authorization") ?? "");
      } catch (error) {
        log.error(`admin check failed error="${reason(error)}"`);
        return fault(503, "Sessions cannot be checked now");
      }
      if (!who) return fault(401, "Sign in to the admin UI", { "WWW-Authenticate": 'Bearer realm="defuss-backplane-admin"' });
      // The console streams objects through the same transfer endpoint a bot uses, as the signed-in person.
      if (path === "/admin/vfs/object") return runAs(who, () => transfers.object(request));
      if (path === "/admin/db/transfer") {
        const q = new URL(request.url).searchParams;
        log.info(`admin transfer user=${who.kind === "user" ? who.id : who.kind} method=${request.method} app=${JSON.stringify(q.get("app"))} target=${q.has("database") ? "database" : "collection"}`);
        return runAs(who, () => dbTransfer(request));
      }
      if (path === "/admin/apps/image") {
        const q = new URL(request.url).searchParams;
        log.info(`admin image user=${who.kind === "user" ? who.id : who.kind} method=${request.method} app=${JSON.stringify(q.get("app"))}`);
        return runAs(who, () => appImage(request));
      }
      return runAs(who, () => call(request, false));
    },
  };
  /** RPC and MCP calls carry at most 1 MiB, buffered here so both protocols reject larger bodies alike. */
  async function call(request: Request, isMcp: boolean) {
    if (!isMcp && request.method !== "POST")
      return fault(405, "POST required", { Allow: "POST" });
    const body = await bounded(request);
    if (body instanceof Response) return body;
    const headers = new Headers(request.headers);
    if (!isMcp) headers.set("Content-Type", "application/json");
    const forwarded = new Request(request.url, {
      method: request.method,
      headers,
      signal: request.signal,
      body,
    });
    return withFaults(isMcp, () => (isMcp ? mcp.fetch(forwarded) : rpc.fetch(forwarded)));
  }
  const ui = existsSync(join(PUBLIC, "admin", "index.html"));
  const server = createServer({
    host: "127.0.0.1",
    port: config.port,
    ...(ui && { publicDir: PUBLIC, responseHeaders: HEADERS }),
    plugins: [
      guarded("rpc", [{ path: "/rpc" }, { path: "/rpc/schema" }], (r) => call(r, false)),
      guarded("mcp", [{ path: "/mcp" }], (r) => call(r, true)),
      guarded("vfs-object", [{ path: "/vfs/object" }], transfers.object),
      guarded("files", [{ path: "/files", prefix: true }], transfers.files),
      // The console's address is /admin/, where its assets, config and RPC live; the root only points a browser there.
      // Why a redirect and not the page at both URLs: the page's relative paths and hash routes assume /admin/.
      local("root", [{ path: "/", methods: ["GET", "HEAD"] }], () => new Response(null, { status: 302, headers: { location: "/admin/" } })),
      // A supervisor polls the probes without the key. They report only pass or fail per check; /metrics names apps.
      local("probes", ["/health", "/healthz", "/livez", "/readyz"].map((path) => ({ path })), telemetry.obs.fetch),
      // The metrics name every app, so an app's bot sees the lines of its apps and those that name no app.
      guarded("metrics", [{ path: "/metrics" }], async (request) => {
        const answer = await telemetry.obs.fetch(request);
        if (holds("admin") || !answer.ok) return answer;
        const lines = (await answer.text()).split("\n").filter((line) => {
          const app = /[{,]app="((?:[^"\\]|\\.)*)"/.exec(line)?.[1];
          return app === undefined || mayUseApp(JSON.parse('"' + app + '"'));
        });
        const headers = new Headers(answer.headers);
        headers.delete("content-length");
        return new Response(lines.join("\n"), { status: answer.status, headers });
      }),
      hosted,
      adminRoutes,
    ],
    // The app proxies on loopback set X-Forwarded-For, which the auth routes' per-client login limits read.
    trustedProxies: ["127.0.0.1"],
    // Uploads have no size or time limit, so long transfers can finish. RPC and MCP bodies stop at 1 MiB above.
    maxBodyBytes: Number.MAX_SAFE_INTEGER,
    bodyTimeoutMs: 0,
    headersTimeoutMs: 15_000,
    // Requests get 3 seconds to finish, below the 5 seconds `make stop` allows before SIGKILL. VERIFIED by probe: a
    // client that stops reading a download keeps its connection open, so without this cut-off it blocks shutdown.
    shutdownTimeoutMs: 3000,
    onRequest: telemetry.request,
    // Diagnostics carry a code and a plugin name only, never request data.
    onDiagnostic: (event) =>
      log.warn("serve " + event.code + (event.plugin ? " plugin=" + event.plugin : "")),
  });
  const release = () =>
    Promise.all([
      rpc.close(),
      mcp.close(),
      tenants.close().then(() => recovered).then(() => services.close()),
      backfilled.then(() => catalog.close()),
      scheduler?.close(),
      auth.close(),
      bots.close(),
      rooms?.close(),
      telemetry.obs.shutdown(),
    ]).finally(() => log.close());
  try {
    await server.start();
  } catch (error) {
    await release();
    throw error;
  }
  if (server.url?.hostname !== "127.0.0.1") {
    await server.stop();
    await release();
    throw new Error("Unexpected listener address");
  }
  telemetry.watch(() => server.stats, services.handles);
  // Callbacks start once the daemon listens, so no failed startup has calls in flight.
  const callbacks = startCallbacks(scheduler, {
    tokens,
    origins,
    warn: log.warn,
    record: telemetry.callback,
  });
  const maintenance = setInterval(() => {
    for (const [name, run] of [["auth", () => auth.maintain()], ["bots", () => bots.maintain()]] as const)
      run().then(
        (outcome) => {
          for (const [app, result] of Object.entries(outcome ?? {}))
            if ((result as { error?: string } | null)?.error) log.warn(`auth maintenance failed app=${app} error=${(result as { error: string }).error}`);
        },
        (error) => log.warn(`${name} maintenance failed error="${reason(error)}"`),
      );
  }, MAINTAIN_MS);
  maintenance.unref();
  return {
    url: "http://127.0.0.1:" + server.port,
    log,
    async close() {
      // Readiness fails before the listener closes. Closing a connection aborts an unfinished upload, which keeps the
      // previous object. The final OTLP export runs after the requests drain and before the stores close. The log
      // closes last, so a fault while closing still gets its line. Callbacks in flight get 2.5 s while requests drain.
      log.info("stopping");
      clearInterval(maintenance);
      rooms?.close();
      telemetry.obs.drain();
      await Promise.all([server.stop(), callbacks.close()]);
      try {
        await telemetry.obs.shutdown();
      } finally {
        try {
          await mcp.close();
          await rpc.close();
          // close first stops the fan-outs, so the start-up recovery ends with them instead of running on.
          await tenants.close();
          await recovered;
          await Promise.all([services.close(), backfilled.then(() => catalog.close()), scheduler.close(), auth.close(), bots.close()]);
        } finally {
          await log.close();
        }
      }
    },
  };
}
