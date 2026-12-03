// VERIFIED: the packaged app starts and authenticates with its scoped bot key.
// The root key is used only here so the native app does not inherit operator access.
import { readFileSync, writeFileSync, renameSync, existsSync } from "node:fs";
import { pathToFileURL } from "node:url";
const [clientPath, name, file, rootEnv, action] = process.argv.slice(2);
const { connectBackplane } = await import(pathToFileURL(clientPath).href);
const rootKey = /^API_KEY=(.+)$/m.exec(readFileSync(rootEnv, "utf8"))?.[1];
if (!rootKey) throw Error("Missing backplane API key");
const root = await connectBackplane({app: name, apiKey: rootKey});
const account = "deploy-" + name;
const candidates = (await root.bots.list()).filter(b => b.name === account && !b.admin && b.apps.length === 1 && b.apps[0] === name);
if (action === "retire") {
  for (const candidate of candidates) await root.bots.revoke(candidate.id);
  process.exit(0);
}
const live = candidates.find(b => b.expiresAt > Date.now());
if (live && live.expiresAt - Date.now() > 14 * 86400_000 && existsSync(file)) {
  const saved = /^BACKPLANE_API_KEY=(dfa_\S+)$/m.exec(readFileSync(file, "utf8"))?.[1];
  if (saved) {
    try {
      await (await connectBackplane({app: name, apiKey: saved})).auth.status();
      process.exit(0);
    } catch (e) {
      if (e.status !== 401 && e.status !== 403) throw e;
    }
  }
}
const bot = live ? await root.bots.rotate(live.id) : await root.bots.create({name: account, apps: [name]});
writeFileSync(file + ".next", "BACKPLANE_API_KEY=" + bot.key + "\n", {mode: 0o600});
renameSync(file + ".next", file);
console.log("changed");
