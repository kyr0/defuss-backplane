/** VERIFIED: make e2e runs it on each daemon phase. The packed package's signaling rooms as an app serves them: a
 * defuss-serve listener mounts `webrtc.proxy` with the app's own bot key, and defuss-webrtc's conformance suite (the
 * one its reference server passes) runs against it twice, as an open server and with a server password. With
 * `browser`, two Chromium pages then load defuss-webrtc's ManualPeer from the same listener, signal through the proxy
 * and exchange a message over the data channel they opened. Prints one JSON line.
 * `node consumer-webrtc.ts <phase> [browser]`; the phase names the app, so each daemon phase starts clean. */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { cp, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer as listenOn } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { connectBackplane } from "defuss-backplane/client";
import { createServer } from "defuss-serve";
import { chromium } from "playwright-core";

const exec = promisify(execFile);
const phase = process.argv[2] ?? "e2e";
const browse = process.argv[3] === "browser";
const app = ("webrtc-" + phase).toLowerCase().replace(/[^a-z0-9_-]/g, "-");
const serverPassword = "e2e-sërver-pässword";
async function freePort() {
  const probe = listenOn().listen(0, "127.0.0.1");
  await new Promise((done) => probe.once("listening", done));
  const { port } = probe.address() as { port: number };
  await new Promise((done) => probe.close(done));
  return port;
}

