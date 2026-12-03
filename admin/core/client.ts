/** VERIFIED: scripts/e2e-admin.ts drives every view through it. The browser's RPC client: a defuss-rpc context at
 * the daemon's `/admin`, so calls go to `/admin/rpc`, whose requests the signed-in session carries (session.ts). The
 * daemon types the calls: `BackplaneApi` comes from the daemon's source and is erased from the bundle. */
import { createRpcContext } from "defuss-rpc/client";
import type { BackplaneApi } from "../../src/api.ts";
import { rpcFetch } from "./session.ts";

const rpc = createRpcContext({ baseUrl: location.origin + "/admin", fetch: rpcFetch });
let client: BackplaneApi | undefined;

export async function connect() {
  client = await rpc.getRpcClient<BackplaneApi>();
  return client;
}

/** The connected client; `connect()` runs before any view renders. */
export function api() {
  if (!client) throw new Error("connect() first");
  return client;
}

/** The daemon's fault of a failed call: its code and message from the `{ code, error }` body. */
export function faultOf(error: unknown): { code: string; message: string } {
  const e = error as { body?: unknown; message?: unknown } | null;
  try {
    const body = JSON.parse(typeof e?.body === "string" ? e.body : "") as { code?: string; error?: string };
    return { code: body.code ?? "INTERNAL_ERROR", message: body.error ?? "" };
  } catch {
    return { code: "INTERNAL_ERROR", message: String(e?.message ?? error) };
  }
}
