/** VERIFIED: a throwaway Playwright probe against a fresh daemon (2026-11-30) drove both pages, every tab, both panels
 * and every dialog, in English and German, light and dark, without a console error; scripts/e2e-admin.ts is to keep
 * them covered. The Database Explorer of a tenant: a faithful clone of defuss-shadcn's explorer
 * (docs/application/app-db-explorer.html) running against the daemon's `explorer` namespace instead of a database in
 * the browser.
 *
 * The explorer's database is the tenant's database, which the console's header selects, so its databases list, New
 * database, Drop database, storage indicator and sample data have no counterpart. Its `db` view is the DB Collections
 * page (`tenant:db`): the database's stats, its collections with their counts and options, New collection, Import and
 * Export of the whole database as a `.defussdb` archive, Refresh. Its `coll` view is a collection's page
 * (`tenant:db:bucket`): the four tabs (documents.tsx, aggregate.tsx, schema.tsx, indexes.tsx) in a border layout with
 * the query history (east) and the operations log (south). The console's sidebar lists the collections, so the
 * explorer's tree is not rendered; its row actions are the sidebar's "+" on a collection (Insert document, also in the
 * collection's header) and New collection in the toolbar. */
import { morph } from "defuss-morph";
import { ui } from "../core/env.ts";
import { Icon } from "../core/icons.tsx";
import { refreshBuckets } from "../core/shell.tsx";
import { go, href, type Route } from "../core/store.ts";
import type { View } from "../core/view.ts";
import { AggPanel, mountAgg } from "./aggregate.tsx";
import { asFields, type Ctx, type Query } from "./context.ts";
import { collectionDialog, confirmDialog, departureOk, exportDialog, importDialog, insertDialog, restoreDialog } from "./dialogs.tsx";
import { DEFAULT_TENANT, mirrorCount, mirrors, structureText } from "../core/structure.tsx";
import { DocsPanel, Help, mountDocs } from "./documents.tsx";
import { call, clearLog, collScope, dbScope, say, sayError, showLog } from "./explorer.tsx";
import { IdxPanel, mountIndexes } from "./indexes.tsx";
import { mountSchema, SchemaPanel } from "./schema.tsx";
import { suggester } from "./suggest.tsx";
import { collsText, docsText, fmt, lang, sizeText, t } from "./text.ts";

type Collection = Awaited<ReturnType<typeof call<"collections">>>[number];
const dbRoute = (route: Route, bucket = "") => ({ app: route.app, tenant: route.tenant, page: "db", bucket });

/** The sidebar's "+": New collection for the route's tenant; on success the new collection opens. */
export async function newCollection(route: Route) {
  if (!(await departureOk(route))) return;
  collectionDialog(dbScope(route), async (name) => {
    await refreshBuckets();
    go(dbRoute(route, name));
  });
}

/** The sidebar's "+" on a collection: the collection's page and its Insert document, the same as the page's button.
 * The page opens the dialog once it has mounted, or at once when it is already showing that collection. */
let insertPending = "";
export function insertInto(route: Route, bucket: string) {
  insertPending = bucket;
  const page = document.querySelector<HTMLElement>('[data-dx-shows="coll"]:not([aria-busy])');
  if (page && route.page === "db" && route.bucket === bucket) return page.dispatchEvent(new Event("dx-insert"));
  go(dbRoute(route, bucket));
}

/** A database's revision and size, as the explorer's header badge shows them. */
async function revisionBadge(badge: HTMLElement, route: Route) {
  const s = await call("stats", dbScope(route));
  badge.hidden = false;
  badge.textContent = `rev ${s.revision}${s.bytes ? ` · ${sizeText(s.bytes)}` : ""}`;
  return s;
}

/** A file dropped on the page opens the import with it. */
function dropImport(el: HTMLElement, signal: AbortSignal, open: (file: File) => void) {
  el.addEventListener("dragover", (e) => e.dataTransfer?.types?.includes("Files") && e.preventDefault(), { signal });
  el.addEventListener(
    "drop",
    (e) => {
      const file = e.dataTransfer?.files?.[0];
      if (!file) return;
      e.preventDefault();
      open(file);
    },
    { signal },
  );
}

