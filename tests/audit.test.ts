import { test, expect } from "bun:test";
import { randomBytes } from "node:crypto";
import { createServer } from "defuss-serve";
import { BackplaneError, connectBackplane } from "../src/client.js";
import { freePort, start } from "./daemon.js";

const fault = (promise: Promise<unknown>) =>
  promise.then(
    () => "OK",
    (e: unknown) => (e instanceof BackplaneError ? e.code + " " + e.status : String(e)),
  );
const masterKey = () => randomBytes(32).toString("base64url");
const PASSWORD = "correct horse battery staple";
const post = (url: string, path: string, body: unknown, origin = url) =>
  fetch(url + path, { method: "POST", headers: { Origin: origin, "content-type": "application/json" }, body: JSON.stringify(body) });

test("an admin user is disabled and enabled again: sign-in and the session fail while disabled, access and password stay", async () => {
  const { daemon, stop } = await start({ BACKPLANE_AUTH_MASTER_KEY: masterKey() });
  try {
    const root = await connectBackplane({ app: "shop" });
    const clerk = await root.admins.create({ email: "clerk@example.test", password: PASSWORD, apps: ["shop", "notes"] });
    const signIn = async () => {
      const r = await post(daemon.url, "/admin/auth/login", { email: "clerk@example.test", password: PASSWORD, tenantId: "_backplane" });
      return r.ok ? ((await r.json()) as { accessToken: string }).accessToken : r.status;
    };
    const token = await signIn();
    const me = (t: string) =>
      fetch(daemon.url + "/admin/auth/me", { headers: { Authorization: "Bearer " + t, Origin: daemon.url } }).then((r) => r.status);
    expect(await me(token as string)).toBe(200);
    expect(await root.admins.setStatus(clerk.id, "disabled")).toMatchObject({ id: clerk.id, status: "disabled", apps: ["notes", "shop"] });
    expect(await me(token as string)).toBe(401);
    expect(await signIn()).toBe(401);
    // Enabling needs no new password, and the apps stay.
    expect(await root.admins.setStatus(clerk.id, "active")).toMatchObject({ status: "active", apps: ["notes", "shop"] });
    expect(typeof (await signIn())).toBe("string");
    expect(await fault(root.admins.setStatus(clerk.id, "gone" as never))).toBe("INVALID_ARGUMENT 400");
    expect(await fault(root.admins.setStatus("nobody", "disabled"))).toBe("NOT_FOUND 404");
  } finally {
    await stop();
  }
}, 30000);

test("a member's claims are replaced in their tenant, which ends their sessions, and authenticate with anyClaims refuses a member holding none", async () => {
  const { stop } = await start({ BACKPLANE_AUTH_MASTER_KEY: masterKey() });
  const port = await freePort();
  const backplane = await connectBackplane({ app: "shop" });
  const server = createServer({ host: "127.0.0.1", port, plugins: [backplane.auth.proxy()] });
  await server.start();
  const origin = "http://127.0.0.1:" + port;
  try {
    await backplane.auth.configure({ origin });
    const acme = backplane.tenant("acme").auth;
    const ada = await acme.addMember({ email: "ada@example.com", password: PASSWORD, claims: ["member"] });
    const login = async () => {
      const r = await post(origin, "/auth/login", { email: "ada@example.com", password: PASSWORD, tenantId: "acme" });
      return "Bearer " + ((await r.json()) as { accessToken: string }).accessToken;
    };
    const app = { anyClaims: ["member", "admin"] };
    const before = await login();
    expect((await acme.authenticate(before, app)).claims).toEqual(["member"]);
    expect(await acme.setClaims(ada.subjectId, ["admin"])).toEqual({ subjectId: ada.subjectId, claims: ["admin"] });
    // The change ends the member's sessions, even though it grants more; a new sign-in carries the new claims.
    expect(await fault(acme.authenticate(before, app))).toBe("UNAUTHORIZED 401");
    expect((await acme.authenticate(await login(), app)).claims).toEqual(["admin"]);
    expect((await acme.members()).items.find((m) => m.subjectId === ada.subjectId)?.claims).toEqual(["admin"]);
    // A member holding neither scope is refused by an app that asks for one.
    await acme.setClaims(ada.subjectId, []);
    expect(await fault(acme.authenticate(await login(), app))).toBe("FORBIDDEN 403");
    // Only a member of this tenant; claims must be strings.
    expect(await fault(backplane.tenant("other").auth.setClaims(ada.subjectId, ["member"]))).toBe("NOT_FOUND 404");
    expect(await fault(acme.setClaims(ada.subjectId, "member" as never))).toBe("INVALID_ARGUMENT 400");
  } finally {
    await server.stop();
    await stop();
  }
}, 30000);

