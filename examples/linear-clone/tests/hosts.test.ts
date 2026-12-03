/** VERIFIED requirement (the Hetzner deployment, infra/DOMAINS.md): one app process serves every public name of the
 * app behind the host's loopback nginx, which forwards the browser's Host. */
import { expect, test } from "bun:test";
import { request } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connectBackplane } from "defuss-backplane/client";
import { loadConfig } from "../src/server/config.ts";
import { startServer } from "../src/server/server.ts";
import { freePort, startDaemon } from "./helpers/daemon.ts";

/** The status of a GET that names `host` in its Host field, as nginx forwards it. */
const statusFor = (url: string, host: string) =>
  new Promise<number>((done, fail) => {
    const { port } = new URL(url);
    const req = request({ host: "127.0.0.1", port, path: "/livez", headers: { host } }, (res) => {
      res.resume();
      done(res.statusCode ?? 0);
    });
    req.on("error", fail);
    req.end();
  });

test("every public origin's host reaches the app, another host does not, and sign-in registers them all", async () => {
  const daemon = await startDaemon();
  const publicDir = await mkdtemp(join(tmpdir(), "linear-clone-hosts-"));
  await writeFile(join(publicDir, "index.html"), "<!doctype html><title>Vector</title>");
  const origins = ["https://tracker.example", "https://issues.example"];
  const config = loadConfig({
    PORT: String(await freePort()),
    BACKPLANE_PORT: String(daemon.port),
    BACKPLANE_API_KEY: daemon.apiKey,
    PUBLIC_ORIGINS: origins.join(","),
    TRUST_LOOPBACK_PROXY: "1",
  });
  const server = await startServer(config, { publicDir });
  try {
    for (const host of ["tracker.example", "issues.example", "127.0.0.1"]) expect(await statusFor(server.url, host)).toBe(200);
    expect(await statusFor(server.url, "evil.example")).not.toBe(200);
    const root = await connectBackplane({ app: "linear-clone", port: daemon.port, apiKey: daemon.rootKey });
    expect(await root.auth.status()).toMatchObject({ origin: origins[0], origins, forwardedHops: 1 });
  } finally {
    await server.close();
    await daemon.stop();
    await rm(publicDir, { recursive: true, force: true });
  }
}, 60000);
