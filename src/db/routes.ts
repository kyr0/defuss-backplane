/** VERIFIED: tests/db-explorer.test.ts exports and imports through it. `/admin/db/transfer`, the admin console's files
 * of a tenant database, which RPC cannot carry past its 1 MiB body: GET exports and POST imports. The query names the
 * scope: `app` and `tenant`, plus `bucket` for one collection's documents (JSON, NDJSON or CSV, plain, gzip or Brotli),
 * or `database` for the whole database as a `.defussdb` archive. A POST with `preview` reads a collection file and
 * writes nothing. The server checks the session and origin before this runs; this checks the app's claim. */
import { allowApp } from "../core/access.js";
import type { ErrorCode } from "../core/errors.js";
import { capture } from "../core/faults.js";
import { fault } from "../vfs/transfer.js";
import type { createExplorer } from "./explorer.js";
import { DATABASE_EXTENSION, extension, type Compression, type TransferFormat } from "./formats.js";

type Files = ReturnType<typeof createExplorer>["files"];

/** A download's file name, safe in a quoted header value. */
const attachment = (name: string) => `attachment; filename="${name.replace(/[^\w.-]/g, "_")}"`;

export function createDbTransfer(files: Files, report: (code: ErrorCode, thrown: unknown) => void) {
  return async function transfer(request: Request) {
    if (request.method !== "GET" && request.method !== "POST") return fault(405, "GET or POST required", { Allow: "GET, POST" });
    const query = new URL(request.url).searchParams;
    const app = query.get("app") ?? "";
    const tenant = query.get("tenant") ?? "";
    const bucket = query.get("bucket");
    const database = query.has("database");
    const opt = <T extends string>(name: string) => (query.get(name) || null) as T | null;
    try {
      allowApp(app);
      if (database === (bucket !== null)) throw new TypeError("Name either a bucket or the database");
      const scope = { app, tenant };
      if (request.method === "GET") {
        if (database)
          return new Response(await files.exportDatabase(scope), {
            headers: { "content-type": "application/octet-stream", "content-disposition": attachment(tenant + DATABASE_EXTENSION) },
          });
        const format = (opt<TransferFormat>("format") ?? "json") as TransferFormat;
        const compression = (opt<Compression>("compression") ?? "none") as Compression;
        const out = await files.exportCollection(
          { ...scope, bucket: bucket! },
          { format, compression, filter: query.get("filter") ?? "", sort: query.get("sort") ?? "" },
        );
        return new Response(out.bytes as Uint8Array<ArrayBuffer>, {
          headers: {
            "content-type": "application/octet-stream",
            "content-disposition": attachment(bucket + extension(format, compression)),
            "x-count": String(out.count),
          },
        });
      }
      if (database) {
        const result = await files.importDatabase(scope, request.body ?? new Uint8Array(), {
          mode: opt<"empty" | "merge">("mode") ?? "empty",
          conflicts: opt<"error" | "replace" | "skip">("conflicts") ?? "error",
        });
        return Response.json(result);
      }
      const bytes = new Uint8Array(await request.arrayBuffer());
      const spec = { format: opt<TransferFormat>("format"), compression: opt<Compression>("compression") };
      if (query.has("preview")) return Response.json(files.preview(bytes, spec));
      const imported = await files.importCollection({ ...scope, bucket: bucket! }, bytes, { ...spec, mode: opt<"insert" | "upsert">("mode") ?? "insert" });
      return Response.json({ imported });
    } catch (error) {
      const { code, message, status } = capture(error);
      report(code, error);
      return Response.json({ code, error: message, status }, { status });
    }
  };
}
