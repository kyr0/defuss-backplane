import { test, expect } from "bun:test";
import { randomBytes } from "node:crypto";
import { createRpcContext } from "defuss-rpc/client";
import type { BackplaneApi } from "../src/api.js";
import { start } from "./daemon.js";

const PASSWORD = "correct horse battery staple";
const code = (promise: Promise<unknown>) =>
  promise.then(
    () => "OK",
    (e: { body?: string }) => (e?.body ? (JSON.parse(e.body) as { code: string }).code : String(e)),
  );

async function daemon() {
  const started = await start({ BACKPLANE_AUTH_MASTER_KEY: randomBytes(32).toString("base64url") });
  const root = await createRpcContext({ baseUrl: started.daemon.url, headers: started.headers }).getRpcClient<BackplaneApi>();
  return { ...started, root };
}
/** Polls until `check` passes: a change in default reaches the other tenants in the background. */
async function eventually(check: () => Promise<unknown>, ms = 10_000) {
  const until = Date.now() + ms;
  for (;;) {
    try {
      return await check();
    } catch (error) {
      if (Date.now() > until) throw error;
      await new Promise((r) => setTimeout(r, 50));
    }
  }
}
const at = (tenant: string, bucket: string) => ({ app: "shop", tenant, bucket });
const tenant = (name: string) => ({ app: "shop", tenant: name });
const collections = async (root: BackplaneApi, t: string) =>
  (await root.explorer.collections(tenant(t))).map((c) => [c.name, c.count, c.indexes, c.history, c.timestamps]);
const buckets = async (root: BackplaneApi, t: string, service: "vfs" | "cache" | "scheduler") => (await root.catalog.buckets(tenant(t), { service })).names;
const cronOf = async (root: BackplaneApi, t: string, id: string) => {
  const s = (await root.scheduler.list(at(t, "jobs"))).items.find((x) => x.id === id && (x.state === "active" || x.state === "paused"));
  return s ? [s.cron, s.state] : null;
};
const logged = async (root: BackplaneApi, t: string, message: string) =>
  (await root.logs.read(tenant(t))).records.filter((r) => r.message === message).map((r) => r.context as Record<string, unknown>);

/** default: a collection with history and an index holding a document, a file, a cache value and a CRON schedule. */
async function build(root: BackplaneApi) {
  await root.explorer.createCollection(at("default", "orders"), { history: true });
  await root.explorer.createIndex(at("default", "orders"), { name: "by_total", fields: ["total"] });
  await root.explorer.insert(at("default", "orders"), { id: "o1", total: 10 });
  await root.vfs.put(at("default", "files"), "readme.txt", new TextEncoder().encode("hi"));
  await root.cache.set(at("default", "hot"), "k", 1);
  await root.scheduler.create(at("default", "jobs"), { id: "nightly", cron: "0 3 * * *", handler: "report" });
}

test("a new tenant gets default's structure and none of its data, explicitly or by its first write", async () => {
  const { root, stop } = await daemon();
  try {
    await build(root);
    expect(await root.tenants.create(tenant("b"))).toMatchObject({ tenant: "b", collisions: [] });
    expect(await code(root.tenants.create(tenant("b")))).toBe("ALREADY_EXISTS");
    // c comes into being with a write into a mirrored collection: it is seeded first, so nothing collides.
    await root.db.insert(at("c", "orders"), { id: "c1", total: 5 });
    for (const t of ["b", "c"]) {
      expect(await collections(root, t)).toEqual([["orders", t === "c" ? 1 : 0, 1, true, false]]);
      expect(await buckets(root, t, "vfs")).toEqual(["files"]);
      expect(await buckets(root, t, "cache")).toEqual(["hot"]);
      expect(await cronOf(root, t, "nightly")).toEqual(["0 3 * * *", "active"]);
      expect((await root.vfs.list(at(t, "files"))).objects).toEqual([]);
      expect((await root.cache.get(at(t, "hot"), "k")).hit).toBe(false);
      expect(await root.structure.status(tenant(t))).toMatchObject({ mirrors: true, departures: [], collisions: [] });
      expect(await logged(root, t, "structure departure")).toEqual([]);
    }
    expect((await root.db.get(at("b", "orders"), "o1"))).toBeNull();
    // A person added to b is not a member of default too (defuss-auth's own default tenant would take them in).
    await root.auth.configure({ app: "shop" }, { origin: "http://127.0.0.1:9" });
    await root.auth.addMember(tenant("b"), { email: "bea@example.com", password: PASSWORD, claims: ["member"] });
    expect((await root.auth.members(tenant("default"))).items).toEqual([]);
  } finally {
    await stop();
  }
}, 60_000);

