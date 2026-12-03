/** VERIFIED: tests/db-explorer.test.ts runs every operation on a throwaway daemon. The `explorer` RPC namespace: what the
 * admin console's Database Explorer asks of a tenant's database. It is defuss-shadcn's Database Explorer operations
 * (src/documentation/runtime/db/ops.ts), ported from the browser to the daemon. Why a port and not new operations: ops.ts
 * is the explorer's tested owner of these semantics, and the console is a clone of that explorer. What changed is the
 * addressing: the explorer's database is the tenant's one database (`{ app, tenant }`), and its collection is a bucket
 * (`{ app, tenant, bucket }`), stored under the encoded bucket name. The names come from the catalog, because an encoded
 * name cannot be read back.
 *
 * Every write also writes the documents' revision stamps (db.ts `<name>_rev`) in the same transaction, as the `db`
 * namespace does. Otherwise an app holding a revision token from before an edit in the console would win a conditional
 * write over it. defuss-db has no drop: dropping empties a collection and its stamps, removes its indexes and forgets
 * its name, as the explorer's drop does. */
import { analyzeSchema, type Collection, type Database, type JsonSchema, type PrimaryKey } from "defuss-db";
import { getPath, mongoRequest, parseDocument, project, scalarOptions, stringify } from "defuss-db/mongo";
import { BackplaneError } from "../core/errors.js";
import { checkedId, checkedScope, component, record, type Scope } from "../core/scope.js";
import type { Catalog } from "../catalog/catalog.js";
import { freshStamp, stampName, type createDb, type Stamp } from "./db.js";
import { compress, decode, decompress, encode, sniff } from "./transfer.js";
import { COMPRESSIONS, FORMATS, type Compression, type TransferFormat } from "./formats.js";

type Doc = Record<string, unknown>;
type DbScope = { app: string; tenant: string };
type Db = ReturnType<typeof createDb>;

/** A query bar: filter, sort and projection as typed, the page and its size. */
export interface FindSpec {
  filter?: string;
  sort?: string;
  project?: string;
  skip?: number;
  limit?: number;
  /** false: no exact total (a later page of a query whose total is known; the count scans every match) */
  count?: boolean;
}
export const MEASURE_OPS = ["count", "countDistinct", "distinct", "sum", "avg", "min", "max", "median", "p90", "p95", "p99", "stdDevPop", "stdDevSamp"] as const;
export type MeasureOp = (typeof MEASURE_OPS)[number];
/** The measures that read numbers only. */
export const NUMERIC_OPS: readonly MeasureOp[] = ["sum", "avg", "median", "p90", "p95", "p99", "stdDevPop", "stdDevSamp"];
export const DATE_UNITS = ["year", "quarter", "month", "week", "day", "hour", "minute"] as const;
export const DATE_PARTS = { monthOfYear: "month", dayOfMonth: "day", dayOfYear: "dayOfYear", isoWeek: "isoWeek", weekday: "weekday", hourOfDay: "hour" } as const;
export type GroupBy = "value" | "lower" | "upper" | "each" | (typeof DATE_UNITS)[number] | keyof typeof DATE_PARTS;
export type Weekday = "monday" | "tuesday" | "wednesday" | "thursday" | "friday" | "saturday" | "sunday";
/** One measure of an aggregation; median, percentiles and deviations read numbers, as sum and avg do. */
export interface MeasureSpec {
  op: MeasureOp;
  field?: string;
}
/** A key of an aggregation: a field (dot paths too), how it groups, and for a unit its bin and first weekday. */
export interface KeySpec {
  field: string;
  by?: GroupBy;
  bin?: number;
  weekStart?: Weekday;
}
/** What a collection keeps besides its documents: their versions and their _createdAt / _updatedAt stamps. */
export interface CollectionOptions {
  history: boolean;
  timestamps: boolean;
}
/** One version of a document in a collection that tracks history, newest first. */
export interface DocumentVersion {
  kind: "seed" | "put" | "delete";
  from: Date;
  until: Date | null;
  revision: number;
  document: Doc | null;
}
/** An aggregation: the filter, the keys to group by, the measures, the order of the groups and how many. */
export interface AggregateSpec {
  filter?: string;
  groupBy: (string | KeySpec)[];
  measures: MeasureSpec[];
  timeZone?: string;
  order?: "measure" | "key";
  limit?: number;
}
export interface ExportSpec {
  filter?: string;
  sort?: string;
  format: TransferFormat;
  compression: Compression;
}
export interface ImportSpec {
  format: TransferFormat | null;
  compression: Compression | null;
  /** insert: a document whose id exists fails the import; upsert: it replaces that document. */
  mode: "insert" | "upsert";
}
export interface IndexSpec {
  name: string;
  fields: string[];
  order?: ("asc" | "desc")[];
  unique?: boolean;
}
/** One field of a sampled schema: its path, how often it appears and with which types. */
export interface SchemaField {
  path: string;
  count: number;
  types: Record<string, number>;
  examples: unknown[];
}

