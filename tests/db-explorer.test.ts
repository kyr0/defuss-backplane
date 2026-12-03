import { test, expect } from "bun:test";
import { randomBytes } from "node:crypto";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { createRpcContext } from "defuss-rpc/client";
import type { BackplaneApi } from "../src/api.js";
import { start } from "./daemon.js";

const PASSWORD = "correct horse battery staple";
const shop = { app: "shop", tenant: "acme" };
const at = (bucket: string) => ({ ...shop, bucket });
/** The fault code of a plain defuss-rpc call, or OK. */
const code = (promise: Promise<unknown>) =>
  promise.then(
    () => "OK",
    (e: { body?: string }) => (e?.body ? (JSON.parse(e.body) as { code: string }).code : String(e)),
  );

async function daemon() {
  const started = await start({ BACKPLANE_AUTH_MASTER_KEY: randomBytes(32).toString("base64url") });
  const url = started.daemon.url;
  const root = await createRpcContext({ baseUrl: url, headers: started.headers }).getRpcClient<BackplaneApi>();
  await root.admins.create({ email: "ops@example.test", password: PASSWORD, admin: true });
  const login = await fetch(url + "/admin/auth/login", {
    method: "POST",
    headers: { Origin: url, "content-type": "application/json" },
    body: JSON.stringify({ email: "ops@example.test", password: PASSWORD, tenantId: "_backplane" }),
  });
  const token = ((await login.json()) as { accessToken: string }).accessToken;
  /** The console's file route as the browser calls it. */
  const transfer = (query: Record<string, string>, init: RequestInit = {}) =>
    fetch(url + "/admin/db/transfer?" + new URLSearchParams(query), {
      ...init,
      headers: { Authorization: "Bearer " + token, ...(init.method === "POST" ? { Origin: url } : {}) },
    });
  return { ...started, root, transfer, token, url };
}

