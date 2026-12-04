/** VERIFIED: tests/cli.test.ts. The account commands, since the app sends no email and so has no self sign-up. They run
 * where the app runs: here under `scripts/members.ts`, `make apikey` and `make bot`, and on a deployed VM as
 * `backplane-app admin linear-clone …`. Each reads the configuration as the service does and prints one JSON line.
 * Passwords come from stdin, never from the arguments, which other users of the machine can read.
 * - `member create <email> <person> [name] --scopes member|admin` gives the person a sign-in, with the password from
 *   stdin; `member update-scopes <email> --scopes …` replaces what they may do (workspace.ts SCOPES).
 * - `member disable <email>` and `member enable <email>` switch a member's account off and on again.
 * - `member reset-password <email>` sets the password from stdin; both end the member's sign-ins at once.
 * - `member list` names every member with scopes, status and person.
 * - `apikey <name> [person]` prints an agent's API key, with the scope `member`, once.
 * - `bot [--if-needed]` reads the daemon's root key from stdin and writes a key of this app's bot user into `.env`.
 *   It rotates the key of an existing bot of that name rather than adding a second bot. With `--if-needed`, which
 *   `make setup` passes, a `.env` that already holds a bot key stays as it is. */
import { readFileSync, writeFileSync } from "node:fs";
import { BackplaneError, connectBackplane } from "defuss-backplane/client";
import { loadConfig } from "./config.ts";
import { APP, openWorkspace, scopesFrom } from "./workspace.ts";

const [command, ...rest] = process.argv.slice(2);
/** `--scopes <list>` or `--scopes=<list>` anywhere after the command, and the other arguments in order. */
let scopes: string | undefined;
const args: string[] = [];
for (let i = 0; i < rest.length; i++) {
  if (rest[i] === "--scopes") scopes = rest[++i] ?? "";
  else if (rest[i]!.startsWith("--scopes=")) scopes = rest[i]!.slice("--scopes=".length);
  else args.push(rest[i]!);
}
const fail = (error: string, fix?: string): never => {
  console.log(JSON.stringify({ ok: false, error, ...(fix ? { fix } : {}) }));
  process.exit(1);
};
const USAGE =
  "usage: admin.ts member create <email> <person> [name] --scopes member|admin | member update-scopes <email> --scopes … | member disable|enable|reset-password <email> | member list | apikey <name> [person] | bot [--if-needed]";
if (command !== "member" && command !== "apikey" && command !== "bot") fail(USAGE);
let config;
try {
  config = loadConfig();
} catch (error) {
  fail((error as Error).message);
}
if (command === "bot") await bot(args.includes("--if-needed"));

/** The fix for a refused bot command, by the backplane's fault code. */
function botFix(error: unknown) {
  const code = error instanceof BackplaneError ? error.code : "";
  if (code === "UNAVAILABLE")
    return "auth is off in the backplane: run make setup in the repository root, which adds BACKPLANE_AUTH_MASTER_KEY, restart the daemon there, then make bot";
  if (code === "UNAUTHORIZED" || code === "FORBIDDEN") return "the repository root's .env must hold the daemon's API_KEY; then make bot";
  return "start the backplane with make start in the repository root, then make bot";
}

async function bot(ifNeeded: boolean) {
  if (ifNeeded && config!.backplaneApiKey.startsWith("dfa_")) {
    console.log(JSON.stringify({ ok: true, bot: APP, kept: true }));
    process.exit(0);
  }
  const rootKey = (await new Response(Bun.stdin.stream()).text()).trim();
  if (!rootKey) fail("the daemon's root key is read from stdin and was empty", "make bot, which reads it from the repository root's .env");
  let text = "";
  try {
    text = readFileSync(".env", "utf8");
  } catch {
    fail("there is no .env here", "make setup");
  }
  try {
    const backplane = await connectBackplane({ app: APP, port: config!.backplanePort, apiKey: rootKey });
    const existing = (await backplane.bots.list()).find((b) => b.name === APP && !b.admin && b.apps.join() === APP);
    // A bot whose key was revoked or expired has no live key to rotate, so it gets a new bot instead.
    const made = existing
      ? await backplane.bots.rotate(existing.id).catch((e: unknown) => (e instanceof BackplaneError && e.code === "NOT_FOUND" ? null : Promise.reject(e)))
      : null;
    const key = made ?? (await backplane.bots.create({ name: APP, apps: [APP] }));
    const line = "BACKPLANE_API_KEY=" + key.key;
    const current = /^BACKPLANE_API_KEY=.*$/m;
    writeFileSync(".env", current.test(text) ? text.replace(current, line) : text.replace(/\n?$/, "\n") + line + "\n");
    console.log(JSON.stringify({ ok: true, bot: APP, id: key.id, rotated: made !== null, expiresAt: key.expiresAt, wrote: ".env", next: "make restart" }));
    process.exit(0);
  } catch (error) {
    fail((error as Error).message, botFix(error));
  }
}
const ws = await openWorkspace({
  port: config!.backplanePort,
  apiKey: config!.backplaneApiKey,
  workspace: config!.workspace,
  timeZone: config!.timeZone,
});
/** The password on stdin, without the line break that ends it. */
async function password() {
  const text = (await new Response(Bun.stdin.stream()).text()).replace(/\r?\n$/, "");
  return text || fail("the password is read from stdin and was empty", "bun run members asks for it, or pipe it in");
}
async function member(verb?: string, email?: string, person?: string, name?: string) {
  if (scopes !== undefined && verb !== "create" && verb !== "update-scopes") return fail(USAGE);
  if (verb === "list") return { members: await ws.members.list() };
  if (!email) return fail("EMAIL is required", USAGE);
  switch (verb) {
    case "create": {
      const granted = scopesFrom(scopes);
      return ws.members.add({ email, password: await password(), person: person || fail("PERSON is required", USAGE), name: name || undefined, scopes: granted });
    }
    case "update-scopes":
      return ws.members.setScopes(email, scopesFrom(scopes));
    case "disable":
    case "enable":
      return ws.members.setStatus(email, verb === "disable" ? "disabled" : "active");
    case "reset-password":
      return ws.members.resetPassword(email, await password());
    default:
      return fail(USAGE);
  }
}
try {
  if (command === "member") {
    const [verb, email, person, name] = args;
    console.log(JSON.stringify({ ok: true, ...(await member(verb, email, person, name)) }));
  } else {
    const [name, person] = args;
    if (!name) fail("AGENT is required", "make apikey AGENT=triage");
    console.log(JSON.stringify({ ok: true, ...(await ws.members.addAgent({ name: name!, person: person || undefined })) }));
  }
} catch (error) {
  fail((error as Error).message);
} finally {
  await ws.close();
}
