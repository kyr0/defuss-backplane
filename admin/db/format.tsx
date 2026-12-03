/** VERIFIED: a throwaway Playwright probe against a fresh daemon (2026-11-30) rendered the List, JSON and schema views
 * and the version dialog through it. How the Database Explorer writes values: shell-style Extended JSON coloured by
 * token, a document's id as the shell writes it, and a folded document's one-line preview. Ported from defuss-shadcn's
 * explorer page, where these were HTML strings; here they are JSX, so morph escapes the text. */
import type { VNodeChild } from "defuss-morph";
import type { Doc } from "./explorer.tsx";

/** Strings, keys, constructors, literals, numbers and bare keys of shell-style Extended JSON. */
const TOKEN =
  /('(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*")(\s*:)?|\b(ISODate|NumberLong|NumberDecimal|ObjectId|BinData|UUID)(?=\()|\b(true|false|null|undefined|NaN|Infinity)\b|(-?\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?n?\b)|([A-Za-z_$][\w$]*)(?=\s*:)/g;

/** Text with its tokens wrapped in `dx-t-<kind>` spans (the theme has no syntax tokens of its own). */
export function highlight(text: string): VNodeChild[] {
  const out: VNodeChild[] = [];
  let last = 0;
  for (const m of text.matchAll(TOKEN)) {
    const kind = m[1] ? (m[2] ? "key" : "str") : m[3] ? "fn" : m[4] ? "lit" : m[5] ? "num" : "key";
    if (m.index > last) out.push(text.slice(last, m.index));
    out.push(<span class={"dx-t-" + kind}>{m[1] ?? m[0]}</span>);
    if (m[2]) out.push(m[2]);
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

export const isScalar = (v: unknown) => v === null || ["string", "number", "boolean", "bigint"].includes(typeof v) || v instanceof Date;
/** An id as the shell writes it: a string quoted, anything else as is. */
export const idText = (id: unknown) => (typeof id === "string" ? `"${id}"` : String(id));
/** A folded document's value: dates as days, arrays and objects abbreviated, long text cut. */
const short = (v: unknown): string =>
  v instanceof Date
    ? Number.isNaN(v.getTime())
      ? "Invalid Date"
      : v.toISOString().slice(0, 10)
    : Array.isArray(v)
      ? `[${v.length}]`
      : v && typeof v === "object"
        ? "{…}"
        : typeof v === "string"
          ? `'${v.length > 40 ? v.slice(0, 40) + "…" : v}'`
          : String(v);
/** A folded document's one line: its fields after the id. */
export const preview = (doc: Doc) =>
  Object.entries(doc)
    .filter(([k]) => k !== "id")
    .slice(0, 8)
    .map(([k, v]) => `${k}: ${short(v)}`)
    .join(", ");
