import { test, expect } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BackplaneError, connectBackplane } from "../src/client.js";
import { createRpcContext } from "defuss-rpc/client";
import type { BackplaneApi } from "../src/api.js";
import { openScheduler } from "defuss-scheduler";
import { start } from "./daemon.js";

const fault = (promise: Promise<unknown>) =>
  promise.then(
    () => "OK",
    (e: unknown) => (e instanceof BackplaneError ? e.code + " " + e.status : String(e)),
  );
const masterKey = () => randomBytes(32).toString("base64url");
/** Polls until `check` holds, for the backfill that runs after the daemon starts. */
async function eventually(check: () => Promise<boolean>) {
  for (let i = 0; i < 100; i++) {
    if (await check()) return true;
    await new Promise((done) => setTimeout(done, 50));
  }
  return false;
}

test("writes name their app, tenant and bucket in the catalog exactly, and a refused write names nothing", async () => {
  const { daemon, stop } = await start();
  try {
    const shop = await connectBackplane({ app: "shop" });
    const cafe = shop.tenant("Acme Café");
    await cafe.db("Orders 2026").insert({ id: "o1", total: 3 });
    await cafe.vfs("files").put("a/b.txt", new TextEncoder().encode("x"));
    await cafe.cache("sessions").set("s1", { user: 1 });
    await cafe.logs().write([{ level: "info", message: "hello" }]);
    await shop.tenant("beta").scheduler("nightly").create({ id: "n", cron: "0 0 * * *", timezone: "UTC", handler: "nightly" });
    expect(await fault(shop.tenant("zeta").db("bad").insert(new Date() as never))).toBe("INVALID_ARGUMENT 400");

    // Reading the daemon's own log (app _backplane, as the admin console does) names no app: reserved names never
    // enter the catalog.
    const rpc = await createRpcContext({ baseUrl: daemon.url, headers: { Authorization: "Bearer " + process.env.API_KEY } }).getRpcClient<BackplaneApi>();
    // A refused admin call is a line of the daemon log.
    await shop.bots.create({ name: "catalog check", apps: ["shop"] }).catch(() => {});
    expect(await eventually(async () => (await rpc.logs.read({ app: "_backplane" }, {})).records.length > 0)).toBe(true);
    expect((await shop.catalog.apps()).names).toEqual(["shop"]);
    expect(await shop.catalog.tenants()).toEqual({ names: ["Acme Café", "beta"], next: null });
    expect((await shop.catalog.buckets("Acme Café", "db")).names).toEqual(["Orders 2026"]);
    expect((await shop.catalog.buckets("Acme Café", "vfs")).names).toEqual(["files"]);
    expect((await shop.catalog.buckets("Acme Café", "cache")).names).toEqual(["sessions"]);
    expect((await shop.catalog.buckets("beta", "scheduler")).names).toEqual(["nightly"]);
    // A prefix narrows the names, and pages continue with next.
    expect((await shop.catalog.tenants({ prefix: "Ac" })).names).toEqual(["Acme Café"]);
    const first = await shop.catalog.tenants({ limit: 1 });
    expect(first).toEqual({ names: ["Acme Café"], next: "Acme Café" });
    expect(await shop.catalog.tenants({ limit: 1, after: first.next! })).toEqual({ names: ["beta"], next: null });
    expect(await fault(shop.catalog.buckets("beta", "files" as never))).toBe("INVALID_ARGUMENT 400");
  } finally {
    await stop();
  }
}, 60000);

test("a bot's catalog holds only the apps its claims reach", async () => {
  const { stop } = await start({ BACKPLANE_AUTH_MASTER_KEY: masterKey() });
  try {
    const root = await connectBackplane({ app: "shop" });
    await root.tenant("acme").db("orders").insert({ id: 1 });
    await (await connectBackplane({ app: "other" })).tenant("acme").db("orders").insert({ id: 1 });
    const bot = await root.bots.create({ name: "shop app", apps: ["shop"] });
    const shop = await connectBackplane({ app: "shop", apiKey: bot.key });
    expect((await shop.catalog.apps()).names).toEqual(["shop"]);
    expect((await shop.catalog.tenants()).names).toEqual(["acme"]);
    const other = await connectBackplane({ app: "other", apiKey: bot.key });
    expect(await fault(other.catalog.tenants())).toBe("FORBIDDEN 403");
  } finally {
    await stop();
  }
}, 60000);

