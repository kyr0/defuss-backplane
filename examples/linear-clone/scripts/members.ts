/** VERIFIED: tests/cli.test.ts and the e2e run it locally, and a pseudo-terminal probe showed the prompt without echo.
 * VERIFIED 2026-12-04: `infra/deploy admin` reached the deployed release's admin.js and passed its JSON line back.
 * The operator's member management for linear-clone:
 *
 *   bun run members [--remote] create <email> <person> [name] --scopes member|admin
 *   bun run members [--remote] update-scopes <email> --scopes member|admin
 *   bun run members [--remote] disable|enable|reset-password <email>
 *   bun run members [--remote] list
 *
 * The same commands and flags as the backplane's own `bun run members` and defuss-notes'. `member` uses the workspace;
 * `admin` also manages its members (src/server/workspace.ts SCOPES).
 *
 * It asks for a password on the terminal without echo, twice so that a typo cannot lock the member out, or reads one
 * line from a pipe, and hands it to the account command on stdin, never in its arguments, which every user of a
 * machine can read. Locally that command is src/server/admin.ts with this directory's .env. With --remote it is the
 * deployed release's dist/admin.js under the app's scoped bot, run by the repository's infra/deploy over the SSH
 * connection it keeps for the VM, so this tool holds no host, key or credential of its own. */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { APP } from "../src/server/workspace.ts";

const USAGE = `usage: bun run members [--remote] <command>
  create <email> <person> [name] --scopes <scopes>   give a person a sign-in; asks for the password
  update-scopes <email> --scopes <scopes>            replace what the member may do
  disable <email>                                    switch the account off; its sign-ins end at once
  enable <email>                                     switch it on again
  reset-password <email>                             set a new password; asks for it, and ends the sign-ins
  list                                               every member with scopes, status and person
scopes: member (uses the workspace) or admin (also manages its members), comma-separated`;
/** The arguments each command needs at least, whether it asks for a password, and whether it needs --scopes. */
const COMMANDS: Record<string, { args: number; password: boolean; scopes: boolean }> = {
  create: { args: 2, password: true, scopes: true },
  "update-scopes": { args: 1, password: false, scopes: true },
  disable: { args: 1, password: false, scopes: false },
  enable: { args: 1, password: false, scopes: false },
  "reset-password": { args: 1, password: true, scopes: false },
  list: { args: 0, password: false, scopes: false },
};
const root = join(import.meta.dir, "..");
const deploy = join(root, "../../infra/deploy");

const die = (message: string): never => {
  process.stderr.write(message + "\n");
  process.exit(1);
};

/** One line typed on the terminal with echo off; echo comes back even when Ctrl-C ends the prompt. */
async function hidden(lines: AsyncIterator<string>, label: string) {
  const echo = (on: boolean) => Bun.spawnSync(["stty", on ? "echo" : "-echo"], { stdin: "inherit" });
  const interrupted = () => {
    echo(true);
    process.exit(130);
  };
  process.stderr.write(label);
  echo(false);
  process.once("SIGINT", interrupted);
  try {
    return (await lines.next()).value ?? "";
  } finally {
    process.off("SIGINT", interrupted);
    echo(true);
    process.stderr.write("\n");
  }
}

async function password() {
  if (!process.stdin.isTTY) return (await new Response(Bun.stdin.stream()).text()).replace(/\r?\n$/, "");
  const lines = console[Symbol.asyncIterator]();
  const first = await hidden(lines, "Password: ");
  if (first !== (await hidden(lines, "Repeat it: "))) die("The passwords differ; nothing changed.");
  return first;
}

const argv = process.argv.slice(2);
const remote = argv[0] === "--remote";
const [command = "", ...args] = remote ? argv.slice(1) : argv;
const spec = COMMANDS[command] ?? die(USAGE);
const positionals = args.filter((a, i) => !a.startsWith("--") && args[i - 1] !== "--scopes");
if (positionals.length < spec.args) die(USAGE);
const scoped = args.some((a) => a === "--scopes" || a.startsWith("--scopes="));
if (spec.scopes && !scoped) die("--scopes is required.\n" + USAGE);
if (!spec.scopes && scoped) die("--scopes is only for create and update-scopes.\n" + USAGE);
if (remote && !existsSync(deploy)) die("--remote needs the defuss-backplane checkout around this app, with infra/deploy and .deployment/");
const input = spec.password ? (await password()) || die("The password is empty; nothing changed.") : "";
const child = Bun.spawn(
  remote ? [deploy, "admin", APP, "member", command, ...args] : [process.execPath, join(root, "src/server/admin.ts"), "member", command, ...args],
  { cwd: root, stdin: new Blob([input && input + "\n"]), stdout: "inherit", stderr: "inherit" },
);
process.exit(await child.exited);
