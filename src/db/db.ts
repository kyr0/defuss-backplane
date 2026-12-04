/** VERIFIED: Document buckets are defuss-db collections. Each document's revision token lives in a companion collection written in the same native transaction. */
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { createFileBackend } from "defuss-dbsonl/server";
import { analyzeSchema, openDatabase, type JsonSchema } from "defuss-db";
import { findMongo, mongoRequest, QueryError, type MongoDocument } from "defuss-db/mongo";
import type {
  Database,
  Document,
  FindRequest,
  PrimaryKey,
  SearchIndexDefinition,
} from "defuss-db";
import { BackplaneError } from "../core/errors.js";
import { HandlePool } from "../core/pool.js";
import { address, checkedId, record, type Scope } from "../core/scope.js";
import { containsStore, directory } from "../core/storage.js";
import {
  options,
  checkRevision,
  legacyRevision,
  missing,
  type WriteOptions,
  type Versioned,
} from "../core/revisions.js";

export type Row = Document & Record<string, unknown>;
export type InputRow = Record<string, unknown> & { id?: PrimaryKey };
export type Query = Pick<
  FindRequest,
  "filters" | "sorters" | "offset" | "limit"
> & { projection?: string[] };
/** A search: words, or `{ text, vector?, language? }`. A vector or hybrid index needs `vector`; `language`, a BCP 47 tag
 * such as `de`, weighs the fields of that language higher. */
export type SearchQuery = string | { text: string; vector?: number[]; language?: string };
/** `lexical` tunes the word match: `prefix` also matches the last word's beginning, `fuzzy` allows 1 or 2 edits (true:
 * by word length), `operator` "all" needs every word. */
export type SearchRequest = Pick<Query, "filters" | "offset" | "limit" | "projection"> & {
  lexical?: { prefix?: boolean; fuzzy?: boolean | 0 | 1 | 2; operator?: "any" | "all" };
};
/** One ranked hit; `signals` name the sources that found it, each with its own score and rank (lexical and, in a
 * hybrid index, vector). */
export type SearchHit = { id: PrimaryKey; score: number; rank: number; signals: Record<string, { score?: number; rank?: number }>; document: Partial<Row> };

function lexicalOptions(value: unknown) {
  if (value === undefined) return undefined;
  record(value, "lexical");
  const { prefix, fuzzy, operator, ...rest } = value as NonNullable<SearchRequest["lexical"]>;
  if (Object.keys(rest).length) throw new TypeError("lexical takes prefix, fuzzy and operator");
  if (prefix !== undefined && typeof prefix !== "boolean") throw new TypeError("lexical.prefix must be a boolean");
  if (fuzzy !== undefined && typeof fuzzy !== "boolean" && fuzzy !== 0 && fuzzy !== 1 && fuzzy !== 2)
    throw new TypeError("lexical.fuzzy must be a boolean, 0, 1 or 2");
  if (operator !== undefined && operator !== "any" && operator !== "all") throw new TypeError('lexical.operator must be "any" or "all"');
  return { ...(prefix === undefined ? {} : { prefix }), ...(fuzzy === undefined ? {} : { fuzzy }), ...(operator === undefined ? {} : { operator }) };
}
export type { SearchIndexDefinition };

/** `row` with only the `projection` fields it has; the whole row without a projection. */
function project(row: Row, projection: string[] | undefined) {
  return projection ? Object.fromEntries(projection.filter((k) => Object.hasOwn(row, k)).map((k) => [k, row[k]])) : row;
}
/** The checks a query and a search share: a page of 0 to 1,000, filters as an array, projection as field names. */
function paging(limit: unknown, offset: unknown, filters: unknown, projection: unknown) {
  if (!Number.isSafeInteger(limit) || (limit as number) < 0 || (limit as number) > 1000 || !Number.isSafeInteger(offset) || (offset as number) < 0)
    throw new TypeError("Query requires limit 0..1000 and a nonnegative offset");
  if (projection !== undefined && (!Array.isArray(projection) || !projection.every((k) => typeof k === "string")))
    throw new TypeError("projection must be an array of field names");
  if (filters !== undefined && !Array.isArray(filters)) throw new TypeError("filters must be an array");
}
/** defuss-db reports both an unknown search index and another definition under a taken name as SCHEMA_MISMATCH;
 * the call tells which one it was, so the caller gets NOT_FOUND or ALREADY_EXISTS. */
async function searching<R>(work: () => Promise<R>, mismatch: "NOT_FOUND" | "ALREADY_EXISTS") {
  try {
    return await work();
  } catch (error) {
    if ((error as { code?: unknown }).code === "SCHEMA_MISMATCH") throw new BackplaneError(mismatch, (error as Error).message);
    throw error;
  }
}
/** A Mongo-style read: `filter`, `sort` and `projection` as documents or their shell / Extended JSON text, as
 * defuss-db/mongo reads them. */