test("a change in default reaches every tenant; a drop removes only what was inherited; pauses stay per tenant", async () => {
  const { root, stop } = await daemon();
  try {
    await build(root);
    await root.tenants.create(tenant("b"));
    await root.tenants.create(tenant("c"));
    await root.explorer.createCollection(at("c", "notes"));
    // A new collection, an index and an option in default reach both tenants.
    await root.explorer.createCollection(at("default", "items"));
    await root.explorer.createIndex(at("default", "orders"), { name: "by_city", fields: ["city"] });
    await root.explorer.enableOption(at("default", "orders"), "timestamps");
    for (const t of ["b", "c"])
      await eventually(async () => {
        const got = await collections(root, t);
        expect(got.filter(([n]) => n !== "notes")).toEqual([["items", 0, 0, false, false], ["orders", 0, 2, true, true]]);
      });
    // A cron change reaches the copies; a pause in default does not, as it is live state.
    const nightly = (await root.scheduler.get(at("default", "jobs"), "nightly"))!;
    const changed = await root.scheduler.update(at("default", "jobs"), "nightly", { cron: "0 4 * * *" }, { revision: nightly.revision, requestId: "u1" });
    await root.scheduler.pause(at("default", "jobs"), "nightly", { revision: changed.revision, requestId: "p1" });
    for (const t of ["b", "c"]) await eventually(async () => expect(await cronOf(root, t, "nightly")).toEqual(["0 4 * * *", "active"]));
    // A drop in default drops the inherited collection everywhere and keeps c's own.
    await root.explorer.dropCollection(at("default", "items"));
    for (const t of ["b", "c"]) await eventually(async () => expect((await collections(root, t)).map(([n]) => n)).not.toContain("items"));
    expect((await collections(root, "c")).map(([n]) => n)).toContain("notes");
    // A removed schedule goes too.
    const paused = (await root.scheduler.get(at("default", "jobs"), "nightly"))!;
    await root.scheduler.remove(at("default", "jobs"), "nightly", { revision: paused.revision, requestId: "r1" });
    for (const t of ["b", "c"]) await eventually(async () => expect(await cronOf(root, t, "nightly")).toEqual(null));
  } finally {
    await stop();
  }
}, 60_000);

