/** VERIFIED: a throwaway Playwright probe against a fresh daemon (2026-11-30) queried, paged, scrolled the List into
 * more batches, switched the views, edited a cell in the Table, saved an older revision, copied, duplicated and
 * deleted documents. The Documents tab of a collection, as defuss-shadcn's explorer has it: a query bar (filter with
 * suggestions, sort, projection, limit), three views of the matches, a foot with what is in view, the query plan and
 * pages, and an error line.
 *
 * The List view holds one page and loads the next batch while the reader scrolls toward an end (up too, when it
 * started on a later page); a document is a folded `<details>` card whose Property Tree is made when it first opens,
 * with Save, Revert, Copy, Duplicate, History and Delete, and for a collection that tracks history its revisions as a
 * timeline. The Table view (a Data Grid that edits scalar fields in place) and the JSON view (a Virtual List) hold
 * every match (explorer.findAll) and window it themselves. Why a later List batch asks without a count: the total is
 * known, and counting scans every match. */
import { morph } from "defuss-morph";
import { stringify } from "defuss-db/mongo";
import { ready } from "../core/env.ts";
import { Icon } from "../core/icons.tsx";
import { confirmDialog, historyDialog } from "./dialogs.tsx";
import { call, copyText, type Doc, frame, type PropertyTreeEl, S, say, sayError } from "./explorer.tsx";
import type { Ctx, Query } from "./context.ts";
import { highlight, idText, isScalar, preview } from "./format.tsx";
import { fmt, lang, t, when } from "./text.ts";
import { OPERATORS } from "./complete.ts";

/** The tab's markup: the query bar, the view switch, the results and their foot. */
export const DocsPanel = () => (
  <div class="tab-content" role="tabpanel" id="dx-p-docs" aria-labelledby="dx-tab-docs" tabindex="0">
    <form class="dx-query" data-dx-query="" autocomplete="off">
      <div class="dx-q-row">
        <label class="dx-q-label" for="dx-filter">
          <Icon name="funnel" />
          <span>{t("l-filter")}</span>
        </label>
        <input class="input dx-mono" id="dx-filter" name="filter" spellcheck="false" placeholder="{ field: 'value' }" data-size="sm" data-dx-complete="filter" />
        <button class="btn" data-size="sm" type="submit">
          <Icon name="search" />
          <span>{t("find")}</span>
        </button>
        <button class="btn" data-variant="outline" data-size="sm" type="button" data-dx-reset="">
          <Icon name="rotate-ccw" />
          <span>{t("reset")}</span>
        </button>
        <button class="btn" data-variant="ghost" data-size="icon-sm" type="button" popovertarget="dx-help" aria-label={t("help")} title={t("help")} data-dx-help-open="">
          <Icon name="circle-help" />
        </button>
      </div>
      <div class="dx-q-row">
        <label class="dx-q-label" for="dx-sort">
          <Icon name="arrow-up-down" />
          <span>{t("l-sort")}</span>
        </label>
        <input class="input dx-mono" id="dx-sort" name="sort" spellcheck="false" placeholder="{ field: -1 }" data-size="sm" data-dx-complete="sort" />
        <label class="dx-q-label" for="dx-project">
          <Icon name="columns-3" />
          <span>{t("l-project")}</span>
        </label>
        <input class="input dx-mono" id="dx-project" name="project" spellcheck="false" placeholder="{ field: 1 }" data-size="sm" data-dx-complete="project" />
        <label class="dx-q-label" for="dx-limit">
          <Icon name="list-ordered" />
          <span>{t("l-limit")}</span>
        </label>
        <select class="select" id="dx-limit" name="limit" data-size="sm">
          <option>10</option>
          <option selected>20</option>
          <option>50</option>
          <option>100</option>
        </select>
      </div>
    </form>
    <p class="dx-syntax" data-dx-syntax="" hidden></p>
    <div class="dx-results-bar">
      <span class="flex-1"></span>
      <div class="toggle-group" role="group" data-type="single" aria-label={t("view")} data-dx-views="">
        <button class="toggle" data-size="sm" aria-pressed="true" value="list" type="button">
          <Icon name="rows-3" />
          <span>{t("v-list")}</span>
        </button>
        <button class="toggle" data-size="sm" aria-pressed="false" value="table" type="button">
          <Icon name="table" />
          <span>{t("v-table")}</span>
        </button>
        <button class="toggle" data-size="sm" aria-pressed="false" value="json" type="button">
          <Icon name="braces" />
          <span>{t("v-json")}</span>
        </button>
      </div>
    </div>
    <div class="alert" data-variant="destructive" role="alert" data-dx-error="" hidden>
      <div class="alert-content">
        <p class="alert-description" data-dx-error-text=""></p>
      </div>
    </div>
    <div data-dx-results="" tabindex="-1"></div>
    <div class="dx-foot" role="toolbar" aria-label={t("results")}>
      <span data-dx-count=""></span>
      <span class="badge" data-variant="outline" data-dx-plan="" hidden></span>
      <span class="flex-1"></span>
      <div class="btn-group" role="group" data-dx-pager="" aria-label={t("pages")}>
        <button class="btn" data-variant="outline" data-size="sm" type="button" data-dx-page="-1">
          <Icon name="chevron-left" />
          <span>{t("prev")}</span>
        </button>
        <button class="btn" data-variant="outline" data-size="sm" type="button" data-dx-page="1">
          <span>{t("next")}</span>
          <Icon name="chevron-right" />
        </button>
      </div>
    </div>
  </div>
);

