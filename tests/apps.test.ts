import { test, expect } from "bun:test";
import { randomBytes } from "node:crypto";
import { brotliCompressSync } from "node:zlib";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DSON } from "defuss-dson";
import { createRpcContext } from "defuss-rpc/client";
import type { BackplaneApi } from "../src/api.js";
import { openScheduler } from "defuss-scheduler";
import { createApps } from "../src/apps/apps.js";
import { openAuth } from "../src/auth/auth.js";
import { createCatalog } from "../src/catalog/catalog.js";
import { appComponent } from "../src/core/scope.js";
import { createServices } from "../src/daemon/services.js";
import { start } from "./daemon.js";

const PASSWORD = "correct horse battery staple";
const code = (promise: Promise<unknown>) =>
  promise.then(
    () => "OK",
    (e: { body?: string }) => (e?.body ? (JSON.parse(e.body) as { code: string }).code : String(e)),
  );
const key = () => randomBytes(32).toString("base64url");

async function daemon(masterKey = key()) {
  const started = await start({ BACKPLANE_AUTH_MASTER_KEY: masterKey });
  const url = started.daemon.url;
  const root = await createRpcContext({ baseUrl: url, headers: started.headers }).getRpcClient<BackplaneApi>();
  await root.admins.create({ email: "ops@example.test", password: PASSWORD, admin: true });
  const login = await fetch(url + "/admin/auth/login", {
    method: "POST",
    headers: { Origin: url, "content-type": "application/json" },
    body: JSON.stringify({ email: "ops@example.test", password: PASSWORD, tenantId: "_backplane" }),
  });
  const token = ((await login.json()) as { accessToken: string }).accessToken;
  const image = {
    export: (app: string) => fetch(url + "/admin/apps/image?app=" + app, { headers: { Authorization: "Bearer " + token } }),
    import: (body: Uint8Array<ArrayBuffer>, replace = false) =>
      fetch(url + "/admin/apps/image" + (replace ? "?replace=1" : ""), { method: "POST", headers: { Authorization: "Bearer " + token, Origin: url }, body }),
  };
  return { ...started, url, root, image, dataRoot: started.root };
}

const acme = { app: "shop", tenant: "acme" };
const at = (bucket: string) => ({ ...acme, bucket });

/** Data in every service of the app `shop`, and the API key of a member. */
async function fill(root: BackplaneApi) {
  await root.explorer.createCollection(at("orders"), { history: true });
  await root.explorer.insertMany(at("orders"), [{ id: "o1", total: 10 }, { id: "o2", total: 20 }]);
  await root.explorer.createIndex(at("orders"), { name: "by_total", fields: ["total"] });
  await root.vfs.put(at("files"), "a/readme.txt", new TextEncoder().encode("hello"));
  await root.cache.set(at("hot"), "k", { at: new Date(0) });
  await root.logs.write({ app: "shop" }, [{ level: "info", message: "app line" }]);
  await root.scheduler.create(at("jobs"), { id: "nightly", cron: "0 3 * * *", handler: "report" });
  const later = await root.scheduler.create(at("jobs"), { id: "weekly", cron: "0 4 * * 1", handler: "report" });
  await root.scheduler.pause(at("jobs"), "weekly", { revision: later.revision, requestId: "p1" });
  // Aliases and a trusted hop travel with the image like the origin.
  await root.auth.configure({ app: "shop" }, { origins: ["http://127.0.0.1:9", "https://shop.example"], forwardedHops: 1 });
  await root.auth.addMember(acme, { email: "ada@example.com", password: PASSWORD, claims: ["member"] });
  return (await root.auth.createApiKey(acme, { name: "agent", claims: ["member"] })).key;
}

/** Asserts every value `fill` wrote. */
async function filled(root: BackplaneApi, apiKey: string) {
  expect((await root.catalog.apps()).names).toContain("shop");
  expect(await root.explorer.collections(acme)).toEqual([{ name: "orders", count: 2, indexes: 1, history: true, timestamps: false }]);
  expect((await root.db.getVersioned(at("orders"), "o1")).found).toBe(true);
  expect((await root.explorer.history(at("orders"), "o1")).length).toBeGreaterThan(0);
  const file = await root.vfs.get(at("files"), "a/readme.txt");
  expect(new TextDecoder().decode((file as { value: Uint8Array }).value)).toBe("hello");
  expect(await root.cache.get(at("hot"), "k")).toEqual({ hit: true, value: { at: new Date(0) } });
  expect((await root.logs.read({ app: "shop" })).records.map((r) => r.message)).toContain("app line");
  // A schedule recreated after a delete has a new ID and the old one as its ref.
  const schedules = (await root.scheduler.list(at("jobs"))).items.filter((s) => s.state === "active" || s.state === "paused");
  expect(schedules.map((s) => [s.ref ?? s.id, s.state, s.cron]).sort()).toEqual([["nightly", "active", "0 3 * * *"], ["weekly", "paused", "0 4 * * 1"]]);
  expect(await root.auth.status({ app: "shop" })).toMatchObject({ configured: true, origins: ["http://127.0.0.1:9", "https://shop.example"], forwardedHops: 1 });
  expect((await root.auth.members(acme)).items.map((m) => m.email)).toEqual(["ada@example.com"]);
  expect(await root.auth.authenticate(acme, "ApiKey " + apiKey)).toMatchObject({ app: "shop", tenantId: "acme", method: "apiKey" });
}

