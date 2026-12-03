/** VERIFIED: tests/bots.test.ts and tests/admins.test.ts. Who sent the request being served, and the one rule of what
 * it may do: a caller may do what its claims grant. `guarded` and the admin routes in server.ts resolve the caller once
 * per request and run the endpoint inside `runAs`; the RPC guard, the transfer routes, the metrics filter and the
 * callback check then ask `holds` here, so every entry point applies the same rule. Why an AsyncLocalStorage instead of
 * passing the caller along: defuss-rpc hands its handlers only their arguments, and MCP reaches the same handlers
 * through `rpc.fetch`. */
import { AsyncLocalStorage } from "node:async_hooks";
import { BackplaneError } from "./errors.js";

/** The `API_KEY` from `.env` holds every claim. A bot, or a person signed in to the admin UI, holds the claims of its
 * account: `app:<name>` per app, and `admin`, which stands for every claim. */
export type Caller = { kind: "root" } | { kind: "bot" | "user"; id: string; claims: ReadonlySet<string> };

const current = new AsyncLocalStorage<Caller>();

export const runAs = <T>(caller: Caller, run: () => T) => current.run(caller, run);

/** The caller of the request being served. Outside a request, as in the storage tests and the callback dispatcher, the
 * daemon itself acts, with the root's claims. */
export const caller = (): Caller => current.getStore() ?? { kind: "root" };

/** The claim that grants an app: its data, logs, schedules, jobs and members. */
export const appClaim = (app: string) => "app:" + app;

export function holds(claim: string, who: Caller = caller()) {
  return who.kind === "root" || who.claims.has("admin") || who.claims.has(claim);
}

/** Throws FORBIDDEN unless the caller holds `claim`. */
export function demand(claim: string) {
  if (!holds(claim)) throw new BackplaneError("FORBIDDEN", "This call needs the claim " + JSON.stringify(claim));
}

export const mayUseApp = (app: unknown, who: Caller = caller()) => typeof app === "string" && holds(appClaim(app), who);

export function allowApp(app: unknown) {
  if (typeof app !== "string") throw new BackplaneError("FORBIDDEN", "This call names no app");
  demand(appClaim(app));
}