/** Runs the installed suite against `base`; the path is absolute because node --test skips node_modules otherwise. */
async function conformance(base: string, password: string) {
  const suite = fileURLToPath(import.meta.resolve("defuss-webrtc/conformance"));
  const run = await exec(process.execPath, ["--test", "--test-reporter=tap", suite], {
    env: { ...process.env, E2E_BASE_URL: base, E2E_SERVER_PASSWORD: password },
    timeout: 120000,
  }).catch((error: { stdout?: string; stderr?: string }) => {
    throw new Error("conformance failed against " + base + ":\n" + (error.stdout ?? "").split("\n").filter((l) => /^\s*not ok|^# /.test(l)).join("\n") + (error.stderr ?? ""));
  });
  const count = (name: string) => Number(new RegExp("^# " + name + " (\\d+)$", "m").exec(run.stdout)?.[1]);
  const result = { tests: count("tests"), pass: count("pass"), fail: count("fail") };
  assert.ok(result.pass > 0 && result.fail === 0 && result.pass === result.tests, JSON.stringify(result));
  return result;
}

/** A page that signals as one peer, as defuss-webrtc's README sketches it, with host candidates only. */
const PAGE = `<!doctype html><meta charset="utf-8"><title>peer</title>
<script type="module">
import { ManualPeer } from "./lib/webrtc/index.js";
const q = new URLSearchParams(location.search);
const me = { peerId: q.get("peer"), nickname: q.get("peer") };
const base = "/webrtc/v1/rooms/" + q.get("room");
async function api(method, path, body) {
  const response = await fetch(base + path, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  const json = await response.json();
  if (!response.ok) throw new Error(json.message);
  return json;
}
window.received = [];
const opened = (channel) => { channel.onmessage = (event) => window.received.push(String(event.data)); channel.send("hello from " + me.peerId); };
const peer = () => new ManualPeer({ peerId: me.peerId, iceServers: [] });
const pending = new Map(), answered = new Set();
if (q.has("create")) await api("POST", "", me);
else {
  const offers = [];
  for (const member of (await api("GET", "/members")).members) {
    const own = peer(), bundle = await own.createOffer();
    pending.set(bundle.sessionId, own);
    offers.push({ to: member.peerId, bundle });
  }
  await api("POST", "/join", { ...me, offers });
}
window.leave = () => api("POST", "/leave", { peerId: me.peerId });
window.ready = true;
setInterval(async () => {
  const state = await api("GET", "/members?peerId=" + encodeURIComponent(me.peerId));
  for (const answer of state.answers) {
    const own = answer.to === me.peerId && pending.get(answer.sessionId);
    if (!own) continue;
    pending.delete(answer.sessionId);
    await own.acceptAnswer(answer.bundle);
    own.waitForOpen().then(opened);
  }
  for (const offer of state.offers) {
    if (offer.to !== me.peerId || answered.has(offer.sessionId)) continue;
    answered.add(offer.sessionId);
    const own = peer(), bundle = await own.acceptOffer(offer.bundle);
    await api("POST", "/answers", { from: me.peerId, to: offer.from, sessionId: offer.sessionId, bundle });
    own.waitForOpen().then(opened);
  }
}, 250);
</script>`;

/** Two pages in Chromium pair through the proxy and each receives the other's message; then both leave. */
async function peers(origin: string, tenant: ReturnType<Awaited<ReturnType<typeof connectBackplane>>["tenant"]>) {
  // VERIFIED in defuss-webrtc's playwright.config.mjs: Chromium hides host addresses behind mDNS names, which do not
  // resolve on CI hosts, so local peers find no path unless the feature is off.
  const browser = await chromium.launch({ args: ["--disable-features=WebRtcHideLocalIpsWithMdns"] });
  try {
    const errors: string[] = [];
    const open = async (query: string) => {
      const page = await browser.newPage();
      page.on("pageerror", (error) => errors.push(error.message));
      page.on("console", (message) => message.type() === "error" && errors.push(message.text()));
      await page.goto(origin + "/?room=mesh&" + query);
      await page.waitForFunction(() => (window as unknown as { ready?: boolean }).ready === true);
      return page;
    };
    const a = await open("peer=a&create=1");
    const b = await open("peer=b");
    const heard = (page: typeof a, text: string) =>
      page.waitForFunction((t) => (window as unknown as { received: string[] }).received.includes(t), text, { timeout: 30000 });
    await Promise.all([heard(a, "hello from b"), heard(b, "hello from a")]);
    assert.deepEqual(errors, []);
    assert.deepEqual((await tenant.webrtc.inspect("mesh")).members.map((m) => m.peerId), ["a", "b"]);
    for (const page of [a, b]) await page.evaluate(() => (window as unknown as { leave(): Promise<unknown> }).leave());
    assert.deepEqual(await tenant.webrtc.rooms(), []);
  } finally {
    await browser.close();
  }
}

const root = await connectBackplane({ app });
// The app's own bot, which its proxy uses instead of the root key.
const bot = await root.bots.create({ name: app, apps: [app] });
const own = await connectBackplane({ app, apiKey: bot.key });
const site = await mkdtemp(join(tmpdir(), "webrtc-site-"));
await writeFile(join(site, "index.html"), PAGE);
// The library's browser modules, served beside the page: dist/webrtc imports ../id.js.
await cp(dirname(dirname(fileURLToPath(import.meta.resolve("defuss-webrtc/webrtc")))), join(site, "lib"), { recursive: true });
const ports = [await freePort(), await freePort()];
const servers = [
  createServer({ host: "127.0.0.1", port: ports[0], publicDir: site, plugins: [own.webrtc.proxy({ tenant: "open" })] }),
  createServer({ host: "127.0.0.1", port: ports[1], plugins: [own.webrtc.proxy({ tenant: (request) => request.headers.get("x-tenant") ?? "locked", serverPassword })] }),
];
for (const server of servers) await server.start();
try {
  const open = await conformance(`http://127.0.0.1:${ports[0]}/webrtc`, "");
  const locked = await conformance(`http://127.0.0.1:${ports[1]}/webrtc`, serverPassword);
  // The suite leaves what it made; the tenants are empty again.
  assert.deepEqual([await own.tenant("open").webrtc.rooms(), await own.tenant("locked").webrtc.rooms()], [[], []]);
  if (browse) await peers(`http://127.0.0.1:${ports[0]}`, own.tenant("open"));
  process.stdout.write(JSON.stringify({ phase, webrtc: { open, locked, browser: browse ? "chromium" : null } }) + "\n");
} finally {
  for (const server of servers) await server.stop();
  await root.bots.revoke(bot.id);
  await rm(site, { recursive: true, force: true });
}