test("the explorer creates, lists, queries, explains, edits and drops collections, keeping revision stamps", async () => {
  const { root, stop } = await daemon();
  try {
    const x = root.explorer;
    expect(await x.collections(shop)).toEqual([]);
    expect(await x.createCollection(at("orders"), { history: true, timestamps: true })).toBe("orders");
    expect(await x.collections(shop)).toEqual([{ name: "orders", count: 0, indexes: 0, history: true, timestamps: true }]);
    const docs = Array.from({ length: 30 }, (_, i) => ({ id: "o" + String(i).padStart(2, "0"), total: i * 10, city: i % 2 ? "Berlin" : "Paris", tags: i % 3 ? [] : ["gift"] }));
    expect(await x.insertMany(at("orders"), docs)).toBe(30);
    const id = await x.insert(at("orders"), { total: 999, city: "Rome" });
    expect(typeof id).toBe("string");

    // A page with total, explain and projection; the filter, sort and projection are typed as in the shell.
    const page = await x.find(at("orders"), { filter: "{ city: 'Berlin' }", sort: "{ total: -1 }", project: "{ total: 1 }", limit: 5 });
    expect(page.total).toBe(15);
    expect(page.rows).toHaveLength(5);
    expect(page.rows[0]).toEqual({ id: "o29", total: 290 });
    expect(page.access).toBe("scan");
    expect(typeof page.ms).toBe("number");
    expect((await x.findAll(at("orders"), { filter: "{ tags: 'gift' }" })).rows).toHaveLength(10);

    // An index makes the same equality filter an index access.
    expect(await x.createIndex(at("orders"), { name: "by_city", fields: ["city"] })).toBe("by_city");
    expect((await x.indexes(at("orders"))).map((i) => i.name)).toEqual(["by_city"]);
    const indexed = await x.find(at("orders"), { filter: "{ city: 'Berlin' }" });
    expect([indexed.access, indexed.index]).toEqual(["equality", "by_city"]);
    expect(await x.dropIndex(at("orders"), "by_city")).toBe(true);

    // An edit in the console changes the document's revision, so an app's stale token loses.
    const before = await root.db.getVersioned(at("orders"), "o01");
    expect(await x.update(at("orders"), "o01", { total: 11 })).toBe(true);
    expect(await code(root.db.update(at("orders"), "o01", { total: 12 }, { ifRevision: (before as { revision: string }).revision }))).toBe("REVISION_CONFLICT");
    const edited = await root.db.getVersioned(at("orders"), "o01");
    expect(await x.put(at("orders"), { ...((await x.get(at("orders"), "o01")) as object), id: "o01", note: "whole" })).toBe("o01");
    expect((await root.db.getVersioned(at("orders"), "o01") as { revision: string }).revision).not.toBe((edited as { revision: string }).revision);

    // History: versions newest first, restore after a delete, with a fresh stamp.
    expect(await x.remove(at("orders"), "o01")).toBe(true);
    expect((await root.db.getVersioned(at("orders"), "o01")).found).toBe(false);
    expect((await x.history(at("orders"), "o01")).map((v) => v.kind)).toEqual(["delete", "put", "put", "put"]);
    expect(await x.restore(at("orders"), "o01")).toBe(true);
    expect((await root.db.getVersioned(at("orders"), "o01")).found).toBe(true);
    expect(((await x.get(at("orders"), "o01")) as { _createdAt?: unknown })._createdAt).toBeInstanceOf(Date);

    // deleteMany removes the documents and their stamps.
    expect(await x.deleteMany(at("orders"), "{ city: 'Paris' }")).toBe(15);
    expect((await root.db.getVersioned(at("orders"), "o00")).found).toBe(false);

    // Schema, JSON Schema, values, aggregation and stats.
    const schema = await x.schema(at("orders"));
    expect(schema.fields.find((f) => f.path === "total")?.types).toEqual({ number: 16 });
    expect((await x.jsonSchema(at("orders"))).total).toBe(16);
    expect(await x.values(at("orders"), "city")).toEqual(expect.arrayContaining(["Berlin", "Rome"]));
    const agg = await x.aggregate(at("orders"), { groupBy: ["city"], measures: [{ op: "count" }, { op: "sum", field: "total" }] });
    expect(agg.rows[0]).toEqual({ keys: ["Berlin"], values: [15, 2251] });
    expect((await x.stats(shop)).entries).toBeGreaterThan(0);

    // Options of a plain collection, turned on one way.
    await x.createCollection(at("notes"));
    expect(await x.collectionOptions(at("notes"))).toEqual({ history: false, timestamps: false });
    expect(await x.enableOption(at("notes"), "timestamps")).toEqual({ history: false, timestamps: true });

    // Drop empties the collection, forgets its name and keeps the others.
    expect(await x.dropCollection(at("notes"))).toBe(true);
    expect((await x.collections(shop)).map((c) => c.name)).toEqual(["orders"]);

    // The caller's mistakes.
    expect(await code(x.find(at("orders"), { filter: "{ total: { $nope: 1 } }" }))).toBe("INVALID_ARGUMENT");
    expect(await code(x.history(at("notes"), "n1"))).toBe("INVALID_ARGUMENT");
    expect(await code(x.createIndex(at("orders"), { name: "", fields: ["a"] }))).toBe("INVALID_ARGUMENT");
    expect(await code(x.aggregate(at("orders"), { groupBy: [], measures: [{ op: "sum" }] }))).toBe("INVALID_ARGUMENT");
    expect(await code(x.insert(at("orders"), { id: "o03" }))).toBe("ALREADY_EXISTS");
    expect(await code(x.collections({ app: "_x", tenant: "t" }))).toBe("INVALID_ARGUMENT");
  } finally {
    await stop();
  }
});

test("an index builds over 30,000 documents", async () => {
  const { root, stop } = await daemon();
  try {
    const docs = Array.from({ length: 30_000 }, (_, i) => ({ n: i, kind: ["a", "b", "c"][i % 3] }));
    for (let i = 0; i < docs.length; i += 5000) await root.explorer.insertMany(at("events"), docs.slice(i, i + 5000));
    expect(await root.explorer.createIndex(at("events"), { name: "by_kind", fields: ["kind"] })).toBe("by_kind");
  } finally {
    await stop();
  }
}, 120_000);

