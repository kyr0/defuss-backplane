/** VERIFIED: make e2e runs it. Drives admin/Makefile as a developer does: `make -C admin start` builds, starts the daemon
 * and opens the console in the browser; Chromium then loads the URL it opened and must show the sign-in page without a
 * console error or failed request. Every verb runs once (help, start twice, status, log, restart, stop).
 *
 * Isolation: a service name of its own (tmp/<name>.pid, var/log/<name>.*), a free port, a throwaway data directory and
 * fresh keys. The process environment wins over .env (node's loadEnvFile keeps set variables), so the developer's
 * daemon and data stay untouched; the checkout needs a .env only because `make start` refuses to run without one.
 * BROWSER points at a script that records the URL instead of opening a window. Why not let the OS opener run: it needs a
 * desktop, which CI lacks, and the window it opens cannot be checked; the recorded URL is the opener's exact argument,
 * and Playwright's Chromium loading it checks what a person would see. Writes output/admin-start.json and
 * output/admin-start.png. `node scripts/e2e-admin-start.ts` */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";

const NAME = "defuss-backplane-admin-e2e";
const log = (msg: string) => console.log(new Date().toISOString() + " INFO " + msg);

const port = await new Promise<number>((done, fail) => {
  const probe = createServer().listen(0, "127.0.0.1", () => {
    const { port } = probe.address() as { port: number };
    probe.close(() => done(port));
  });
  probe.on("error", fail);
});
const tmp = mkdtempSync(join(tmpdir(), "admin-start-"));
const opened = join(tmp, "opened.url");
const opener = join(tmp, "open.sh");
writeFileSync(opener, `#!/bin/sh\nprintf %s "$1" > '${opened}'\n`);
chmodSync(opener, 0o755);
const env = {
  ...process.env,
  PORT: String(port),
  BACKPLANE_DATA_DIR: join(tmp, "data"),
  API_KEY: randomBytes(32).toString("hex"),
  BACKPLANE_AUTH_MASTER_KEY: randomBytes(32).toString("base64url"),
  BACKPLANE_ADMIN_ORIGINS: "",
  BROWSER: opener,
  MAKEFLAGS: "",
};
// --no-print-directory: GNU Make 4, as on CI, prints "make[1]: Leaving directory …" after a -C run, which became the
// last line `json` read; macOS's GNU Make 3.81 prints none, so the e2e passed here and failed there.
const make = (verb: string, ...vars: string[]) =>
  execFileSync("make", ["--no-print-directory", "-C", "admin", verb, "NAME=" + NAME, ...vars], { env, encoding: "utf8", timeout: 300000 });
const json = (out: string) => JSON.parse(out.trim().split("\n").at(-1)!) as Record<string, unknown>;
const consoleUrl = `http://127.0.0.1:${port}/admin/`;
const report: Record<string, unknown> = { port, url: consoleUrl };

assert.ok(existsSync(".env"), "the checkout has no .env; run make setup");
mkdirSync("output", { recursive: true });
try {
  assert.match(make("help"), /start .*open the console/);

  const started = json(make("start"));
  assert.equal(started.state, "running");
  assert.equal(started.started, true);
  assert.equal(readFileSync(opened, "utf8"), consoleUrl, "make start opens the console URL");
  log(`started url=${consoleUrl}`);

  const problems: string[] = [];
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    page.on("console", (m) => m.type() === "error" && problems.push("console: " + m.text()));
    page.on("pageerror", (e) => problems.push("page: " + e.message));
    page.on("requestfailed", (r) => problems.push("failed: " + r.url()));
    page.on("response", (r) => r.status() >= 400 && problems.push("http: " + r.status() + " " + r.url()));
    await page.goto(readFileSync(opened, "utf8"));
    await page.locator("[data-signin]:not([hidden]) [data-signin-form]").waitFor({ timeout: 15000 });
    assert.equal(await page.title(), "defuss-backplane console");
    await page.screenshot({ path: "output/admin-start.png" });
  } finally {
    await browser.close();
  }
  assert.deepEqual(problems, []);
  log("console shows sign-in");

  // A running daemon is kept, and the console opens again.
  rmSync(opened);
  assert.equal(json(make("start")).started, false);
  assert.equal(readFileSync(opened, "utf8"), consoleUrl);
  // An empty BROWSER opens nothing.
  rmSync(opened);
  assert.equal(json(make("start", "BROWSER=")).state, "running");
  assert.equal(existsSync(opened), false, "make start BROWSER= opens nothing");

  assert.equal(json(make("status")).state, "running");
  assert.ok(make("log").trim().split("\n").some((line) => (JSON.parse(line) as { msg: string }).msg.includes("listening")));

  const restarted = json(make("restart"));
  assert.equal(restarted.started, true);
  assert.equal(readFileSync(opened, "utf8"), consoleUrl);

  assert.equal(json(make("stop")).state, "stopped");
  assert.equal(json(make("status")).state, "stopped");
  report.ok = true;
  log("admin make verbs passed");
} catch (error) {
  report.ok = false;
  report.error = String((error as Error).stack ?? error);
  throw error;
} finally {
  try {
    make("stop");
  } catch {}
  rmSync(tmp, { recursive: true, force: true });
  writeFileSync("output/admin-start.json", JSON.stringify(report, null, 2) + "\n");
}
