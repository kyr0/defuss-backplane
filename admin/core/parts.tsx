/** VERIFIED: scripts/e2e-admin.ts renders them in every view. The pieces the views share, in defuss-shadcn's markup:
 * a card, a heading, an empty note, buttons, and the two big-data components every list and every scope field
 * uses: the Data Grid (a tree grid with `parent`) and the Autocomplete. Why the grid and the picker are rendered once
 * per visit and then fed with `fill()` and `suggest()`: their runtime builds rows, menus and popups inside them, which
 * a later morph of the same markup would remove. */
import type { VNodeChild } from "defuss-morph";
import { faultOf } from "./client.ts";
import { ready, type GridOptions, type Row, toast, ui } from "./env.ts";
import { common } from "./text.ts";
import { Icon } from "./icons.tsx";
import { showDetails } from "./details.tsx";

type Child = VNodeChild | VNodeChild[];

export function Card({ title, lead, actions, children, id }: { title?: string; lead?: string; actions?: Child; children?: Child; id?: string }) {
  return (
    <section class="card console-card" id={id}>
      {title ? (
        <div class="card-header console-card-head">
          <div>
            <h2 class="card-title">{title}</h2>
            {lead ? <p class="card-description">{lead}</p> : null}
          </div>
          {actions ? <div class="console-actions">{actions}</div> : null}
        </div>
      ) : null}
      <div class="card-content">{children ?? null}</div>
    </section>
  );
}

/** A page's heading: its title, the scope it shows and its actions. */
export function Heading({ title, lead, actions }: { title: string; lead?: string; actions?: Child }) {
  return (
    <header class="console-heading">
      <div>
        <h1>{title}</h1>
        {lead ? <p class="console-muted">{lead}</p> : null}
      </div>
      {actions ? <div class="console-actions">{actions}</div> : null}
    </header>
  );
}

export function Button({
  icon,
  label,
  onClick,
  variant = "outline",
  type = "button",
  hideLabel,
  data,
}: {
  icon?: string;
  label: string;
  onClick?: (event: Event) => unknown;
  variant?: "default" | "outline" | "ghost" | "destructive" | "secondary";
  type?: "button" | "submit";
  hideLabel?: boolean;
  data?: string;
}) {
  return (
    <button
      class="btn"
      data-variant={variant}
      data-size={hideLabel ? "icon-sm" : "sm"}
      type={type}
      aria-label={hideLabel ? label : undefined}
      title={hideLabel ? label : undefined}
      data-action={data}
      onClick={onClick ? (event: Event) => void onClick(event) : undefined}
    >
      {icon ? <Icon name={icon} /> : null}
      {hideLabel ? null : <span>{label}</span>}
    </button>
  );
}

export function Empty({ icon, title, text, children }: { icon: string; title: string; text?: string; children?: Child }) {
  return (
    <section class="mk-empty-state console-empty">
      <span class="mk-empty-state-icon" aria-hidden="true">
        <Icon name={icon} />
      </span>
      <h2 class="mk-empty-state-title">{title}</h2>
      {text ? <p class="mk-empty-state-text">{text}</p> : null}
      {children ? <div class="mk-empty-state-actions">{children}</div> : null}
    </section>
  );
}

export type Column = {
  field: string;
  label: string;
  width?: string;
  type?: "number";
  format?: "number" | "date" | "percent";
  filter?: "text" | "number" | "select";
  locked?: boolean;
  sortable?: boolean;
};

/** A Data Grid's authored head. `paging="infinite"` asks `fill`'s loader for pages; `parent` makes it a tree grid.
 * Why an infinite grid neither sorts nor filters by column: it holds only the pages loaded so far, so a sort or
 * filter there would answer for those rows alone; its order and narrowing come from the daemon. */
export function Grid({
  id,
  label,
  columns,
  empty,
  paging = "virtual",
  select,
  parent,
  tall,
}: {
  id: string;
  label: string;
  columns: Column[];
  empty: string;
  paging?: "virtual" | "infinite" | "pages";
  select?: "single" | "multiple";
  parent?: string;
  tall?: boolean;
}) {
  return (
    <div
      class={"data-grid console-grid" + (tall ? " console-grid-tall" : "")}
      id={id}
      key={id}
      aria-label={label}
      data-empty-text={empty}
      data-paging={paging}
      data-page-size="50"
      data-select={select}
      data-parent-field={parent}
    >
      <div class="data-grid-viewport">
        <div class="data-grid-head">
          <div class="data-grid-row">
            {columns.map((c) => (
              <div
                class="data-grid-header"
                data-field={c.field}
                data-type={c.type}
                data-format={c.format ?? ""}
                data-width={c.width}
                data-filter={paging === "infinite" ? undefined : c.filter}
                data-locked={c.locked ? "" : undefined}
                data-sortable={c.sortable === false || paging === "infinite" ? "false" : undefined}
              >
                {c.label}
              </div>
            ))}
          </div>
        </div>
        <div class="data-grid-body"></div>
      </div>
    </div>
  );
}

/** Hands a grid its records, once its runtime has started. */
/** The Details panel's view of a row, per grid; `fill` sets it each time it fills the grid. */
const detailsOf = new WeakMap<HTMLElement, GridOptions["details"]>();
function shown(row: Row): { title: string; value: unknown } {
  const { actions: _actions, ...rest } = row;
  return { title: String(row.id ?? ""), value: rest };
}
/** A row clicked (or Enter on it) shows in the Details panel. A click on a link, button or field in a cell does what
 * that control does instead. Why the row's position and not the grid's selection: selection on makes the grid take
 * the pointer, so the buttons in a row's cells would no longer click. A row's `aria-rowindex` counts the header rows
 * first (data-grid.js), so the record is the query's entry at that index less the header rows. */
