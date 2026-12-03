/** VERIFIED: The daemon and the tests compose the four services here, so the RPC server sees one `cache`, `db`, `vfs`
 * and `logs` module whose thrown faults keep their codes. */
import { createCache } from "../cache/cache.js";
import { createDb } from "../db/db.js";
import { createLogs } from "../logs/logs.js";
import { createVfsService } from "../vfs/vfs.js";
import { observeMethods, type Recorder } from "../core/faults.js";
import type { LogStore } from "defuss-logs";
import type { Catalog, Service } from "../catalog/catalog.js";

type Methods = Record<string, (...args: never[]) => Promise<unknown>>;
/** A `holds` entry for a write: it always holds data afterwards. */
export const always = () => true;
/** Records a call's scope in the catalog once the call succeeded and, for a read, found data. Why after the call: a
 * refused or failed call must not name a scope that holds nothing. A catalog fault is logged, not thrown, because the
 * caller's write already happened. */
export function noted<A extends Methods>(
  api: A,
  service: Service | "auth",
  holds: Partial<Record<keyof A, (result: never) => boolean>>,
  catalog?: Catalog,
  warn: (line: string) => void = () => {},
  /** Methods whose scope is noted before the call, and whose call fails when the note does. The scheduler's: its
   * store lists no scopes, so app delete and images find an app's schedules only through the catalog (apps/apps.ts). */
  first: (keyof A)[] = [],
  /** Runs before a write (a method whose `holds` is `always`) with its scope: the tenant structure mirror gives a
   * tenant the catalog does not know yet its default structure first (structure/structure.ts). */
  seed?: (scope: object) => Promise<void>,
): A {
  if (!catalog) return api;
  const out: Record<string, unknown> = { ...api };
  for (const [name, found] of Object.entries(holds) as [string, (result: unknown) => boolean][])
    out[name] = async (...args: never[]) => {
      if (seed && found === always) await seed((args as unknown[])[0] as object);
      if (first.includes(name)) {
        await catalog.note(service, (args as unknown[])[0] as object);
        return api[name]!(...args);
      }
      const result = await api[name]!(...args);
      if (found(result))
        await catalog.note(service, (args as unknown[])[0] as object).catch((error: Error) => warn(`catalog note failed error="${error.message}"`));
      return result;
    };
  return out as A;
}

/** `meter` returns the recorder for one module's calls, and `ownLog` is the daemon's open `_backplane` log, which
 * `logs.read` serves. The daemon passes both, the storage tests neither. */
export function createServices(
  root: string,
  meter?: (module: string) => Recorder,
  ownLog?: LogStore,
  catalog?: Catalog,
  warn?: (line: string) => void,
  seed?: (scope: object) => Promise<void>,
) {
  const cache = createCache(root),
    db = createDb(root),
    vfs = createVfsService(root),
    logs = createLogs(root, ownLog);
  return {
    api: {
      cache: observeMethods(
        noted(cache.api, "cache", { set: always, get: (r: { hit: boolean }) => r.hit, list: (r: { entries: unknown[] }) => r.entries.length > 0 }, catalog, warn, [], seed),
        meter?.("cache"),
      ),
      db: observeMethods(
        noted(
          db.api,
          "db",
          {
            insert: always,
            update: always,
            replace: always,
            query: (r: { rows: unknown[] }) => r.rows.length > 0,
            find: (r: { rows: unknown[] }) => r.rows.length > 0,
            count: (r: { count: number }) => r.count > 0,
            schema: (r: { total: number }) => r.total > 0,
          },
          catalog,
          warn,
          [],
          seed,
        ),
        meter?.("db"),
      ),
      vfs: observeMethods(
        noted(vfs.api, "vfs", { put: always, list: (r: { objects: unknown[]; prefixes?: unknown[] }) => r.objects.length + (r.prefixes?.length ?? 0) > 0 }, catalog, warn, [], seed),
        meter?.("vfs"),
      ),
      logs: observeMethods(
        noted(logs.api, "logs", { write: always, read: (r: { records: unknown[] }) => r.records.length > 0 }, catalog, warn, [], seed),
        meter?.("logs"),
      ),
    },
    /** Writes into a log without seeding a tenant, for the tenant structure mirror's ALERT and WARN lines. */
    log: logs.api.write,
    /** The tenant databases, for the admin console's explorer (db/explorer.ts), which shares their pool. */
    databases: db,
    /** The streaming endpoint calls these directly; they are not RPC methods. */
    transfers: {
      upload: (async (...args: Parameters<typeof vfs.upload>) => {
        await seed?.(args[0]);
        const result = await vfs.upload(...args);
        await catalog?.note("vfs", args[0]).catch((error: Error) => warn?.(`catalog note failed error="${error.message}"`));
        return result;
      }) as typeof vfs.upload,
      download: vfs.download,
      readRange: vfs.readRange,
    },
    /** Runs `work` while no store under the directory `prefix` is open in any module (core/pool.ts `exclusive`). */
    exclusive: <R>(prefix: string, work: () => Promise<R>) =>
      cache.exclusive(prefix, () => db.exclusive(prefix, () => vfs.exclusive(prefix, () => logs.exclusive(prefix, work)))),
    /** Open and busy store handles per module, out of 32 each. */
    handles: () => ({
      cache: cache.handles(),
      db: db.handles(),
      vfs: vfs.handles(),
      logs: logs.handles(),
    }),
    close: () =>
      Promise.all([cache.close(), db.close(), vfs.close(), logs.close()]).then(() => {}),
  };
}
