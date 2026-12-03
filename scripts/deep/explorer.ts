/** VERIFIED: run once over RPC by scripts/deep/run.ts. The admin console's Database Explorer namespace and the app
 * lifecycle, as a plain defuss-rpc client typed with `BackplaneApi` calls them with the root key: every `explorer`
 * method on a collection of the suite's tenant, and `apps.remove` on an app the scenario writes for that purpose, and
 * every `tenants` and `structure` method on an app of its own with a `default` tenant. The
 * typed client has no handles for them, because only the console uses them. The file routes behind a session
 * (`/admin/db/transfer`, `/admin/apps/image`) run in scripts/e2e-admin.ts. */
import { createRpcContext } from "defuss-rpc/client";
import type { BackplaneApi } from "defuss-backplane/client";
import { recorded } from "./drivers.ts";
import { assert, type Ctx } from "./kit.ts";

/** The fault code of a plain defuss-rpc call. */
const refused = (call: Promise<unknown>) =>
  call.then(
    () => "OK",
    (e: { body?: string }) => (e?.body ? (JSON.parse(e.body) as { code: string }).code : String(e)),
  );

export async function explorerScenario({ app, tenant, bucket, step }: Ctx, run: string) {
  const plain = await createRpcContext({
    baseUrl: "http://127.0.0.1:" + (process.env.PORT ?? 43127),
    headers: { Authorization: "Bearer " + process.env.API_KEY },
  }).getRpcClient<BackplaneApi>();
  const x = recorded("explorer", plain.explorer);
  const apps = recorded("apps", plain.apps);
  const db = { app, tenant };
  const at = { ...db, bucket };
  await step("a collection is created with history and timestamps and listed with its counts", async () => {
    assert.equal(await x.createCollection(at, { history: true, timestamps: false }), bucket);
    assert.deepEqual(await x.collectionOptions(at), { history: true, timestamps: false });
    assert.deepEqual(await x.enableOption(at, "timestamps"), { history: true, timestamps: true });
    const docs = Array.from({ length: 12 }, (_, i) => ({ id: "d" + i, n: i, city: i % 2 ? "Berlin" : "Paris", at: new Date(Date.UTC(2026, 0, 1 + i)) }));
    assert.equal(await x.insertMany(at, docs), 12);
    assert.equal(typeof (await x.insert(at, { n: 99, city: "Rome" })), "string");
    const listed = (await x.collections(db)).find((c) => c.name === bucket);
    assert.deepEqual(listed, { name: bucket, count: 13, indexes: 0, history: true, timestamps: true });
    assert.ok(((await x.stats(db)).entries ?? 0) > 0);
  });
  await step("a query page explains itself; an index changes the access path", async () => {
    const page = await x.find(at, { filter: "{ city: 'Berlin' }", sort: "{ n: -1 }", project: "{ n: 1 }", limit: 2 });
    assert.equal(page.total, 6);
    assert.deepEqual(page.rows[0], { id: "d11", n: 11 });
    assert.equal(page.access, "scan");
    assert.equal(await x.createIndex(at, { name: "by_city", fields: ["city"] }), "by_city");
    assert.deepEqual((await x.indexes(at)).map((i) => i.name), ["by_city"]);
    assert.equal((await x.find(at, { filter: "{ city: 'Berlin' }" })).index, "by_city");
    assert.equal((await x.findAll(at, { sort: "{ n: 1 }" })).rows.length, 13);
    assert.equal(await x.dropIndex(at, "by_city"), true);
    assert.equal(await refused(x.find(at, { filter: "{ n: { $nope: 1 } }" })), "INVALID_ARGUMENT");
  });
  await step("documents are read, replaced, patched, deleted, restored and deleted by filter", async () => {
    assert.equal((await x.get(at, "d1"))?.n, 1);
    assert.equal(await x.put(at, { id: "d1", n: 100 }), "d1");
    assert.equal(await x.update(at, "d1", { n: 101 }), true);
    assert.equal(await x.remove(at, "d1"), true);
    assert.deepEqual((await x.history(at, "d1")).map((v) => v.kind).slice(0, 2), ["delete", "put"]);
    assert.equal(await x.restore(at, "d1"), true);
    assert.equal((await x.get(at, "d1"))?.n, 101);
    assert.equal(await x.deleteMany(at, "{ city: 'Paris' }"), 6);
  });
  await step("schema, JSON Schema, field values and an aggregation describe the collection", async () => {
    assert.ok((await x.schema(at)).fields.some((f) => f.path === "city"));
    assert.equal((await x.jsonSchema(at, { sample: 100 })).total, 7);
    assert.ok((await x.values(at, "city")).includes("Berlin"));
    // The Berlin documents of January that still hold a date: d1 lost its fields to the whole-document put above, and
    // the Rome one never had one, so the filter leaves both out.
    const agg = await x.aggregate(at, { filter: "{ at: { $exists: true } }", groupBy: [{ field: "at", by: "month" }], measures: [{ op: "count" }, { op: "max", field: "n" }], order: "key" });
    assert.equal(agg.rows.length, 1);
    assert.deepEqual(agg.rows[0]!.values, [5, 11]);
  });
  await step("a dropped collection is emptied and no longer listed", async () => {
    assert.equal(await x.dropCollection(at), true);
    assert.equal((await x.collections(db)).some((c) => c.name === bucket), false);
  });
  await step("an app is deleted with its data; an unknown one is NOT_FOUND", async () => {
    const gone = { app: app + "-gone-" + run, tenant, bucket: "docs" };
    await x.insert(gone, { id: "only" });
    assert.deepEqual(await apps.remove(gone.app), { removed: true });
    assert.equal(await x.get(gone, "only"), null);
    assert.equal(await refused(apps.remove(gone.app)), "NOT_FOUND");
  });
  await step("a new tenant mirrors default's structure, follows its changes, and renames with its data", async () => {
    const mirror = app + "-mirror-" + run;
    const tenants = recorded("tenants", plain.tenants);
    const structure = recorded("structure", plain.structure);
    const of = (t: string, b = "orders") => ({ app: mirror, tenant: t, bucket: b });
    await x.createCollection(of("default"), { history: true });
    await x.createIndex(of("default"), { name: "by_total", fields: ["total"] });
    await x.insert(of("default"), { id: "o1", total: 1 });
    const made = await tenants.create({ app: mirror, tenant: "b" });
    assert.deepEqual(made.added, ["db:orders"]);
    assert.equal(await refused(tenants.create({ app: mirror, tenant: "b" })), "ALREADY_EXISTS");
    assert.deepEqual((await x.collections({ app: mirror, tenant: "b" })).map((c) => [c.name, c.count, c.indexes, c.history]), [["orders", 0, 1, true]]);
    await x.createCollection(of("default", "items"));
    for (let i = 0; !(await x.collections({ app: mirror, tenant: "b" })).some((c) => c.name === "items"); i++) {
      assert.ok(i < 200, "default's new collection reaches tenant b");
      await new Promise((r) => setTimeout(r, 50));
    }
    const status = await structure.status({ app: mirror, tenant: "b" });
    assert.deepEqual([status.mirrors, status.inherited, status.departures, status.collisions], [true, ["db:items", "db:orders"], [], []]);
    assert.deepEqual((await structure.reconcile({ app: mirror, tenant: "b" })).map((r) => [r.tenant, r.collisions]), [["b", []]]);
    assert.equal((await tenants.rename({ app: mirror, tenant: "b" }, "c")).tenant, "c");
    assert.deepEqual((await structure.status({ app: mirror, tenant: "c" })).inherited, ["db:items", "db:orders"]);
    assert.deepEqual(await apps.remove(mirror), { removed: true });
  });
}