function wireDetails(el: HTMLElement) {
  const show = (row: Row | undefined) => {
    const pick = detailsOf.get(el);
    if (!row || pick === false) return;
    const what = pick ? pick(row) : shown(row);
    if (what) showDetails(what.title, what.value);
  };
  el.addEventListener("click", (e) => {
    const target = e.target as Element;
    if (target.closest("a, button, input, select, textarea, label")) return;
    const line = target.closest<HTMLElement>(".data-grid-body [role=row]");
    if (!line) return;
    const head = [...el.querySelectorAll("[role=row]")].filter((r) => !r.closest(".data-grid-body")).length;
    show(ui.shadcn.dataGrid.rows(el)[Number(line.getAttribute("aria-rowindex")) - head - 1]);
  });
  el.addEventListener("data-grid-activate", (e) => show((e as CustomEvent<{ record: Row }>).detail.record));
}

export async function fill(el: HTMLElement | null, rows: Row[], options: GridOptions = {}) {
  if (!el) return;
  await ready(el);
  if (!detailsOf.has(el)) wireDetails(el);
  detailsOf.set(el, options.details);
  const { load, details: _details, ...grid } = options;
  // A page that fails ends the list with a toast naming the daemon's reason, instead of an unhandled rejection.
  const guarded = load && ((offset: number, size: number) => load(offset, size).catch((error: unknown) => (failed(error), [] as Row[])));
  ui.shadcn.dataGrid.setSource(el, rows, { persist: { area: "session", prefix: "backplane-admin" }, ...grid, ...(guarded ? { load: guarded } : {}) });
}
function failed(error: unknown) {
  const { code, message } = faultOf(error);
  toast(common("failed", { what: common("loading") }), message || code);
}

/** A grid loader over a call that pages by cursor: `page(after, limit)` answers rows and the next cursor (null after
 * the last page). Calls run one at a time, so a fast scroll cannot ask for the same page twice. */
export function cursorPages<T>(page: (after: string | undefined, limit: number) => Promise<{ rows: T[]; next: string | null }>, row: (item: T) => Row) {
  let after: string | undefined;
  let done = false;
  let queue: Promise<unknown> = Promise.resolve();
  return (_offset: number, size: number) => {
    const next = queue.then(async () => {
      if (done) return [];
      const answer = await page(after, Math.min(Math.max(size, 1), 500));
      done = answer.next === null;
      after = answer.next ?? undefined;
      return answer.rows.map(row);
    });
    queue = next.catch(() => {});
    return next;
  };
}

/** An Autocomplete over a scope field. Typing narrows the names by prefix; picking a suggestion, or Enter on typed
 * text, calls `pick`, so a name the catalog does not know yet opens too. */
export function Picker({ id, label, placeholder, value, empty }: { id: string; label: string; placeholder: string; value?: string; empty: string }) {
  return (
    <div
      class="autocomplete console-picker"
      id={id}
      key={id}
      data-label-field="name"
      data-value-field="name"
      data-match="startsWith"
      data-min-chars="0"
      data-debounce="150"
      data-page-size="20"
      data-empty-text={empty}
    >
      <label class="label console-sr" for={id + "-input"}>
        {label}
      </label>
      <input class="input autocomplete-input" id={id + "-input"} type="text" placeholder={placeholder} value={value ?? ""} autocomplete="off" spellcheck="false" />
    </div>
  );
}

/** Feeds a Picker from a call that pages names by prefix and cursor, and reports the chosen name. */
export async function suggest(
  el: HTMLElement | null,
  names: (prefix: string, after: string | undefined) => Promise<{ names: string[]; next: string | null }>,
  pick: (name: string) => void,
  signal: AbortSignal,
  /** What else the names depend on, such as the selected app: a change starts the cursors afresh. */
  scope: () => string = () => "",
) {
  if (!el) return;
  await ready(el);
  const cursors = new Map<string, (string | undefined)[]>();
  ui.shadcn.autocomplete.configure(el, {
    match: "startsWith",
    minChars: 0,
    load: async (request) => {
      const prefix = (request.query ?? "").trim();
      const page = request.page ?? 0;
      const key = scope() + "\u0000" + prefix;
      const known = cursors.get(key) ?? [undefined];
      cursors.set(key, known);
      if (page > 0 && known[page] === undefined) return { rows: [], hasMore: false };
      const answer = await names(prefix, known[page]);
      known[page + 1] = answer.next ?? undefined;
      return { rows: answer.names.map((name) => ({ id: name, name })), hasMore: answer.next !== null };
    },
  });
  el.addEventListener("autocomplete-select", (event) => pick(String((event as CustomEvent<{ record: Row }>).detail.record.name)), { signal });
  const input = el.querySelector<HTMLInputElement>("input")!;
  input.addEventListener(
    "keydown",
    (event) => {
      if (event.key !== "Enter" || !input.value.trim()) return;
      event.preventDefault();
      ui.shadcn.autocomplete.close(el);
      pick(input.value.trim());
    },
    { signal },
  );
}

/** A form's text field, trimmed. */
export const field = (form: HTMLFormElement, name: string) => String(new FormData(form).get(name) ?? "").trim();

/** A cell that renders JSX: the grid hands each cell a fresh element. */
export const cellText = (el: HTMLElement, text: string, className?: string) => {
  const span = document.createElement("span");
  if (className) span.className = className;
  span.textContent = text;
  el.append(span);
};
