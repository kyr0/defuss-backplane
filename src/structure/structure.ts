/** VERIFIED: tests/structure.test.ts. Tenant structure mirroring: every tenant of an app gets the structure of the
 * app's `default` tenant, and keeps getting it as `default` changes. Structure is what an app is built on, never its
 * data: the db collections with their options and indexes, the vfs and cache buckets, and the CRON schedules with
 * their configuration (not whether one is paused, and no one-off job).
 *
 * Why a ledger of inherited elements instead of comparing two snapshots: a comparison cannot tell a collection dropped
 * in `default` from a tenant's own collection, and only the first may be dropped in the tenant. Why one level-triggered
 * `reconcile` instead of replaying a journal of operations: the same function serves a new tenant, a change in
 * `default`, a restart after a crash and a manual run, and applying it twice changes nothing.
 *
 * Per element of `default`'s snapshot (d), the tenant's (s) and the ledger's (l):
 * - d, no l, no s: add it, then record it inherited;
 * - d, no l, s equal to d: adopt it (record it inherited); s different: a collision;
 * - d and l differ (default changed it): s equal to l: update it, then record d; else a collision (both changed it);
 * - l, no d (default dropped it): drop the tenant's copy and forget it; an adopted element (the tenant had it before)
 *   or one the tenant dropped itself (a tombstone) is only forgotten, so a tenant's own data is never dropped.
 * A collision changes nothing and writes an ALERT with both definitions into the tenant's log. Each element's step runs
 * under the tenant's lock and undoes its own earlier writes when a later one fails, so it is applied whole or not. */
import { join } from "node:path";
import { DSON } from "defuss-dson";
import { openDbsonl, type Dbsonl } from "defuss-dbsonl";
import { createFileBackend } from "defuss-dbsonl/server";
import type { Scheduler, Schedule } from "defuss-scheduler";
import type { Catalog } from "../catalog/catalog.js";
import type { ExplorerApi } from "../db/explorer.js";
import type { LogEntry, LogScope } from "../logs/logs.js";
import { BackplaneError } from "../core/errors.js";
import { appComponent, component } from "../core/scope.js";
import { directory } from "../core/storage.js";
import { definitionOf } from "../scheduler/scheduler.js";

/** The tenant every other tenant of its app mirrors. */
export const DEFAULT_TENANT = "default";

type Kind = "db" | "vfs" | "cache" | "scheduler";
/** One element of a tenant's structure: its kind, its bucket, for a schedule its ID, and its definition. */
type Element = { kind: Kind; bucket: string; id?: string; definition: unknown; paused?: boolean };
type Snapshot = Map<string, Element>;
/** A ledger entry: the definition the element came from default with. `pending`: an add started but did not finish (a
 * crash), so the next run completes it. `adopted`: the tenant had it already, identical, so a drop in default keeps
 * it. `dropped`: the tenant dropped its inherited copy (a departure), so a drop in default deletes nothing of the
 * tenant's, and a change in default does not bring it back. */
type Entry = { definition: string; pending?: true; adopted?: true; dropped?: true };
type Ledger = Map<string, Entry>;
/** What a reconcile did to one tenant. */
export type ReconcileResult = { tenant: string; added: string[]; adopted: string[]; updated: string[]; removed: string[]; collisions: string[] };
/** A tenant's structure against `default`'s and the ledger. */
export type StructureStatus = {
  tenant: string;
  mirrors: boolean;
  inherited: string[];
  departures: { element: string; how: "own" | "changed" | "dropped" }[];
  collisions: string[];
};

const ACTIVE = new Set(["active", "paused"]);
/** Definitions compare by their DSON text with sorted keys, so a key order does not count as a change. */
function canon(value: unknown): string {
  const sorted = (v: unknown): unknown =>
    Array.isArray(v)
      ? v.map(sorted)
      : v && typeof v === "object" && Object.getPrototypeOf(v) === Object.prototype
        ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sorted((v as Record<string, unknown>)[k])]))
        : v;
  return DSON.stringify(sorted(value));
}
const label = (kind: Kind, bucket: string, id?: string) => (id === undefined ? `${kind}:${bucket}` : `${kind}:${bucket}/${id}`);
type IndexInfo = { name: string; fields: string[]; order?: unknown; unique?: boolean };
const indexOf = (i: IndexInfo) => ({ name: i.name, fields: i.fields, ...(i.order ? { order: i.order } : {}), ...(i.unique ? { unique: true } : {}) });
type DbDefinition = { history: boolean; timestamps: boolean; indexes: IndexInfo[] };

