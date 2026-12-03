import { test, expect } from "bun:test";
import { BackplaneError, connectBackplane } from "../src/client.js";
import { start } from "./daemon.js";

const fault = (promise: Promise<unknown>) =>
  promise.then(
    () => "OK",
    (e: unknown) => (e instanceof BackplaneError ? e.code : String(e)),
  );

type Order = { id: string; total: number; customer: { city: string }; tags: string[]; at?: Date };

test("find takes MongoDB shell filters on nested fields and arrays, sorts, skips and projects", async () => {
  const { stop } = await start();
  try {
    const orders = (await connectBackplane({ app: "shop" })).tenant("acme").db<Order>("orders");
    await orders.insert({ id: "o1", total: 30, customer: { city: "Berlin" }, tags: ["rush"], at: new Date("2026-01-02T00:00:00Z") });
    await orders.insert({ id: "o2", total: 10, customer: { city: "Berlin" }, tags: [] });
    await orders.insert({ id: "o3", total: 20, customer: { city: "Paris" }, tags: ["rush", "gift"] });

    const berlin = await orders.find({ filter: "{ 'customer.city': 'Berlin' }", sort: "{ total: -1 }" });
    expect(berlin.rows.map((r) => r.id)).toEqual(["o1", "o2"]);
    // An array field matches an element; the filter may also be a document.
    const rush = await orders.find({ filter: { tags: "rush" }, sort: { id: 1 }, projection: { total: 1 } });
    expect(rush.rows).toEqual([
      { id: "o1", total: 30 },
      { id: "o3", total: 20 },
    ]);
    expect((await orders.find({ filter: "{ total: { $gte: 20 } }", sort: "{ id: 1 }", skip: 1, limit: 1 })).rows.map((r) => r.id)).toEqual(["o3"]);
    // Extended JSON dates compare as dates.
    expect((await orders.find({ filter: '{ at: { $lt: { "$date": "2026-02-01T00:00:00Z" } } }' })).rows.map((r) => r.id)).toEqual(["o1"]);
    expect(await orders.count({ filter: "{ tags: { $size: 0 } }" })).toEqual({ count: 1 });
    expect(await orders.count({ filters: [{ field: "total", op: "gt", value: 15 }] })).toEqual({ count: 2 });
    // An absent bucket finds nothing; a filter that does not translate names its part.
    expect(await (await connectBackplane({ app: "shop" })).tenant("acme").db("none").find({ filter: "{}" })).toEqual({ rows: [] });
    expect(await fault(orders.find({ filter: "{ total: { $nope: 1 } }" }))).toBe("INVALID_ARGUMENT");
    expect(await fault(orders.find({ filter: "{ total: " }))).toBe("INVALID_ARGUMENT");
    expect(await fault(orders.find({ limit: 1001 }))).toBe("INVALID_ARGUMENT");
    expect(await fault(orders.count({ filter: "{}", filters: [] }))).toBe("INVALID_ARGUMENT");
  } finally {
    await stop();
  }
});

test("replace drops the fields the new document lacks, keeps the ID and checks the revision", async () => {
  const { stop } = await start();
  try {
    const docs = (await connectBackplane({ app: "shop" })).tenant("acme").db("docs");
    await docs.insert({ id: "d1", a: 1, b: 2 });
    const before = await docs.getVersioned("d1");
    expect(await docs.replace("d1", { a: 5 })).toBe(true);
    expect(await docs.get("d1")).toEqual({ id: "d1", a: 5 });
    // The old revision no longer matches, and the ID cannot change.
    expect(await fault(docs.replace("d1", { a: 6 }, { ifRevision: before.revision }))).toBe("REVISION_CONFLICT");
    expect(await fault(docs.replace("d1", { id: "d2", a: 6 } as never))).toBe("INVALID_ARGUMENT");
    expect(await docs.replace("missing", { a: 1 })).toBe(false);
  } finally {
    await stop();
  }
});

test("schema infers a collection's JSON Schema from its documents", async () => {
  const { stop } = await start();
  try {
    const docs = (await connectBackplane({ app: "shop" })).tenant("acme").db("people");
    await docs.insert({ id: "p1", name: "Ada", age: 36, address: { city: "London" } });
    await docs.insert({ id: "p2", name: "Grace", age: 85 });
    const { schema, sampled, total } = await docs.schema({ sample: 10 });
    expect([sampled, total]).toEqual([2, 2]);
    expect(schema?.title).toBe("people");
    expect(schema?.properties?.age?.type).toBe("integer");
    expect(schema?.properties?.address?.properties?.city?.type).toBe("string");
    // A field half the documents hold is not required and carries its presence.
    expect(schema?.required).not.toContain("address");
    expect(schema?.properties?.address?.["x-presence"]).toBe(0.5);
    // A tenant without a database has no schema; an empty collection of one has an empty one.
    expect(await (await connectBackplane({ app: "shop" })).tenant("nobody").db("none").schema()).toEqual({ schema: null, sampled: 0, total: 0 });
    expect(await (await connectBackplane({ app: "shop" })).tenant("acme").db("none").schema()).toMatchObject({ sampled: 0, total: 0 });
    expect(await fault(docs.schema({ sample: 0 }))).toBe("INVALID_ARGUMENT");
  } finally {
    await stop();
  }
});