test("an app exports to an image, is deleted from every service, and comes back from the image", async () => {
  const { root, image, stop } = await daemon();
  try {
    const apiKey = await fill(root);
    await root.explorer.insert({ app: "other", tenant: "t", bucket: "keep" }, { id: "x" });
    await filled(root, apiKey);

    const exported = await image.export("shop");
    expect(exported.status).toBe(200);
    expect(exported.headers.get("content-disposition")).toContain("shop.backplane");
    const bytes = new Uint8Array(await exported.arrayBuffer());

    expect(await root.apps.remove("shop")).toEqual({ removed: true });
    expect((await root.catalog.apps()).names).toEqual(["other"]);
    expect(await root.explorer.collections(acme)).toEqual([]);
    expect((await root.vfs.get(at("files"), "a/readme.txt")).found).toBe(false);
    expect((await root.cache.get(at("hot"), "k")).hit).toBe(false);
    expect((await root.scheduler.list(at("jobs"))).items.filter((s) => s.state === "active" || s.state === "paused")).toEqual([]);
    expect((await root.auth.status({ app: "shop" })).configured).toBe(false);
    expect(await code(root.auth.authenticate(acme, "ApiKey " + apiKey))).not.toBe("OK");
    // Another app keeps its data.
    expect(await root.explorer.get({ app: "other", tenant: "t", bucket: "keep" }, "x")).toEqual({ id: "x" });
    expect(await code(root.apps.remove("shop"))).toBe("NOT_FOUND");

    const imported = await image.import(bytes);
    expect(imported.status).toBe(200);
    expect(await imported.json()).toMatchObject({ app: "shop", schedules: 2 });
    await filled(root, apiKey);

    // An existing app needs replace; with it, the image overwrites the app.
    expect((await image.import(bytes)).status).toBe(409);
    await root.explorer.insert(at("orders"), { id: "o3", total: 30 });
    expect((await image.import(bytes, true)).status).toBe(200);
    expect(await root.explorer.get(at("orders"), "o3")).toBeNull();
    await filled(root, apiKey);

    // A truncated image or a foreign file fails and leaves the app as it was.
    expect((await image.import(bytes.subarray(0, bytes.length - 40), true)).status).toBe(400);
    expect((await image.import(new TextEncoder().encode("not an image"), true)).status).toBe(400);
    await filled(root, apiKey);
  } finally {
    await stop();
  }
}, 120_000);

test("calls of the app wait while it exports, and the image holds every write that finished first", async () => {
  const { root, image, stop } = await daemon();
  try {
    await root.explorer.insert(at("orders"), { id: "first" });
    const writes = Array.from({ length: 20 }, (_, i) => root.explorer.insert(at("orders"), { id: "w" + i }));
    const exported = await image.export("shop");
    const bytes = new Uint8Array(await exported.arrayBuffer());
    await Promise.all(writes);
    expect((await root.explorer.find(at("orders"), {})).total).toBe(21);
    await root.apps.remove("shop");
    expect((await image.import(bytes)).status).toBe(200);
    const total = (await root.explorer.find(at("orders"), {})).total!;
    // Every document the image holds is whole: its revision stamp came with it.
    const rows = (await root.explorer.findAll(at("orders"), {})).rows as { id: string }[];
    expect(rows.length).toBe(total);
    for (const row of rows) expect((await root.db.getVersioned(at("orders"), row.id)).found).toBe(true);
  } finally {
    await stop();
  }
}, 60_000);

test("only an admin manages apps, and an image needs the daemon's master key", async () => {
  let bytes: Uint8Array<ArrayBuffer>;
  {
    const { root, url, image, stop } = await daemon();
    try {
      await fill(root);
      bytes = new Uint8Array(await (await image.export("shop")).arrayBuffer());
      const { key: botKey } = (await root.bots.create({ name: "shop-bot", apps: ["shop"] })) as { key: string };
      const bot = await createRpcContext({ baseUrl: url, headers: { Authorization: "ApiKey " + botKey } }).getRpcClient<BackplaneApi>();
      expect(await code(bot.apps.remove("shop"))).toBe("FORBIDDEN");
      expect(await code(root.apps.remove("_backplane"))).toBe("INVALID_ARGUMENT");
      expect(await code(root.apps.remove("never-written"))).toBe("NOT_FOUND");
    } finally {
      await stop();
    }
  }
  const { image, stop } = await daemon(key());
  try {
    const refused = await image.import(bytes);
    expect(refused.status).toBe(400);
    expect(((await refused.json()) as { error: string }).error).toContain("master key");
  } finally {
    await stop();
  }
}, 60_000);