export type StructureDeps = {
  root: string;
  catalog: Catalog;
  explorer: ExplorerApi;
  scheduler: Scheduler;
  /** Writes into a tenant's log, below the noted services, so it seeds nothing. */
  log: (scope: LogScope, entries: LogEntry[]) => Promise<unknown>;
  warn: (line: string) => void;
};

export function createStructure(deps: StructureDeps) {
  const { catalog, explorer, scheduler } = deps;
  let opened: Promise<Dbsonl<Entry>> | undefined;
  let closing = false;
  const ledgerStore = () =>
    (opened ??= (async () =>
      openDbsonl<Entry>(await createFileBackend(await directory(join(deps.root, "_backplane", "structure"))), "inherited", { create: true }))());
  const ledgerKey = (app: string, tenant: string, element: string) => JSON.stringify([app, tenant, element]);
  const ledgerRange = (app: string, tenant: string) => {
    const head = JSON.stringify([app, tenant, ""]).slice(0, -2);
    return { gte: head, lt: head + "￿" };
  };

  /** Runs `work` after the tenant's earlier structure work, so two reconciles of one tenant never interleave. */
  const locks = new Map<string, Promise<unknown>>();
  function serial<R>(app: string, tenant: string, work: () => Promise<R>): Promise<R> {
    const id = JSON.stringify([app, tenant]);
    const next = (locks.get(id) ?? Promise.resolve()).then(work, work);
    const settled = next.catch(() => {});
    locks.set(id, settled);
    void settled.then(() => locks.get(id) === settled && locks.delete(id));
    return next;
  }

  async function names(app: string, tenant: string, service: Kind) {
    const out: string[] = [];
    let after: string | undefined;
    do {
      const page = await catalog.buckets(app, tenant, service, { limit: 500, ...(after ? { after } : {}) });
      out.push(...page.names);
      after = page.next ?? undefined;
    } while (after);
    return out;
  }
  async function schedules(scope: { app: string; tenant: string; bucket: string }) {
    const queue = scheduler.scope(scope);
    const out: Schedule[] = [];
    let cursor: string | null = null;
    do {
      const page = await queue.list({ limit: 500, ...(cursor ? { cursor } : {}) } as never);
      out.push(...page.items.filter((s) => ACTIVE.has(s.state)));
      cursor = page.cursor;
    } while (cursor);
    return out;
  }

  /** A tenant's structure, read from the services that own it. */
  async function snapshot(app: string, tenant: string): Promise<Snapshot> {
    const out: Snapshot = new Map();
    for (const c of await explorer.collections({ app, tenant })) {
      const indexes = ((await explorer.indexes({ app, tenant, bucket: c.name })) as IndexInfo[]).map(indexOf).sort((a, b) => a.name.localeCompare(b.name));
      out.set(label("db", c.name), { kind: "db", bucket: c.name, definition: { history: !!c.history, timestamps: !!c.timestamps, indexes } satisfies DbDefinition });
    }
    for (const kind of ["vfs", "cache"] as const) for (const bucket of await names(app, tenant, kind)) out.set(label(kind, bucket), { kind, bucket, definition: true });
    for (const bucket of await names(app, tenant, "scheduler"))
      for (const s of await schedules({ app, tenant, bucket })) {
        const { id: _id, ref: _ref, ...definition } = definitionOf(s) as unknown as Record<string, unknown>;
        out.set(label("scheduler", bucket, s.id), { kind: "scheduler", bucket, id: s.id, definition, paused: s.state === "paused" });
      }
    return out;
  }
  /** The tenant's inherited elements; with `collisions`, the collisions it alerted instead (keys starting with `!`). */
  async function ledger(app: string, tenant: string, collisions = false): Promise<Ledger> {
    const out: Ledger = new Map();
    const session = await (await ledgerStore()).beginRead();
    try {
      for await (const row of session.scan(ledgerRange(app, tenant))) {
        const element = (JSON.parse(row.key) as string[])[2]!;
        if (element.startsWith("!") === collisions) out.set(collisions ? element.slice(1) : element, row.value);
      }
    } finally {
      await session.close();
    }
    return out;
  }
  const inherit = async (app: string, tenant: string, element: string, definition: unknown, flags: Omit<Entry, "definition"> = {}) =>
    (await ledgerStore()).put(ledgerKey(app, tenant, element), { definition: canon(definition), ...flags });
  const disown = async (app: string, tenant: string, element: string) =>
    (await ledgerStore()).batch([{ operation: "delete", key: ledgerKey(app, tenant, element) }]);

  const change = (s: Schedule) => ({ revision: s.revision, requestId: crypto.randomUUID() });
  const at = (app: string, tenant: string, bucket: string) => ({ app, tenant, bucket });

  /** Creates `d` in the tenant: a collection with its options and indexes, a bucket's name, or a schedule. When a later
   * step fails, the earlier ones are undone: the indexes it made are dropped, and the collection too while it holds no
   * document (one a concurrent write made keeps its documents); a schedule copy whose pause failed is removed. */
  async function add(app: string, tenant: string, d: Element) {
    const scope = at(app, tenant, d.bucket);
    if (d.kind === "db") {
      const def = d.definition as DbDefinition;
      await explorer.createCollection(scope, { history: def.history, timestamps: def.timestamps });
      const made: string[] = [];
      try {
        for (const index of def.indexes) {
          await explorer.createIndex(scope, index as never);
          made.push(index.name);
        }
      } catch (error) {
        for (const name of made) await explorer.dropIndex(scope, name).catch(() => {});
        const left = (await explorer.collections({ app, tenant }).catch(() => [])).find((c) => c.name === d.bucket);
        if (left && left.count === 0) await explorer.dropCollection(scope).catch(() => {});
        throw error;
      }
    } else if (d.kind === "vfs" || d.kind === "cache") await catalog.note(d.kind, scope);
    else {
      await catalog.note("scheduler", scope);
      const queue = scheduler.scope(scope);
      const made = await queue.create({ ...(d.definition as object), id: d.id! } as never, { requestId: crypto.randomUUID() });
      // A new copy starts as default's is now; later pauses and resumes stay each tenant's own (live state).
      if (d.paused)
        try {
          await queue.pause(made.id, change(made));
        } catch (error) {
          await queue.remove(made.id, change(made)).catch(() => {});
          throw error;
        }
    }
  }
  /** Moves an element from definition `from` to default's `to`. Indexes are added first and dropped last, and a failure
   * undoes every index step, so the tenant keeps its indexes. Options only turn on and cannot be undone. */
  async function update(app: string, tenant: string, element: Element, from: unknown, to: Element) {
    const scope = at(app, tenant, element.bucket);
    if (to.kind === "db") {
      const [was, now] = [from as DbDefinition, to.definition as DbDefinition];
      if (now.history && !was.history) await explorer.enableOption(scope, "history");
      if (now.timestamps && !was.timestamps) await explorer.enableOption(scope, "timestamps");
      const wanted = new Map(now.indexes.map((i) => [i.name, canon(i)]));
      const had = new Map(was.indexes.map((i) => [i.name, canon(i)]));
      const undo: (() => Promise<unknown>)[] = [];
      try {
        for (const i of now.indexes)
          if (!had.has(i.name)) {
            await explorer.createIndex(scope, i as never);
            undo.push(() => explorer.dropIndex(scope, i.name));
          }
        for (const i of now.indexes) {
          const old = was.indexes.find((o) => o.name === i.name);
          if (!old || had.get(i.name) === canon(i)) continue;
          await explorer.dropIndex(scope, i.name);
          undo.push(() => explorer.createIndex(scope, old as never));
          await explorer.createIndex(scope, i as never);
          undo.push(() => explorer.dropIndex(scope, i.name));
        }
        for (const old of was.indexes)
          if (!wanted.has(old.name)) {
            await explorer.dropIndex(scope, old.name);
            undo.push(() => explorer.createIndex(scope, old as never));
          }
      } catch (error) {
        for (const step of undo.reverse()) await step().catch(() => {});
        throw error;
      }
    } else if (to.kind === "scheduler") {
      const [was, now] = [from as Record<string, unknown>, to.definition as Record<string, unknown>];
      // parallel and concurrencyKey cannot change after create (defuss-scheduler Patch), so a change there collides.
      if (canon(was.parallel) !== canon(now.parallel) || canon(was.concurrencyKey) !== canon(now.concurrencyKey))
        throw new BackplaneError("INVALID_ARGUMENT", "parallel and concurrencyKey cannot change on an existing schedule: remove the tenant's copy to get default's");
      const queue = scheduler.scope(scope);
      const current = await queue.get(to.id!);
      if (!current) throw new BackplaneError("NOT_FOUND", "The tenant's schedule is gone");
      const { parallel: _parallel, concurrencyKey: _key, ...patch } = now;
      await queue.update(to.id!, patch as never, change(current));
    }
  }
  /** Drops an element default dropped, unless the tenant had it before it was inherited (adopted) or dropped its copy
   * itself. vfs and cache buckets cannot be dropped and stay. */
  async function remove(app: string, tenant: string, s: Element | undefined, element: string, l: Entry) {
    if (l.adopted || l.dropped) return disown(app, tenant, element);
    if (s?.kind === "db") await explorer.dropCollection(at(app, tenant, s.bucket));
    if (s?.kind === "scheduler") {
      const queue = scheduler.scope(at(app, tenant, s.bucket));
      const current = await queue.get(s.id!);
      if (current && ACTIVE.has(current.state)) await queue.remove(s.id!, change(current));
    }
    await disown(app, tenant, element);
  }

  /** Writes an ALERT for a collision, once per collision: the same element with the same definitions on both sides is
   * remembered, so each later fan-out does not alert it again. */
  async function alert(app: string, tenant: string, element: string, reason: string, details: Record<string, unknown>, seen?: Ledger) {
    const signature = canon(details);
    if (seen?.get(element)?.definition === signature) return;
    await (await ledgerStore()).put(ledgerKey(app, tenant, "!" + element), { definition: signature });
    await deps
      .log({ app, tenant }, [{ level: "error", message: "ALERT structure collision", context: { alert: true, element, reason, ...details } }])
      .catch((error: Error) => deps.warn(`structure alert not logged app=${app} tenant=${tenant} error="${error.message}"`));
  }

  /** Brings one tenant to default's structure; see the module comment for the rules. With `known`, a tenant the catalog
   * no longer knows (renamed or deleted since a fan-out listed it) is skipped instead of being made again. */
  function reconcile(app: string, tenant: string, known = false): Promise<ReconcileResult> {
    return serial(app, tenant, async () => {
      const result: ReconcileResult = { tenant, added: [], adopted: [], updated: [], removed: [], collisions: [] };
      if (tenant === DEFAULT_TENANT || (known && !(await catalog.hasTenant(app, tenant)))) return result;
      const [wanted, has, inherited, alerted] = await Promise.all([snapshot(app, DEFAULT_TENANT), snapshot(app, tenant), ledger(app, tenant), ledger(app, tenant, true)]);
      const collided = new Set<string>();
      const collide = async (element: string, reason: string, details: Record<string, unknown>) => {
        result.collisions.push(element);
        collided.add(element);
        await alert(app, tenant, element, reason, details, alerted);
      };
      for (const element of new Set([...wanted.keys(), ...inherited.keys()])) {
        // A shutdown stops between elements; the next start finishes the rest.
        if (closing) break;
        const d = wanted.get(element);
        const s = has.get(element);
        const l = inherited.get(element);
        try {
          if (l?.dropped) {
            if (!d) await disown(app, tenant, element);
          } else if (l?.pending && d) {
            // An add a crash cut off: make it, or finish what it made.
            if (!s) await add(app, tenant, d);
            else if (canon(s.definition) !== canon(d.definition)) await update(app, tenant, s, s.definition, d);
            await inherit(app, tenant, element, d.definition);
            result.added.push(element);
          } else if (d && l === undefined) {
            if (!s) {
              await inherit(app, tenant, element, d.definition, { pending: true });
              try {
                await add(app, tenant, d);
              } catch (error) {
                await disown(app, tenant, element);
                throw error;
              }
              await inherit(app, tenant, element, d.definition);
              result.added.push(element);
            } else if (canon(s.definition) === canon(d.definition)) {
              await inherit(app, tenant, element, d.definition, { adopted: true });
              result.adopted.push(element);
            } else await collide(element, "The tenant has its own element of this name with another definition", { operation: "add", default: d.definition, tenant: s.definition });
          } else if (d && l !== undefined) {
            if (canon(d.definition) === l.definition) continue;
            if (s && canon(s.definition) === l.definition) {
              await update(app, tenant, s, DSON.parse(l.definition), d);
              await inherit(app, tenant, element, d.definition, l.adopted ? { adopted: true } : {});
              result.updated.push(element);
            } else
              await collide(element, s ? "The tenant changed this inherited element, and default changed it too" : "The tenant dropped this inherited element, and default changed it", {
                operation: "update",
                default: d.definition,
                inherited: DSON.parse(l.definition),
                tenant: s?.definition ?? null,
              });
          } else if (!d && l !== undefined) {
            if (s?.kind === "vfs" || s?.kind === "cache") continue;
            await remove(app, tenant, s, element, l);
            result.removed.push(element);
          }
        } catch (error) {
          await collide(element, "Applying default's change failed: " + (error as Error).message, { default: d?.definition ?? null, tenant: s?.definition ?? null });
        }
      }
      // A collision that no longer happens is forgotten, so it alerts again should it come back.
      const gone = [...alerted.keys()].filter((element) => !collided.has(element));
      if (gone.length) await (await ledgerStore()).batch(gone.map((element) => ({ operation: "delete" as const, key: ledgerKey(app, tenant, "!" + element) })));
      // Named last, so the catalog lists a tenant only once it has default's structure.
      await catalog.note("auth", { app, tenant });
      return result;
    });
  }

  async function tenantsOf(app: string) {
    const out: string[] = [];
    let after: string | undefined;
    do {
      const page = await catalog.tenants(app, { limit: 500, ...(after ? { after } : {}) });
      out.push(...page.names);
      after = page.next ?? undefined;
    } while (after);
    return out.filter((t) => t !== DEFAULT_TENANT);
  }
  const mirrors = (app: string) => catalog.hasTenant(app, DEFAULT_TENANT);

  /** Reconciles every tenant of the app, one after the other, and sums it up in default's log. Runs queue per app:
   * a change while one runs starts one more run after it, which sees every change before it. */
  const fanouts = new Map<string, { running: Promise<void>; again: boolean }>();
  const seeding = new Map<string, Promise<void>>();
  async function fanout(app: string) {
    const tenants = await tenantsOf(app);
    const sum = { tenants: tenants.length, added: 0, updated: 0, removed: 0, collisions: 0 };
    for (const tenant of tenants) {
      if (closing) break;
      const r = await reconcile(app, tenant, true).catch((error: Error) => {
        deps.warn(`structure reconcile failed app=${app} tenant=${tenant} error="${error.message}"`);
        return null;
      });
      if (!r) continue;
      sum.added += r.added.length;
      sum.updated += r.updated.length;
      sum.removed += r.removed.length;
      sum.collisions += r.collisions.length;
    }
    if (sum.added + sum.updated + sum.removed + sum.collisions)
      await deps
        .log({ app, tenant: DEFAULT_TENANT }, [{ level: sum.collisions ? "warn" : "info", message: "structure mirrored", context: sum }])
        .catch(() => {});
  }
  function changed(app: string) {
    const current = fanouts.get(app);
    if (current) {
      current.again = true;
      return current.running;
    }
    const entry = { running: Promise.resolve(), again: false };
    entry.running = (async () => {
      do {
        entry.again = false;
        await fanout(app).catch((error: Error) => deps.warn(`structure fan-out failed app=${app} error="${error.message}"`));
      } while (entry.again);
      fanouts.delete(app);
    })();
    fanouts.set(app, entry);
    return entry.running;
  }

  /** A structural change in a tenant other than default: a WARN in its log. */
  async function departed(app: string, tenant: string, element: string, operation: string) {
    await deps
      .log({ app, tenant }, [
        {
          level: "warn",
          message: "structure departure",
          context: { element, operation, note: "This tenant's structure now departs from tenant default's. Change default instead, so every tenant gets it." },
        },
      ])
      .catch(() => {});
  }

  /** A structural operation succeeded in `scope`: in default it reaches every tenant, elsewhere it is a departure. */
  async function structural(scope: { app: string; tenant: string; bucket?: string }, element: string, operation: string) {
    if (!(await mirrors(scope.app))) return;
    if (scope.tenant === DEFAULT_TENANT) return void changed(scope.app);
    // A tenant that drops its inherited copy keeps a tombstone, so a later own element of that name is never dropped
    // by default, and a change in default does not bring the copy back.
    if (operation === "drop" || operation === "remove") {
      const key = ledgerKey(scope.app, scope.tenant, element);
      const entry = (await (await ledgerStore()).get(key)) as { found: boolean; value?: Entry };
      if (entry.found && entry.value) await (await ledgerStore()).put(key, { definition: entry.value.definition, dropped: true });
    }
    await departed(scope.app, scope.tenant, element, operation);
  }

  // A bucket named for the first time: new in default, it reaches every tenant; elsewhere it departs unless default has
  // it too (a first write into a mirrored bucket, or the mirror itself).
  catalog.onNew((path) => {
    if (path.length !== 4) return;
    const [app, tenant, service, bucket] = path as [string, string, Kind, string];
    if (service === "scheduler" || (service as string) === "logs") return;
    void (async () => {
      if (!(await mirrors(app))) return;
      if (tenant === DEFAULT_TENANT) return void changed(app);
      if (!(await catalog.hasBucket(app, DEFAULT_TENANT, service, bucket))) await departed(app, tenant, label(service, bucket), "create");
    })().catch((error: Error) => deps.warn(`structure note failed error="${error.message}"`));
  });

  return {
    reconcile,
    changed,
    /** Moves a tenant's ledger entries to a new tenant name (a tenant rename, apps/apps.ts). */
    async renameLedger(app: string, from: string, to: string) {
      const entries = [...(await ledger(app, from)), ...[...(await ledger(app, from, true))].map(([e, v]) => ["!" + e, v] as [string, Entry])];
      if (!entries.length) return;
      await (await ledgerStore()).batch([
        ...entries.map(([element, value]) => ({ operation: "put" as const, key: ledgerKey(app, to, element), value })),
        ...entries.map(([element]) => ({ operation: "delete" as const, key: ledgerKey(app, from, element) })),
      ]);
    },
    /** Forgets every ledger entry of the app, and returns a function that puts them back. An app delete or import, and a
     * rename to or from default, make the old entries wrong: kept, the next change in default would drop collections
     * by them that the tenants made themselves. */
    async clearLedger(app: string) {
      const head = JSON.stringify([app, ""]).slice(0, -2);
      const rows: { key: string; value: Entry }[] = [];
      const session = await (await ledgerStore()).beginRead();
      try {
        for await (const row of session.scan({ gte: head, lt: head + "￿" })) rows.push({ key: row.key, value: row.value });
      } finally {
        await session.close();
      }
      if (rows.length) await (await ledgerStore()).batch(rows.map((r) => ({ operation: "delete" as const, key: r.key })));
      return async () => {
        if (rows.length) await (await ledgerStore()).batch(rows.map((r) => ({ operation: "put" as const, key: r.key, value: r.value })));
      };
    },
    structural,
    /** Before a write into a tenant the catalog does not know yet: gives it default's structure first, so the write
     * lands in a mirrored bucket instead of making one that collides. */
    async seed(scope: { app?: unknown; tenant?: unknown }) {
      const { app, tenant } = scope ?? {};
      if (typeof app !== "string" || typeof tenant !== "string" || tenant === DEFAULT_TENANT) return;
      // A name the call itself refuses seeds nothing: the call fails on it as before.
      try {
        appComponent(app);
        component(tenant);
      } catch {
        return;
      }
      // A second write while the first one seeds waits for that seed, instead of writing into a half-made tenant.
      const id = JSON.stringify([app, tenant]);
      const running = seeding.get(id);
      if (running) return void (await running);
      if (await catalog.hasTenant(app, tenant)) return;
      if (!(await mirrors(app))) return;
      const done = reconcile(app, tenant).then(() => {});
      seeding.set(id, done);
      try {
        await done;
      } finally {
        seeding.delete(id);
      }
    },
    /** Stops fan-outs between elements, waits up to `ms` for them, then closes the ledger. What a shutdown cut off
     * finishes at the next start. */
    async close(ms = 3000) {
      closing = true;
      await Promise.race([(async () => { while (fanouts.size) await Promise.all([...fanouts.values()].map((f) => f.running)); })(), new Promise((r) => setTimeout(r, ms).unref())]);
      if (opened) await (await opened).close();
    },
    /** Waits for running fan-outs; for tests and the e2e. */
    idle: async () => {
      while (fanouts.size) await Promise.all([...fanouts.values()].map((f) => f.running));
    },
    /** At start: every app with a default tenant reconciles in the background, which finishes what a crash cut off. */
    async recover() {
      let after: string | undefined;
      do {
        const page = await catalog.apps({ limit: 500, ...(after ? { after } : {}) });
        for (const app of page.names) if (await mirrors(app)) await changed(app);
        after = page.next ?? undefined;
      } while (after);
    },
    api: {
      /** Creates a tenant: records its name and gives it default's structure. */
      async create(scope: { app: string; tenant: string }) {
        const { app, tenant } = (scope ?? {}) as { app?: unknown; tenant?: unknown };
        if (typeof app !== "string" || typeof tenant !== "string") throw new TypeError("scope must name an app and a tenant");
        component(tenant);
        if (await catalog.hasTenant(app, tenant)) throw new BackplaneError("ALREADY_EXISTS", "The tenant " + JSON.stringify(tenant) + " exists");
        if (tenant === DEFAULT_TENANT || !(await mirrors(app))) {
          await catalog.note("auth", { app, tenant });
          return { tenant, added: [], adopted: [], updated: [], removed: [], collisions: [] } satisfies ReconcileResult;
        }
        return reconcile(app, tenant);
      },
      /** The tenant's structure against default's: what it inherited, where it departs, and what collides. */
      async status(scope: { app: string; tenant: string }): Promise<StructureStatus> {
        const { app, tenant } = scope;
        component(tenant);
        if (tenant === DEFAULT_TENANT || !(await mirrors(app))) return { tenant, mirrors: false, inherited: [], departures: [], collisions: [] };
        const [wanted, has, inherited] = await Promise.all([snapshot(app, DEFAULT_TENANT), snapshot(app, tenant), ledger(app, tenant)]);
        const live = [...inherited].filter(([, l]) => !l.dropped);
        const out: StructureStatus = { tenant, mirrors: true, inherited: live.map(([e]) => e).sort(), departures: [], collisions: [] };
        for (const [element, s] of has) {
          const l = inherited.get(element);
          const d = wanted.get(element);
          if (l === undefined || l.dropped) {
            if (!d || l?.dropped) out.departures.push({ element, how: "own" });
            else if (canon(s.definition) !== canon(d.definition)) out.collisions.push(element);
          } else if (canon(s.definition) !== l.definition) out.departures.push({ element, how: "changed" });
        }
        for (const [element, l] of inherited) if (!has.has(element) && (l.dropped ? wanted.has(element) : true)) out.departures.push({ element, how: "dropped" });
        return out;
      },
      /** Reconciles one tenant now, or with no tenant every tenant of the app. */
      async reconcile(scope: { app: string; tenant?: string }) {
        const { app, tenant } = scope;
        appComponent(app);
        if (tenant !== undefined) {
          component(tenant);
          return [await reconcile(app, tenant)];
        }
        const out: ReconcileResult[] = [];
        for (const t of await tenantsOf(app)) out.push(await reconcile(app, t));
        return out;
      },
    },
  };
}
export type Structure = ReturnType<typeof createStructure>;

type Call = (...args: never[]) => Promise<unknown>;
/** Wraps a service's API for the mirror: `seed` methods first give an unknown tenant default's structure, and after a
 * `changes` method succeeds its element (from the call's arguments) reaches every tenant or is logged as a departure.
 * The mirror itself calls the unwrapped API, so its own writes neither seed nor depart. */
export function mirrored<A extends Record<string, Call>>(
  api: A,
  structure: Pick<Structure, "seed" | "structural">,
  seed: (keyof A)[],
  changes: Partial<Record<keyof A, (args: unknown[]) => [element: string, operation: string] | null>>,
): A {
  const out: Record<string, Call> = { ...api };
  for (const name of new Set([...seed, ...(Object.keys(changes) as (keyof A)[])]))
    out[name as string] = async (...args: never[]) => {
      const scope = (args as unknown[])[0] as { app: string; tenant: string; bucket?: string };
      if (seed.includes(name)) await structure.seed(scope);
      const result = await api[name]!(...args);
      const what = changes[name]?.(args as unknown[]);
      if (what) await structure.structural(scope, what[0], what[1]);
      return result;
    };
  return out as A;
}
export type StructureApi = Structure["api"];
