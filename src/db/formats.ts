/** VERIFIED: tests/db-transfer.test.ts. The file names of the admin console's transfers, shared by the daemon and the
 * console: no runtime imports, so the console's browser bundle can import it. Ported from defuss-shadcn's Database
 * Explorer (transfer.ts `extension` and `detect`); the database archive is `.defussdb`, which the daemon writes. */
export type TransferFormat = "json" | "ndjson" | "csv";
export type Compression = "none" | "gzip" | "brotli";
export const FORMATS: readonly TransferFormat[] = ["json", "ndjson", "csv"];
export const COMPRESSIONS: readonly Compression[] = ["none", "gzip", "brotli"];
/** A tenant database's archive: defuss-db's own Brotli-compressed export. */
export const DATABASE_EXTENSION = ".defussdb";
/** A whole app's image, every service included. */
export const IMAGE_EXTENSION = ".backplane";

/** The file name extension of a format and compression (`.ndjson.gz`). */
export const extension = (format: TransferFormat, compression: Compression): string =>
  `.${format}${compression === "gzip" ? ".gz" : compression === "brotli" ? ".br" : ""}`;

/** What a file name says (`orders.ndjson.gz` is ndjson, gzip); null where it says nothing. */
export function detect(name: string): { format: TransferFormat | null; compression: Compression | null; archive: boolean } {
  const n = name.toLowerCase();
  const compression = n.endsWith(".gz") ? "gzip" : n.endsWith(".br") ? "brotli" : null;
  const base = compression ? n.replace(/\.(gz|br)$/, "") : n;
  const archive = base.endsWith(DATABASE_EXTENSION);
  const format = /\.(ndjson|jsonl)$/.test(base) ? "ndjson" : base.endsWith(".json") ? "json" : base.endsWith(".csv") ? "csv" : null;
  return { format, compression, archive };
}
