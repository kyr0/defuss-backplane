/** VERIFIED: tests/auth.test.ts and the packed consumer's scripts/consumer-auth.ts. User and API key authentication for apps: one defuss-auth authority per app, in `<data root>/auth/<app>`. An app
 * registers with `auth.configure` and forwards its browser's `/auth/*` routes to `/apps/<app>/auth/*` here; on every
 * API call it asks `auth.authenticate` who sent it. Why ask per call instead of checking JWTs against the JWKS: a
 * revocation or grant change then acts on the next call, and API keys are opaque, so no local check could verify them.
 * Why registration over RPC instead of operator configuration: an app joins the backplane by using its name, without a
 * daemon restart, and its auth should join the same way. Registrations persist in `apps.json`, so a proxied login
 * works right after a daemon restart; the dot keeps that name from ever being an app's. */
import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ApiKey } from "defuss-auth";
import { createAuthHost, tenantAdmin, type HostPrincipal } from "defuss-auth/host";
import { BackplaneError } from "../core/errors.js";

/** The header an app's proxy sends its bot key in. */
export const PROXY_KEY_HEADER = "x-backplane-key";
/** The only credential the host accepts: the auth route sets it after checking the proxy's key, with a secret that
 * lives as long as the daemon. */
const HOST_HEADER = "x-backplane-host";

/** The app's exact public origins: `origin` alone, or `origins` for an app served under several names, whose first
 * entry is the primary unless `origin` names another of them. Only these origins may send sign-in writes. Sign-in
 * hands the refresh token to the page, which keeps it (defuss-auth 0.3.0 has no cookie mode). `forwardedHops: 1`
 * trusts one proxy in front of the app, such as the deployment's nginx, for the client address that rate limits use. */
export type Registration = ({ origin: string; origins?: string[] } | { origin?: string; origins: string[] }) & { forwardedHops?: 0 | 1 };
/** A registration as `apps.json` keeps it and `status` reports it: `origins` only with aliases, sorted after the primary,
 * and `forwardedHops` only when 1, so the same registration always reads the same. */
type Stored = { origin: string; origins?: string[]; forwardedHops?: 1 };
export type Member = { subjectId: string; email: string; claims: string[]; created: boolean };
/** A tenant member as `members` lists it: no password, session or key. */
export type MemberInfo = { subjectId: string; email: string; status: string; claims: string[]; createdAt: number; updatedAt: number };
/** Whether auth is on and how the app registered; `origin` and the rest only once it is configured. */
export type AuthStatus = {
  app: string;
  enabled: boolean;
  configured: boolean;
  origin?: string;
  origins?: string[];
  forwardedHops?: 1;
  issuer?: string;
  audience?: string;
};
export type NewApiKey = { key: string; id: string; subjectId: string; name: string; claims: string[]; expiresAt: number };
type AppScope = { app: string };
type TenantScope = { app: string; tenant: string };

/** defuss-auth's rule for host app names: lowercase, so a case-insensitive volume cannot merge two apps. */
function appName(scope: AppScope) {
  const app = (scope as Partial<AppScope> | null)?.app;
  if (typeof app !== "string" || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(app))
    throw new TypeError("Auth needs an app name of lowercase letters, digits, - and _, starting with a letter or digit");
  return app;
}
/** defuss-auth tenant IDs are `[A-Za-z0-9_-]`; the backplane's tenant names allow at most 48 bytes. Why no mapping of
 * other names: a hashed ID would hide the tenant in tokens and logs. */
