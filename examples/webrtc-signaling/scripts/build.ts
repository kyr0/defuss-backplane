/** VERIFIED: the gate builds with it and tests the result. Bundles the service into one file, dist/server.js, with
 * every dependency inside, because the deployment ships dist/ only and installs nothing. */
import { rm } from "node:fs/promises";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
await rm(join(root, "dist"), { recursive: true, force: true });
const built = await Bun.build({ entrypoints: [join(root, "src/main.ts")], outdir: join(root, "dist"), target: "bun", naming: "server.js", minify: true });
if (!built.success) throw new AggregateError(built.logs, "build failed");
console.log(new Date().toISOString() + " INFO built server.js=" + (await Bun.file(join(root, "dist/server.js")).size));
