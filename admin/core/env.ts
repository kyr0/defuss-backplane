/** VERIFIED: scripts/e2e-admin.ts drives it in Chromium, Firefox and WebKit. The defuss-shadcn bundle's global `df$`,
 * which `vendor/all.min.js` defines before this bundle runs: its components (data grids, autocompletes, toasts, the
 * language switcher) and its persisted store. The UI names it `ui` and imports its own defuss-query `df$` for DOM
 * work, so the two never mix. The bundle has no types, so this module names the parts the UI uses. */
export type Persisted<T> = { value: T; set(value: T): void };
/** A grid record: what `setSource` takes and the grid's events carry. */
export type Row = Record<string, unknown>;
export type Cell = (el: HTMLElement, record: Row) => void;
export type GridOptions = {
  cells?: Record<string, Cell>;
  /** `data-paging="infinite"`: the next page from `offset`; an empty page ends the list. */
  load?: (offset: number, size: number) => Promise<Row[]>;
  idField?: string;
  parentIdField?: string;
  query?: Record<string, unknown>;
  persist?: { area: "session" | "local" | "none"; prefix?: string; key?: string };
  /** What a clicked row shows in the Details panel (core/details.tsx): its title and value, null for nothing. Default:
   * the row without its actions, titled by its id; false: the grid shows no details. */
  details?: false | ((row: Row) => { title: string; value: unknown } | null);
};
/** What an autocomplete asks its loader: the typed text and the page it wants. */
export type Suggest = { query?: string; page?: number; pageSize?: number; offset?: number; limit?: number };
type Df = ((selector: string | Element) => { each(fn: (i: number, el: Element) => void): void }) & {
  shadcn: {
    toast: { show(options: { title: string; description?: string }): void };
    languageSwitcher: { bind(element: Element, locale: unknown): void };
    dataGrid: {
      setSource(el: HTMLElement, rows: Row[], options?: GridOptions): void;
      query(el: HTMLElement, patch: Record<string, unknown>): void;
      rows(el: HTMLElement): Row[];
      selected(el: HTMLElement): Row[];
      clearSelection(el: HTMLElement): void;
      expandAll(el: HTMLElement): void;
    };
    autocomplete: {
      configure(
        el: HTMLElement,
        options: {
          load: (request: Suggest, context: { signal: AbortSignal }) => Promise<{ rows: Row[]; hasMore: boolean }>;
          label?: string;
          value?: string;
          minChars?: number;
          match?: "contains" | "startsWith";
        },
      ): void;
      close(el: HTMLElement): void;
    };
  };
  store: { persisted<T>(key: string, fallback: T): Persisted<T> };
};

export const ui = (globalThis as unknown as { df$: Df }).df$;

export function toast(title: string, description?: string) {
  ui.shadcn.toast.show(description ? { title, description } : { title });
}

/** Resolves once the component runtime has set up `el` (its MutationObserver gives it `api` and `store`), so
 * `setSource` and `configure` find a ready element; a component that never starts fails after 5 s. */
export async function ready<T extends HTMLElement>(el: T): Promise<T> {
  for (let i = 0; i < 300; i++) {
    if ((el as unknown as { store?: unknown }).store) return el;
    await new Promise((done) => requestAnimationFrame(done));
  }
  throw new Error("component did not start: " + (el.id || el.className));
}