/** The query language at a glance (the ? beside the filter), in the page's language. */
export const Help = () => (
  <div class="popover dx-help" id="dx-help" popover="" data-align="end">
    <div class="popover-header">
      <p class="popover-title">{t("help")}</p>
      <p class="popover-description">{t("help-intro")}</p>
    </div>
    <div class="popover-content">
      <dl class="dx-help-ops" data-dx-help-ops="">
        {[...OPERATORS.map((o) => o.op), "$or", "$and", "$nor"].map((op) => (
          <>
            <dt>
              <code>{op}</code>
            </dt>
            <dd>{t(("op-" + op) as "op-$eq")}</dd>
          </>
        ))}
      </dl>
      <p class="dx-help-keys">
        <kbd class="kbd-group">
          <kbd class="kbd">Ctrl</kbd>
          <kbd class="kbd">Space</kbd>
        </kbd>
        <span>{t("help-k1")}</span>
        <kbd class="kbd">Tab</kbd>
        <span>{t("help-k2")}</span>
        <kbd class="kbd-group">
          <kbd class="kbd">Ctrl</kbd>
          <kbd class="kbd">Enter</kbd>
        </kbd>
        <span>{t("help-k3")}</span>
      </p>
    </div>
  </div>
);

type Result = Awaited<ReturnType<typeof call<"find">>>;
type CardState = { tree?: Promise<PropertyTreeEl>; opened?: boolean; revs?: Awaited<ReturnType<typeof call<"history">>>; shownRev?: number };

const Card = ({ doc, i, history }: { doc: Doc; i: number; history: boolean }) => (
  <details class="card dx-doc" data-dx-doc={String(i)}>
    <summary class="dx-doc-head">
      <code class="dx-doc-id">id: {idText(doc.id)}</code>
      <span class="dx-doc-preview">{preview(doc)}</span>
      <span class="badge" data-variant="outline" data-dx-dirty="" hidden>
        {t("modified")}
      </span>
      <button class="btn" data-size="xs" type="button" data-dx-doc-act="save" hidden>
        <Icon name="check" />
        {t("save")}
      </button>
      <button class="btn" data-variant="ghost" data-size="xs" type="button" data-dx-doc-act="revert" hidden>
        <Icon name="undo-2" />
        {t("revert")}
      </button>
      <button class="btn" data-variant="ghost" data-size="xs" type="button" data-dx-doc-act="copy" title={t("copy")}>
        <Icon name="copy" />
        <span class="dx-act-label">{t("copy")}</span>
      </button>
      <button class="btn" data-variant="ghost" data-size="xs" type="button" data-dx-doc-act="duplicate" title={t("duplicate")}>
        <Icon name="copy-plus" />
        <span class="dx-act-label">{t("duplicate")}</span>
      </button>
      {history ? (
        <button class="btn" data-variant="ghost" data-size="xs" type="button" data-dx-doc-act="history" title={t("history")}>
          <Icon name="history" />
          <span class="dx-act-label">{t("history")}</span>
        </button>
      ) : null}
      <button class="btn" data-variant="destructive" data-size="xs" type="button" data-dx-doc-act="delete" title={t("remove")}>
        <Icon name="trash-2" />
        <span class="dx-act-label">{t("remove")}</span>
      </button>
    </summary>
    <div class="dx-doc-body" data-dx-doc-body=""></div>
  </details>
);
/** Fresh elements for `nodes`: a card is never a reused one, whose state would belong to another document. */
function build(nodes: unknown) {
  const holder = document.createElement("div");
  morph(holder, nodes as never);
  return [...holder.children] as HTMLElement[];
}

