/** VERIFIED: tests/server.test.ts runs defuss-webrtc's conformance suite against it. A WebRTC signaling server that
 * answers like defuss-webrtc's reference server (`server/`, room protocol v1) at the root of its own origin, so a
 * client written for that server only needs this server's URL. It keeps no state: the rooms live in the backplane, in
 * one tenant of the app `webrtc-signaling`, and this process forwards protocol v1 there with the app's bot key
 * (`webrtc.proxy`). Why not run the reference server itself: the deployment runs apps on the backplane, and the
 * backplane's rooms already pass the same conformance suite. */
import { createServer, type ServePlugin } from "defuss-serve";
import { connectBackplane } from "../../../src/client.ts";

export const APP = "webrtc-signaling";

export type Settings = {
  port: number;
  backplanePort: number;
  apiKey: string;
  /** The backplane tenant that holds the rooms. */
  tenant: string;
  /** Like the reference server's SERVER_PASSWORD: when set, every protocol request must send it. */
  serverPassword?: string;
  /** Hostnames the listener answers for besides loopback, from the deployment's PUBLIC_ORIGINS. */
  hosts: string[];
  trustLoopbackProxy: boolean;
};

const integer = (value: string, name: string, problems: string[]) => {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 65535) problems.push(name + " must be an integer from 1 to 65535");
  return n;
};

/** Reads and checks every setting at once, so a bad deployment fails at startup with all its problems. */
export function settings(env: Record<string, string | undefined>): Settings {
  const problems: string[] = [];
  const port = integer(env.PORT ?? "8787", "PORT", problems);
  const backplanePort = integer(env.BACKPLANE_PORT ?? "43127", "BACKPLANE_PORT", problems);
  const apiKey = env.BACKPLANE_API_KEY ?? "";
  if (!apiKey) problems.push("BACKPLANE_API_KEY is required");
  const tenant = env.SIGNALING_TENANT || "default";
  if (!/^[A-Za-z0-9_-]{1,48}$/.test(tenant)) problems.push("SIGNALING_TENANT must have 1 to 48 letters, digits, - and _");
  const hosts: string[] = [];
  for (const origin of (env.PUBLIC_ORIGINS ?? "").split(",").map((v) => v.trim()).filter(Boolean)) {
    const url = URL.canParse(origin) ? new URL(origin) : undefined;
    if (!url || url.origin !== origin) problems.push("PUBLIC_ORIGINS must list origins such as https://signal.example");
    else hosts.push(url.hostname);
  }
  const trust = env.TRUST_LOOPBACK_PROXY ?? "0";
  if (!["0", "1"].includes(trust)) problems.push("TRUST_LOOPBACK_PROXY must be 0 or 1");
  if (problems.length) throw new Error("Invalid configuration: " + problems.join("; "));
  return { port, backplanePort, apiKey, tenant, serverPassword: env.SERVER_PASSWORD || undefined, hosts, trustLoopbackProxy: trust === "1" };
}

/** Starts the listener on 127.0.0.1: protocol v1 at `/v1/*`, and `/readyz`, which passes while the backplane answers. */
export async function startServer(s: Settings) {
  const backplane = await connectBackplane({ app: APP, port: s.backplanePort, apiKey: s.apiKey });
  const up = () =>
    fetch(`http://127.0.0.1:${s.backplanePort}/readyz`, { signal: AbortSignal.timeout(2000) }).then(
      (r) => r.ok,
      () => false,
    );
  const rooms = backplane.webrtc.proxy({ tenant: s.tenant, path: "/", serverPassword: s.serverPassword });
  // One plugin owns the whole origin, because defuss-serve refuses an exact route inside another plugin's prefix.
  // /readyz is the one path the reference server does not have; every other path is protocol v1's, its 404 included.
  const service: ServePlugin = {
    ...rooms,
    name: "signaling",
    async fetch(request) {
      if (new URL(request.url).pathname !== "/readyz") return rooms.fetch(request);
      const ok = await up();
      return Response.json({ service: APP, status: ok ? "pass" : "fail" }, { status: ok ? 200 : 503 });
    },
  };
  const server = createServer({
    host: "127.0.0.1",
    port: s.port,
    allowedHosts: ["127.0.0.1", "localhost", ...s.hosts],
    trustedProxies: s.trustLoopbackProxy ? ["127.0.0.1"] : [],
    plugins: [service],
  });
  await server.start();
  return { url: "http://127.0.0.1:" + server.port, stop: () => server.stop() };
}
