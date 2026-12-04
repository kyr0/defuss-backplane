#!/usr/bin/env node
/** VERIFIED: Both runtimes use the same CLI and .env parsing boundary. The integration suite launches this built file under each runtime.
 * `members …` runs the console's account command (members.ts) against the running daemon instead of starting one. */
import { loadEnvFile } from "node:process";
import { print } from "./core/log.js";
import { members } from "./members.js";

/** The account command: one JSON line, exit 1 on any failure. The password is the first line of stdin. */
async function runMembers(argv: string[]) {
  const readPassword = async () => {
    let text = "";
    for await (const chunk of process.stdin) text += chunk;
    const password = text.split(/\r?\n/)[0] ?? "";
    if (!password) throw new Error("The password is read from stdin and was empty");
    return password;
  };
  try {
    console.log(JSON.stringify(await members(argv, readPassword)));
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    console.log(JSON.stringify({ ok: false, error: (error as Error).message, ...(typeof code === "string" ? { code } : {}) }));
    process.exitCode = 1;
  }
}

async function main() {
  try {
    loadEnvFile(".env");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  if (process.argv[2] === "members") return runMembers(process.argv.slice(3));
  // Imported here, so the account command loads none of the daemon.
  const { listen } = await import("./daemon/server.js");
  const daemon = await listen();
  daemon.log.info("listening " + daemon.url);
  let closing = false;
  async function close() {
    if (closing) return;
    closing = true;
    try {
      await daemon.close();
    } catch {
      process.exitCode = 1;
    }
  }
  process.on("SIGINT", close);
  process.on("SIGTERM", close);
}
// A daemon that failed to start has no log store, so the line goes to stderr only.
main().catch((error) => {
  print("error", error.message);
  process.exitCode = 1;
});