test("every account change leaves one line naming who made it, by ID: admins and bots in the daemon's log, members in their tenant's", async () => {
  const { stop } = await start({ BACKPLANE_AUTH_MASTER_KEY: masterKey() });
  try {
    const root = await connectBackplane({ app: "shop" });
    const ops = await root.admins.create({ email: "ops@example.test", password: PASSWORD, admin: true });
    await root.admins.setAccess(ops.id, { apps: ["shop"] });
    await root.admins.setStatus(ops.id, "disabled");
    await root.admins.setPassword(ops.id, "another long passphrase");
    await root.admins.remove(ops.id);
    const bot = await root.bots.create({ name: "worker", apps: ["shop"] });
    await root.bots.rotate(bot.id);
    // A change made by a bot names the bot.
    const admin = await root.bots.create({ name: "admin-bot", admin: true });
    await (await connectBackplane({ app: "shop", apiKey: admin.key })).bots.revoke(bot.id);
    // A failed change leaves no line.
    await fault(root.admins.setStatus("nobody", "disabled"));

    await root.auth.configure({ origin: "http://127.0.0.1:9" });
    const acme = root.tenant("acme").auth;
    const ada = await acme.addMember({ email: "ada@example.com", password: PASSWORD, claims: ["member"] });
    await acme.setClaims(ada.subjectId, ["admin"]);
    await acme.setStatus(ada.subjectId, "disabled");
    await acme.setPassword(ada.subjectId, "another long passphrase");
    const key = await acme.createApiKey({ name: "agent", claims: ["member"] });
    await acme.revokeApiKey(key.id);
    await acme.removeMember(ada.subjectId);

    const own = (await (await connectBackplane({ app: "_backplane" })).logs().read({ limit: 500 })).records
      .map((r) => r.message)
      .filter((m) => m.startsWith("account "));
    expect(own.sort()).toEqual(
      [
        `account create admin=${ops.id} scopes=admin by=root`,
        `account setAccess admin=${ops.id} scopes=app:shop by=root`,
        `account setStatus admin=${ops.id} status=disabled by=root`,
        `account setPassword admin=${ops.id} by=root`,
        `account remove admin=${ops.id} by=root`,
        `account create bot=${bot.id} scopes=app:shop by=root`,
        `account rotate bot=${bot.id} by=root`,
        `account create bot=${admin.id} scopes=admin by=root`,
        `account revoke bot=${bot.id} by=bot:${admin.id}`,
      ].sort(),
    );
    const tenantLines = (await root.tenant("acme").logs().read({ limit: 500 })).records
      .filter((r) => r.message.startsWith("account "))
      .map((r) => [r.message, r.context]);
    expect(tenantLines.sort((a, b) => String(a[0]).localeCompare(String(b[0])))).toEqual(
      [
        ["account addMember", { subject: ada.subjectId, scopes: "member", created: true, by: "root" }],
        ["account setClaims", { subject: ada.subjectId, scopes: "admin", by: "root" }],
        ["account setStatus", { subject: ada.subjectId, status: "disabled", by: "root" }],
        ["account setPassword", { subject: ada.subjectId, by: "root" }],
        ["account createApiKey", { key: key.id, subject: key.subjectId, scopes: "member", by: "root" }],
        ["account revokeApiKey", { key: key.id, by: "root" }],
        ["account removeMember", { subject: ada.subjectId, by: "root" }],
      ].sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
    );
    // No line holds an email or a password.
    expect(JSON.stringify([own, tenantLines])).not.toMatch(/@example|passphrase|staple/);
  } finally {
    await stop();
  }
}, 30000);