/** The most documents findAll hands a windowed view, as in the explorer. */
export const FIND_ALL_CAP = 100_000;
/** Documents per transaction of a bulk write; their stamps double the operations. */
const BATCH = 1000;
/** The collection that names a database archive's collections (see exportDatabase). No bucket name encodes to it,
 * because encoded names hold no `_`. */
export const NAMES = "bp_names";
/** The collection that records whether a collection has timestamps, `{ id: <collection>, timestamps }`. Why a record:
 * defuss-db reports no options, and the only probe (`ensureCollection` with `$timestamps: false`, which fails once they
 * are on) commits a write each time. The explorer is the only code that sets options, so it writes the record when it
 * does (create, enable, database import) and reads answer from it. */
export const OPTIONS = "bp_options";

/** The type a schema view names for a value. */
export function typeOf(value: unknown): string {
  if (value === null) return "null";
  if (value === undefined) return "undefined";
  if (Array.isArray(value)) return "array";
  if (value instanceof Date) return "date";
  if (value instanceof Map) return "map";
  if (value instanceof Set) return "set";
  if (ArrayBuffer.isView(value)) return "binary";
  return typeof value === "object" ? "object" : typeof value;
}

/** Every field path of a sample down to `depth`, how many documents hold it and the types it holds there. Arrays count
 * as one type; their items are not descended into. */
export function schemaOf(docs: Doc[], depth = 3): SchemaField[] {
  const fields = new Map<string, SchemaField>();
  const walk = (value: Doc, prefix: string, level: number) => {
    for (const [key, v] of Object.entries(value)) {
      const path = prefix + key;
      const f = fields.get(path) ?? { path, count: 0, types: {}, examples: [] };
      f.count++;
      const t = typeOf(v);
      f.types[t] = (f.types[t] ?? 0) + 1;
      if (f.examples.length < 3 && t !== "object" && t !== "array" && !f.examples.some((e) => Object.is(e, v))) f.examples.push(v);
      fields.set(path, f);
      if (t === "object" && level < depth) walk(v as Doc, path + ".", level + 1);
    }
  };
  for (const d of docs) walk(d, "", 1);
  return [...fields.values()];
}

const dbScope = (scope: DbScope): DbScope => {
  record(scope, "scope");
  checkedScope({ app: scope.app, tenant: scope.tenant, bucket: "x" });
  return { app: scope.app, tenant: scope.tenant };
};
const int = (value: unknown, name: string, min: number, max: number, fallback: number) => {
  const v = value ?? fallback;
  if (!Number.isSafeInteger(v) || (v as number) < min || (v as number) > max) throw new TypeError(`${name} must be an integer from ${min} to ${max}`);
  return v as number;
};
const text = (value: unknown, name: string) => {
  if (value !== undefined && typeof value !== "string") throw new TypeError(name + " must be a string");
  return (value as string | undefined) ?? "";
};
const docOf = (value: unknown, name: string) => {
  record(value, name);
  return value as Doc;
};
/** The defuss-db codes that mean the caller's input cannot apply: a filter or pipeline that does not translate
 * (QueryError), history asked of a collection without it, options that contradict the stored ones. They answer
 * INVALID_ARGUMENT; every other fault keeps the mapping of core/faults.ts. */
