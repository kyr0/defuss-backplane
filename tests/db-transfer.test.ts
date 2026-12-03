import { describe, expect, it } from "bun:test";
import { compress, decode, decompress, encode } from "../src/db/transfer.js";
import { detect, extension, type Compression, type TransferFormat } from "../src/db/formats.js";

/** Why: Export > Collection writes a file another tool (or this console) reads back. A Date that comes back as a
 * string, a nested field that comes back flat or a compressed file that does not open loses the reader's data. Ported
 * from defuss-shadcn's tests/db-transfer.test.ts; the collection round trip runs through the daemon in
 * tests/db-explorer.test.ts. */
const docs = Array.from({ length: 25 }, (_, i) => ({
  id: `o-${i}`,
  customer: i % 3 ? `Ada "${i}"` : "Grace, Hopper",
  amount: i * 2.5,
  paid: i % 2 === 0,
  createdAt: new Date(Date.UTC(2026, 0, 1 + i, 9)),
  address: { city: ["Berlin", "Wien"][i % 2]!, zip: String(10000 + i) },
  tags: i % 4 ? ["a", "b"] : [],
  ...(i % 5 === 0 ? { note: "line one\nline two" } : {}),
}));

describe("collection transfer", () => {
  it("reads a file name: format, compression, archive", () => {
    expect(detect("orders.ndjson.gz")).toEqual({ format: "ndjson", compression: "gzip", archive: false });
    expect(detect("orders.JSONL")).toEqual({ format: "ndjson", compression: null, archive: false });
    expect(detect("acme.defussdb")).toEqual({ format: null, compression: null, archive: true });
    expect(detect("people.csv.br")).toEqual({ format: "csv", compression: "brotli", archive: false });
    expect(extension("csv", "gzip")).toBe(".csv.gz");
    expect(extension("json", "none")).toBe(".json");
  });

  it("JSON and NDJSON keep every value and type", () => {
    for (const format of ["json", "ndjson"] as TransferFormat[]) {
      const back = decode(encode(docs, format), format);
      expect(back).toEqual(docs);
      expect(back[0]!.createdAt).toBeInstanceOf(Date);
      expect(decode(encode(docs, format), null)).toEqual(docs);
    }
    expect(decode(encode([{ id: 1, n: 12n }], "ndjson"), "ndjson")[0]!.n).toBe(12n);
  });

  it("CSV flattens nested fields to dot paths and reads cells back as numbers, booleans and dates", () => {
    const text = encode(docs, "csv");
    expect(text.split("\r\n")[0]).toBe("id,customer,amount,paid,createdAt,address.city,address.zip,tags,note");
    expect(text).toContain('"Grace, Hopper"');
    expect(text).toContain('"Ada ""1"""');
    const back = decode(text, "csv");
    expect(back.length).toBe(docs.length);
    // a zip of digits reads back as a number: a CSV cell has no type
    expect(back).toEqual(docs.map((d) => ({ ...d, address: { ...d.address, zip: Number(d.address.zip) } })));
  });

  it("gzip and Brotli round-trip; gzip is recognized without a name", () => {
    const bytes = new TextEncoder().encode(encode(docs, "ndjson"));
    for (const c of ["none", "gzip", "brotli"] as Compression[]) {
      const packed = compress(bytes, c);
      if (c !== "none") expect(packed.length).toBeLessThan(bytes.length / 2);
      expect(new Uint8Array(decompress(packed, c))).toEqual(bytes);
    }
    expect(new Uint8Array(decompress(compress(bytes, "gzip"), null))).toEqual(bytes);
  });

  it("says where a file is broken", () => {
    expect(() => decode('{"id":1}\n{"id":', "ndjson")).toThrow(/line 2/);
    expect(() => decode("[1, 2]", "json")).toThrow(/document 1 is no object/);
    expect(() => decode('a,b\n"x,1', "csv")).toThrow(/not closed/);
  });
});