const ToolButton = ({ action, icon, label, variant = "ghost" }: { action: string; icon: string; label: string; variant?: string }) => (
  <button class="btn" data-variant={variant} data-size="xs" type="button" data-dx-action={action}>
    <Icon name={icon} />
    <span>{label}</span>
  </button>
);

// -- the DB Collections page: the explorer's database view
const collections: View = {
  render: (route) => (
    <div class="dx dx-db" data-dx="" data-dx-shows="db">
      <section class="card panel" id="dx-db-panel" aria-labelledby="dx-db-title">
        <header class="panel-header">
          <Icon name="database" />
          <h3 class="panel-title dx-crumbs" id="dx-db-title">
            <span>{t("collections")}</span>
            <span aria-hidden="true">›</span>
            <span class="dx-mono">{route.tenant}</span>
          </h3>
          <div class="panel-tools">
            <span class="badge" data-variant="secondary" data-dx-revision="" hidden></span>
            <div class="btn-group" role="group" aria-label={t("archive")}>
              <ToolButton action="import" icon="upload" label={t("import")} />
              <ToolButton action="export" icon="download" label={t("export")} />
            </div>
            <ToolButton action="refresh" icon="refresh-cw" label={t("refresh")} />
            <ToolButton action="new-coll" icon="plus" label={t("new-collection")} variant="default" />
          </div>
        </header>
        <div class="panel-body">
          <p class="dx-hint" data-dx-db-hint="">
            {t("collections-lead", { tenant: route.tenant })}
          </p>
          <div class="table-container" data-dx-db-table="">
            <table class="table" data-size="sm">
              <thead class="table-header">
                <tr class="table-row">
                  <th class="table-head">{t("th-collection")}</th>
                  <th class="table-head" style="text-align: right">
                    {t("th-documents")}
                  </th>
                  <th class="table-head" style="text-align: right">
                    {t("th-indexes")}
                  </th>
                </tr>
              </thead>
              <tbody class="table-body" data-dx-db-rows=""></tbody>
            </table>
          </div>
          <div class="dx-idx-empty" data-dx-db-empty="" hidden>
            <section class="mk-empty-state">
              <span class="mk-empty-state-icon" aria-hidden="true">
                <Icon name="database" />
              </span>
              <h2 class="mk-empty-state-title">{t("no-collections")}</h2>
              <p class="mk-empty-state-text">{t("no-collections-text")}</p>
            </section>
          </div>
        </div>
      </section>
    </div>
  ),
  async mount(el, route, signal) {
    const root = el.querySelector<HTMLElement>("[data-dx]")!;
    const scope = dbScope(route);
    let list: Collection[] = [];
    async function load() {
      const [colls, stats] = await Promise.all([call("collections", scope), revisionBadge(root.querySelector("[data-dx-revision]")!, route)]);
      if (signal.aborted) return;
      list = colls;
      const docs = colls.reduce((n, c) => n + c.count, 0);
      root.querySelector("[data-dx-db-hint]")!.textContent =
        t("collections-lead", { tenant: route.tenant }) +
        " " +
        t("stats-line", { colls: collsText(colls.length), docs: docsText(docs), entries: fmt(stats.entries ?? 0), durability: stats.durability ?? "-" });
      root.querySelector<HTMLElement>("[data-dx-db-table]")!.hidden = !colls.length;
      root.querySelector<HTMLElement>("[data-dx-db-empty]")!.hidden = colls.length > 0;
      morph(
        root.querySelector("[data-dx-db-rows]")!,
        colls.map((c) => (
          <tr class="table-row" data-dx-coll={c.name}>
            <td class="table-cell">
              <a class="link" href={href(dbRoute(route, c.name))}>
                {c.name}
              </a>
              {c.history ? (
                <>
                  {" "}
                  <span class="badge" data-variant="secondary" data-dx-coll-opt="history">
                    {t("history")}
                  </span>
                </>
              ) : null}
              {c.timestamps ? (
                <>
                  {" "}
                  <span class="badge" data-variant="secondary" data-dx-coll-opt="timestamps">
                    _updatedAt
                  </span>
                </>
              ) : null}
            </td>
            <td class="table-cell" style="text-align:right">
              {fmt(c.count)}
            </td>
            <td class="table-cell" style="text-align:right">
              {fmt(c.indexes)}
            </td>
          </tr>
        )),
      );
    }
    const reload = async () => {
      await refreshBuckets();
      await load();
    };
    const openImport = (file?: File) =>
      importDialog({ scope, bucket: null, archived: reload, imported: async (bucket) => (await refreshBuckets(), go(dbRoute(route, bucket))) }, file);
    root.addEventListener(
      "click",
      (e) => {
        const act = (e.target as HTMLElement).closest<HTMLElement>("[data-dx-action]")?.dataset.dxAction;
        if (act === "new-coll") newCollection(route);
        else if (act === "import") openImport();
        else if (act === "export") exportDialog({ scope, collections: list.map((c) => c.name), bucket: null, query: () => ({ filter: "", sort: "" }) });
        else if (act === "refresh") void reload().catch(sayError);
      },
      { signal },
    );
    dropImport(root, signal, openImport);
    await load();
  },
};