const REFUSALS = new Set(["HISTORY_NOT_ENABLED", "SCHEMA_MISMATCH"]);
async function input<R>(work: () => Promise<R>): Promise<R> {
  try {
    return await work();
  } catch (error) {
    if ((error as Error)?.name === "QueryError" || REFUSALS.has((error as { code?: string })?.code ?? "")) throw new TypeError((error as Error).message);
    throw error;
  }
}

const code = (err: unknown) => (err as { code?: string } | null)?.code;

export function createExplorer(db: Db, catalog: Catalog) {
  /** Runs `work` on the bucket's collection; `absent` answers for a tenant without a database. */
  function coll<R>(scope: Scope, work: (d: Database, name: string) => Promise<R>, absent?: () => R) {
    checkedScope(scope);
    return db.database(scope, (d) => input(() => work(d, component(scope.bucket))), absent);
  }
  /** Runs `work` in one transaction and writes a fresh stamp for every id it reports as written and removes the stamp
   * of every id it reports as removed. Creates the tenant's database when it has none. */
  function write<R>(scope: Scope, work: (tx: Parameters<Parameters<Database["transaction"]>[0]>[0], name: string) => Promise<{ result: R; put?: PrimaryKey[]; removed?: PrimaryKey[] }>) {
    return coll(scope, async (d, name) => {
      const done = await d.transaction(async (tx) => {
        const r = await work(tx, name);
        const stamps = tx.collection<Stamp>(stampName(name));
        for (const id of r.put ?? []) await stamps.put(freshStamp(id));
        for (const id of r.removed ?? []) await stamps.delete(id);
        return r.result;
      });
      return done.result;
    });
  }
  const note = (scope: Scope) => catalog.note("db", scope);
  /** Every bucket name the catalog holds for the tenant's database. */
  async function names(scope: DbScope) {
    const all: string[] = [];
    let after: string | undefined;
    do {
      const page = await catalog.buckets(scope.app, scope.tenant, "db", { limit: 500, ...(after ? { after } : {}) });
      all.push(...page.names);
      after = page.next ?? undefined;
    } while (after);
    return all;
  }
  /** Whether a collection tracks history and stamps its documents, without a write: audit() raises
   * HISTORY_NOT_ENABLED without history, and timestamps come from the OPTIONS record. A missing collection has neither. */
  async function optionsOf(d: Database, name: string): Promise<CollectionOptions> {
    if (!(await d.collections()).includes(name)) return { history: false, timestamps: false };
    let history = true;
    try {
      await d.collection(name).audit("" as never, { limit: 1 });
    } catch (err) {
      if (code(err) !== "HISTORY_NOT_ENABLED") throw err;
      history = false;
    }
    const known = (await d.collection(OPTIONS).get(name as never)) as { timestamps?: boolean } | undefined;
    return { history, timestamps: known?.timestamps === true };
  }
  /** Probes whether timestamps are on (the probe writes) and records the answer in OPTIONS. */
  async function remember(d: Database, name: string) {
    let timestamps = false;
    try {
      await d.ensureCollection(name, { $timestamps: false } as never);
    } catch (err) {
      if (code(err) !== "SCHEMA_MISMATCH") throw err;
      timestamps = true;
    }
    await d.collection(OPTIONS).put({ id: name, timestamps } as never);
  }
  /** A fresh stamp for every document of the collection, BATCH per transaction, after a change that rewrote documents
   * outside the stamped writes (timestamps turned on, an archive merged in): a token from before then fails. */
  async function restamp(d: Database, name: string) {
    const ids = (await d.collection(name).find()).map((doc) => doc.id as PrimaryKey);
    for (let i = 0; i < ids.length; i += BATCH)
      await d.transaction(async (tx) => {
        const stamps = tx.collection<Stamp>(stampName(name));
        for (const id of ids.slice(i, i + BATCH)) await stamps.put(freshStamp(id));
      });
  }
  /** The request a query bar asks for. A top-level condition stays an index filter only for the fields its indexes
   * cover, which scalarOptions names; without it every query explains as a scan. */
  const request = async (c: Collection, spec: { filter?: string; sort?: string }) =>
    mongoRequest(c.q, text(spec.filter, "filter"), text(spec.sort, "sort"), await scalarOptions(c as never));
  const timed = async <T>(fn: () => Promise<T>) => {
    const t0 = performance.now();
    const value = await fn();
    return { value, ms: Math.round((performance.now() - t0) * 10) / 10 };
  };
  async function query(c: Collection, spec: FindSpec, offset: number, limit: number, count: boolean) {
    const req = await request(c, spec);
    const projection = parseDocument(text(spec.project, "project"), "projection");
    const { value: result, ms } = await timed(() => c.query({ ...req, offset, limit } as never, count ? { count: "exact" } : {}));
    const plan = await c.explain(req as never);
    return {
      rows: (result.rows as unknown as Doc[]).map((r) => project(r, projection)),
      total: result.summary.totalResultRows ?? null,
      scanned: result.summary.scannedRows ?? null,
      ms,
      revision: String(result.summary.revision ?? ""),
      access: plan.access.kind as string,
      index: (plan.access as { index?: string }).index ?? null,
    };
  }
  /** Writes documents in batches of BATCH, each batch with its stamps in one transaction; returns how many. */
  async function bulk(scope: Scope, docs: Doc[], mode: "insert" | "upsert") {
    let n = 0;
    for (let i = 0; i < docs.length; i += BATCH) {
      const part = docs.slice(i, i + BATCH);
      for (const d of part) if (d.id !== undefined) checkedId(d.id as PrimaryKey);
      n += await write(scope, async (tx, name) => {
        const t = tx.collection(name);
        const ids =
          mode === "upsert"
            ? await Promise.all(part.map((d) => (d.id === undefined ? t.insert(d as never) : t.put(d as never))))
            : await t.insertMany(part as never);
        return { result: ids.length, put: ids };
      });
    }
    if (docs.length) await note(scope);
    return n;
  }

  const api = {
    /** The tenant database's collections with their document and index counts and options. */
    async collections(scope: DbScope) {
      const s = dbScope(scope);
      const listed = await names(s);
      return db.database(
        s,
        async (d) => {
          const present = new Set(await d.collections());
          const out = [];
          for (const name of listed.sort()) {
            const stored = component(name);
            if (!present.has(stored)) continue;
            const c = d.collection(stored);
            out.push({ name, count: await c.count(), indexes: (await c.indexes()).length, ...(await optionsOf(d, stored)) });
          }
          return out;
        },
        () => [],
      );
    },
    /** Creates (or keeps) a collection, with history and timestamps when asked for. */
    async createCollection(scope: Scope, options: Partial<CollectionOptions> = {}) {
      record(options, "options");
      await coll(scope, async (d, name) => {
        await d.ensureCollection(name, { ...(options.history ? { $trackHistory: true } : {}), ...(options.timestamps ? { $timestamps: true } : {}) } as never);
        await remember(d, name);
      });
      await note(scope);
      return scope.bucket;
    },
    async collectionOptions(scope: Scope) {
      return coll(scope, (d, name) => optionsOf(d, name), () => ({ history: false, timestamps: false }));
    },
    /** Turns history or timestamps on, one way: history starts with a seed version of every document, existing
     * documents are stamped now, and neither can be turned off again. */
    async enableOption(scope: Scope, option: keyof CollectionOptions) {
      if (option !== "history" && option !== "timestamps") throw new TypeError("option must be history or timestamps");
      return coll(scope, async (d, name) => {
        await d.ensureCollection(name, (option === "history" ? { $trackHistory: true } : { $timestamps: true }) as never);
        if (option === "timestamps") {
          // Turning timestamps on writes them into every document, so every document gets a fresh stamp.
          await remember(d, name);
          await restamp(d, name);
        }
        return optionsOf(d, name);
      });
    },
    /** A document's versions, newest first (a collection that tracks history). */
    async history(scope: Scope, id: PrimaryKey, limit?: number): Promise<DocumentVersion[]> {
      checkedId(id);
      const n = int(limit, "limit", 1, 1000, 100);
      return coll(
        scope,
        async (d, name) =>
          (await d.collection(name).audit(id, { limit: n })).map((v) => ({
            kind: v.kind as DocumentVersion["kind"],
            from: v.from,
            until: v.until,
            revision: v.revision,
            document: (v.document as Doc | undefined) ?? null,
          })),
        () => [],
      );
    },
    /** Writes back the version a delete removed, as a new version; false when the document is live or never was. */
    async restore(scope: Scope, id: PrimaryKey) {
      checkedId(id);
      return write(scope, async (tx, name) => {
        const restored = await tx.collection(name).restore(id);
        return { result: restored, put: restored ? [id] : [] };
      });
    },
    /** Empties the collection and its stamps, removes its indexes and forgets its name. */
    async dropCollection(scope: Scope) {
      await coll(
        scope,
        async (d, name) => {
          const c = d.collection(name);
          await c.deleteMany({});
          await d.collection(stampName(name)).deleteMany({});
          for (const i of await c.indexes()) await c.dropIndex(i.name);
        },
        () => undefined,
      );
      await catalog.forget([catalog.bucketKey(scope.app, scope.tenant, "db", scope.bucket)]);
      return true;
    },
    /** A page of a query: the documents (projected), the total that matched, the time and the access path. */
    async find(scope: Scope, spec: FindSpec = {}) {
      record(spec, "spec");
      const limit = int(spec.limit, "limit", 1, 1000, 20);
      const skip = int(spec.skip, "skip", 0, Number.MAX_SAFE_INTEGER, 0);
      return coll(
        scope,
        (d, name) => query(d.collection(name), spec, skip, limit, spec.count !== false),
        () => ({ rows: [] as Doc[], total: 0, scanned: 0, ms: 0, revision: "", access: "scan", index: null }),
      );
    },
    /** Every document a query matches, in its order, up to `cap`, for the views that window their rows themselves. */
    async findAll(scope: Scope, spec: FindSpec = {}, cap?: number) {
      record(spec, "spec");
      const n = int(cap, "cap", 1, FIND_ALL_CAP, FIND_ALL_CAP);
      return coll(
        scope,
        (d, name) => query(d.collection(name), spec, 0, n, true),
        () => ({ rows: [] as Doc[], total: 0, scanned: 0, ms: 0, revision: "", access: "scan", index: null }),
      );
    },
    async get(scope: Scope, id: PrimaryKey) {
      checkedId(id);
      return coll(scope, async (d, name) => (await d.collection<Doc & { id: PrimaryKey }>(name).get(id)) ?? null, () => null);
    },
    async insert(scope: Scope, doc: Doc) {
      docOf(doc, "document");
      if (doc.id !== undefined) checkedId(doc.id as PrimaryKey);
      const id = await write(scope, async (tx, name) => {
        const id = await tx.collection(name).insert(doc as never);
        return { result: id, put: [id] };
      });
      await note(scope);
      return id;
    },
    /** Many documents in atomic batches of 1,000; returns how many. */
    async insertMany(scope: Scope, docs: Doc[]) {
      if (!Array.isArray(docs)) throw new TypeError("documents must be an array");
      for (const d of docs) docOf(d, "document");
      return bulk(scope, docs, "insert");
    },
    /** Replaces a whole document (an edited one). */
    /** Writes the whole document. With `expected` (the document as the console loaded it), the write fails with
     * REVISION_CONFLICT when the stored one differs, so an edit does not silently undo an app's update. */
    async put(scope: Scope, doc: Doc, expected?: Doc | null) {
      docOf(doc, "document");
      checkedId(doc.id as PrimaryKey);
      if (expected != null) docOf(expected, "expected");
      const id = await write(scope, async (tx, name) => {
        if (expected != null) {
          const stored = await tx.collection(name).get(doc.id as PrimaryKey);
          if (stringify(stored ?? null, 0) !== stringify(expected, 0))
            throw new BackplaneError("REVISION_CONFLICT", "The document changed since it was loaded; reload it and edit again");
        }
        const id = await tx.collection(name).put(doc as never);
        return { result: id, put: [id] };
      });
      await note(scope);
      return id;
    },
    async update(scope: Scope, id: PrimaryKey, patch: Doc) {
      checkedId(id);
      docOf(patch, "patch");
      if (Object.hasOwn(patch, "id")) throw new TypeError("A patch cannot change the document ID");
      return write(scope, async (tx, name) => {
        const changed = await tx.collection(name).update(id, patch as never);
        return { result: changed, put: changed ? [id] : [] };
      });
    },
    async remove(scope: Scope, id: PrimaryKey) {
      checkedId(id);
      return write(scope, async (tx, name) => {
        const removed = await tx.collection(name).delete(id);
        return { result: removed, removed: removed ? [id] : [] };
      });
    },
    /** Deletes what a filter matches; returns how many. */
    async deleteMany(scope: Scope, filter: string) {
      text(filter, "filter");
      return write(scope, async (tx, name) => {
        const t = tx.collection<Doc & { id: PrimaryKey }>(name);
        const req = mongoRequest(t.q, filter, "", await scalarOptions(t as never));
        const ids = (await t.find(req as never)).map((r) => r.id);
        await t.deleteMany(req as never);
        return { result: ids.length, removed: ids };
      });
    },
    async indexes(scope: Scope) {
      return coll(scope, (d, name) => d.collection(name).indexes(), () => []);
    },
    async createIndex(scope: Scope, spec: IndexSpec) {
      record(spec, "index");
      if (typeof spec.name !== "string" || !/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(spec.name)) throw new TypeError("An index name is 1-64 letters, digits, _ or -, starting with a letter");
      if (!Array.isArray(spec.fields) || !spec.fields.length || !spec.fields.every((f) => typeof f === "string" && f)) throw new TypeError("An index needs at least one field");
      await coll(scope, (d, name) =>
        d.collection(name).createIndex({ name: spec.name, fields: spec.fields, ...(spec.order ? { order: spec.order } : {}), ...(spec.unique ? { unique: true } : {}) } as never),
      );
      return spec.name;
    },
    async dropIndex(scope: Scope, index: string) {
      if (typeof index !== "string") throw new TypeError("index must be a name");
      return coll(scope, (d, name) => d.collection(name).dropIndex(index), () => false);
    },
    /** Groups what a filter matches and measures each group, the largest count first. */
    async aggregate(scope: Scope, spec: AggregateSpec) {
      record(spec, "spec");
      if (!Array.isArray(spec.groupBy) || !Array.isArray(spec.measures) || !spec.measures.length) throw new TypeError("An aggregation needs groupBy and at least one measure");
      for (const m of spec.measures) if (!MEASURE_OPS.includes(m?.op)) throw new TypeError(`Unknown measure ${String(m?.op)}`);
      const limit = int(spec.limit, "limit", 1, 10_000, 50);
      return coll(
        scope,
        async (d, name) => {
          const c = d.collection(name);
          const q = c.q as unknown as Record<string, (...a: unknown[]) => unknown> & { path(f: string): unknown; field(f: string): unknown; number(x: unknown): unknown; count(x?: unknown): unknown };
          const ref = (f: string) => (f.includes(".") ? q.path(f) : q.field(f));
          const num = (f: string) => (f.includes(".") ? q.number(q.path(f)) : q.field(f));
          const keys = spec.groupBy.map((k) => (typeof k === "string" ? { field: k, by: "value" as GroupBy } : k));
          const zone = spec.timeZone && spec.timeZone !== "UTC" ? { timeZone: spec.timeZone } : {};
          const key = (k: KeySpec) => {
            const r = ref(k.field);
            if (!k.by || k.by === "value") return r;
            if (k.by === "lower" || k.by === "upper" || k.by === "each") return q[k.by]!(r);
            if (k.by in DATE_PARTS) return q.datePart!(r, DATE_PARTS[k.by as keyof typeof DATE_PARTS], zone);
            return q.dateTrunc!(r, k.by, {
              ...zone,
              ...(k.bin && k.bin > 1 ? { binSize: k.bin } : {}),
              ...(k.by === "week" && k.weekStart && k.weekStart !== "monday" ? { startOfWeek: k.weekStart } : {}),
            });
          };
          const groupBy = Object.fromEntries(keys.map((k, i) => [`g${i}`, key(k)]));
          const measure = (m: MeasureSpec) => {
            if (m.op === "count") return m.field ? q.count(ref(m.field)) : q.count();
            if (!m.field) throw new TypeError(`${m.op}: which field?`);
            const p = { p90: 0.9, p95: 0.95, p99: 0.99 }[m.op as "p90"];
            if (p) return q.percentile!(num(m.field), p);
            return NUMERIC_OPS.includes(m.op) ? q[m.op]!(num(m.field)) : q[m.op]!(ref(m.field));
          };
          const measures = Object.fromEntries(spec.measures.map((m, i) => [`m${i}`, measure(m)]));
          const req = await request(c, { filter: spec.filter });
          const orderBy =
            spec.order === "key" && keys.length ? [{ field: "g0", direction: "asc" }] : [{ field: "m0", direction: spec.measures[0]?.op === "distinct" ? "asc" : "desc" }];
          const { value: result, ms } = await timed(() => c.aggregate({ ...req, ...(keys.length ? { groupBy } : {}), measures, orderBy } as never, { limit } as never));
          return {
            rows: (result.rows as unknown as Doc[]).map((r) => ({ keys: keys.map((_k, i) => r[`g${i}`]), values: spec.measures.map((_m, i) => r[`m${i}`]) })),
            groups: result.summary.totalResultRows ?? null,
            ms,
          };
        },
        () => ({ rows: [] as { keys: unknown[]; values: unknown[] }[], groups: 0, ms: 0 }),
      );
    },
    /** The schema of a sample: field paths, how often and with which types they appear. */
    async schema(scope: Scope, sample?: number) {
      const n = int(sample, "sample", 1, 10_000, 500);
      return coll(
        scope,
        async (d, name) => {
          const docs = (await d.collection(name).find({ limit: n } as never)) as unknown as Doc[];
          return { sampled: docs.length, fields: schemaOf(docs) };
        },
        () => ({ sampled: 0, fields: [] as SchemaField[] }),
      );
    },
    /** The JSON Schema from a sample spread over the collection; with `at` (ISO text) as it was then, which needs
     * history. */
    async jsonSchema(scope: Scope, options: { sample?: number; at?: string } = {}) {
      record(options, "options");
      const n = int(options.sample, "sample", 1, 10_000, 1000);
      const at = options.at ? new Date(text(options.at, "at")) : undefined;
      if (at && Number.isNaN(at.getTime())) throw new TypeError("at must be an ISO date");
      return coll<{ schema: JsonSchema | null; sampled: number; total: number; at: Date | null }>(
        scope,
        async (d, name) => {
          const r = await analyzeSchema(d.collection(name) as never, { sample: n, title: scope.bucket, ...(at ? { at } : {}) });
          return { schema: r.schema, sampled: r.sampled, total: r.total, at: r.at ?? null };
        },
        () => ({ schema: null, sampled: 0, total: 0, at: null }),
      );
    },
    /** Distinct values of a field in a sample (the query bar's suggestions). */
    async values(scope: Scope, field: string, sample?: number) {
      if (typeof field !== "string" || !field) throw new TypeError("field must be a name");
      const n = int(sample, "sample", 1, 10_000, 300);
      return coll(
        scope,
        async (d, name) => {
          const docs = (await d.collection(name).find({ limit: n } as never)) as unknown as Doc[];
          return [...new Set(docs.map((doc) => getPath(doc, field)).filter((v) => v !== undefined && typeof v !== "object"))].slice(0, 50);
        },
        () => [],
      );
    },
    async stats(scope: DbScope) {
      return db.database(
        dbScope(scope),
        async (d) => {
          const s = (await d.stats()) as unknown as Doc;
          return {
            revision: String(s.revision ?? ""),
            bytes: (s.committedBytes ?? null) as number | null,
            entries: (s.storedEntries ?? null) as number | null,
            durability: (s.durability ?? null) as string | null,
          };
        },
        () => ({ revision: "", bytes: 0, entries: 0, durability: null }),
      );
    },
  };

  /** The routes' side, not RPC: files are larger than an RPC body may be. */
  const files = {
    /** A collection's documents (the filter's, in the sort's order) as a file. */
    async exportCollection(scope: Scope, spec: ExportSpec) {
      if (!FORMATS.includes(spec.format) || !COMPRESSIONS.includes(spec.compression)) throw new TypeError("Unknown format or compression");
      return coll(
        scope,
        async (d, name) => {
          const c = d.collection(name);
          const docs = (await c.find((await request(c, spec)) as never)) as unknown as Doc[];
          return { bytes: compress(new TextEncoder().encode(encode(docs, spec.format)), spec.compression), count: docs.length };
        },
        () => ({ bytes: compress(new TextEncoder().encode(encode([], spec.format)), spec.compression), count: 0 }),
      );
    },
    /** The documents of a file, read but not written: their number, the format read and the first few. */
    preview(bytes: Uint8Array, spec: Pick<ImportSpec, "format" | "compression">) {
      const raw = new TextDecoder().decode(decompress(bytes, spec.compression));
      const docs = decode(raw, spec.format);
      // As Extended JSON objects, because the route answers in JSON, which has no BigInt or Date.
      return { count: docs.length, format: spec.format ?? sniff(raw), sample: docs.slice(0, 3).map((d) => JSON.parse(stringify(d, 0)) as Doc) };
    },
    /** Writes a file's documents into a collection, 1,000 per transaction; returns how many. */
    async importCollection(scope: Scope, bytes: Uint8Array, spec: ImportSpec) {
      if (spec.mode !== "insert" && spec.mode !== "upsert") throw new TypeError("mode must be insert or upsert");
      const docs = decode(new TextDecoder().decode(decompress(bytes, spec.compression)), spec.format);
      await api.createCollection(scope);
      return bulk(scope, docs, spec.mode);
    },
    /** The tenant's database as defuss-db's Brotli archive, streamed. First the archive's `bp_names` collection is
     * brought up to date with the catalog's names of its collections, so an import elsewhere can name them again:
     * encoded names cannot be read back. The stream holds the pool's lease until it ends, so the handle cannot be
     * evicted under it, and each chunk waits for the reader (backpressure). Why not export(): it buffers the whole
     * archive and stops at 64 MiB. */
    async exportDatabase(scope: DbScope): Promise<ReadableStream<Uint8Array>> {
      const s = dbScope(scope);
      const listed = await names(s);
      const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
      const out = writable.getWriter();
      let started: () => void;
      const ready = new Promise<void>((done) => (started = done));
      const streaming = db.database(s, async (d) => {
        await d.transaction(async (tx) => {
          const map = tx.collection(NAMES);
          await map.deleteMany({});
          for (const name of listed) await map.put({ id: component(name), name } as never);
        });
        started();
        for await (const chunk of d.exportStream({ quality: 4 } as never)) await out.write(chunk);
        await out.close();
      });
      // A failure before the first byte fails the call; a later one aborts the stream the reader holds.
      await Promise.race([ready, streaming]);
      streaming.catch((error) => out.abort(error).catch(() => {}));
      return readable;
    },
    /** Imports a database archive into the tenant's database: into an empty one, or merged with a conflict rule. */
    async importDatabase(scope: DbScope, archive: AsyncIterable<Uint8Array> | Uint8Array, options: { mode: "empty" | "merge"; conflicts?: "error" | "replace" | "skip" }) {
      const s = dbScope(scope);
      if (options.mode !== "empty" && options.mode !== "merge") throw new TypeError("mode must be empty or merge");
      if (options.conflicts !== undefined && !["error", "replace", "skip"].includes(options.conflicts)) throw new TypeError("conflicts must be error, replace or skip");
      const result = await db.database(s, (d) => input(() => d.import(archive as never, { mode: options.mode, conflicts: options.conflicts ?? "error" })));
      const named = await db.database(s, async (d) => {
        const names = ((await d.collection(NAMES).find()) as unknown as { name: string }[]).map((r) => r.name).filter((n) => typeof n === "string");
        const present = new Set(await d.collections());
        // The archive's documents replaced or joined the collections' own without their stamps; its options came too.
        for (const name of names)
          if (present.has(component(name))) {
            await remember(d, component(name));
            await restamp(d, component(name));
          }
        return names;
      });
      for (const name of named) await note({ ...s, bucket: name });
      return { ...result, collections: named.length };
    },
  };
  return { api, files };
}
export type ExplorerApi = ReturnType<typeof createExplorer>["api"];