function tenantId(scope: TenantScope) {
  const tenant = (scope as Partial<TenantScope> | null)?.tenant;
  if (typeof tenant !== "string" || !/^[A-Za-z0-9_-]{1,48}$/.test(tenant))
    throw new TypeError("Auth needs a tenant name of 1 to 48 letters, digits, - and _");
  return tenant;
}
function registration(input: unknown): Stored {
  const record = (input ?? {}) as Partial<{ origin: string; origins: string[]; forwardedHops: number }>;
  // A caller written for cookie mode fails here, instead of believing the refresh token sits in a cookie.
  if ("mode" in record) throw new TypeError("mode was removed: sign-in always hands the refresh token to the page");
  const { origin, origins, forwardedHops = 0 } = record;
  if (origins !== undefined && (!Array.isArray(origins) || !origins.length || origins.length > 100))
    throw new TypeError("origins must list 1 to 100 exact HTTP(S) origins");
  const values: unknown[] = origins ?? [origin];
  const primary = origin ?? values[0];
  for (const value of values) {
    const url = typeof value === "string" && URL.canParse(value) ? new URL(value) : undefined;
    // A wildcard would let any subdomain's pages send sign-in writes, so each origin is one exact name.
    if (!url || !["http:", "https:"].includes(url.protocol) || url.origin !== value || url.hostname.includes("*"))
      throw new TypeError("origin must be the app's public origin, such as https://tracker.example");
  }
  if (typeof primary !== "string" || !values.includes(primary)) throw new TypeError("origin must be one of origins");
  if (forwardedHops !== 0 && forwardedHops !== 1) throw new TypeError("forwardedHops must be 0 or 1");
  const aliases = [...new Set(values as string[])].filter((value) => value !== primary).sort();
  return { origin: primary, ...(aliases.length ? { origins: [primary, ...aliases] } : {}), ...(forwardedHops === 1 ? { forwardedHops } : {}) };
}
/** Reads a registration saved by an earlier version: one from before 0.3.0 carries a `mode`, which no longer counts. */
const saved = (record: object) => {
  const { mode: _mode, ...rest } = record as { mode?: unknown };
  return registration(rest);
};
const strings = (value: unknown, name: string) => {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > 256 || !value.every((v) => typeof v === "string"))
    throw new TypeError(name + " must be a list of strings");
  return value as string[];
};

/** The answer of every auth and bot call while no master key is set. */
export const authOff = () =>
  new BackplaneError("UNAVAILABLE", "Auth is off: set BACKPLANE_AUTH_MASTER_KEY (make env writes one)");

/** Opens the host under `root`, the data root's real path, and every app registered before. Without a master key the
 * methods stay, so the schema is the same, and each answers UNAVAILABLE. `warn` gets a line for an app that no longer
 * opens, which then answers NOT_FOUND until it is configured again. */
