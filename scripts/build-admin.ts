/** VERIFIED: make build runs it after pkgroll, and make e2e drives the result from the packed package. Builds the
 * admin console into dist/public/admin: the browser bundle of admin/main.tsx, the shell page, its styles, and
 * defuss-shadcn's full component bundle beside them (it holds the data grid, autocomplete and resizer, which the
 * admin-dashboard app bundle lacks). Why inside the package: the daemon serves the console at /admin, so an operator
 * installs nothing else. `bun scripts/build-admin.ts` */
import { cp, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const out = join(root, "dist/public/admin");
const shadcn = join(root, "node_modules/defuss-shadcn/dist/components");

await rm(out, { recursive: true, force: true });
await mkdir(join(out, "vendor"), { recursive: true });
const result = await Bun.build({
  entrypoints: [join(root, "admin/main.tsx")],
  outdir: out,
  target: "browser",
  format: "esm",
  naming: "main.js",
  minify: true,
  sourcemap: "linked",
});
if (!result.success) {
  for (const log of result.logs) console.error(log);
  process.exit(1);
}
for (const file of ["index.html", "console.css"]) await cp(join(root, "admin", file), join(out, file));
// The Database Explorer's styles, scoped to its `dx-` classes, beside the console's.
await cp(join(root, "admin/db/explorer.css"), join(out, "explorer.css"));
for (const file of ["core.min.css", "all.min.css", "all.min.js"]) await cp(join(shadcn, file), join(out, "vendor", file));
console.log(new Date().toISOString() + " INFO built admin bytes=" + (await Bun.file(join(out, "main.js")).size));
