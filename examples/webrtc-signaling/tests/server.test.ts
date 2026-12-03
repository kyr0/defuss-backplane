/** VERIFIED requirement (human, 2026-12-03): the service answers 1:1 like defuss-webrtc's reference server. The proof is
 * that server's own conformance suite (`defuss-webrtc/conformance`), run against the bundled dist/server.js as the
 * deployment runs it, open and with a server password, on a real daemon. */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { connectBackplane } from "../../../src/client.ts";
import { freePort, start } from "../../../tests/daemon.ts";
import { APP, settings } from "../src/server.ts";

const exec = promisify(execFile);
const here = join(import.meta.dir, "..");
/** The suite of the version the example pins, absolute because node --test skips paths under node_modules. */
const suite = fileURLToPath(import.meta.resolve("defuss-webrtc/conformance"));
let daemon: Awaited<ReturnType<typeof start>>;
let key: string;

beforeAll(async () => {
  daemon = await start({ BACKPLANE_AUTH_MASTER_KEY: randomBytes(32).toString("base64url") });
  const root = await connectBackplane({ app: APP });
  key = (await root.bots.create({ name: APP, apps: [APP] })).key;
});
afterAll(() => daemon?.stop());

/** Runs dist/server.js with `env`, waits for /readyz, then runs the suite against it; returns the suite's counts. */
async function conformance(env: Record<string, string>) {
  const port = await freePort();
  const backplanePort = new URL(daemon.daemon.url).port;
  const child = Bun.spawn(["bun", "dist/server.js"], {
    cwd: here,
    env: { PATH: process.env.PATH ?? "", PORT: String(port), BACKPLANE_PORT: backplanePort, BACKPLANE_API_KEY: key, ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  try {
    const base = "http://127.0.0.1:" + port;
    let ready = false;
    for (let i = 0; i < 100 && !ready; i++) ready = (await fetch(base + "/readyz").then((r) => r.ok, () => false)) || (await Bun.sleep(50), false);
    if (!ready) {
      child.kill("SIGTERM");
      throw new Error("dist/server.js did not become ready: " + (await new Response(child.stdout).text()) + (await new Response(child.stderr).text()));
    }
    const run = await exec("node", ["--test", "--test-reporter=tap", suite], {
      env: { ...process.env, E2E_BASE_URL: base, E2E_SERVER_PASSWORD: env.SERVER_PASSWORD ?? "" },
      timeout: 120000,
    }).catch((error: { stdout?: string }) => ({ stdout: error.stdout ?? "" }));
    const count = (name: string) => Number(new RegExp("^# " + name + " (\\d+)$", "m").exec(run.stdout)?.[1]);
    child.kill("SIGTERM");
    // A clean stop on SIGTERM, as systemd stops it.
    return { tests: count("tests"), pass: count("pass"), fail: count("fail"), exit: await child.exited };
  } finally {
    child.kill("SIGTERM");
  }
}

test("the bundled server passes defuss-webrtc's conformance suite as an open server", async () => {
  const result = await conformance({});
  expect(result.fail).toBe(0);
  expect(result.pass).toBe(result.tests);
  expect(result.tests).toBeGreaterThan(0);
  expect(result.exit).toBe(0);
}, 180000);

test("with SERVER_PASSWORD it passes the suite's password cases too", async () => {
  const result = await conformance({ SERVER_PASSWORD: "e2e-sërver-pässword" });
  expect([result.fail, result.pass === result.tests, result.tests > 0, result.exit]).toEqual([0, true, true, 0]);
}, 180000);

test("settings reports every problem at once and reads the deployment's origins", () => {
  expect(() => settings({ PORT: "0", BACKPLANE_PORT: "x", SIGNALING_TENANT: "a b", TRUST_LOOPBACK_PROXY: "2" })).toThrow(
    "Invalid configuration: PORT must be an integer from 1 to 65535; BACKPLANE_PORT must be an integer from 1 to 65535; BACKPLANE_API_KEY is required; SIGNALING_TENANT must have 1 to 48 letters, digits, - and _; TRUST_LOOPBACK_PROXY must be 0 or 1",
  );
  expect(settings({ BACKPLANE_API_KEY: "k", PUBLIC_ORIGINS: "https://webrtc-signaling.example", TRUST_LOOPBACK_PROXY: "1" })).toMatchObject({
    port: 8787,
    backplanePort: 43127,
    tenant: "default",
    hosts: ["webrtc-signaling.example"],
    trustLoopbackProxy: true,
  });
});