// -- a collection: the explorer's collection view with its query history and operations log
const Panels = ({ route }: { route: Route }) => (
  <div class="border-layout dx-layout" id="dx-app" data-frame="none" data-center-min="420">
    <header class="border-layout-north dx-bar">
      <div class="btn-group" role="group" aria-label={t("archive")}>
        <ToolButton action="import" icon="upload" label={t("import")} />
        <ToolButton action="export" icon="download" label={t("export")} />
      </div>
      <div class="separator" data-orientation="vertical" role="separator"></div>
      <ToolButton action="new-coll" icon="folder-plus" label={t("new-collection")} />
      <ToolButton action="refresh" icon="refresh-cw" label={t("refresh")} />
      <div class="flex-1"></div>
      <button class="btn" data-variant="ghost" data-size="xs" type="button" aria-haspopup="menu" aria-expanded="false" aria-controls="dx-features" data-dropdown-trigger="dx-features" data-dx-features="">
        <Icon name="sparkles" />
        <span>{t("features")}</span>
        <Icon name="chevron-down" />
      </button>
      <div id="dx-features" role="menu" popover="" class="dropdown-content" data-align="end" aria-label={t("features")}>
        <button role="menuitem" class="dropdown-item" tabindex="-1" type="button" data-dx-action="enable-timestamps">
          <Icon name="clock" />
          <span>{t("feat-timestamps")}</span>
        </button>
        <button role="menuitem" class="dropdown-item" tabindex="-1" type="button" data-dx-action="enable-history">
          <Icon name="history" />
          <span>{t("feat-history")}</span>
        </button>
      </div>
      <div class="separator" data-orientation="vertical" role="separator"></div>
      <ToolButton action="drop-coll" icon="trash-2" label={t("drop-coll")} variant="destructive" />
    </header>
    <section class="card panel border-layout-center" id="dx-center" aria-labelledby="dx-center-title">
      <header class="panel-header">
        <Icon name="braces" />
        <h3 class="panel-title dx-crumbs" id="dx-center-title" data-dx-crumbs="">
          <a href={href(dbRoute(route))} class="link">
            {route.tenant}
          </a>
          <span aria-hidden="true">›</span>
          <span>{route.bucket}</span>
          <span class="badge" data-variant="secondary" data-dx-revision="" hidden></span>
        </h3>
        <div class="panel-tools">
          <span class="badge" data-variant="secondary" data-dx-opt="history" hidden>
            <Icon name="history" />
            <span>{t("opt-history")}</span>
          </span>
          <span class="badge" data-variant="secondary" data-dx-opt="timestamps" hidden>
            <Icon name="clock" />
            <span>{t("opt-timestamps")}</span>
          </span>
          <button class="btn" data-variant="outline" data-size="xs" type="button" data-dx-action="restore" hidden>
            <Icon name="archive-restore" />
            <span>{t("restore")}</span>
          </button>
          <ToolButton action="insert" icon="plus" label={t("insert")} variant="default" />
        </div>
      </header>
      <div class="panel-body" data-flush="">
        <div class="dx-main">
          <div class="tabs" data-dx-view="coll">
            <div class="tab-list" role="tablist" aria-label={t("collection")}>
              <button class="tab-trigger" role="tab" type="button" aria-selected="true" aria-controls="dx-p-docs" id="dx-tab-docs" data-dx-tab="docs">
                <Icon name="files" />
                <span>{t("tab-docs")}</span>
              </button>
              <button class="tab-trigger" role="tab" type="button" aria-selected="false" aria-controls="dx-p-agg" id="dx-tab-agg" tabindex="-1" data-dx-tab="agg">
                <Icon name="chart-column" />
                <span>{t("tab-agg")}</span>
              </button>
              <button class="tab-trigger" role="tab" type="button" aria-selected="false" aria-controls="dx-p-schema" id="dx-tab-schema" tabindex="-1" data-dx-tab="schema">
                <Icon name="shapes" />
                <span>{t("tab-schema")}</span>
              </button>
              <button class="tab-trigger" role="tab" type="button" aria-selected="false" aria-controls="dx-p-idx" id="dx-tab-idx" tabindex="-1" data-dx-tab="idx">
                <Icon name="key-round" />
                <span>{t("tab-idx")}</span>
              </button>
            </div>
            <DocsPanel />
            <AggPanel />
            <SchemaPanel />
            <IdxPanel />
          </div>
        </div>
      </div>
    </section>

    <div class="resizer border-layout-east" data-min="200" data-max="460">
      <section class="card panel" id="dx-history-panel" style="inline-size: 16rem; block-size: 100%" aria-labelledby="dx-history-title" data-density="compact" data-minimized="">
        <header class="panel-header">
          <Icon name="history" />
          <h3 class="panel-title" id="dx-history-title">
            <span>{t("t-history")}</span>
          </h3>
          <div class="panel-tools">
            <label class="swap panel-minimize">
              <input type="checkbox" aria-label={t("min-history")} />
              <span class="swap-off">
                <Icon name="chevron-up" />
              </span>
              <span class="swap-on">
                <Icon name="chevron-down" />
              </span>
            </label>
          </div>
        </header>
        <div class="panel-body" data-flush="">
          <ol class="dx-history" data-dx-history=""></ol>
        </div>
      </section>
    </div>

    <div class="resizer border-layout-south" data-min="72" data-max="360">
      <section class="card panel" id="dx-log-panel" style="block-size: 7.5rem" aria-labelledby="dx-log-title" data-density="compact" data-minimized="">
        <header class="panel-header">
          <Icon name="activity" />
          <h3 class="panel-title" id="dx-log-title">
            <span>{t("t-log")}</span>
          </h3>
          <div class="panel-tools">
            <button class="btn" data-variant="ghost" data-size="xs" type="button" data-dx-clear-log="">
              <span>{t("clear")}</span>
            </button>
            <label class="swap panel-minimize">
              <input type="checkbox" aria-label={t("min-log")} />
              <span class="swap-off">
                <Icon name="chevron-up" />
              </span>
              <span class="swap-on">
                <Icon name="chevron-down" />
              </span>
            </label>
          </div>
        </header>
        <div class="panel-body" data-flush="">
          <ol class="dx-log" data-dx-log="" role="log" aria-live="off"></ol>
        </div>
      </section>
    </div>
  </div>
);

