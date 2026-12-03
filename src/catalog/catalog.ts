/** VERIFIED: tests/catalog.test.ts. The names the daemon holds data under, so the admin UI and agents can list apps,
 * tenants and buckets. Why a catalog: every directory is a slug plus a hash of its name (core/scope.ts), which cannot
 * be turned back into the name, and a db bucket is a collection inside the tenant's one database, with no directory of
 * its own. Every scoped write, and every read that finds data, records its names, once per name and process. At start,
 * a backfill records each directory whose slug alone is its name: `component(slug)` gives the directory back, so the
 * name is exact. A directory of another name stays unnamed until its data is written or read again.
 *
 * Keys are a kind and the JSON of the name path (`a["shop"]`, `t["shop","acme"]`, `b["shop","acme","db","orders"]`),
 * in one defuss-dbsonl store, so every list is one ordered range scan: a page per scan, a typed prefix narrows the
 * range, and `after` continues it. */
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { openDbsonl, type Dbsonl } from "defuss-dbsonl";
import { createFileBackend } from "defuss-dbsonl/server";
import { component } from "../core/scope.js";
import { directory } from "../core/storage.js";

export const SERVICES = ["db", "vfs", "cache", "logs", "scheduler"] as const;
export type Service = (typeof SERVICES)[number];
/** One page of names in key order; `next` is the `after` of the following page, null after the last one. */
export type NamePage = { names: string[]; next: string | null };
export type NameRequest = { prefix?: string; after?: string; limit?: number };
type Kind = "a" | "t" | "b";

const key = (kind: Kind, path: readonly string[]) => kind + JSON.stringify(path);
const nameOf = (stored: string) => (JSON.parse(stored.slice(1)) as string[]).at(-1)!;
/** The keys of `kind` under `parents` whose last name starts with `prefix`. JSON escapes each character on its own, so
 * a name that starts with `prefix` has a key that starts with this head. */