test("after a restart without the catalog, the backfill names every directory whose slug is its name", async () => {
  const root = await mkdtemp(join(tmpdir(), "backplane-catalog-"));
  try {
    const first = await start({ BACKPLANE_DATA_DIR: root });
    try {
      const shop = await connectBackplane({ app: "shop" });
      await shop.tenant("acme").vfs("files").put("x", new TextEncoder().encode("x"));
      await shop.tenant("acme").cache("sessions").set("k", 1);
      await shop.tenant("Acme Café").vfs("files").put("x", new TextEncoder().encode("x"));
    } finally {
      await first.stop();
    }
    await rm(join(root, "_backplane", "catalog"), { recursive: true, force: true });
    const second = await start({ BACKPLANE_DATA_DIR: root });
    try {
      const shop = await connectBackplane({ app: "shop" });
      expect(await eventually(async () => (await shop.catalog.tenants()).names.includes("acme"))).toBe(true);
      // "Acme Café" has a slug of another spelling, so its directory cannot tell its name.
      expect((await shop.catalog.tenants()).names).toEqual(["acme"]);
      expect((await shop.catalog.buckets("acme", "vfs")).names).toEqual(["files"]);
      expect((await shop.catalog.buckets("acme", "cache")).names).toEqual(["sessions"]);
      // Its next read that finds data names it again.
      expect((await shop.tenant("Acme Café").vfs("files").list()).objects.length).toBe(1);
      expect((await shop.catalog.tenants()).names).toEqual(["Acme Café", "acme"]);
    } finally {
      await second.stop();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 60000);

test("cache.list pages live keys and skips expired ones; db.count counts what filters match", async () => {
  const { stop } = await start();
  try {
    const tenant = (await connectBackplane({ app: "shop" })).tenant("acme");
    const cache = tenant.cache("sessions");
    for (const key of ["a", "b", "c"]) await cache.set(key, key, key === "b" ? { ttlMs: 60_000 } : undefined);
    await cache.set("gone", 1, { ttlMs: 0 });
    const page = await cache.list({ limit: 2 });
    expect(page.entries.map((e) => e.key)).toEqual(["a", "b"]);
    expect(page.entries[0]!.expires).toBeNull();
    expect(page.entries[1]!.expires).toBeGreaterThan(Date.now());
    expect(await cache.list({ after: page.next! })).toEqual({ entries: [{ key: "c", expires: null }], next: null });
    expect((await cache.list({ prefix: "b" })).entries.map((e) => e.key)).toEqual(["b"]);
    expect(await tenant.cache("empty").list()).toEqual({ entries: [], next: null });

    const orders = tenant.db("orders");
    for (let i = 1; i <= 5; i++) await orders.insert({ id: i, total: i * 10 });
    expect(await orders.count()).toEqual({ count: 5 });
    expect(await orders.count({ filters: [{ field: "total", op: "gte", value: 30 }] })).toEqual({ count: 3 });
    expect(await tenant.db("nothing").count()).toEqual({ count: 0 });
  } finally {
    await stop();
  }
}, 60000);

test("a tenant with people but no data is listed, without a bucket", async () => {
  const { stop } = await start({ BACKPLANE_AUTH_MASTER_KEY: masterKey() });
  try {
    const shop = await connectBackplane({ app: "shop" });
    await shop.auth.configure({ origin: "http://127.0.0.1:1" });
    await shop.tenant("people-only").auth.addMember({ email: "ada@example.test", password: "a long enough passphrase", claims: ["member"] });
    expect((await shop.catalog.tenants()).names).toEqual(["people-only"]);
    for (const service of ["db", "vfs", "cache", "logs", "scheduler"] as const)
      expect(await shop.catalog.buckets("people-only", service)).toEqual({ names: [], next: null });
  } finally {
    await stop();
  }
});

test("schedules made before the catalog (0.3.0) get their scope named at start, so a tenant rename moves them", async () => {
  const root = await mkdtemp(join(tmpdir(), "backplane-catalog-"));
  try {
    // 0.3.0 wrote schedules and jobs into the scheduler's one store and named no scope.
    const old = await openScheduler({ directory: join(root, "scheduler") });
    await old.scope({ app: "shop", tenant: "vector", bucket: "jobs" }).create({ id: "nightly", cron: "0 0 * * *", timezone: "UTC", handler: "work" }, { requestId: "r1" });
    await old.scope({ app: "shop", tenant: "beta", bucket: "queue" }).submit({ id: "once", handler: "work" }, { requestId: "r2" });
    // A scope whose schedules were all removed holds no data, so it gets no name.
    const gone = old.scope({ app: "shop", tenant: "gone", bucket: "jobs" });
    const made = await gone.create({ id: "old", cron: "0 0 * * *", timezone: "UTC", handler: "work" }, { requestId: "r3" });
    await gone.remove("old", { revision: made.revision, requestId: "r4" });
    await old.close();
    const { stop } = await start({ BACKPLANE_DATA_DIR: root });
    try {
      const shop = await connectBackplane({ app: "shop" });
      // No call reads them: the start-up pass over the scheduler's scopes names both.
      expect(await eventually(async () => (await shop.catalog.buckets("vector", "scheduler")).names.includes("jobs"))).toBe(true);
      expect(await eventually(async () => (await shop.catalog.buckets("beta", "scheduler")).names.includes("queue"))).toBe(true);
      expect((await shop.catalog.tenants()).names).not.toContain("gone");
      await shop.tenants.rename("vector", "default");
      expect((await shop.tenant("default").scheduler("jobs").list()).items.map((s) => s.id)).toEqual(["nightly"]);
      expect((await shop.tenant("vector").scheduler("jobs").list()).items.filter((s) => s.state === "active")).toEqual([]);
    } finally {
      await stop();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 30000);