export async function openAuth(root: string, masterKey: Uint8Array | undefined, warn: (line: string) => void) {
  const directory = join(root, "auth");
  const secret = randomBytes(32).toString("base64url");
  let open: Awaited<ReturnType<typeof createAuthHost>> | undefined;
  const apps: Record<string, Stored> = Object.create(null);
  /** Apps whose authority an app delete, export or import holds closed (`detach`); `configure` refuses them. */
  const detached = new Set<string>();
  const registry = join(directory, "apps.json");
  if (masterKey) {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    open = await createAuthHost({ directory, masterKey, credential: { header: HOST_HEADER, secret } });
    const stored: Record<string, object> = await readFile(registry, "utf8").then(
      (text) => JSON.parse(text),
      (error: NodeJS.ErrnoException) => (error.code === "ENOENT" ? {} : Promise.reject(error)),
    );
    // One entry that no longer reads, such as a hand-edited one, costs only its own app: it stays unconfigured until
    // `auth.configure` registers it again, which reopens the same authority.
    for (const [app, record] of Object.entries(stored))
      try {
        apps[app] = saved(record);
      } catch (error) {
        warn(`auth app did not open app=${app} error="${(error as Error).message}"`);
      }
  }
  const host = new Proxy({} as NonNullable<typeof open>, {
    get: (_target, name) => {
      if (!open) throw authOff();
      const value = Reflect.get(open, name);
      return typeof value === "function" ? value.bind(open) : value;
    },
  });
  // The issuer stays fixed: defuss-auth refuses to reopen an authority under another issuer, and an app's origin changes
  // with its port or domain. VERIFIED by tests/auth.test.ts. Only allowedOrigins follows the origin.
  const issuer = (app: string) => "urn:defuss-backplane:" + app;
  const options = (app: string, r: Stored) => ({
    issuer: issuer(app),
    audience: app,
    // defuss-auth drops forwardedHops and http before its configuration fingerprint, so changing either reopens the
    // same authority. VERIFIED in defuss-auth 0.3.0 dist/host.mjs `open`.
    forwardedHops: r.forwardedHops ?? 0,
    http: { allowedOrigins: r.origins ?? [r.origin], authorizeAdmin: tenantAdmin("admin") },
    // defuss-auth's own tenant `default` would take in every new account, so a person added to one tenant would also
    // be a member of the app's `default` tenant, which every other tenant mirrors (structure/structure.ts).
    defaultTenant: { autoJoin: false },
  });
  /** Opens an app's authority. One made before autoJoin was off (a development build between defuss-backplane 0.3.0 and
   * 0.4.0, on defuss-auth's defaults) has another configuration fingerprint, and defuss-auth opens it only when told the fingerprint it
   * migrates from. VERIFIED by tests/auth.test.ts. Why open it once as it was made instead of hard-coding the old
   * fingerprint: the fingerprint is defuss-auth's hash of its own options, which only defuss-auth computes. The
   * migration changes no account: memberships of tenant `default` made before stay. */
  async function openApp(app: string, r: Stored) {
    try {
      await host.open(app, options(app, r));
    } catch (error) {
      if (!/configuration mismatch/.test((error as Error).message)) throw error;
      const { defaultTenant: _off, ...made } = options(app, r);
      const old = await host.open(app, made);
      const migrateFrom = await old.configurationFingerprint();
      await host.close(app);
      await host.open(app, { ...options(app, r), migrateFrom });
    }
  }
  for (const [app, r] of Object.entries(apps))
    await openApp(app, r).catch((error: Error) =>
      warn(`auth app did not open app=${app} error="${error.message}"`),
    );
  // One configure at a time, so two starts of an app cannot open it twice.
  let queue: Promise<unknown> = Promise.resolve();
  const serial = <T>(work: () => Promise<T>) => {
    const next = queue.then(work, work);
    queue = next.catch(() => {});
    return next;
  };
  async function persist() {
    const temporary = registry + "." + randomBytes(6).toString("hex");
    await writeFile(temporary, JSON.stringify(apps, null, 2) + "\n", { mode: 0o600 });
    await rename(temporary, registry);
  }
  function authority(scope: AppScope) {
    const app = appName(scope);
    const found = host.get(app);
    if (!found) throw new BackplaneError("NOT_FOUND", "Auth is not configured for app " + app + ": call auth.configure");
    return found;
  }
  /** Fails unless the subject has access to the scope's tenant, so a call in one tenant cannot reach another's users. */
  async function member(scope: TenantScope, subjectId: unknown) {
    const auth = authority(scope);
    if (typeof subjectId !== "string" || (await auth.getClaims(subjectId, tenantId(scope))) === undefined)
      throw new BackplaneError("NOT_FOUND", "No member with this subject ID in this tenant");
    return auth;
  }
  return {
    enabled: () => open !== undefined,
    /** The apps registered with `auth.configure`. */
    registered: () => Object.keys(apps),
    /** Routes a request the auth route already checked: the proxy's key replaced by the host's credential. */
    fetch(request: Request) {
      const headers = new Headers(request.headers);
      headers.delete(PROXY_KEY_HEADER);
      headers.set(HOST_HEADER, secret);
      const body = request.method === "GET" || request.method === "HEAD" ? undefined : (request.body ?? undefined);
      return host.fetch(
        new Request(request.url, {
          method: request.method,
          headers,
          body,
          signal: request.signal,
          ...(body ? { duplex: "half" } : {}),
        } as RequestInit),
      );
    },
    api: {
      /** Registers the app, or replaces its origins. Only pages of those origins may send sign-in writes; the issuer
       * is `urn:defuss-backplane:<app>` and the audience the app's name, so accounts stay when the origins change.
       * There is no email, so accounts come from `addMember`. An authority that fails to open under the new
       * registration opens again under the old one. */
      configure: (scope: AppScope, input: Registration) =>
        serial(async () => {
          const app = appName(scope);
          const wanted = registration(input);
          // An app delete, export or import holds the auth directory (apps/apps.ts); opening it now would write there.
          if (detached.has(app)) throw new BackplaneError("UNAVAILABLE", "The app is being exported, imported or deleted; try again later");
          const known = apps[app];
          const wasOpen = Boolean(host.get(app));
          if (known && wasOpen && JSON.stringify(known) === JSON.stringify(wanted)) return { app, ...wanted, changed: false };
          await host.close(app);
          try {
            await openApp(app, wanted);
            apps[app] = wanted;
            await persist();
          } catch (error) {
            // Back to the registration from before the call, in memory as in the open authority, so status and the
            // next persist never name origins the authority does not use.
            if (known) apps[app] = known;
            else delete apps[app];
            await host.close(app);
            if (known && wasOpen) await openApp(app, known);
            throw error;
          }
          return { app, ...wanted, changed: true };
        }),
      /** What an agent needs to debug sign-in: whether auth is on and the app's registration. Unlike the other
       * methods it answers while auth is off, with `enabled: false`. */
      async status(scope: AppScope): Promise<AuthStatus> {
        const app = appName(scope);
        const r = apps[app];
        if (!open) return { app, enabled: false, configured: false };
        if (!r || !open.get(app)) return { app, enabled: true, configured: false };
        return { app, enabled: true, configured: true, ...r, issuer: issuer(app), audience: app };
      },
      /** The tenant's members, one page of the app's accounts at a time, skipping accounts of other tenants, so a page
       * can hold fewer than `limit`. `next` is the `after` of the following page, null after the last one. */
      async members(scope: TenantScope, page: { limit?: number; after?: string } = {}) {
        const auth = authority(scope);
        const tenant = tenantId(scope);
        const { limit = 100, after } = (page ?? {}) as { limit?: unknown; after?: unknown };
        if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > 500)
          throw new TypeError("limit must be an integer from 1 to 500");
        if (after !== undefined && typeof after !== "string") throw new TypeError("after must be a string");
        const users = await auth.listUsers({ limit, ...(after ? { after } : {}) });
        const items: MemberInfo[] = [];
        for (const u of users) {
          const claims = await auth.getClaims(u.id, tenant);
          if (claims !== undefined)
            items.push({ subjectId: u.id, email: u.email, status: u.status, claims, createdAt: u.createdAt, updatedAt: u.updatedAt });
        }
        return { items, next: users.length === limit ? users.at(-1)!.id : null };
      },
      /** Who sent a request: its `Authorization` field, checked against live state in the scope's tenant. */
      authenticate: (scope: TenantScope, authorization: string, options: { claims?: string[]; anyClaims?: string[] } = {}): Promise<HostPrincipal> =>
        host.authenticate(appName(scope), authorization, {
          tenantId: tenantId(scope),
          claims: strings(options?.claims, "claims"),
          anyClaims: strings(options?.anyClaims, "anyClaims"),
        }),
      /** Grants a person access to the tenant with `claims`, creating the account if the email is new; `password`
       * applies only to a new account. */
      async addMember(scope: TenantScope, input: { email: string; password?: string; claims?: string[] }): Promise<Member> {
        const auth = authority(scope);
        const tenant = tenantId(scope);
        const { email, password } = (input ?? {}) as { email?: unknown; password?: unknown };
        if (typeof email !== "string") throw new TypeError("email must be a string");
        if (password !== undefined && typeof password !== "string") throw new TypeError("password must be a string");
        if (!(await auth.tenantExists(tenant))) await auth.createTenant({ id: tenant });
        let user = await auth.getUserByEmail(email);
        const created = !user;
        user ??= await auth.createUser({ email, password });
        const claims = await auth.setClaims(user.id, tenant, strings(input.claims, "claims") ?? []);
        return { subjectId: user.id, email: user.email, claims, created };
      },
      async removeMember(scope: TenantScope, subjectId: string) {
        await (await member(scope, subjectId)).revokeTenantAccess(subjectId, tenantId(scope));
        return { removed: true };
      },
      async setPassword(scope: TenantScope, subjectId: string, password: string) {
        if (typeof password !== "string") throw new TypeError("password must be a string");
        await (await member(scope, subjectId)).setPassword(subjectId, password);
        return { changed: true };
      },
      /** Disables a member's account or enables it again; claims and password stay. VERIFIED (tests/auth.test.ts): a
       * disabled account cannot sign in, and its tokens fail on their next call, because defuss-auth checks the status
       * live. The status belongs to the account, so it holds in every tenant of the app. Removing the member instead
       * would drop the claims, and the person's records would point at a subject that no longer belongs. */
      async setStatus(scope: TenantScope, subjectId: string, status: "active" | "disabled") {
        if (status !== "active" && status !== "disabled") throw new TypeError('status must be "active" or "disabled"');
        const user = await (await member(scope, subjectId)).updateUser(subjectId, { status });
        return { subjectId, status: user.status };
      },
      /** Replaces a member's claims in the tenant; `addMember` sets them for a new member. VERIFIED (tests/audit.test.ts):
       * the member's tokens fail afterwards, even when claims were added, so they sign in again. Why a call of its own
       * instead of `addMember` again: that one also makes a member of a person who is none, where a change of claims
       * must name someone who already is. */
      async setClaims(scope: TenantScope, subjectId: string, claims: string[]) {
        const list = strings(claims, "claims");
        if (!list) throw new TypeError("claims must be an array of strings");
        const auth = await member(scope, subjectId);
        return { subjectId, claims: await auth.setClaims(subjectId, tenantId(scope), list) };
      },
      /** A service account in the tenant with one key, for an agent; the key is returned once. */
      async createApiKey(scope: TenantScope, input: { name: string; claims?: string[] }): Promise<NewApiKey> {
        const auth = authority(scope);
        const tenant = tenantId(scope);
        const name = (input as Partial<{ name: unknown }> | null)?.name;
        if (typeof name !== "string") throw new TypeError("name must be a string");
        const claims = strings(input.claims, "claims") ?? [];
        if (!(await auth.tenantExists(tenant))) await auth.createTenant({ id: tenant });
        const account = await auth.createServiceAccount({ tenantId: tenant, name, claims });
        const { apiKey, record } = await auth.createApiKey({ subjectId: account.id, name, claims });
        return { key: apiKey, id: record.id, subjectId: account.id, name, claims: record.claims, expiresAt: record.expiresAt };
      },
      /** The keys of the tenant's service accounts, the ones `createApiKey` made. A user's own keys from the
       * `/auth/api-keys` route stay that user's business. */
      async listApiKeys(scope: TenantScope): Promise<ApiKey[]> {
        const auth = authority(scope);
        const tenant = tenantId(scope);
        const accounts = await auth.listServiceAccounts(tenant, { limit: 1000 });
        const keys = await Promise.all(accounts.map((a) => auth.listApiKeys({ subjectId: a.id, tenantId: tenant })));
        return keys.flat();
      },
      async revokeApiKey(scope: TenantScope, id: string) {
        const auth = authority(scope);
        const key = typeof id === "string" ? await auth.getApiKey(id) : undefined;
        if (!key || key.tenantId !== tenantId(scope)) throw new BackplaneError("NOT_FOUND", "No API key with this ID in this tenant");
        await auth.revokeApiKey(id);
        return { revoked: true };
      },
    },
    /** Moves a tenant's people and agents to another tenant name, for a tenant rename: each person keeps their claims
     * under the new name and loses the old one. An agent's key names its tenant, so each agent gets a new service
     * account and key under the new name with the same name and claims, and the old key is revoked; the new keys
     * come back once. Sessions in the old tenant end with it. Does nothing for an app without auth. */
    async moveTenant(app: string, from: string, to: string): Promise<{ members: number; keys: NewApiKey[] }> {
      if (!open || !host.get(app)) return { members: 0, keys: [] };
      const auth = authority({ app });
      const [old, next] = [tenantId({ app, tenant: from }), tenantId({ app, tenant: to })];
      if (!(await auth.tenantExists(old))) return { members: 0, keys: [] };
      // defuss-auth keeps a tenant `default` of its own, which always exists and cannot be deleted.
      if (!(await auth.tenantExists(next))) await auth.createTenant({ id: next });
      // People first, because their move can be undone: a failure puts their claims back under the old name.
      const moved: [id: string, claims: string[]][] = [];
      const keys: NewApiKey[] = [];
      try {
        for (let after: string | undefined; ; ) {
          const users = await auth.listUsers({ limit: 500, ...(after ? { after } : {}) });
          for (const u of users) {
            const claims = await auth.getClaims(u.id, old);
            if (claims === undefined) continue;
            await auth.setClaims(u.id, next, claims);
            await auth.revokeTenantAccess(u.id, old);
            moved.push([u.id, claims]);
          }
          if (users.length < 500) break;
          after = users.at(-1)!.id;
        }
        // An agent whose key was re-issued before a failure keeps its new key; its old one is revoked.
        for (const account of await auth.listServiceAccounts(old, { limit: 1000 }))
          for (const record of await auth.listApiKeys({ subjectId: account.id, tenantId: old })) {
            if (record.revokedAt) continue;
            const again = await auth.createServiceAccount({ tenantId: next, name: record.name, claims: record.claims });
            const { apiKey, record: made } = await auth.createApiKey({ subjectId: again.id, name: record.name, claims: record.claims });
            keys.push({ key: apiKey, id: made.id, subjectId: again.id, name: record.name, claims: made.claims, expiresAt: made.expiresAt });
            await auth.revokeApiKey(record.id);
          }
      } catch (error) {
        for (const [id, claims] of moved) {
          await auth.setClaims(id, old, claims).catch(() => {});
          await auth.revokeTenantAccess(id, next).catch(() => {});
        }
        throw error;
      }
      const members = moved.length;
      if (old !== "default") await auth.deleteTenant(old);
      return { members, keys };
    },
    maintain: async () => (open ? open.maintain() : {}),
    /** The app's auth directory, which an app image copies while the app is detached. */
    directoryOf: (app: string) => join(directory, appName({ app })),
    /** Closes the app's authority until `attach` or `forget`, keeping its files and its registration in `apps.json`
     * (a crash meanwhile reopens it at the next start); returns the registration, or null when it had none. App
     * delete, export and import run this before they touch the files. */
    detach: (app: string) =>
      serial(async () => {
        detached.add(app);
        if (open) await open.close(app);
        return apps[app] ?? null;
      }),
    /** Opens the app again under `r`, over its files or those an image import wrote; an image's registration is read
     * like a saved one, aliases and forwarded hops included. */
    attach: (app: string, r: Registration) =>
      serial(async () => {
        if (!open) throw authOff();
        const wanted = saved(r);
        await open.close(app);
        await openApp(app, wanted);
        detached.delete(app);
        if (JSON.stringify(apps[app]) !== JSON.stringify(wanted)) {
          apps[app] = wanted;
          await persist();
        }
      }),
    /** Ends a detach without reopening, and drops the app's registration (app delete). */
    forget: (app: string) =>
      serial(async () => {
        detached.delete(app);
        if (!apps[app]) return;
        delete apps[app];
        await persist();
      }),
    close: async () => open?.closeAll(),
  };
}
export type AuthService = Awaited<ReturnType<typeof openAuth>>;
export type AuthApi = AuthService["api"];