test("a change outside default is a departure; a collision stops only that tenant's step, with an ALERT", async () => {
  const { root, stop } = await daemon();
  try {
    await build(root);
    await root.tenants.create(tenant("b"));
    await root.tenants.create(tenant("c"));
    // b's own collection and index: WARN lines, and the status lists them.
    await root.explorer.createCollection(at("b", "x"));
    await root.explorer.createIndex(at("b", "x"), { name: "mine", fields: ["a"] });
    await root.explorer.createIndex(at("b", "orders"), { name: "extra", fields: ["b"] });
    await eventually(async () => expect((await logged(root, "b", "structure departure")).map((c) => [c.element, c.operation])).toEqual([["db:x", "create"], ["db:x", "create index mine"], ["db:orders", "create index extra"]]));
    expect((await root.structure.status(tenant("b"))).departures).toEqual([{ element: "db:orders", how: "changed" }, { element: "db:x", how: "own" }]);
    // default makes x with another index: b keeps its own and logs an ALERT, c gets it, default keeps it.
    await root.explorer.createCollection(at("default", "x"));
    await root.explorer.createIndex(at("default", "x"), { name: "theirs", fields: ["z"] });
    await eventually(async () => expect((await collections(root, "c")).find(([n]) => n === "x")).toEqual(["x", 0, 1, false, false]));
    await eventually(async () => expect((await logged(root, "b", "ALERT structure collision")).map((c) => [c.alert, c.element])).toContainEqual([true, "db:x"]));
    // One ALERT per distinct collision: first against x without an index, then against x with its index.
    const alert = (await eventually(async () => {
      const found = (await logged(root, "b", "ALERT structure collision")).find((c) => c.element === "db:x" && (c.default as { indexes: unknown[] }).indexes.length);
      expect(found).toBeDefined();
      return found;
    })) as Record<string, unknown>;
    expect(alert.default).toMatchObject({ indexes: [{ name: "theirs", fields: ["z"] }] });
    expect(alert.tenant).toMatchObject({ indexes: [{ name: "mine", fields: ["a"] }] });
    expect((await root.explorer.indexes(at("b", "x"))).map((i) => i.name)).toEqual(["mine"]);
    expect((await root.structure.status(tenant("b"))).collisions).toEqual(["db:x"]);
    // A step that fails is a collision too: c reserved the schedule ID "later" by removing its own.
    const own = await root.scheduler.create(at("c", "jobs"), { id: "later", cron: "0 5 * * *", handler: "own" });
    await root.scheduler.remove(at("c", "jobs"), "later", { revision: own.revision, requestId: "r2" });
    await root.scheduler.create(at("default", "jobs"), { id: "later", cron: "0 6 * * *", handler: "report" });
    await eventually(async () => expect(await cronOf(root, "b", "later")).toEqual(["0 6 * * *", "active"]));
    await eventually(async () => expect((await logged(root, "c", "ALERT structure collision")).map((c) => c.element)).toContain("scheduler:jobs/later"));
    expect((await logged(root, "default", "structure mirrored")).length).toBeGreaterThan(0);
  } finally {
    await stop();
  }
}, 60_000);

test("a tenant rename moves its data, schedules, ledger, people and agents", async () => {
  const { root, stop } = await daemon();
  try {
    await build(root);
    await root.auth.configure({ app: "shop" }, { origin: "http://127.0.0.1:9" });
    await root.auth.addMember(tenant("default"), { email: "ada@example.com", password: PASSWORD, claims: ["member"] });
    const agent = await root.auth.createApiKey(tenant("default"), { name: "agent", claims: ["member"] });
    await root.logs.write(tenant("default"), [{ level: "info", message: "before" }]);
    await root.tenants.create(tenant("b"));
    // vector holds data and becomes the default; b then mirrors it.
    expect(await code(root.tenants.rename(tenant("default"), "b"))).toBe("ALREADY_EXISTS");
    expect(await code(root.tenants.rename(tenant("nope"), "z"))).toBe("NOT_FOUND");
    const moved = await root.tenants.rename(tenant("default"), "main");
    expect(moved).toMatchObject({ tenant: "main", schedules: 1, members: 1 });
    expect(moved.keys.map((k) => k.name)).toEqual(["agent"]);
    expect((await root.db.get(at("main", "orders"), "o1"))).toMatchObject({ total: 10 });
    expect((await root.cache.get(at("main", "hot"), "k")).hit).toBe(true);
    expect((await root.logs.read(tenant("main"))).records.map((r) => r.message)).toContain("before");
    expect(await cronOf(root, "main", "nightly")).toEqual(["0 3 * * *", "active"]);
    expect(await cronOf(root, "default", "nightly")).toBeNull();
    expect((await root.catalog.tenants({ app: "shop" })).names).toEqual(["b", "main"]);
    expect((await root.auth.members(tenant("main"))).items.map((m) => m.email)).toEqual(["ada@example.com"]);
    expect(await code(root.auth.authenticate(tenant("main"), "ApiKey " + agent.key))).not.toBe("OK");
    expect(await root.auth.authenticate(tenant("main"), "ApiKey " + moved.keys[0]!.key)).toMatchObject({ tenantId: "main" });
    // b's ledger stays b's, and main's (none) moved with it.
    expect((await root.structure.status(tenant("b"))).mirrors).toBe(false);
  } finally {
    await stop();
  }
}, 60_000);

