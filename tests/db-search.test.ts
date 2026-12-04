import { test, expect } from "bun:test";
import { BackplaneError, connectBackplane } from "../src/client.js";
import { start } from "./daemon.js";

const fault = (promise: Promise<unknown>) =>
  promise.then(
    () => "OK",
    (e: unknown) => (e instanceof BackplaneError ? e.code : String(e)),
  );

type Section = { id: string; page: string; title: string; body: string; embedding?: number[] };
const text = { fields: { title: { path: "title", weight: 3, analyzer: "en" as const }, body: { path: "body", analyzer: "en" as const } } };

test("a bucket's search indexes rank by words and by meaning, follow every write, and refuse what they cannot answer", async () => {
  const { stop } = await start();
  try {
    const sections = (await connectBackplane({ app: "notes" })).tenant("acme").db<Section>("sections");
    // An absent bucket has no index and finds nothing to search.
    expect(await sections.searchIndexes()).toEqual([]);
    expect(await fault(sections.search("words", "local"))).toBe("NOT_FOUND");
    expect(await sections.createSearchIndex({ name: "words", kind: "lexical", text })).toEqual({ name: "words", kind: "lexical" });
    const meaning = { name: "meaning", kind: "hybrid" as const, text, vector: { path: "embedding", dimensions: 3, metric: "cosine" as const } };
    await sections.createSearchIndex(meaning);
    // The same definition again changes nothing; another one under the taken name is refused.
    expect(await sections.createSearchIndex(meaning)).toEqual({ name: "meaning", kind: "hybrid" });
    expect(await fault(sections.createSearchIndex({ ...meaning, vector: { ...meaning.vector, dimensions: 4 } }))).toBe("ALREADY_EXISTS");
    expect(await fault(sections.createSearchIndex({ name: "bad", kind: "nope" } as never))).toBe("INVALID_ARGUMENT");
    expect((await sections.searchIndexes()).map((i) => i.name).sort()).toEqual(["meaning", "words"]);

    await sections.insert({ id: "a", page: "p1", title: "Local databases", body: "Transactional document search", embedding: [1, 0.2, 0.1] });
    await sections.insert({ id: "b", page: "p2", title: "Roadmap", body: "Milestones and launches", embedding: [0, 1, 0] });
    // A section without a vector yet is still found by its words.
    await sections.insert({ id: "c", page: "p2", title: "Launch checklist", body: "Everything before a launch" });
    // A vector of the wrong length is the caller's mistake, and nothing is written.
    expect(await fault(sections.insert({ id: "d", page: "p1", title: "x", body: "y", embedding: [1, 2] }))).toBe("INVALID_ARGUMENT");
    expect(await sections.get("d")).toBeNull();

    const words = await sections.search("words", "local database");
    expect(words.kind).toBe("lexical");
    expect(words.hits.map((h) => h.id)).toEqual(["a"]);
    expect(words.hits[0]).toMatchObject({ rank: 1, document: { id: "a", title: "Local databases" } });
    expect((await sections.search("words", "launches")).hits.map((h) => h.id).sort()).toEqual(["b", "c"]);
    // Filters restrict the documents before ranking; a projection picks fields, so a vector need not travel.
    const p2 = await sections.search("words", { text: "launch" }, { filters: [{ field: "page", op: "eq", value: "p2" }], projection: ["title"] });
    expect(p2.hits.every((h) => Object.keys(h.document).join() === "title")).toBe(true);
    expect((await sections.search("words", "local", { filters: [{ field: "page", op: "eq", value: "p2" }] })).hits).toEqual([]);
    // Prefix and fuzzy matching, as a search-as-you-type field needs them; each hit names the sources that found it.
    expect((await sections.search("words", "roadm")).hits).toEqual([]);
    const typed = await sections.search("words", "roadm", { lexical: { prefix: true } });
    expect(typed.hits.map((h) => h.id)).toEqual(["b"]);
    expect(Object.keys(typed.hits[0]!.signals)).toEqual(["lexical"]);
    expect((await sections.search("words", "raodmap", { lexical: { fuzzy: true } })).hits.map((h) => h.id)).toEqual(["b"]);
    expect((await sections.search("words", "roadmap launches", { lexical: { operator: "all" } })).hits.map((h) => h.id)).toEqual(["b"]);
    expect(await fault(sections.search("words", "x", { lexical: { stemming: true } } as never))).toBe("INVALID_ARGUMENT");
    // By meaning: the vector near b's ranks b first, with words fused in.
    const both = await sections.search("meaning", { text: "roadmap", vector: [0.1, 0.9, 0] }, { limit: 2 });
    expect(both.kind).toBe("hybrid");
    expect(both.hits[0]?.id).toBe("b");
    expect(both.hits.length).toBe(2);
    expect(Object.keys(both.hits[0]!.signals).sort()).toEqual(["lexical", "vector"]);
    expect(both.hits[0]!.signals.vector!.score).toBeGreaterThan(0.9);
    // Prefix matching applies to the words of a hybrid search too.
    expect((await sections.search("meaning", { text: "roadm", vector: [0, 0, 1] }, { lexical: { prefix: true } })).hits.some((h) => h.signals.lexical)).toBe(true);
    // A hybrid index needs a vector; a bad page and an unknown field are refused.
    expect(await fault(sections.search("meaning", "roadmap"))).toBe("INVALID_ARGUMENT");
    expect(await fault(sections.search("words", "x", { limit: 1001 }))).toBe("INVALID_ARGUMENT");
    expect(await fault(sections.search("words", "x", { sorters: [] } as never))).toBe("INVALID_ARGUMENT");
    expect(await fault(sections.search("nope", "x"))).toBe("NOT_FOUND");

    // The index follows updates and deletes in the same transaction as the documents.
    await sections.update("a", { title: "Remote archive", body: "Cold storage" });
    expect((await sections.search("words", "local database")).hits).toEqual([]);
    expect((await sections.search("words", "archive")).hits.map((h) => h.id)).toEqual(["a"]);
    await sections.delete("b");
    expect((await sections.search("words", "milestones")).hits).toEqual([]);

    // Dropping removes the index and keeps the documents.
    expect(await sections.dropSearchIndex("words")).toEqual({ dropped: true });
    expect(await sections.dropSearchIndex("words")).toEqual({ dropped: false });
    expect(await fault(sections.search("words", "archive"))).toBe("NOT_FOUND");
    expect(await sections.get("a")).toMatchObject({ title: "Remote archive" });
  } finally {
    await stop();
  }
}, 60000);
