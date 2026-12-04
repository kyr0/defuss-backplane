import { test, expect } from "bun:test";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { start } from "./daemon.js";

const PASSWORD = "correct horse battery staple";
const root = join(import.meta.dir, "..");

/** Runs `script` with the daemon's port and root key, as `bun run members …` does with this checkout's .env. */
async function run(script: string, args: string[], stdin = "") {
  const child = Bun.spawn([process.execPath, join(root, script), ...args], {
    env: { PATH: process.env.PATH ?? "", PORT: process.env.PORT!, API_KEY: process.env.API_KEY! },
    stdin: new Blob([stdin]),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  return { code, out: out.trim() ? JSON.parse(out.trim()) : null, err };
}
/** The operator's command exactly as typed: `bun run members …` in the checkout, through package.json's script. */
async function members(args: string[], stdin = "") {
  const child = Bun.spawn([process.execPath, "run", "--silent", "members", ...args], {
    cwd: root,
    env: { PATH: process.env.PATH ?? "", PORT: process.env.PORT!, API_KEY: process.env.API_KEY! },
    stdin: new Blob([stdin]),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  return { code, out: out.trim() ? JSON.parse(out.trim()) : null, err };
}
const byEmail = (a: { email: string }, b: { email: string }) => a.email.localeCompare(b.email);

test("bun run members manages the console's people with scopes: create, update-scopes, disable, enable, reset-password, list", async () => {
  const { daemon, stop } = await start({ BACKPLANE_AUTH_MASTER_KEY: randomBytes(32).toString("base64url") });
  const signIn = (email: string, password = PASSWORD) =>
    fetch(daemon.url + "/admin/auth/login", {
      method: "POST",
      headers: { Origin: daemon.url, "content-type": "application/json" },
      body: JSON.stringify({ email, password, tenantId: "_backplane" }),
    }).then((r) => r.status);
  try {
    expect(await members(["create", "ops@example.test", "--scopes", "admin"], PASSWORD + "\n")).toMatchObject({
      code: 0,
      out: { ok: true, created: true, email: "ops@example.test", scopes: ["admin"], status: "active" },
    });
    expect(await signIn("ops@example.test")).toBe(200);
    // App scopes name any app the backplane can hold, deployed or not.
    const jane = await members(["create", "jane@example.test", "--scopes=app:notes,app:linear-clone"], PASSWORD);
    expect(jane.code).toBe(0);
    expect(jane.out.scopes.sort()).toEqual(["app:linear-clone", "app:notes"]);
    expect(JSON.stringify(jane)).not.toContain(PASSWORD);
    expect(await members(["update-scopes", "jane@example.test", "--scopes", "app:notes"])).toMatchObject({ code: 0, out: { scopes: ["app:notes"] } });
    expect(await members(["disable", "jane@example.test"])).toMatchObject({ code: 0, out: { status: "disabled" } });
    expect(await signIn("jane@example.test")).toBe(401);
    expect(await members(["enable", "jane@example.test"])).toMatchObject({ code: 0, out: { status: "active", scopes: ["app:notes"] } });
    expect(await signIn("jane@example.test")).toBe(200);
    expect(await members(["reset-password", "jane@example.test"], "another long passphrase\n")).toMatchObject({ code: 0, out: { changed: true } });
    expect(await signIn("jane@example.test")).toBe(401);
    expect(await signIn("jane@example.test", "another long passphrase")).toBe(200);
    expect((await members(["list"])).out.members.sort(byEmail)).toEqual(
      [
        { email: "ops@example.test", scopes: ["admin"], status: "active" },
        { email: "jane@example.test", scopes: ["app:notes"], status: "active" },
      ].sort(byEmail),
    );

    // Refused, and nothing changes: a taken email, a scope that is none, a name no app can have, an unknown person.
    expect(await members(["create", "jane@example.test", "--scopes", "admin"], PASSWORD)).toMatchObject({ code: 1, out: { ok: false, error: expect.stringContaining("update-scopes") } });
    expect(await members(["update-scopes", "jane@example.test", "--scopes", "notes"])).toMatchObject({ code: 1, out: { ok: false, error: expect.stringContaining("app:<name>") } });
    expect(await members(["update-scopes", "jane@example.test", "--scopes", "app:_backplane"])).toMatchObject({ code: 1, out: { ok: false, code: "INVALID_ARGUMENT" } });
    expect(await members(["disable", "nobody@example.test"])).toMatchObject({ code: 1, out: { ok: false, error: expect.stringContaining("No console member") } });
    expect((await members(["list"])).out.members.find((m: { email: string }) => m.email === "jane@example.test").scopes).toEqual(["app:notes"]);
    // The wrapper refuses before it asks for a password: no --scopes, an unknown command, an empty password.
    expect(await members(["create", "x@example.test"], PASSWORD)).toMatchObject({ code: 1, out: null, err: expect.stringContaining("--scopes is required") });
    expect(await members(["reset-password", "jane@example.test", "--scopes", "admin"], "a third long passphrase\n")).toMatchObject({ code: 1, out: null, err: expect.stringContaining("--scopes is only for create and update-scopes") });
    expect(await signIn("jane@example.test", "another long passphrase")).toBe(200);
    for (const args of [["remove", "jane@example.test"], ["disable"], []])
      expect(await members(args)).toMatchObject({ code: 1, out: null, err: expect.stringContaining("usage: bun run members") });
    expect(await members(["reset-password", "jane@example.test"], "\n")).toMatchObject({ code: 1, err: expect.stringContaining("empty") });
    // The account command itself, as the VM runs it: the same refusals as JSON.
    expect(await run("src/cli.ts", ["members", "list", "extra"])).toMatchObject({ code: 1, out: { ok: false, error: expect.stringContaining("usage: members") } });
    expect(await run("src/cli.ts", ["members", "create", "y@example.test", "--scopes", "admin"], "")).toMatchObject({ code: 1, out: { ok: false, error: expect.stringContaining("stdin and was empty") } });
  } finally {
    await stop();
  }
}, 60000);