/** One frame of the image format of src/apps/apps.ts. */
function frame(type: string, head: unknown) {
  const text = Buffer.from(DSON.stringify(head));
  const top = Buffer.alloc(5);
  top.write(type, 0, "latin1");
  top.writeUInt32BE(text.length, 1);
  return Buffer.concat([top, text]);
}

/** An image written by hand, with the records given. */
function craft(app: string, records: unknown) {
  const raw = Buffer.concat([
    Buffer.from("defuss-backplane image 1\n"),
    frame("M", { format: 1, app, exportedAt: new Date().toISOString(), key: null }),
    frame("R", records),
    frame("E", null),
  ]);
  return new Uint8Array(brotliCompressSync(raw));
}

test("an image that ends inside a file answers 400 every time and leaves no staging directory", async () => {
  // VERIFIED regression: the file being written was left opening while the staging directory was removed, and its
  // ENOENT or EINVAL crashed the daemon in 2 of 3 runs of this loop.
  const { root, image, stop, dataRoot } = await daemon();
  try {
    const statuses = new Set<number>();
    for (let i = 0; i < 60; i++) {
      const raw = Buffer.concat([
        Buffer.from("defuss-backplane image 1\n"),
        frame("M", { format: 1, app: "shop", exportedAt: new Date().toISOString(), key: null }),
        frame("F", { root: "data", path: "a/b/" + i + ".bin", size: 100_000 }),
        Buffer.alloc(i * 50, 7),
      ]);
      statuses.add((await image.import(new Uint8Array(brotliCompressSync(raw)), true)).status);
    }
    expect([...statuses]).toEqual([400]);
    expect((await readdir(join(dataRoot, "_backplane"))).filter((name) => name.startsWith("import-"))).toEqual([]);
    expect((await root.catalog.apps()).names).toEqual([]);
  } finally {
    await stop();
  }
}, 60_000);

test("an import that fails part way leaves the old app as it was, and an image reaches no other app", async () => {
  const { root, image, stop } = await daemon();
  try {
    const apiKey = await fill(root);
    // The schedule fails to create after the app's files and names were swapped in: everything goes back.
    const broken = craft("shop", { registration: null, catalog: [], schedules: [{ scope: at("jobs"), paused: false, definition: { id: "bad", cron: "not a cron", handler: "report" } }] });
    expect((await image.import(broken, true)).status).toBeGreaterThanOrEqual(400);
    await filled(root, apiKey);
    // Names or schedules of another app are refused before anything changes.
    const foreign = craft("shop", { registration: null, catalog: ['a["other"]'], schedules: [] });
    expect((await image.import(foreign, true)).status).toBe(400);
    expect((await root.catalog.apps()).names).not.toContain("other");
    await filled(root, apiKey);
  } finally {
    await stop();
  }
}, 60_000);

test("while an export holds the app, its registration stays saved and configure waits its turn", async () => {
  // In process, without a socket: an unread export then blocks on its stream's own buffers (about 16 KiB) and holds
  // the app deterministically. Over loopback HTTP the kernel's buffers took the whole image on CI's Linux runner, so
  // the export there finished before the check (CI run 47095209616).
  const root = await realpath(await mkdtemp(join(tmpdir(), "backplane-apps-")));
  const masterKey = new Uint8Array(randomBytes(32));
  const scheduler = await openScheduler({ directory: join(root, "scheduler") });
  const auth = await openAuth(root, masterKey, () => {});
  const catalog = createCatalog(root);
  const services = createServices(root);
  const apps = createApps({ root, catalog, scheduler, auth, masterKey, exclusive: services.exclusive });
  const configure = () =>
    auth.api.configure({ app: "shop" }, { origin: "http://127.0.0.1:9" }).then(
      () => "OK",
      (e: { code?: string }) => e.code ?? String(e),
    );
  try {
    expect(await configure()).toBe("OK");
    // Incompressible bytes, far more than the stream buffers hold.
    await mkdir(join(root, appComponent("shop")), { recursive: true });
    await writeFile(join(root, appComponent("shop"), "big.bin"), randomBytes(4_000_000));
    const exporting = await apps.exportImage("shop");
    let held = false;
    for (let i = 0; i < 100 && !held; i++) held = (await configure()) === "UNAVAILABLE" || (await new Promise((done) => setTimeout(done, 20)), false);
    expect(held).toBe(true);
    await new Promise((done) => setTimeout(done, 300));
    expect(await configure()).toBe("UNAVAILABLE");
    // A crash now would restart with the app registered, because apps.json still names it.
    expect(JSON.parse(await readFile(join(root, "auth", "apps.json"), "utf8"))).toHaveProperty("shop");
    expect((await new Response(exporting).arrayBuffer()).byteLength).toBeGreaterThan(3_000_000);
    expect(await configure()).toBe("OK");
    expect((await auth.api.status({ app: "shop" })).configured).toBe(true);
  } finally {
    await Promise.all([auth.close(), catalog.close(), services.close(), scheduler.close()]);
    await rm(root, { recursive: true, force: true });
  }
}, 60_000);