function range(kind: Kind, parents: readonly string[], prefix: string) {
  const head = kind + JSON.stringify([...parents, prefix]).slice(0, -2);
  return { gte: head, lt: head + "￿" };
}
function checked(request: NameRequest | undefined) {
  const { prefix = "", after, limit = 100 } = (request ?? {}) as NameRequest;
  if (typeof prefix !== "string" || prefix.length > 48) throw new TypeError("prefix must be a string of at most 48 characters");
  if (after !== undefined && typeof after !== "string") throw new TypeError("after must be a string");
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) throw new TypeError("limit must be an integer from 1 to 500");
  return { prefix, after, limit };
}
/** The name a directory stands for when its slug is the whole name, else undefined. */
export function exactName(entry: string) {
  const slug = entry.slice(0, -9);
  return /-[0-9a-f]{8}$/.test(entry) && slug && !slug.startsWith("_") && component(slug) === entry ? slug : undefined;
}
async function entries(path: string) {
  try {
    return (await readdir(path, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

export function createCatalog(root: string) {
  let opened: Promise<Dbsonl<{ at: number }>> | undefined;
  const store = () =>
    (opened ??= (async () =>
      openDbsonl<{ at: number }>(await createFileBackend(await directory(join(root, "_backplane", "catalog"))), "names", {
        create: true,
      }))());
  const known = new Set<string>();
  /** Stores the keys not stored yet; returns those it stored. */
  async function remember(keys: string[]) {
    const fresh = keys.filter((k) => !known.has(k));
    if (!fresh.length) return [];
    const names = await store();
    const stored: string[] = [];
    // A read first, so a name seen before costs no commit after a restart.
    for (const k of fresh)
      if (!(await names.get(k)).found) {
        await names.put(k, { at: Date.now() });
        stored.push(k);
      }
    for (const k of fresh) known.add(k);
    return stored;
  }
  async function has(k: string) {
    if (known.has(k)) return true;
    const found = (await (await store()).get(k)).found;
    if (found) known.add(k);
    return found;
  }
  /** Listeners for names a note stored for the first time: the tenant structure mirror (structure/structure.ts) seeds
   * nothing here, it only hears of new buckets. An image import's restore and the backfill do not call them. */
  const listeners: ((path: string[]) => void)[] = [];
  /** The keys a scope names. Reserved names (the daemon's own `_backplane`) are not apps a person picks, so none. */
  function scopeKeys(service: Service | "auth", scope: { app?: unknown; tenant?: unknown; bucket?: unknown }) {
    const { app, tenant, bucket } = scope ?? {};
    if (typeof app !== "string" || app.startsWith("_")) return [];
    const keys = [key("a", [app])];
    if (typeof tenant === "string") {
      keys.push(key("t", [app, tenant]));
      if (typeof bucket === "string" && service !== "auth") keys.push(key("b", [app, tenant, service, bucket]));
    }
    return keys;
  }
  async function page(kind: Kind, parents: readonly string[], request?: NameRequest): Promise<NamePage> {
    const { prefix, after, limit } = checked(request);
    const span = range(kind, parents, prefix);
    const from = after === undefined ? span.gte : key(kind, [...parents, after]) + "\u0000";
    const session = await (await store()).beginRead();
    try {
      const names: string[] = [];
      for await (const row of session.scan({ gte: from > span.gte ? from : span.gte, lt: span.lt, limit: limit + 1 }))
        names.push(nameOf(row.key));
      const more = names.length > limit;
      if (more) names.pop();
      return { names, next: more ? names.at(-1)! : null };
    } finally {
      await session.close();
    }
  }
  return {
    /** Records the names of a scope that holds data: its app, its tenant and, with a bucket, the service's bucket. */
    /** Records the names of a scope that holds data: its app, its tenant and, for a bucket service, its bucket. Auth
     * records a tenant's people, which have no bucket. */
    note(service: Service | "auth", scope: { app?: unknown; tenant?: unknown; bucket?: unknown }) {
      return remember(scopeKeys(service, scope)).then((stored) => {
        for (const k of stored) for (const listen of listeners) listen(JSON.parse(k.slice(1)) as string[]);
      });
    },
    /** Calls `listen` with the name path (`[app, tenant, service, bucket]`, `[app, tenant]` or `[app]`) of every name a
     * note stores for the first time. */
    onNew: (listen: (path: string[]) => void) => void listeners.push(listen),
    hasTenant: (app: string, tenant: string) => has(key("t", [app, tenant])),
    hasBucket: (app: string, tenant: string, service: Service, bucket: string) => has(key("b", [app, tenant, service, bucket])),
    /** Every stored key of `app`: its own, its tenants' and its buckets'. An app image carries them, because the
     * names cannot be read back from the directories. */
    async keysOf(app: string) {
      const keys: string[] = [];
      const session = await (await store()).beginRead();
      try {
        if ((await session.get(key("a", [app]))).found) keys.push(key("a", [app]));
        for (const kind of ["t", "b"] as const)
          for await (const row of session.scan(range(kind, [app], ""))) keys.push(row.key);
      } finally {
        await session.close();
      }
      return keys;
    },
    /** The key of one bucket, for `forget` after a collection drop. */
    bucketKey: (app: string, tenant: string, service: Service, bucket: string) => key("b", [app, tenant, service, bucket]),
    /** Removes names, so a dropped bucket or a deleted app is listed no more; a later write records them again. */
    async forget(keys: string[]) {
      if (!keys.length) return;
      await (await store()).batch(keys.map((k) => ({ operation: "delete" as const, key: k })));
      for (const k of keys) known.delete(k);
    },
    /** Records keys that `keysOf` gave, when an app image is imported. */
    restore: (keys: string[]) => remember(keys.filter((k) => /^[atb]\[/.test(k))).then(() => {}),
    apps: (request?: NameRequest) => page("a", [], request),
    tenants: (app: string, request?: NameRequest) => page("t", [app], request),
    buckets: (app: string, tenant: string, service: Service, request?: NameRequest) => page("b", [app, tenant, service], request),
    /** Records the directories under the data root whose names it can tell exactly; returns how many it named and how
     * many it could not. db buckets are not on disk as directories, so their names come from writes and reads. */
    async backfill() {
      let named = 0,
        unnamed = 0;
      const count = (name: string | undefined) => (name === undefined ? (unnamed++, false) : (named++, true));
      for (const appDir of await entries(root)) {
        if (!/-[0-9a-f]{8}$/.test(appDir)) continue;
        const app = exactName(appDir);
        if (!count(app)) continue;
        await remember(scopeKeys("logs", { app }));
        for (const tenantDir of await entries(join(root, appDir))) {
          if (!/-[0-9a-f]{8}$/.test(tenantDir)) continue;
          const tenant = exactName(tenantDir);
          if (!count(tenant)) continue;
          await remember(scopeKeys("logs", { app, tenant }));
          for (const service of ["vfs", "cache"] as const)
            for (const bucketDir of await entries(join(root, appDir, tenantDir, service))) {
              const bucket = exactName(bucketDir);
              if (count(bucket)) await remember(scopeKeys(service, { app, tenant, bucket }));
            }
        }
      }
      return { named, unnamed };
    },
    async close() {
      if (opened) await (await opened).close();
    },
  };
}
export type Catalog = ReturnType<typeof createCatalog>;

const text = (value: unknown, name: string) => {
  if (typeof value !== "string" || !value) throw new TypeError(name + " must be a non-empty string");
  return value;
};
/** The `catalog` RPC namespace. `apps` answers only the apps the caller may use, so a page can hold fewer than `limit`;
 * `tenants` and `buckets` run in an app's scope, which the RPC guard checks like any other. */
export function catalogApi(catalog: Catalog, mayUseApp: (app: string) => boolean) {
  return {
    async apps(request?: NameRequest): Promise<NamePage> {
      const page = await catalog.apps(request);
      return { names: page.names.filter((app) => mayUseApp(app)), next: page.next };
    },
    tenants(scope: { app: string }, request?: NameRequest): Promise<NamePage> {
      return catalog.tenants(text(scope?.app, "app"), request);
    },
    buckets(scope: { app: string; tenant: string }, request: NameRequest & { service: Service }): Promise<NamePage> {
      const { service, ...page } = (request ?? {}) as NameRequest & { service: Service };
      if (!SERVICES.includes(service)) throw new TypeError("service must be one of " + SERVICES.join(", "));
      return catalog.buckets(text(scope?.app, "app"), text(scope?.tenant, "tenant"), service, page);
    },
  };
}
export type CatalogApi = ReturnType<typeof catalogApi>;