test("a bot reaches the explorer only in its own app", async () => {
  const { root, url, stop } = await daemon();
  try {
    const { key } = (await root.bots.create({ name: "shop-bot", apps: ["shop"] })) as { key: string };
    const bot = await createRpcContext({ baseUrl: url, headers: { Authorization: "ApiKey " + key } }).getRpcClient<BackplaneApi>();
    expect(await code(bot.explorer.collections(shop))).toBe("OK");
    expect(await code(bot.explorer.collections({ app: "other", tenant: "acme" }))).toBe("FORBIDDEN");
  } finally {
    await stop();
  }
});

test("the transfer route exports and imports collections in every format and compression, and whole databases", async () => {
  const { root, transfer, token, url, stop } = await daemon();
  try {
    const docs = [
      { id: "a", n: 1, at: new Date("2026-01-02T00:00:00Z"), nested: { x: "y" } },
      { id: "b", n: 2, at: new Date("2026-02-03T00:00:00Z"), nested: { x: "z" } },
    ];
    await root.explorer.insertMany(at("src"), docs);
    for (const format of ["json", "ndjson", "csv"])
      for (const compression of ["none", "gzip", "brotli"]) {
        const out = await transfer({ ...at("src"), format, compression, sort: "{ id: 1 }" });
        expect(out.status).toBe(200);
        expect(out.headers.get("x-count")).toBe("2");
        const bytes = new Uint8Array(await out.arrayBuffer());
        const plain = compression === "gzip" ? gunzipSync(bytes) : compression === "brotli" ? brotliDecompressSync(bytes) : bytes;
        expect(new TextDecoder().decode(plain)).toContain(format === "csv" ? "nested.x" : '"$date"');
        const target = `${format}-${compression}`;
        const preview = await transfer({ ...at(target), format, compression, preview: "1" }, { method: "POST", body: bytes });
        expect(((await preview.json()) as { count: number }).count).toBe(2);
        expect(await root.explorer.collections(shop).then((c) => c.some((x) => x.name === target))).toBe(false);
        const imported = await transfer({ ...at(target), format, compression, mode: "insert" }, { method: "POST", body: bytes });
        expect(await imported.json()).toEqual({ imported: 2 });
        expect(await root.explorer.get(at(target), "a")).toEqual(docs[0]);
      }
    // A file far past the 1 MiB RPC limit imports through the route.
    const big = new TextEncoder().encode(Array.from({ length: 50_000 }, (_, i) => JSON.stringify({ id: "d" + i, pad: "x".repeat(90) })).join("\n"));
    expect(big.length).toBeGreaterThan(5 * 1024 * 1024);
    expect(await (await transfer({ ...at("big"), format: "ndjson" }, { method: "POST", body: big })).json()).toEqual({ imported: 50_000 });
    // A preview of documents with a BigInt and a Date answers, as Extended JSON.
    const typed = new TextEncoder().encode('{"id":"t","n":{"$numberLong":"9007199254740993"},"at":{"$date":"2026-01-02T00:00:00Z"}}\n');
    const typedPreview = await transfer({ ...at("typed"), preview: "1" }, { method: "POST", body: typed });
    expect(typedPreview.status).toBe(200);
    expect(((await typedPreview.json()) as { sample: unknown[] }).sample).toEqual([{ id: "t", n: { $numberLong: "9007199254740993" }, at: { $date: "2026-01-02T00:00:00.000Z" } }]);
    // Insert refuses a known id; upsert replaces it.
    const ndjson = new TextEncoder().encode('{"id":"a","n":5}\n');
    expect((await transfer({ ...at("src"), mode: "insert" }, { method: "POST", body: ndjson })).status).toBe(409);
    expect(await (await transfer({ ...at("src"), mode: "upsert" }, { method: "POST", body: ndjson })).json()).toEqual({ imported: 1 });
    expect(await root.explorer.get(at("src"), "a")).toEqual({ id: "a", n: 5 });

    // A database archive carries its collections, their documents and names into another tenant.
    await root.explorer.createIndex(at("src"), { name: "by_n", fields: ["n"] });
    const archive = new Uint8Array(await (await transfer({ ...shop, database: "1" })).arrayBuffer());
    expect(archive.length).toBeGreaterThan(0);
    const other = { app: "shop", tenant: "copy" };
    const restored = await transfer({ ...other, database: "1", mode: "empty" }, { method: "POST", body: archive });
    expect(restored.status).toBe(200);
    expect((await root.explorer.collections(other)).find((c) => c.name === "src")).toEqual({ name: "src", count: 2, indexes: 1, history: false, timestamps: false });
    expect((await root.db.getVersioned({ ...other, bucket: "src" }, "a")).found).toBe(true);
    // Into an empty database only; merge with skip keeps what is there.
    expect((await transfer({ ...other, database: "1", mode: "empty" }, { method: "POST", body: archive })).status).toBe(400);
    expect((await transfer({ ...other, database: "1", mode: "merge", conflicts: "skip" }, { method: "POST", body: archive })).status).toBe(200);

    // The route wants a session, an allowed origin for writes, and a scope.
    expect((await fetch(url + "/admin/db/transfer?app=shop&tenant=acme&database=1")).status).toBe(401);
    expect(
      (await fetch(url + "/admin/db/transfer?app=shop&tenant=acme&bucket=src", { method: "POST", headers: { Authorization: "Bearer " + token, Origin: "http://evil.test" }, body: ndjson })).status,
    ).toBe(403);
    expect((await transfer({ ...shop })).status).toBe(400);
  } finally {
    await stop();
  }
}, 60_000);

