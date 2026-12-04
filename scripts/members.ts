/** VERIFIED: tests/members.test.ts runs it with a pipe. The operator's command for the people who sign in to the console:
 *
 *   bun run members [--remote] create <email> --scopes admin|app:<name>[,…]
 *   bun run members [--remote] update-scopes <email> --scopes …
 *   bun run members [--remote] disable|enable|reset-password <email>
 *   bun run members [--remote] list
 *
 * The same commands and flags as the apps' `bun run members` (examples/linear-clone, defuss-notes), with the
 * backplane's scopes: `admin` reaches every app, `app:<name>` one app. It asks for a password on the terminal without
 * echo, twice so that a typo cannot lock the person out, or reads one line from a pipe, and hands it to the account
 * command on stdin, never in its arguments. Locally that command is src/cli.ts `members` with this checkout's .env
 * (the root key `API_KEY` and `PORT`). With --remote it is the deployed release's `dist/cli.js members` with the VM's
 * root key, which never leaves the VM, run by infra/deploy over the SSH connection it keeps. */
import { join } from "node:path";

const USAGE = `usage: bun run members [--remote] <command>
  create <email> --scopes <scopes>          give a person a sign-in to the console; asks for the password
  update-scopes <email> --scopes <scopes>   replace what the person reaches
  disable <email>                           switch the account off; its sessions end at once
  enable <email>                            switch it on again
  reset-password <email>                    set a new password; asks for it, and ends the sessions
  list                                      every person with scopes and status
scopes: admin (every app) or app:<name>, comma-separated`;
/** The arguments each command needs at least, whether it asks for a password, and whether it needs --scopes. */
const COMMANDS: Record<string, { args: number; password: boolean; scopes: boolean }> = {
  create: { args: 1, password: true, scopes: true },
  "update-scopes": { args: 1, password: false, scopes: true },
  disable: { args: 1, password: false, scopes: false },
  enable: { args: 1, password: false, scopes: false },
  "reset-password": { args: 1, password: true, scopes: false },
  list: { args: 0, password: false, scopes: false },
};
const root = join(import.meta.dir, "..");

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
const positionals = args.filter((a, i) => !a.startsWith("--") && !(args[i - 1] === "--scopes"));
if (positionals.length < spec.args) die(USAGE);
const scoped = args.some((a) => a === "--scopes" || a.startsWith("--scopes="));
if (spec.scopes && !scoped) die("--scopes is required.\n" + USAGE);
if (!spec.scopes && scoped) die("--scopes is only for create and update-scopes.\n" + USAGE);
const input = spec.password ? (await password()) || die("The password is empty; nothing changed.") : "";
const child = Bun.spawn(
  remote ? [join(root, "infra/deploy"), "members", command, ...args] : [process.execPath, join(root, "src/cli.ts"), "members", command, ...args],
  { cwd: root, stdin: new Blob([input && input + "\n"]), stdout: "inherit", stderr: "inherit" },
);
process.exit(await child.exited);