test("the ledger never drops a tenant's own data: after a default rename, an app delete, or a dropped copy", async () => {
  const { root, stop } = await daemon();
  try {
    await build(root);
    await root.tenants.create(tenant("b"));
    await root.db.insert(at("b", "orders"), { id: "b1", total: 1 });
    // default renamed away: b's orders is b's own now, so a new default's change must not drop it.
    await root.tenants.rename(tenant("default"), "main");
    await root.explorer.createCollection(at("default", "fresh"));
    await eventually(async () => expect((await collections(root, "b")).map(([n]) => n)).toContain("fresh"));
    expect((await collections(root, "b")).find(([n]) => n === "orders")).toEqual(["orders", 1, 1, true, false]);
    // b drops its inherited copy of fresh and makes its own; a drop in default keeps b's own.
    await root.explorer.dropCollection(at("b", "fresh"));
    await root.explorer.createCollection(at("b", "fresh"));
    await root.db.insert(at("b", "fresh"), { id: "own" });
    await root.explorer.dropCollection(at("default", "fresh"));
    await root.explorer.createCollection(at("default", "later"));
    await eventually(async () => expect((await collections(root, "b")).map(([n]) => n)).toContain("later"));
    expect((await collections(root, "b")).find(([n]) => n === "fresh")?.[1]).toBe(1);
    // An app deleted and made again starts without a ledger.
    await root.apps.remove("shop");
    await root.explorer.createCollection(at("default", "seed"));
    await root.explorer.createCollection(at("b", "orders"));
    await root.db.insert(at("b", "orders"), { id: "b2" });
    await root.explorer.createCollection(at("default", "more"));
    await eventually(async () => expect((await collections(root, "b")).map(([n]) => n)).toContain("more"));
    expect((await collections(root, "b")).find(([n]) => n === "orders")?.[1]).toBe(1);
  } finally {
    await stop();
  }
}, 60_000);

test("two first writes into a new tenant both land in the mirrored collection; a failing index leaves the tenant's indexes", async () => {
  const { root, stop } = await daemon();
  try {
    await build(root);
    // The second write waits for the first one's seed. Two inserts at once into a collection with history can still
    // meet a REVISION_CONFLICT, as without the mirror; the one that does retries.
    const first = await Promise.allSettled([root.db.insert(at("c", "orders"), { id: "c1", total: 1 }), root.db.insert(at("c", "orders"), { id: "c2", total: 1 })]);
    for (const [i, r] of first.entries()) if (r.status === "rejected") await root.db.insert(at("c", "orders"), { id: "c" + (i + 1), total: 1 });
    expect(await collections(root, "c")).toEqual([["orders", 2, 1, true, false]]);
    expect((await root.structure.status(tenant("c"))).collisions).toEqual([]);
    // A unique index default adds cannot hold over c's duplicate totals: c keeps its indexes and logs the ALERT.
    await root.explorer.createIndex(at("default", "orders"), { name: "one_total", fields: ["total"], unique: true });
    await eventually(async () => expect((await logged(root, "c", "ALERT structure collision")).map((x) => x.element)).toContain("db:orders"));
    expect((await root.explorer.indexes(at("c", "orders"))).map((i) => i.name)).toEqual(["by_total"]);
  } finally {
    await stop();
  }
}, 60_000);