export function mountDocs(ctx: Ctx) {
  const { root, scope, signal } = ctx;
  const q = <T extends Element = HTMLElement>(sel: string) => root.querySelector<T>(sel)!;
  const qform = q<HTMLFormElement>("[data-dx-query]");
  const input = (name: string) => qform.elements.namedItem(name) as HTMLInputElement;
  const results = q("[data-dx-results]");
  const on = <E extends Event>(el: EventTarget, type: string, fn: (e: E) => unknown, capture = false) =>
    el.addEventListener(type, fn as EventListener, { signal, capture });

  // where the List view's query starts: 0, or where Next / Previous moved it
  let startAt = 0;
  let mode: "list" | "table" | "json" = "list";
  let last: (Result & { rows: Doc[] }) | null = null;
  // the documents in view, 0-based numbers of the matches; the List view's first row is match number listStart
  let inView: [number, number] | null = null;
  let listStart = 0;
  const cards = new WeakMap<HTMLElement, CardState>();
  const stateOf = (card: HTMLElement) => cards.get(card) ?? (cards.set(card, {}), cards.get(card)!);

  const showError = (message: string) => {
    q("[data-dx-error]").hidden = !message;
    q("[data-dx-error-text]").textContent = message;
  };
  const query = (): Query => ({ filter: input("filter").value, sort: input("sort").value, project: input("project").value });
  const limit = () => Number(q<HTMLSelectElement>("#dx-limit").value);
  const spec = () => ({ ...query(), limit: limit(), skip: startAt });
  // the Table and JSON views hold every match and window it themselves (Data Grid, Virtual List)
  const windowed = () => mode !== "list";

  for (const el of root.querySelectorAll<HTMLInputElement>("#dx-p-docs [data-dx-complete]")) ctx.suggest.bind(el);

  async function run(record = false) {
    ctx.suggest.close();
    showError("");
    let result: Result;
    try {
      result = windowed() ? await call("findAll", scope, { ...spec(), skip: 0 }) : await call("find", scope, spec());
    } catch (error) {
      showError((error as Error).message);
      return;
    }
    if (signal.aborted) return;
    last = result as typeof last;
    listStart = windowed() ? 0 : spec().skip;
    if (record) ctx.remember(query());
    showCount();
    const plan = q("[data-dx-plan]");
    plan.hidden = false;
    plan.textContent = result.access === "scan" ? t("scan") : result.index ? `${result.access} · ${result.index}` : result.access;
    plan.dataset.access = result.access;
    await renderResults();
  }

  // "21-34 of 12,000": the documents in view (before the first measure: what is loaded)
  function showCount() {
    if (!last) return;
    const n = last.rows.length;
    const total = last.total ?? n;
    const [a, b] = inView ?? (windowed() ? [0, Math.min(n, 1) - 1] : [listStart, listStart + n - 1]);
    const capped = windowed() && n < total ? ` · ${t("first-shown", { n: fmt(n) })}` : "";
    q("[data-dx-count]").textContent = total ? `${t("range", { a: fmt(a + 1), b: fmt(b + 1), n: fmt(total) })}${capped} · ${t("took", { ms: last.ms })}` : t("none");
    q("[data-dx-pager]").hidden = windowed();
    q<HTMLButtonElement>('[data-dx-page="-1"]').disabled = listStart === 0;
    q<HTMLButtonElement>('[data-dx-page="1"]').disabled = listStart + n >= total;
  }
  // follows a windowed view's scrolling: once a frame, the first and last rendered row inside the box
  function followView(box: HTMLElement, rowsOf: () => [HTMLElement, number][]) {
    let queued = false;
    const measure = () => {
      queued = false;
      const r = box.getBoundingClientRect();
      let first = Infinity;
      let lastRow = -1;
      for (const [el, index] of rowsOf()) {
        const b = el.getBoundingClientRect();
        if (b.bottom <= r.top + 1 || b.top >= r.bottom - 1) continue;
        first = Math.min(first, index);
        lastRow = Math.max(lastRow, index);
      }
      inView = lastRow < 0 ? null : [first, lastRow];
      showCount();
    };
    // a frame later: Virtual List moves its rows in the frame after the scroll
    on(box, "scroll", () => {
      if (queued) return;
      queued = true;
      requestAnimationFrame(() => requestAnimationFrame(measure));
    });
    requestAnimationFrame(() => requestAnimationFrame(measure));
  }

  // -- the List view: a batch fills at least the box, the next loads while more than a box of rows is ahead
  const batchSize = () => {
    const card = results.querySelector(".dx-doc:not([open])");
    const row = card ? card.getBoundingClientRect().height + 6 : 40;
    return Math.max(limit(), Math.ceil(results.clientHeight / row));
  };
  const cardNodes = (rows: Doc[], from: number) => build(rows.map((r, k) => <Card doc={r} i={from + k} history={ctx.options.history} />));
  let loadingMore = false;
  async function loadMore(dir: number) {
    if (loadingMore || !last || windowed()) return;
    const where = last;
    const total = where.total ?? 0;
    const size = batchSize();
    const skip = dir > 0 ? listStart + where.rows.length : Math.max(0, listStart - size);
    const count = dir > 0 ? size : listStart - skip;
    if (count <= 0 || skip >= total) return;
    loadingMore = true;
    try {
      // the total is known: a later batch skips the count, which scans every match
      const more = await call("find", scope, { ...spec(), skip, limit: count, count: false });
      if (last !== where || windowed()) return;
      const list = results.querySelector(".dx-docs")!;
      if (dir > 0) {
        const added = cardNodes(more.rows as Doc[], where.rows.length);
        where.rows.push(...(more.rows as Doc[]));
        list.append(...added);
      } else {
        const before = results.scrollHeight;
        const added = cardNodes(more.rows as Doc[], 0);
        where.rows.unshift(...(more.rows as Doc[]));
        listStart = skip;
        for (const card of list.children as HTMLCollectionOf<HTMLElement>) card.dataset.dxDoc = String(Number(card.dataset.dxDoc) + more.rows.length);
        list.prepend(...added);
        // the rows the reader looks at stay where they were
        results.scrollTop += results.scrollHeight - before;
      }
      where.ms = more.ms;
      showCount();
    } catch (error) {
      showError((error as Error).message);
    } finally {
      loadingMore = false;
    }
    ahead();
  }
  // a scroll the reader makes (wheel, touch, keys, the scroll bar) - never one a script or a focus makes - loads
  let userAt = -Infinity;
  let barPress = false;
  let dir = 1;
  let lastTop = 0;
  const user = () => (userAt = performance.now());
  function ahead() {
    if (mode !== "list" || signal.aborted) return;
    if (!barPress && performance.now() - userAt > 1500) return;
    const room = results.clientHeight * 1.5;
    if (dir > 0 && results.scrollHeight - results.scrollTop - results.clientHeight < room) void loadMore(1);
    else if (dir < 0 && results.scrollTop < room) void loadMore(-1);
  }
  // the documents in view: the cards at the top and bottom edge of the box (two hit tests, not one per card)
  let measuring = false;
  function measureList() {
    measuring = false;
    if (mode !== "list" || !last?.rows.length) return;
    const r = results.getBoundingClientRect();
    const x = r.left + Math.min(40, r.width / 2);
    const at = (y: number, step: number) => {
      for (let k = 0; k < 4; k++) {
        const card = document.elementFromPoint(x, y + k * step)?.closest<HTMLElement>(".dx-doc");
        if (card && results.contains(card)) return Number(card.dataset.dxDoc);
      }
      return null;
    };
    const first = at(Math.max(r.top, 0) + 2, 4);
    const lastCard = at(Math.min(r.bottom, innerHeight) - 2, -4) ?? last.rows.length - 1;
    inView = first === null ? null : [listStart + first, listStart + Math.max(first, lastCard)];
    showCount();
  }
  on<WheelEvent>(results, "wheel", (e) => {
    user();
    if (e.deltaY) dir = e.deltaY > 0 ? 1 : -1;
    ahead();
  });
  on(results, "touchmove", user);
  on<KeyboardEvent>(results, "keydown", (e) => ["PageDown", "PageUp", "End", "Home", "ArrowDown", "ArrowUp", " "].includes(e.key) && user());
  on<PointerEvent>(results, "pointerdown", (e) => (barPress = e.target === results));
  on(document, "pointerup", () => (barPress = false));
  on(results, "scroll", () => {
    if (mode !== "list") return;
    dir = results.scrollTop >= lastTop ? 1 : -1;
    lastTop = results.scrollTop;
    if (!measuring) {
      measuring = true;
      requestAnimationFrame(measureList);
    }
    ahead();
  });

  // -- the documents as the chosen view shows them
  async function renderResults() {
    const rows = last?.rows ?? [];
    inView = null;
    if (mode === "json") return renderJson(rows);
    if (mode === "table") return renderGrid(rows);
    const list = document.createElement("div");
    list.className = "dx-docs";
    list.append(...cardNodes(rows, 0));
    results.replaceChildren(list);
    results.scrollTop = 0;
    lastTop = 0;
    requestAnimationFrame(measureList);
  }
  // one line per row of a Virtual List, each line knowing its document - the foot counts documents, not lines
  async function renderJson(rows: Doc[]) {
    const lines = ["["];
    const docOf = [0];
    rows.forEach((r, i) => {
      const parts = stringify(r).split("\n");
      parts.forEach((p, k) => {
        lines.push(`  ${p}${k === parts.length - 1 && i < rows.length - 1 ? "," : ""}`);
        docOf.push(i);
      });
    });
    lines.push("]");
    docOf.push(Math.max(0, rows.length - 1));
    results.replaceChildren(
      ...build(
        <div class="dx-json-view">
          <div class="dx-json-bar" role="toolbar" aria-label="JSON">
            <span>{t("json-shown", { n: fmt(rows.length) })}</span>
            <button class="btn" data-variant="ghost" data-size="xs" type="button" data-dx-copy-json="">
              <Icon name="copy" />
              {t("copy-all")}
            </button>
          </div>
          <div class="virtual-list dx-json dx-json-lines" id="dx-json-lines" data-dx-json="" tabindex="0" aria-label="Extended JSON"></div>
        </div>,
      ),
    );
    const list = results.querySelector<HTMLElement>("#dx-json-lines")!;
    await frame();
    S.virtualList.setData(list, lines.length, (row, i) => void morph(row, highlight(lines[i] ?? "")));
    followView(list, () => [...list.querySelectorAll<HTMLElement>(".virtual-list-row")].map((el) => [el, docOf[Number(el.dataset.index)] ?? 0]));
  }
  // the Table view: a Data Grid over the matches - columns from the documents' top-level fields, scalars edit in place
  async function renderGrid(rows: Doc[]) {
    const keys: string[] = [];
    for (const r of rows) for (const k of Object.keys(r)) if (!keys.includes(k)) keys.push(k);
    const cols = keys.slice(0, 14);
    const editable = (k: string) => k !== "id" && rows.every((r) => r[k] === undefined || (isScalar(r[k]) && !(r[k] instanceof Date) && typeof r[k] !== "bigint"));
    const numeric = (k: string) => rows.some((r) => typeof r[k] === "number");
    results.replaceChildren(
      ...build(
        <div class="dx-grid-host">
          <div class="data-grid" id="dx-grid" aria-label={scope.bucket} data-density="compact" data-persist="none" data-select="single">
            <div class="data-grid-viewport">
              <div class="data-grid-head">
                <div class="data-grid-row">
                  {cols.map((k) => (
                    <div
                      class="data-grid-header"
                      data-field={k}
                      data-type={numeric(k) ? "number" : undefined}
                      data-width={k === "id" ? "9rem" : "10rem"}
                      data-locked={k === "id" ? "" : undefined}
                      data-editable={editable(k) ? "" : undefined}
                    >
                      {k}
                    </div>
                  ))}
                </div>
              </div>
              <div class="data-grid-body"></div>
            </div>
          </div>
        </div>,
      ),
    );
    const grid = results.querySelector<HTMLElement>("#dx-grid")!;
    await ready(grid);
    const cells: Record<string, (el: HTMLElement, record: Doc) => void> = {};
    for (const k of cols)
      if (!editable(k))
        cells[k] = (el, record) => {
          const v = record[k];
          el.textContent =
            v instanceof Date
              ? v.toLocaleString(lang())
              : typeof v === "bigint"
                ? `${v}n`
                : Array.isArray(v)
                  ? `[ ${v.length} ]`
                  : v && typeof v === "object"
                    ? `{ ${Object.keys(v).length} }`
                    : v === undefined
                      ? ""
                      : String(v);
        };
    S.dataGrid.setSource(grid, rows.map((r) => ({ ...r })), { cells, persist: { area: "none" } });
    // the grid's rows carry their place in its (sorted, filtered) order, 0-based
    followView(grid.querySelector<HTMLElement>(".data-grid-viewport")!, () =>
      [...grid.querySelectorAll<HTMLElement>(".data-grid-body .data-grid-row[data-index]")].map((el) => [el, Number(el.dataset.index)]),
    );
  }
  on<CustomEvent<{ record: Doc; field: string; value: unknown }>>(results, "data-grid-edit", async (e) => {
    if (!last) return;
    const { record, field, value } = e.detail;
    try {
      await call("update", scope, record.id as string, { [field]: value });
      const i = last.rows.findIndex((r) => Object.is(r.id, record.id));
      if (i >= 0) last.rows[i] = { ...last.rows[i], [field]: value };
    } catch (error) {
      sayError(error);
    }
  });

  // -- a card: its tree is made when it first opens, or an action needs it; the tree holds a copy, so edits stay
  // local until Save
  const rowsOpen = (value: unknown, expanded: Set<string>) => {
    let n = 1;
    const walk = (v: unknown, ptr: string) => {
      if (!v || typeof v !== "object" || (ptr !== "" && !expanded.has(ptr))) return;
      for (const [k, x] of v instanceof Map ? v : Object.entries(v)) {
        n++;
        walk(x, `${ptr}/${String(k).replace(/~/g, "~0").replace(/\//g, "~1")}`);
      }
    };
    walk(value, "");
    return Math.min(n, 24);
  };
  const fit = (el: PropertyTreeEl) => {
    const expanded = new Set(el.api?.getState().config.expanded ?? []);
    el.style.blockSize = `calc(${rowsOpen(S.propertyTree.value(el), expanded)} * 1.75rem + 2px)`;
  };
  const docOfCard = (card: HTMLElement) => last!.rows[Number(card.dataset.dxDoc)]!;
  const treeOf = (card: HTMLElement) => {
    const s = stateOf(card);
    s.tree ??= (async () => {
      const doc = docOfCard(card);
      const body = card.querySelector<HTMLElement>("[data-dx-doc-body]")!;
      body.replaceChildren(...build(<div class="property-tree" aria-label={`${t("document")} ${idText(doc.id)}`}></div>));
      const el = body.querySelector<PropertyTreeEl>(".property-tree")!;
      S.propertyTree.configure(el, {
        value: structuredClone(doc),
        // the id names the document: it does not edit (Duplicate makes a new one)
        getEditorFn: (_path: unknown, _value: unknown, c: { pointer: string; kind: string }) => (c.pointer === "/id" ? false : null),
      });
      for (let k = 0; !el.store && k < 120; k++) await frame();
      fit(el);
      el.store?.subscribe(() => fit(el));
      return el;
    })();
    return s.tree;
  };
  const setDirty = (card: HTMLElement, dirty: boolean) => {
    card.toggleAttribute("data-dirty", dirty);
    for (const b of card.querySelectorAll<HTMLElement>('[data-dx-dirty], [data-dx-doc-act="save"], [data-dx-doc-act="revert"]')) b.hidden = !dirty;
  };
  const dotOf = (v: { kind: string }, active: boolean) => (active ? "active" : v.kind === "delete" ? "destructive" : v.kind === "seed" ? "outline" : "default");
  // a tracked collection's card: its revisions under the tree, oldest to newest - a click shows one in the tree, Save
  // writes it back as the newest, Revert returns to the document as it is
  async function showRevisions(card: HTMLElement) {
    if (!ctx.options.history) return;
    const doc = docOfCard(card);
    const versions = (await call("history", scope, doc.id as string)).slice().reverse();
    const s = stateOf(card);
    s.revs = versions;
    const shown = versions.length - 1;
    for (const old of card.querySelectorAll(".dx-revs")) old.remove();
    card.querySelector("[data-dx-doc-body]")!.append(
      ...build(
        <ol class="timeline dx-revs" data-orientation="horizontal" data-density="compact" aria-label={t("revisions")}>
          {versions.map((v, k) => (
            <li class="timeline-item">
              <div class="timeline-dot" data-variant={dotOf(v, k === shown)}></div>
              <div class="timeline-content">
                <button class="dx-rev" type="button" data-dx-rev={String(k)} aria-pressed={String(k === shown)} disabled={!v.document}>
                  <span class="timeline-title">
                    {t(("vk-" + v.kind) as "vk-put")} · {t("revision", { r: v.revision })}
                  </span>
                  <time class="timeline-time" datetime={new Date(v.from).toISOString()}>
                    {when(v.from)}
                  </time>
                </button>
              </div>
            </li>
          ))}
        </ol>,
      ),
    );
    const ol = card.querySelector<HTMLElement>(".dx-revs")!;
    ol.scrollLeft = ol.scrollWidth;
  }
  function markRevision(card: HTMLElement, k: number) {
    const s = stateOf(card);
    const newest = (s.revs?.length ?? 1) - 1;
    for (const b of card.querySelectorAll<HTMLElement>("[data-dx-rev]")) {
      const i = Number(b.dataset.dxRev);
      b.setAttribute("aria-pressed", String(i === k));
      b.closest(".timeline-item")!.querySelector<HTMLElement>(".timeline-dot")!.dataset.variant = dotOf(s.revs![i]!, i === k);
    }
    s.shownRev = k === newest ? undefined : k;
  }
  on(
    results,
    "toggle",
    async (e) => {
      const card = e.target as HTMLDetailsElement;
      if (!card.matches?.(".dx-doc") || !card.open || stateOf(card).opened) return;
      stateOf(card).opened = true;
      try {
        await treeOf(card);
        await showRevisions(card);
      } catch (error) {
        sayError(error);
      }
    },
    true,
  );
  // a card's edits: modified until saved or reverted
  on(results, "property-tree-change", (e) => {
    const card = (e.target as HTMLElement).closest<HTMLElement>(".dx-doc");
    if (!card) return;
    setDirty(card, true);
    card.querySelector(".dx-doc-preview")!.textContent = preview(S.propertyTree.value(card.querySelector<HTMLElement>(".property-tree")!) as Doc);
  });
  on(results, "click", async (e) => {
    const target = e.target as HTMLElement;
    if (target.closest("[data-dx-copy-json]")) return copyText(`[\n${(last?.rows ?? []).map((r) => stringify(r)).join(",\n")}\n]`);
    const rev = target.closest<HTMLElement>("[data-dx-rev]");
    if (rev) {
      const card = rev.closest<HTMLElement>(".dx-doc")!;
      const k = Number(rev.dataset.dxRev);
      const el = await treeOf(card);
      const version = stateOf(card).revs![k]!;
      S.propertyTree.setValue(el, structuredClone(version.document));
      fit(el);
      markRevision(card, k);
      card.querySelector(".dx-doc-preview")!.textContent = preview(version.document as Doc);
      // the newest revision is the document as it is; an older one is an edit until Save or Revert
      setDirty(card, stateOf(card).shownRev !== undefined);
      return;
    }
    const btn = target.closest<HTMLElement>("[data-dx-doc-act]");
    if (!btn) return;
    // a button in the summary acts; it does not fold the card
    e.preventDefault();
    // what the database refuses (a duplicate key, a document too large) is said, not swallowed
    try {
      await docAction(btn);
    } catch (error) {
      sayError(error);
    }
  });
  async function docAction(btn: HTMLElement) {
    if (!last) return;
    const card = btn.closest<HTMLElement>(".dx-doc")!;
    const act = btn.dataset.dxDocAct;
    // delete and history need no tree
    const el = act === "delete" || act === "history" ? null : await treeOf(card);
    const original = docOfCard(card);
    if (act === "save" && el) {
      const doc = structuredClone(S.propertyTree.value(el)) as Doc;
      // a stamped collection sets the stamps itself and refuses an older _updatedAt (an earlier revision's)
      if (ctx.options.timestamps) {
        delete doc._createdAt;
        delete doc._updatedAt;
      }
      // the document as it was loaded: the daemon refuses the save when an app changed it since
      await call("put", scope, doc, original);
      last.rows[Number(card.dataset.dxDoc)] = ((await call("get", scope, doc.id as string)) as Doc | null) ?? doc;
      setDirty(card, false);
      say(t("saved"));
      void ctx.refreshCounts();
      if (stateOf(card).revs) await showRevisions(card);
    } else if (act === "revert" && el) {
      S.propertyTree.setValue(el, structuredClone(original));
      card.querySelector(".dx-doc-preview")!.textContent = preview(original);
      setDirty(card, false);
      const revs = stateOf(card).revs;
      if (revs) markRevision(card, revs.length - 1);
      fit(el);
    } else if (act === "copy" && el) {
      await copyText(stringify(S.propertyTree.value(el)));
    } else if (act === "duplicate" && el) {
      const copy = structuredClone(S.propertyTree.value(el)) as Doc;
      delete copy.id;
      const where = last;
      const id = await call("insert", scope, copy);
      say(t("inserted-one"));
      const doc = ((await call("get", scope, id as string)) as Doc | null) ?? { ...copy, id };
      if (last !== where) return void ctx.refreshCounts();
      const i = last.rows.push(doc) - 1;
      if (last.total !== null) last.total++;
      showCount();
      const [added] = cardNodes([doc], i);
      card.after(added!);
      (added as HTMLDetailsElement).open = true;
      added!.scrollIntoView({ block: "nearest" });
      void ctx.refreshCounts();
    } else if (act === "history") {
      await historyDialog(scope, original.id, ctx.options.timestamps, async () => {
        await run();
        void ctx.refreshCounts();
      });
    } else if (act === "delete") {
      const text = t(ctx.options.history ? "delete-doc-restorable" : "delete-doc-text", { id: idText(original.id) });
      if (!(await confirmDialog(t("delete-doc-title"), text))) return;
      await call("remove", scope, original.id as string);
      say(t("deleted"));
      await run();
      void ctx.refreshCounts();
    }
  }

  // -- view switch, paging, the query bar
  const views = q("[data-dx-views]");
  on(views, "click", async (e) => {
    const b = (e.target as HTMLElement).closest<HTMLButtonElement>("button[value]");
    if (!b) return;
    const was = windowed();
    mode = b.value as typeof mode;
    for (const x of views.querySelectorAll("button")) x.setAttribute("aria-pressed", String(x === b));
    if (was !== windowed()) {
      startAt = 0;
      await run();
    } else await renderResults();
    showCount();
  });
  for (const b of root.querySelectorAll<HTMLButtonElement>("[data-dx-page]"))
    on(b, "click", async () => {
      // Next goes on after what is loaded (batches scrolled into included), Previous one page before it
      const step = Number(b.dataset.dxPage);
      const loaded = last?.rows.length ?? 0;
      startAt = step > 0 ? listStart + loaded : Math.max(0, listStart - limit());
      await run();
    });
  on(qform, "submit", async (e) => {
    e.preventDefault();
    startAt = 0;
    await run(true);
  });
  on(q("[data-dx-reset]"), "click", async () => {
    input("filter").value = input("sort").value = input("project").value = "";
    startAt = 0;
    await run();
  });

  ctx.docs = {
    run: async (record) => {
      startAt = 0;
      await run(record);
    },
    query,
    setQuery: (v) => {
      input("filter").value = v.filter;
      input("sort").value = v.sort;
      input("project").value = v.project;
    },
  };
}