test("reading a collection's options writes nothing, and changes outside stamped writes refresh the stamps", async () => {
  const { root, stop, transfer } = await daemon();
  try {
    await root.explorer.createCollection(at("plain"), {});
    await root.explorer.insert(at("plain"), { id: "p", n: 1 });
    // Listing and reading options leave the database revision alone, and do not create a missing collection.
    const before = (await root.explorer.stats(shop)).revision;
    for (let i = 0; i < 3; i++) await root.explorer.collections(shop);
    expect(await root.explorer.collectionOptions(at("ghost"))).toEqual({ history: false, timestamps: false });
    expect((await root.explorer.stats(shop)).revision).toBe(before);
    expect((await root.explorer.collections(shop)).map((c) => c.name)).toEqual(["plain"]);

    // Timestamps rewrite every document, so a token from before fails.
    const old = await root.db.getVersioned(at("plain"), "p");
    expect(await root.explorer.enableOption(at("plain"), "timestamps")).toEqual({ history: false, timestamps: true });
    expect(await root.explorer.collectionOptions(at("plain"))).toEqual({ history: false, timestamps: true });
    expect(await code(root.db.update(at("plain"), "p", { n: 2 }, { ifRevision: (old as { revision: string }).revision }))).toBe("REVISION_CONFLICT");

    // An archive merged back with replace brings back an old document and its old stamp; the merge restamps, so
    // a token from the archive's time does not win over the merged document.
    const archive = new Uint8Array(await (await transfer({ ...shop, database: "1" })).arrayBuffer());
    const archived = (await root.db.getVersioned(at("plain"), "p")) as { revision: string };
    await root.db.update(at("plain"), "p", { n: 5 });
    expect((await transfer({ ...shop, database: "1", mode: "merge", conflicts: "replace" }, { method: "POST", body: archive })).status).toBe(200);
    expect(await code(root.db.update(at("plain"), "p", { n: 6 }, { ifRevision: archived.revision }))).toBe("REVISION_CONFLICT");

    // A save from the console refuses a document an app changed since the console loaded it.
    const loaded = (await root.explorer.get(at("plain"), "p"))!;
    await root.db.update(at("plain"), "p", { n: 3 });
    const edited = { ...loaded, n: 4 } as Record<string, unknown>;
    delete edited._createdAt;
    delete edited._updatedAt;
    expect(await code(root.explorer.put(at("plain"), edited, loaded))).toBe("REVISION_CONFLICT");
    expect(await code(root.explorer.put(at("plain"), edited, (await root.explorer.get(at("plain"), "p"))!))).toBe("OK");
  } finally {
    await stop();
  }
}, 60_000);
