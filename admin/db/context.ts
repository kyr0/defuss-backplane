/** VERIFIED: tsc checks every tab against it. What the tabs of an open collection share: its scope, the page's
 * signal, the fields a sample found (for the suggestions and the aggregation builder), the collection's options and
 * the page's actions every tab may take. Why one context object: the explorer's tabs read and change the same state
 * (the Schema tab refreshes the fields the Documents tab's suggestions use; a query history entry runs in the
 * Documents tab), and a context passed in keeps each tab a module of its own. */
import type { Route } from "../core/store.ts";
import type { FieldInfo } from "./complete.ts";
import type { CollScope } from "./explorer.tsx";
import type { Suggester } from "./suggest.tsx";

export type Query = { filter: string; sort: string; project: string };
export type Ctx = {
  route: Route;
  scope: CollScope;
  signal: AbortSignal;
  /** The page's root (`.dx`), where every tab's markup is. */
  root: HTMLElement;
  /** The fields a sample found, with the type most of their values have. */
  fields: FieldInfo[];
  options: { history: boolean; timestamps: boolean };
  suggest: Suggester;
  /** Reloads the options, the revision badge and the sidebar's collections after a write. */
  refreshCounts(): Promise<void>;
  selectTab(name: "docs" | "agg" | "schema" | "idx"): void;
  /** The Documents tab: runs its query (again), reads and sets the query bar. */
  docs: { run(record?: boolean): Promise<void>; query(): Query; setQuery(q: Query): void };
  /** A query was run with something in it: the history panel keeps it. */
  remember(q: Query): void;
};

/** A sample's fields with the type most of their values have. */
export const asFields = (s: { fields: { path: string; types: Record<string, number> }[] }): FieldInfo[] =>
  s.fields.map((f) => ({ path: f.path, type: Object.entries(f.types).sort((a, b) => b[1] - a[1])[0]?.[0] ?? "unknown" }));