export type MongoFind = { filter?: MongoDocument; sort?: MongoDocument; projection?: MongoDocument; skip?: number; limit?: number };
/** A collection's inferred JSON Schema, the documents sampled for it and how many it holds. */
export type DbSchema = { schema: JsonSchema | null; sampled: number; total: number };
type Stamp = { id: PrimaryKey; token: string };
/** What `version` reads from a snapshot or a transaction. VERIFIED by tsc: defuss-db 3.3.0 overloads `collection` for
 * `_collections`, and TypeScript resolves no overload of a method called on the union of the two classes. */
type Reader = { collection(name: string): { get(id: PrimaryKey): Promise<unknown> } };

/** The companion revision collection. No encoded bucket name contains `_`, so no bucket can address it, and the
 * longest stamp name holds 61 of defuss-db's 64 code units. */
export function stampName(name: string) {
  return name + "_rev";
}
/** A fresh revision token for a document that a write just changed. */
export const freshStamp = (id: PrimaryKey): Stamp => ({ id, token: randomUUID() });
export type { Stamp };

/** The transaction budget every database opens with. VERIFIED by probe on 2026-11-30: with defuss-db's default
 * (10,000 operations) an index build over 30,000 documents fails with "Transaction capacity exceeded"; the admin
 * console builds indexes over whole collections. The numbers are the Database Explorer's (defuss-shadcn ops.ts). */
const OPEN_LIMITS = { maxTransactionOperations: 500_000, maxTransactionBytes: 512 * 1024 * 1024 };

