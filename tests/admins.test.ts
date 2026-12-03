import { test, expect } from "bun:test";
import { randomBytes } from "node:crypto";
import { createRpcContext } from "defuss-rpc/client";
import type { BackplaneApi } from "../src/api.js";
import { BackplaneError, connectBackplane } from "../src/client.js";
import { start } from "./daemon.js";

const fault = (promise: Promise<unknown>) =>
  promise.then(
    () => "OK",
    (e: unknown) => (e instanceof BackplaneError ? e.code + " " + e.status : String(e)),
  );
const masterKey = () => randomBytes(32).toString("base64url");
const PASSWORD = "correct horse battery staple";

/** A page of the admin UI: its origin, its sign-in and its calls to /admin/rpc, as the browser sends them. */
function page(url: string, origin = url) {
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    fetch(url + path, { method: "POST", headers: { Origin: origin, "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  return {
    post,
    async signIn(email: string, password = PASSWORD) {
      const response = await post("/admin/auth/login", { email, password, tenantId: "_backplane" });
      return response.ok ? ((await response.json()) as { accessToken: string }).accessToken : response.status;
    },
    /** The UI's RPC client: defuss-rpc at /admin with the session's access token. */
    rpc: (token: string) =>
      createRpcContext({ baseUrl: url + "/admin", headers: { Authorization: "Bearer " + token, Origin: origin } }).getRpcClient<BackplaneApi>(),
  };
}
/** A call's value, or the code of its fault. */
const outcome = (call: Promise<unknown>) =>
  call.catch((e: { status?: number; body?: string }) => {
    try {
      return (JSON.parse(e.body ?? "") as { code: string }).code;
    } catch {
      return e.status ?? String(e);
    }
  });

test("the root key manages admin users, and a signed-in person calls /admin/rpc with the reach of their claims", async () => {
  const { daemon, stop } = await start({ BACKPLANE_AUTH_MASTER_KEY: masterKey() });
  try {
    const root = await connectBackplane({ app: "shop" });
    await root.admins.create({ email: "ops@example.test", password: PASSWORD, admin: true });
    const clerk = await root.admins.create({ email: "clerk@example.test", password: PASSWORD, apps: ["shop"] });
    expect(clerk).toMatchObject({ email: "clerk@example.test", apps: ["shop"], admin: false, status: "active" });
    expect(await fault(root.admins.create({ email: "clerk@example.test", password: PASSWORD, apps: ["shop"] }))).toBe("ALREADY_EXISTS 409");
    expect(await fault(root.admins.create({ email: "x@example.test", password: PASSWORD }))).toBe("INVALID_ARGUMENT 400");
    expect(await fault(root.admins.create({ email: "x@example.test", password: PASSWORD, apps: ["_backplane"] }))).toBe("INVALID_ARGUMENT 400");
    expect(await fault(root.admins.setAccess("missing", { admin: true }))).toBe("NOT_FOUND 404");
    const listed = await root.admins.list();
    expect(listed.map((a) => a.email).sort()).toEqual(["clerk@example.test", "ops@example.test"]);
    expect(JSON.stringify(listed)).not.toContain(PASSWORD);
    expect(await root.account.me()).toEqual({ kind: "root", id: null, email: null, apps: [], admin: true });

    const ui = page(daemon.url);
    expect(await (await fetch(daemon.url + "/admin/config.json")).json()).toEqual({ auth: true });
    const token = await ui.signIn("clerk@example.test");
    if (typeof token !== "string") throw new Error("sign-in failed: " + token);
    expect(await ui.signIn("clerk@example.test", "wrong password")).toBe(401);
    const clerkRpc = await ui.rpc(token);
    expect(await outcome(clerkRpc.account.me())).toEqual({ kind: "user", id: clerk.id, email: "clerk@example.test", apps: ["shop"], admin: false });
    expect(await outcome(clerkRpc.account.apps())).toEqual(["shop"]);
    const at = (app: string) => ({ app, tenant: "acme", bucket: "b" });
    expect(await outcome(clerkRpc.cache.set(at("shop"), "k", 1))).not.toBe("FORBIDDEN");
    expect(await outcome(clerkRpc.cache.get(at("shop"), "k"))).toEqual({ hit: true, value: 1 });
    expect(await outcome(clerkRpc.cache.get(at("other"), "k"))).toBe("FORBIDDEN");
    expect(await outcome(clerkRpc.bots.list())).toBe("FORBIDDEN");
    expect(await outcome(clerkRpc.admins.list())).toBe("FORBIDDEN");

    // The admin person reaches every app, the bots and the other people.
    const opsRpc = await ui.rpc((await ui.signIn("ops@example.test")) as string);
    expect((await opsRpc.admins.list()).length).toBe(2);
    expect(await opsRpc.account.apps()).toEqual(["shop"]);
    expect(await opsRpc.bots.list()).toEqual([]);

    // No key reaches /admin/rpc, and no page from another origin, nor a write without an Origin.
    const bot = await root.bots.create({ name: "shop", apps: ["shop"], admin: true });
    expect((await ui.post("/admin/rpc", { className: "account", methodName: "me", args: [] }, { Authorization: "Bearer " + process.env.API_KEY })).status).toBe(401);
    expect((await ui.post("/admin/rpc", { className: "account", methodName: "me", args: [] }, { Authorization: "ApiKey " + bot.key })).status).toBe(401);
    expect((await page(daemon.url, "http://evil.example").post("/admin/rpc", {}, { Authorization: "Bearer " + token })).status).toBe(403);
    const bare = await fetch(daemon.url + "/admin/rpc", { method: "POST", headers: { Authorization: "Bearer " + token }, body: "{}" });
    expect(bare.status).toBe(403);
    // The sign-in routes are the UI's only: no sign-up, no reset by email, no personal API keys.
    expect((await ui.post("/admin/auth/register/request", { email: "new@example.test" })).status).toBe(404);
    expect((await ui.post("/admin/auth/api-keys", { name: "mine" }, { Authorization: "Bearer " + token })).status).toBe(404);
    // An admin bot manages people as the root key does.
    expect((await (await connectBackplane({ app: "shop", apiKey: bot.key })).admins.list()).length).toBe(2);
    const appBot = await root.bots.create({ name: "plain", apps: ["shop"] });
    expect(await fault((await connectBackplane({ app: "shop", apiKey: appBot.key })).admins.list())).toBe("FORBIDDEN 403");

    // Each call by a person gets a line in the daemon's log, refused ones included, never with its arguments.
    const own = (await (await connectBackplane({ app: "_backplane" })).logs().read({ limit: 500 })).records.map((e) => e.message);
    // Lines of the same millisecond are ordered by their random IDs, so the order is not compared.
    expect(own.filter((m) => m.startsWith("admin call user=" + clerk.id)).sort()).toEqual([
      `admin call user=${clerk.id} method=account.me app=null allowed=true`,
      `admin call user=${clerk.id} method=account.apps app=null allowed=true`,
      `admin call user=${clerk.id} method=cache.set app="shop" allowed=true`,
      `admin call user=${clerk.id} method=cache.get app="shop" allowed=true`,
      `admin call user=${clerk.id} method=cache.get app="other" allowed=false`,
      `admin call user=${clerk.id} method=bots.list app=null allowed=false`,
      `admin call user=${clerk.id} method=admins.list app=null allowed=false`,
    ].sort());
    expect(JSON.stringify(own)).not.toContain(PASSWORD);

    // A new password replaces the old one; a removed person cannot sign in.
    await root.admins.setPassword(clerk.id, "another long passphrase");
    expect(await ui.signIn("clerk@example.test")).toBe(401);
    expect(typeof (await ui.signIn("clerk@example.test", "another long passphrase"))).toBe("string");
    expect((await root.admins.setAccess(clerk.id, { apps: ["shop", "blog"] })).apps.sort()).toEqual(["blog", "shop"]);
    expect(await root.account.apps()).toEqual(["blog", "shop"]);
    const before = await ui.rpc((await ui.signIn("clerk@example.test", "another long passphrase")) as string);
    await root.admins.remove(clerk.id);
    expect(await ui.signIn("clerk@example.test", "another long passphrase")).toBe(401);
    // A session ends with its account, not when its access token would expire.
    expect(await outcome(before.account.me())).toBe("UNAUTHORIZED");
    expect(await fault(root.admins.remove(clerk.id))).toBe("NOT_FOUND 404");
    // A removed person is no longer listed, and the same email can be added again with a new password.
    expect((await root.admins.list()).map((a) => a.email)).toEqual(["ops@example.test"]);
    const back = await root.admins.create({ email: "clerk@example.test", password: "a third long passphrase", apps: ["shop"] });
    expect(back.id).toBe(clerk.id);
    expect(typeof (await ui.signIn("clerk@example.test", "a third long passphrase"))).toBe("string");
    // A revoked bot is no longer listed either.
    await root.bots.revoke(appBot.id);
    expect((await root.bots.list()).map((b) => b.name)).toEqual(["shop"]);
  } finally {
    await stop();
  }
}, 60000);

test("a signed-in person streams objects through /admin/vfs/object within the reach of their claims", async () => {
  const { daemon, stop } = await start({ BACKPLANE_AUTH_MASTER_KEY: masterKey() });
  try {
    const root = await connectBackplane({ app: "shop" });
    await root.admins.create({ email: "clerk@example.test", password: PASSWORD, apps: ["shop"] });
    const ui = page(daemon.url);
    const token = (await ui.signIn("clerk@example.test")) as string;
    const object = (app: string, key: string) => daemon.url + "/admin/vfs/object?" + new URLSearchParams({ app, tenant: "acme", bucket: "files", key });
    const as = (headers: Record<string, string> = {}) => ({ Authorization: "Bearer " + token, Origin: daemon.url, ...headers });
    const put = await fetch(object("shop", "a/b.txt"), { method: "PUT", headers: as(), body: "héllo" });
    expect(put.status).toBe(200);
    expect(await put.json()).toMatchObject({ key: "a/b.txt", size: 6 });
    const got = await fetch(object("shop", "a/b.txt"), { headers: as() });
    expect([got.status, await got.text()]).toEqual([200, "héllo"]);
    // The same bytes reach a bot of the app; another app, a key and another origin do not reach the route.
    expect(new TextDecoder().decode((await root.tenant("acme").vfs("files").get("a/b.txt") as { value: Uint8Array }).value)).toBe("héllo");
    expect((await fetch(object("other", "a/b.txt"), { headers: as() })).status).toBe(403);
    expect((await fetch(object("shop", "a/b.txt"), { headers: { Authorization: "Bearer " + process.env.API_KEY } })).status).toBe(401);
    expect((await fetch(object("shop", "x.txt"), { method: "PUT", headers: as({ Origin: "http://evil.example" }), body: "x" })).status).toBe(403);
  } finally {
    await stop();
  }
});

test("the admin routes say auth is off without a master key, and bad admin settings fail the start", async () => {
  const { daemon, stop } = await start();
  try {
    expect(await (await fetch(daemon.url + "/admin/config.json")).json()).toEqual({ auth: false });
    expect((await page(daemon.url).post("/admin/auth/login", {})).status).toBe(404);
    expect(await fault((await connectBackplane({ app: "shop" })).admins.list())).toBe("UNAVAILABLE 503");
    // A source checkout has no built UI, so /admin/ is not served.
    expect((await fetch(daemon.url + "/admin/")).status).toBe(404);
  } finally {
    await stop();
  }
  expect(await fault(start({ BACKPLANE_ADMIN_ORIGINS: "https://a.example/path" }))).toContain("BACKPLANE_ADMIN_ORIGINS must list origins");
}, 60000);

test("make bot and make admin call the running daemon with the root key; make admin reads the password from stdin", async () => {
  const { mkdtemp, rm, writeFile } = await import("node:fs/promises");
  const { spawnSync } = await import("node:child_process");
  const { tmpdir } = await import("node:os");
  const { join, resolve } = await import("node:path");
  const { freePort } = await import("./daemon.js");
  const dir = await mkdtemp(join(tmpdir(), "backplane-admin-"));
  const port = await freePort();
  const url = "http://127.0.0.1:" + port;
  const env = {
    ...process.env,
    PORT: String(port),
    API_KEY: randomBytes(24).toString("hex"),
    BACKPLANE_DATA_DIR: join(dir, "data"),
    BACKPLANE_AUTH_MASTER_KEY: masterKey(),
  };
  await writeFile(join(dir, ".env"), "API_KEY=" + env.API_KEY + "\n");
  const script = resolve(import.meta.dir, "../scripts/service.ts");
  const cli = resolve(import.meta.dir, "../src/cli.ts");
  const verb = (name: string, flags: Record<string, string>, input = "", extra: Record<string, string> = {}) => {
    const args = Object.entries({ name: "backplane", ...flags }).flatMap(([k, v]) => ["--" + k, v]);
    const r = spawnSync("node", [script, ...args, name], { cwd: dir, env: { ...env, ...extra }, input, encoding: "utf8" });
    return { code: r.status, out: JSON.parse(r.stdout.trim().split("\n").at(-1) ?? "null") };
  };
  try {
    // Without a master key both say how to switch auth on.
    expect(verb("start", { run: "exec bun " + cli }, "", { BACKPLANE_AUTH_MASTER_KEY: "" }).code).toBe(0);
    expect(verb("bot", { app: "shop" })).toMatchObject({ code: 1, out: { ok: false, code: "UNAVAILABLE", fix: expect.stringContaining("BACKPLANE_AUTH_MASTER_KEY") } });
    expect(verb("stop", {}).code).toBe(0);
    expect(verb("start", { run: "exec bun " + cli }).code).toBe(0);
    expect(verb("bot", { app: "shop" })).toMatchObject({ code: 0, out: { ok: true, name: "shop", apps: ["shop"], key: expect.stringMatching(/^dfa_/) } });
    expect(verb("bot", {})).toMatchObject({ code: 1, out: { ok: false, fix: "make bot APP=<app name>" } });
    const first = verb("admin", { email: "ops@example.test", apps: "" }, PASSWORD + "\n");
    expect(first).toMatchObject({ code: 0, out: { ok: true, created: true, email: "ops@example.test", admin: true } });
    expect(JSON.stringify(first.out)).not.toContain(PASSWORD);
    expect(typeof (await page(url).signIn("ops@example.test"))).toBe("string");
    // The same command resets a lost password, and keeps the person's access.
    expect(verb("admin", { email: "ops@example.test", apps: "" }, "a new long passphrase\n")).toMatchObject({ code: 0, out: { created: false, admin: true } });
    expect(await page(url).signIn("ops@example.test")).toBe(401);
    expect(typeof (await page(url).signIn("ops@example.test", "a new long passphrase"))).toBe("string");
    expect(verb("admin", { email: "clerk@example.test", apps: "shop,blog" }, PASSWORD)).toMatchObject({ code: 0, out: { created: true, admin: false } });
    expect(verb("admin", { email: "x@example.test" }, "")).toMatchObject({ code: 1, out: { ok: false, fix: "make admin EMAIL=x@example.test < password.txt" } });
    expect(verb("admin", {}, PASSWORD)).toMatchObject({ code: 1, out: { fix: "make admin EMAIL=<email> [APPS=a,b] < password.txt" } });
  } finally {
    verb("stop", {});
    await rm(dir, { recursive: true, force: true });
  }
}, 60000);