// -- the query history: per collection, newest first; a kept query stays at the top
type Remembered = Query & { at: number; kept: boolean };
const history = ui.store.persisted<Record<string, Remembered[]>>("backplane-admin:db-history", {});
const remembered = (key: string) => {
  const all = history.value && typeof history.value === "object" && !Array.isArray(history.value) ? history.value : {};
  return Array.isArray(all[key]) ? all[key] : [];
};

const collection: View = {
  render: (route) => (
    <div class="dx dx-page" data-dx="" data-dx-shows="coll" aria-busy="true">
      <Panels route={route} />
      <Help />
      <div class="dx-ac" id="dx-ac" popover="manual" role="listbox" aria-label={t("suggestions")}></div>
    </div>
  ),
  async mount(el, route, signal) {
    const root = el.querySelector<HTMLElement>("[data-dx]")!;
    const scope = collScope(route);
    const key = `${route.app}/${route.tenant}/${route.bucket}`;
    const q = <T extends Element = HTMLElement>(sel: string) => root.querySelector<T>(sel)!;
    let colls: Collection[] = [];
    const ctx: Ctx = {
      route,
      scope,
      signal,
      root,
      fields: [],
      options: { history: false, timestamps: false },
      suggest: null as never,
      refreshCounts: async () => {},
      selectTab: (name) => {
        const trigger = q<HTMLElement>(`[data-dx-tab="${name}"]`);
        if (trigger.getAttribute("aria-selected") !== "true") trigger.click();
      },
      docs: null as never,
      remember: () => {},
    };
    ctx.suggest = suggester(q("#dx-ac"), {
      fields: () => ctx.fields,
      values: (field) => call("values", scope, field, 400),
      form: q<HTMLFormElement>("[data-dx-query]"),
      syntax: q<HTMLElement>("[data-dx-syntax]"),
      signal,
    });

    // -- the operations log
    showLog(q("[data-dx-log]"));
    q("[data-dx-clear-log]").addEventListener("click", clearLog, { signal });

    // -- the query history
    let shown: Remembered[] = [];
    function renderHistory() {
      shown = [...remembered(key)].sort((a, b) => Number(b.kept) - Number(a.kept));
      morph(
        q("[data-dx-history]"),
        shown.length ? (
          shown.map((h, i) => (
            <li class="dx-history-item">
              <button class="dx-run" type="button" data-dx-history-run={String(i)} title={h.filter || "{ }"}>
                {h.filter || "{ }"}
                {h.sort ? ` · ${h.sort}` : ""}
              </button>
              <button class="btn" data-variant="ghost" data-size="xs" type="button" data-dx-history-keep={String(i)} aria-pressed={String(h.kept)}>
                {t(h.kept ? "unstar" : "star")}
              </button>
              <small>{new Date(h.at).toLocaleString(lang())}</small>
            </li>
          ))
        ) : (
          <li class="dx-hint" style="padding:0.5rem">
            {t("history-empty")}
          </li>
        ),
      );
    }
    ctx.remember = (v) => {
      const entry = { filter: v.filter.trim(), sort: v.sort.trim(), project: v.project.trim() };
      if (!entry.filter && !entry.sort && !entry.project) return;
      const list = remembered(key).filter((x) => x.filter !== entry.filter || x.sort !== entry.sort || x.project !== entry.project || x.kept);
      history.set({ ...history.value, [key]: [{ ...entry, at: Date.now(), kept: false }, ...list].slice(0, 30) });
      renderHistory();
    };
    q("[data-dx-history]").addEventListener(
      "click",
      async (e) => {
        const target = e.target as HTMLElement;
        const runIt = target.closest<HTMLElement>("[data-dx-history-run]");
        const keep = target.closest<HTMLElement>("[data-dx-history-keep]");
        if (runIt) {
          const h = shown[Number(runIt.dataset.dxHistoryRun)]!;
          ctx.docs.setQuery(h);
          ctx.selectTab("docs");
          await ctx.docs.run();
        } else if (keep) {
          const h = shown[Number(keep.dataset.dxHistoryKeep)]!;
          history.set({ ...history.value, [key]: remembered(key).map((x) => (x.at === h.at ? { ...x, kept: !x.kept } : x)) });
          renderHistory();
        }
      },
      { signal },
    );
    renderHistory();

    // -- the collection's options: badges, Restore, and the one-way switches that turn them on
    function renderOptions() {
      const o = ctx.options;
      q("[data-dx-opt='history']").hidden = !o.history;
      q("[data-dx-opt='timestamps']").hidden = !o.timestamps;
      q("[data-dx-action='restore']").hidden = !o.history;
      // a feature that is on cannot be turned off: its item stays, disabled; with both on the menu has nothing left
      const items = { history: q<HTMLButtonElement>("[data-dx-action='enable-history']"), timestamps: q<HTMLButtonElement>("[data-dx-action='enable-timestamps']") };
      for (const k of ["history", "timestamps"] as const) {
        items[k].disabled = o[k];
        items[k].setAttribute("aria-disabled", String(o[k]));
      }
      q<HTMLButtonElement>("[data-dx-features]").disabled = o.history && o.timestamps;
    }
    async function loadOptions() {
      colls = await call("collections", dbScope(route));
      const mine = colls.find((c) => c.name === route.bucket);
      ctx.options = { history: !!mine?.history, timestamps: !!mine?.timestamps };
      renderOptions();
    }
    const badge = q("[data-dx-revision]");
    ctx.refreshCounts = async () => {
      try {
        await Promise.all([loadOptions(), revisionBadge(badge, route), refreshBuckets()]);
      } catch (error) {
        sayError(error);
      }
    };

    // -- the tabs: the Tabs component switches panels; the page loads a tab's data when it shows
    mountDocs(ctx);
    const agg = mountAgg(ctx);
    const schema = mountSchema(ctx);
    const indexes = mountIndexes(ctx);
    for (const trigger of root.querySelectorAll<HTMLElement>("[data-dx-tab]"))
      trigger.addEventListener(
        "click",
        () => {
          const name = trigger.dataset.dxTab;
          if (name === "schema") void schema.render();
          if (name === "idx") void indexes.render();
        },
        { signal },
      );

    // -- the toolbar
    const openImport = (file?: File) =>
      importDialog(
        {
          scope: dbScope(route),
          bucket: route.bucket,
          archived: async () => (await refreshBuckets(), go(dbRoute(route))),
          imported: async (bucket) => {
            await ctx.refreshCounts();
            if (bucket === route.bucket) await ctx.docs.run();
            else go(dbRoute(route, bucket));
          },
        },
        file,
      );
    dropImport(root, signal, openImport);
    root.addEventListener(
      "click",
      async (e) => {
        const act = (e.target as HTMLElement).closest<HTMLElement>("[data-dx-action]")?.dataset.dxAction;
        if (!act) return;
        try {
          if (act === "insert")
            insertDialog(scope, async () => {
              await ctx.docs.run();
              await ctx.refreshCounts();
            });
          else if (act === "new-coll") newCollection(route);
          else if (act === "import") openImport();
          else if (act === "export") exportDialog({ scope: dbScope(route), collections: colls.map((c) => c.name), bucket: route.bucket, query: () => ctx.docs.query() });
          else if (act === "refresh") {
            await ctx.refreshCounts();
            await ctx.docs.run();
          } else if (act === "restore")
            restoreDialog(scope, async () => {
              await ctx.docs.run();
              await ctx.refreshCounts();
            });
          else if (act === "enable-history" || act === "enable-timestamps") {
            const option = act === "enable-history" ? "history" : "timestamps";
            const title = t(option === "history" ? "enable-history-title" : "enable-timestamps-title", { coll: route.bucket });
            const text = t(option === "history" ? "enable-history-text" : "enable-timestamps-text");
            if (!(await departureOk(route)) || !(await confirmDialog(title, text, t("turn-on")))) return;
            ctx.options = await call("enableOption", scope, option);
            say(t(option === "history" ? "history-on" : "timestamps-on", { coll: route.bucket }));
            renderOptions();
            await ctx.refreshCounts();
            await ctx.docs.run();
          } else if (act === "drop-coll") {
            if (!(await departureOk(route))) return;
            // In default, the drop reaches every tenant that inherited the collection, so the question says how many.
            const reach = route.tenant === DEFAULT_TENANT && (await mirrors(route.app)) ? await mirrorCount(route.app) : 0;
            const text = t("drop-coll-text") + (reach ? " " + structureText("mirror-drop", { count: reach }) : "");
            if (!(await confirmDialog(t("drop-coll-title", { coll: route.bucket }), text))) return;
            await call("dropCollection", scope);
            say(t("coll-dropped", { coll: route.bucket }));
            await refreshBuckets();
            go(dbRoute(route));
          }
        } catch (error) {
          sayError(error);
        }
      },
      { signal },
    );

    // the fields for the suggestions and the aggregation builder, then the first page
    void call("schema", scope, 200).then(
      (s) => (ctx.fields = asFields(s)),
      () => {},
    );
    agg.reset();
    void revisionBadge(badge, route).catch(() => {});
    await loadOptions();
    await ctx.docs.run();
    root.removeAttribute("aria-busy");
    const insertNow = () => {
      const wanted = insertPending === route.bucket;
      insertPending = "";
      if (wanted) q("[data-dx-action='insert']").click();
    };
    root.addEventListener("dx-insert", insertNow, { signal });
    insertNow();
  },
};

export const dbViews: Record<string, View> = { "tenant:db": collections, "tenant:db:bucket": collection };