export function createDb(root: string) {
  const stores = new HandlePool(
    async (path, create) =>
      openDatabase(
        await createFileBackend(create ? await directory(path) : path),
        { create, ...OPEN_LIMITS },
      ),
    32,
    containsStore,
  );
  /** Runs `work` on the bucket's collection in the tenant's one database. An encoded bucket name fits a defuss-db
   * collection name, so it is the collection name. */
  function collection<R>(
    scope: Scope,
    work: (db: Database, name: string) => Promise<R>,
    absent?: () => R,
  ) {
    const { tenant, bucket } = address(root, scope);
    return stores.use(
      join(tenant, "db", "main"),
      (db) => work(db, bucket),
      absent,
    );
  }
  /** VERIFIED: A document written before 0.2 has no stamp. Its token derives from the scope, the typed ID and the
   * database identity, so it stays stable across reads and differs between databases holding the same ID. */
  async function version(
    view: Reader,
    name: string,
    id: PrimaryKey,
    scope: Scope,
    storeId: string,
  ): Promise<Versioned<Row>> {
    const value = (await view.collection(name).get(id)) as Row | undefined;
    if (value === undefined) return missing();
    const stamp = (await view.collection(stampName(name)).get(id)) as Stamp | undefined;
    return {
      found: true,
      value,
      revision: stamp?.token ?? legacyRevision(scope, id, storeId),
    };
  }
  /** Updates with `patch` (the whole document when `replace`), or deletes when it is undefined. The revision check and the write share one transaction.
   * VERIFIED: in the packed race test, exactly one of two writers holding the same token succeeds. */
  async function change(
    scope: Scope,
    id: PrimaryKey,
    patch: Record<string, unknown> | undefined,
    settings?: WriteOptions,
    replace = false,
  ) {
    checkedId(id);
    const { ifRevision } = options(settings);
    return collection(
      scope,
      async (store, name) =>
        (
          await store.transaction(async (tx) => {
            if (ifRevision !== undefined)
              checkRevision(
                ifRevision,
                (await version(tx, name, id, scope, store.storeId)).revision,
              );
            const docs = tx.collection<Row>(name);
            const changed =
              patch === undefined
                ? await docs.delete(id)
                : await docs.update(id, replace ? () => ({ ...patch, id }) as Row : patch);
            if (changed) {
              if (patch === undefined)
                await tx.collection<Stamp>(stampName(name)).delete(id);
              else
                await tx
                  .collection<Stamp>(stampName(name))
                  .put({ id, token: randomUUID() });
            }
            return changed;
          })
        ).result,
      () => {
        checkRevision(ifRevision, null);
        return false;
      },
    );
  }
  const api = {
    async insert(scope: Scope, document: InputRow, settings?: WriteOptions) {
      record(document, "document");
      if (document.id !== undefined) checkedId(document.id);
      const { ifRevision } = options(settings);
      if (typeof ifRevision === "string")
        throw new TypeError("Insert accepts only null for ifRevision");
      return collection(
        scope,
        async (store, name) =>
          (
            await store.transaction(async (tx) => {
              const docs = tx.collection<Row>(name);
              // A null token requires absence, so an existing ID is a revision conflict, not a duplicate key.
              if (
                ifRevision === null &&
                document.id !== undefined &&
                (await docs.has(document.id))
              )
                checkRevision(null, "present");
              const id = await docs.insert(document);
              await tx
                .collection<Stamp>(stampName(name))
                .put({ id, token: randomUUID() });
              return id;
            })
          ).result,
      );
    },
    async get(scope: Scope, id: PrimaryKey) {
      checkedId(id);
      return collection(
        scope,
        async (store, name) =>
          (await store.collection<Row>(name).get(id)) ?? null,
        () => null,
      );
    },
    async getVersioned(scope: Scope, id: PrimaryKey) {
      checkedId(id);
      return collection(
        scope,
        async (store, name) => {
          const snapshot = await store.snapshot();
          try {
            return await version(snapshot, name, id, scope, store.storeId);
          } finally {
            await snapshot.close();
          }
        },
        missing,
      );
    },
    async update(
      scope: Scope,
      id: PrimaryKey,
      patch: Record<string, unknown>,
      settings?: WriteOptions,
    ) {
      record(patch, "patch");
      if (Object.hasOwn(patch, "id"))
        throw new TypeError("A patch cannot change the document ID");
      return change(scope, id, patch, settings);
    },
    async delete(scope: Scope, id: PrimaryKey, settings?: WriteOptions) {
      return change(scope, id, undefined, settings);
    },
    /** Puts `document` in place of the stored one, so fields it lacks are gone; false when no document has `id`. */
    async replace(scope: Scope, id: PrimaryKey, document: Record<string, unknown>, settings?: WriteOptions) {
      record(document, "document");
      if (Object.hasOwn(document, "id") && document.id !== id)
        throw new TypeError("A replacement cannot change the document ID");
      return change(scope, id, document, settings, true);
    },
    async query(scope: Scope, request: Query = {}) {
      record(request, "request");
      const { filters, sorters, offset = 0, limit = 100, projection } = request;
      if (
        Object.keys(request).some(
          (k) =>
            !["filters", "sorters", "offset", "limit", "projection"].includes(
              k,
            ),
        )
      )
        throw new TypeError("Unsupported query field");
      paging(limit, offset, filters, projection);
      if (sorters !== undefined && !Array.isArray(sorters)) throw new TypeError("sorters must be an array");
      const rows = await collection(
        scope,
        (store, name) =>
          store.collection<Row>(name).find({ filters, sorters, offset, limit }),
        () => [],
      );
      return { rows: projection ? rows.map((row) => project(row, projection)) : rows };
    },
  };
  /** VERIFIED: tests/db-search.test.ts. Full-text, vector and hybrid search over a bucket with defuss-db's own search
   * indexes: an index persists with the documents and follows every write in the same transaction, so an app keeps no
   * second store to bring in step. The app supplies the vectors. VERIFIED by probe (defuss-db 3.3.0): a hybrid index
   * answers only queries with a vector, so keyword search before an app has embeddings needs a lexical index. */
  const searchApi = {
    /** The bucket's search index definitions; an absent bucket has none. */
    searchIndexes: (scope: Scope) =>
      collection(scope, (store, name) => store.collection<Row>(name).searchIndexes(), () => [] as SearchIndexDefinition[]),
    /** Creates an index; the same definition again changes nothing, another one under a taken name is ALREADY_EXISTS. */
    async createSearchIndex(scope: Scope, definition: SearchIndexDefinition) {
      record(definition, "definition");
      await collection(scope, (store, name) =>
        searching(() => store.collection<Row>(name).createSearchIndex(definition), "ALREADY_EXISTS"),
      );
      return { name: definition.name, kind: definition.kind };
    },
    async dropSearchIndex(scope: Scope, index: string) {
      if (typeof index !== "string") throw new TypeError("index must be a string");
      return { dropped: await collection(scope, (store, name) => store.collection<Row>(name).dropSearchIndex(index), () => false) };
    },
    /** The ranked hits of `query` in `index`, with each document or its `projection`; `filters` restrict the documents
     * before ranking. An unknown index is NOT_FOUND. */
    async search(scope: Scope, index: string, query: SearchQuery, request: SearchRequest = {}) {
      if (typeof index !== "string") throw new TypeError("index must be a string");
      if (typeof query !== "string") record(query, "query");
      record(request, "request");
      if (Object.keys(request).some((k) => !["filters", "offset", "limit", "projection", "lexical"].includes(k)))
        throw new TypeError("Unsupported search field");
      const { filters, offset = 0, limit = 10, projection } = request;
      paging(limit, offset, filters, projection);
      const lexical = lexicalOptions(request.lexical);
      const result = await collection(
        scope,
        (store, name) =>
          searching(
            () =>
              store
                .collection<Row>(name)
                .search(index, query, { limit, offset, ...(filters ? { filter: { filters } } : {}), ...(lexical ? { lexical } : {}) }),
            "NOT_FOUND",
          ),
        () => {
          throw new BackplaneError("NOT_FOUND", `Search index ${index} does not exist.`);
        },
      );
      return {
        kind: result.kind,
        candidates: result.totalCandidates,
        hits: result.hits.map(
          (h): SearchHit => ({
            id: h.id,
            score: h.score,
            rank: h.rank,
            signals: (h.hybrid?.signals as SearchHit["signals"] | undefined) ?? (h.lexical ? { lexical: { score: h.lexical.score, rank: h.lexical.rank } } : {}),
            document: project(h.document, projection),
          }),
        ),
      };
    },
  };
  /** VERIFIED: tests/db-mongo.test.ts runs shell-syntax filters on nested fields and arrays, sorts and projects.
   * A Mongo-style find: defuss-db/mongo translates the filter on the daemon, because a condition on a nested field or
   * an array becomes a `where` expression of the collection's builders, which no client can send. A filter that
   * does not translate is an INVALID_ARGUMENT naming the part. */
  async function find(scope: Scope, request: MongoFind = {}) {
    record(request, "request");
    const { filter, sort, projection, skip = 0, limit = 100 } = request;
    if (Object.keys(request).some((k) => !["filter", "sort", "projection", "skip", "limit"].includes(k)))
      throw new TypeError("Unsupported find field");
    if (!Number.isSafeInteger(limit) || limit < 0 || limit > 1000 || !Number.isSafeInteger(skip) || skip < 0)
      throw new TypeError("find requires limit 0..1000 and a nonnegative skip");
    const rows = await collection(
      scope,
      (store, name) => mongo(() => findMongo<Row>(store.collection<Row>(name), filter, { sort, projection, skip, limit })),
      () => [] as Row[],
    );
    return { rows };
  }
  /** A defuss-db/mongo error as the caller's mistake: it names the part of the query that does not translate. */
  async function mongo<R>(work: () => Promise<R>) {
    try {
      return await work();
    } catch (error) {
      if (error instanceof QueryError) throw new TypeError(error.message);
      throw error;
    }
  }
  /** VERIFIED: tests/db-mongo.test.ts infers the schema of a real collection. The collection's shape as a JSON
   * Schema inferred from up to `sample` documents spread over it; an absent bucket has none. */
  async function schema(scope: Scope, request: { sample?: number } = {}): Promise<DbSchema> {
    record(request, "request");
    const { sample = 500 } = request;
    if (Object.keys(request).some((k) => k !== "sample")) throw new TypeError("Unsupported schema field");
    if (!Number.isSafeInteger(sample) || sample < 1 || sample > 1000) throw new TypeError("schema requires sample 1..1000");
    return collection<DbSchema>(
      scope,
      async (store, name) => {
        const analyzed = await analyzeSchema(store.collection<Row>(name), { sample, title: scope.bucket });
        return { schema: analyzed.schema, sampled: analyzed.sampled, total: analyzed.total };
      },
      () => ({ schema: null, sampled: 0, total: 0 }),
    );
  }
  /** How many documents of the bucket match `filters`, or a Mongo-style `filter`; an absent bucket counts 0. */
  async function count(scope: Scope, request: Pick<Query, "filters"> & { filter?: MongoDocument } = {}) {
    record(request, "request");
    if (Object.keys(request).some((k) => k !== "filters" && k !== "filter")) throw new TypeError("Unsupported count field");
    if (request.filters !== undefined && request.filter !== undefined) throw new TypeError("count takes filters or filter, not both");
    if (request.filters !== undefined && !Array.isArray(request.filters)) throw new TypeError("filters must be an array");
    const total = await collection(
      scope,
      (store, name) => {
        const docs = store.collection<Row>(name);
        if (request.filter === undefined) return docs.count({ filters: request.filters });
        return mongo(() => docs.count(mongoRequest(docs.q, request.filter) as never));
      },
      () => 0,
    );
    return { count: total };
  }
  /** Runs `work` on the tenant's one database; `absent` answers when the tenant has none and `create` is false. The
   * admin console's explorer (explorer.ts) reaches the database through this, so it shares the pool and its limits. */
  function database<R>(scope: { app: string; tenant: string }, work: (db: Database) => Promise<R>, absent?: () => R) {
    const { tenant } = address(root, { ...scope, bucket: "x" });
    return stores.use(join(tenant, "db", "main"), work, absent);
  }
  return { api: { ...api, ...searchApi, find, count, schema }, database, handles: () => stores.stats(),
    exclusive: <R>(prefix: string, work: () => Promise<R>) => stores.exclusive(prefix, work), close: () => stores.close() };
}
