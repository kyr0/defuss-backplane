/** VERIFIED: tests/members.test.ts. The account command for the people who sign in to the console at /admin, run as
 * `defuss-backplane members …` (dist/cli.js) where the daemon runs, with its root key `API_KEY` and `PORT` from the
 * environment or `.env`. It is the command `bun run members` runs locally and, with `--remote`, on the VM. The
 * password comes from stdin, never from the arguments, which every user of the machine can read. It prints one JSON
 * line and exits 0, or 1 with `ok: false`.
 *
 * Scopes are the claims as the backplane checks them: `admin` reaches every app, `app:<name>` reaches that app. Why
 * the claims themselves instead of bare app names: an app may be called `admin`, and the same words then mean the same
 * in the command, the log (auth/audit.ts) and the access check (core/access.ts). App names follow the rule every scope
 * follows, checked by the daemon, so any app the backplane can hold can be named, deployed yet or not. */
import { connectBackplane } from "./client.js";
import type { Access, Admin } from "./auth/admins.js";

export const USAGE = `usage: members <command>
  create <email> --scopes <scopes>          a sign-in to the console; the password on stdin
  update-scopes <email> --scopes <scopes>   replace what the person reaches
  disable <email>                           switch the account off; its sessions end at once
  enable <email>                            switch it on again
  reset-password <email>                    a new password on stdin; its sessions end
  list                                      every person with scopes and status
scopes: admin (every app) or app:<name>, comma-separated`;

/** `--scopes` as the daemon's access: `admin`, and `app:<name>` per app. */
export function parseScopes(text: string | undefined): Access {
  const items = (text ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  if (!items.length) throw new TypeError("--scopes is required: admin or app:<name>, comma-separated");
  const apps: string[] = [];
  let admin = false;
  for (const item of items) {
    if (item === "admin") admin = true;
    else if (item.startsWith("app:") && item.length > 4) apps.push(item.slice(4));
    else throw new TypeError(`Unknown scope ${JSON.stringify(item)}: use admin or app:<name>`);
  }
  return { ...(apps.length ? { apps } : {}), ...(admin ? { admin } : {}) };
}

/** A person's scopes as the command names them. */
export const scopesOf = (a: { apps: string[]; admin: boolean }) => [...(a.admin ? ["admin"] : []), ...a.apps.map((app) => "app:" + app)];
const shown = (a: Admin) => ({ email: a.email, scopes: scopesOf(a), status: a.status });

/** The command's arguments: the command, the email and `--scopes`. */
export function parseArgs(argv: string[]) {
  const positionals: string[] = [];
  let scopes: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--scopes") scopes = argv[++i] ?? "";
    else if (arg.startsWith("--scopes=")) scopes = arg.slice("--scopes=".length);
    else positionals.push(arg);
  }
  const [command, email, ...rest] = positionals;
  return { command, email, rest, scopes };
}

const NEEDS_EMAIL = new Set(["create", "update-scopes", "disable", "enable", "reset-password"]);
const NEEDS_SCOPES = new Set(["create", "update-scopes"]);

/** Runs one command; `readPassword` is called only by the commands that set one. Returns the line to print. */
export async function members(argv: string[], readPassword: () => Promise<string>): Promise<Record<string, unknown>> {
  const { command, email, rest, scopes } = parseArgs(argv);
  const valid =
    (command === "list" && email === undefined && scopes === undefined) ||
    (command !== undefined && NEEDS_EMAIL.has(command) && email !== undefined && !rest.length && (NEEDS_SCOPES.has(command) || scopes === undefined));
  if (!valid) throw new TypeError(USAGE);
  const access = NEEDS_SCOPES.has(command!) ? parseScopes(scopes) : undefined;
  const root = await connectBackplane({ app: "_backplane" });
  if (command === "list") return { ok: true, members: (await root.admins.list()).map(shown) };
  const known = (await root.admins.list()).find((a) => a.email.toLowerCase() === email!.trim().toLowerCase());
  if (command === "create") {
    if (known) throw new Error(`${known.email} has a sign-in already: use update-scopes or reset-password`);
    const password = await readPassword();
    return { ok: true, created: true, ...shown(await root.admins.create({ email: email!.trim(), password, ...access })) };
  }
  if (!known) throw new Error(`No console member with the email ${email}`);
  if (command === "update-scopes") return { ok: true, ...shown(await root.admins.setAccess(known.id, access!)) };
  if (command === "reset-password") {
    await root.admins.setPassword(known.id, await readPassword());
    return { ok: true, email: known.email, changed: true };
  }
  return { ok: true, ...shown(await root.admins.setStatus(known.id, command === "disable" ? "disabled" : "active")) };
}
