/** VERIFIED: a throwaway Playwright probe against a fresh daemon (2026-11-30) opened and submitted every dialog here (a
 * dropped file too) without a console error. The Database Explorer's dialogs, as defuss-shadcn's explorer page wrote
 * them (ids and `data-dx-*` hooks kept): confirm, new collection, insert (JSON or a Property Tree), restore, a
 * document's versions, export, import and a MongoDB pipeline. They live in one host appended to the body, so the
 * sidebar's "+" opens New collection on any page. Why rendered once per language and not per opening: the insert
 * dialog's Property Tree and Tabs build their rows inside the markup, which a later morph of the same markup would
 * remove; a language change builds the host anew. Each opening sets the module's handlers, which the static markup
 * calls. */
import { morph } from "defuss-morph";
import { departs, structureText } from "../core/structure.tsx";
import type { Route } from "../core/store.ts";
import { parseDocument, stringify } from "defuss-db/mongo";
import { Icon } from "../core/icons.tsx";
import { locale } from "../core/text.ts";
import { detect, DATABASE_EXTENSION, extension, type Compression, type TransferFormat } from "../../src/db/formats.ts";
import { call, type CollScope, type DbScope, type Doc, frame, S, save, say, sayError, transfer } from "./explorer.tsx";
import { highlight, idText } from "./format.tsx";
import { fmt, sizeText, t, when } from "./text.ts";

const closeDialog = (e: Event) => (e.currentTarget as HTMLElement).closest("dialog")?.close();
const Cancel = () => (
  <button class="btn" data-variant="outline" type="button" data-dialog-close="" onClick={closeDialog}>
    <span>{t("cancel")}</span>
  </button>
);
const Alert = ({ hook }: { hook: string }) => (
  <div class="alert" data-variant="destructive" role="alert" {...{ [`data-dx-${hook}`]: "" }} hidden>
    <div class="alert-content">
      <p class="alert-description" {...{ [`data-dx-${hook}-text`]: "" }}></p>
    </div>
  </div>
);
const Radio = ({ name, id, value, label, checked }: { name: string; id: string; value: string; label: string; checked?: boolean }) => (
  <div class="radio-item">
    <input class="radio" type="radio" name={name} id={id} value={value} checked={checked} />
    <label for={id}>{label}</label>
  </div>
);
const NAME = "[A-Za-z][A-Za-z0-9_\\-]{0,63}";

/** Every dialog's markup, in the page's language. */
const Dialogs = () => (
  <>
    {/* new collection in the tenant's database */}
    <dialog class="dialog" id="dx-coll-dialog" role="dialog" aria-modal="true" aria-labelledby="dx-coll-dialog-title">
      <form class="dialog-content dx-form" method="dialog" data-dx-coll-form="" onSubmit={(e: Event) => submit(e, handlers.coll)}>
        <div class="dialog-header">
          <h2 class="dialog-title" id="dx-coll-dialog-title">
            {t("new-collection")}
          </h2>
          <p class="dialog-description" data-dx-coll-target=""></p>
        </div>
        <div class="field">
          <label class="label" for="dx-coll-name">
            {t("l-coll-name")}
          </label>
          <input class="input dx-mono" id="dx-coll-name" name="coll" required pattern={NAME} placeholder="reviews" autocomplete="off" spellcheck="false" />
          <p class="dx-hint">{t("coll-name-hint")}</p>
        </div>
        <div class="dx-opt-field">
          <input class="switch" type="checkbox" role="switch" id="dx-coll-history" name="history" />
          <label class="label" for="dx-coll-history">
            {t("l-history")}
          </label>
          <span class="dx-hint">{t("l-history-hint")}</span>
        </div>
        <div class="dx-opt-field">
          <input class="switch" type="checkbox" role="switch" id="dx-coll-timestamps" name="timestamps" />
          <label class="label" for="dx-coll-timestamps">
            {t("l-timestamps")}
          </label>
          <span class="dx-hint">{t("l-timestamps-hint")}</span>
        </div>
        <div class="dialog-footer">
          <Cancel />
          <button class="btn" type="submit" value="ok">
            <span>{t("create")}</span>
          </button>
        </div>
      </form>
    </dialog>

    {/* restore a deleted document (a collection that tracks history) */}
    <dialog class="dialog" id="dx-restore-dialog" role="dialog" aria-modal="true" aria-labelledby="dx-restore-title">
      <form class="dialog-content dx-form" method="dialog" data-dx-restore-form="" onSubmit={(e: Event) => submit(e, handlers.restore)}>
        <div class="dialog-header">
          <h2 class="dialog-title" id="dx-restore-title">
            {t("restore-title")}
          </h2>
          <p class="dialog-description">{t("restore-hint")}</p>
        </div>
        <div class="field">
          <label class="label" for="dx-restore-id">
            {t("l-doc-id")}
          </label>
          <input class="input dx-mono" id="dx-restore-id" name="id" required spellcheck="false" autocomplete="off" />
        </div>
        <div class="dialog-footer">
          <Cancel />
          <button class="btn" type="submit" value="ok">
            <span>{t("restore")}</span>
          </button>
        </div>
      </form>
    </dialog>

    {/* a document's versions (a collection that tracks history), newest first */}
    <dialog class="dialog dx-history-dialog" id="dx-history-dialog" role="dialog" aria-modal="true" aria-labelledby="dx-versions-title">
      <div class="dialog-content">
        <div class="dialog-header">
          <h2 class="dialog-title" id="dx-versions-title" data-dx-versions-title=""></h2>
          <p class="dialog-description" data-dx-versions-count=""></p>
        </div>
        <div class="dx-versions">
          <ol class="dx-version-list" data-dx-versions=""></ol>
          <pre class="dx-json dx-version-json" data-dx-version-json=""></pre>
        </div>
        <div class="dialog-footer">
          <button class="btn" data-variant="outline" type="button" data-dialog-close="" onClick={closeDialog}>
            <span>{t("close")}</span>
          </button>
          <button class="btn" type="button" data-dx-put-back="" onClick={() => void handlers.putBack()}>
            <span>{t("put-back")}</span>
          </button>
        </div>
      </div>
    </dialog>

    {/* insert a document: the shell's relaxed JSON (ISODate, NumberLong) or a Property Tree */}
    <dialog class="dialog" id="dx-insert-dialog" role="dialog" aria-modal="true" aria-labelledby="dx-insert-title" style="max-inline-size: 40rem">
      <form class="dialog-content dx-form" method="dialog" data-dx-insert-form="" onSubmit={(e: Event) => submit(e, handlers.insert)}>
        <div class="dialog-header">
          <h2 class="dialog-title" id="dx-insert-title">
            {t("insert")}
          </h2>
          <p class="dialog-description" data-dx-insert-target=""></p>
        </div>
        <div class="tabs dx-ins-tabs">
          <div class="tab-list" role="tablist" aria-label={t("editor")}>
            <button class="tab-trigger" type="button" role="tab" aria-selected="true" aria-controls="dx-ins-p-json" id="dx-ins-t-json" data-dx-ins-mode="json">
              <Icon name="braces" />
              <span>JSON</span>
            </button>
            <button class="tab-trigger" type="button" role="tab" aria-selected="false" aria-controls="dx-ins-p-tree" id="dx-ins-t-tree" data-dx-ins-mode="tree" tabindex="-1">
              <Icon name="list-tree" />
              <span>{t("ins-tree")}</span>
            </button>
          </div>
          <div class="tab-panel" role="tabpanel" id="dx-ins-p-json" aria-labelledby="dx-ins-t-json">
            <div class="dx-code">
              <pre class="dx-code-paint dx-mono" aria-hidden="true" data-dx-ins-paint=""></pre>
              <textarea class="textarea dx-mono" name="doc" rows="12" spellcheck="false" autocomplete="off" aria-label={t("document")}></textarea>
            </div>
          </div>
          <div class="tab-panel" role="tabpanel" id="dx-ins-p-tree" aria-labelledby="dx-ins-t-tree" hidden>
            <div class="property-tree dx-ins-tree" data-root-label="document" aria-label={t("document")} data-dx-ins-tree=""></div>
          </div>
        </div>
        <p class="dx-hint">{t("insert-hint")}</p>
        <Alert hook="insert-error" />
        <div class="dialog-footer">
          <Cancel />
          <button class="btn" type="submit" value="ok">
            <span>{t("insert-ok")}</span>
          </button>
        </div>
      </form>
    </dialog>

    {/* export: the database archive, or a collection's documents as JSON / NDJSON / CSV, compressed */}
    <dialog class="dialog" id="dx-export-dialog" role="dialog" aria-modal="true" aria-labelledby="dx-export-title">
      <form class="dialog-content dx-form" method="dialog" data-dx-export-form="" onSubmit={(e: Event) => submit(e, handlers.export)}>
        <div class="dialog-header">
          <h2 class="dialog-title" id="dx-export-title">
            {t("export")}
          </h2>
          <p class="dialog-description">{t("export-desc")}</p>
        </div>
        <fieldset class="radio-group" data-orientation="horizontal">
          <legend class="label">{t("l-what")}</legend>
          <Radio name="what" id="dx-ex-coll" value="coll" label={t("ex-coll")} checked />
          <Radio name="what" id="dx-ex-db" value="db" label={t("ex-db")} />
        </fieldset>
        <div class="field">
          <label class="label" for="dx-ex-source">
            {t("l-source")}
          </label>
          <select class="select dx-mono" id="dx-ex-source" name="source"></select>
        </div>
        <div class="dx-form" data-dx-ex-docs="">
          <fieldset class="radio-group" data-orientation="horizontal">
            <legend class="label">{t("l-format")}</legend>
            <Radio name="format" id="dx-ex-json" value="json" label="JSON" />
            <Radio name="format" id="dx-ex-ndjson" value="ndjson" label="NDJSON" checked />
            <Radio name="format" id="dx-ex-csv" value="csv" label="CSV" />
          </fieldset>
          <div class="field">
            <label class="label" for="dx-ex-compression">
              {t("l-compression")}
            </label>
            <select class="select" id="dx-ex-compression" name="compression">
              <option value="brotli" selected>
                Brotli (.br)
              </option>
              <option value="gzip">gzip (.gz)</option>
              <option value="none">{t("o-none")}</option>
            </select>
          </div>
          <div class="flex items-center gap-2" data-dx-ex-filter-row="">
            <input class="checkbox" type="checkbox" id="dx-ex-filtered" name="filtered" />
            <label class="label" for="dx-ex-filtered" style="margin: 0">
              {t("ex-filtered")}
            </label>
          </div>
        </div>
        <p class="dx-hint dx-mono" data-dx-ex-name=""></p>
        <div class="dialog-footer">
          <Cancel />
          <button class="btn" type="submit" value="ok">
            <span>{t("export")}</span>
          </button>
        </div>
      </form>
    </dialog>

    {/* import: a database archive, or documents (JSON / NDJSON / CSV, plain, gzip or Brotli) into a collection */}
    <dialog class="dialog" id="dx-import-dialog" role="dialog" aria-modal="true" aria-labelledby="dx-import-title">
      <form class="dialog-content dx-form" method="dialog" data-dx-import-form="" onSubmit={(e: Event) => submit(e, handlers.import)}>
        <div class="dialog-header">
          <h2 class="dialog-title" id="dx-import-title">
            {t("import")}
          </h2>
          <p class="dialog-description">{t("import-desc")}</p>
        </div>
        <div class="field">
          <label class="label" for="dx-import-file">
            {t("l-file")}
          </label>
          <input class="file-input" id="dx-import-file" name="file" type="file" required accept={".br,.gz,.json,.ndjson,.jsonl,.csv," + DATABASE_EXTENSION} />
        </div>
        <div class="alert" data-dx-import-info="" hidden>
          <div class="alert-content">
            <p class="alert-title" data-dx-import-kind=""></p>
            <pre class="dx-import-sample dx-mono" data-dx-import-sample=""></pre>
          </div>
        </div>
        <div class="field" data-dx-import-docs="" hidden>
          <label class="label" for="dx-import-coll">
            {t("l-into-coll")}
          </label>
          <input class="input dx-mono" id="dx-import-coll" name="coll" pattern={NAME} autocomplete="off" spellcheck="false" />
        </div>
        <fieldset class="radio-group" data-dx-import-docs="" hidden>
          <legend class="label">{t("l-known")}</legend>
          <Radio name="mode" id="dx-im-insert" value="insert" label={t("im-insert")} checked />
          <Radio name="mode" id="dx-im-upsert" value="upsert" label={t("im-upsert")} />
        </fieldset>
        <fieldset class="radio-group" data-dx-import-db="" hidden>
          <legend class="label">{t("l-db-mode")}</legend>
          <Radio name="dbmode" id="dx-im-empty" value="empty" label={t("im-empty")} checked />
          <Radio name="dbmode" id="dx-im-merge" value="merge" label={t("im-merge")} />
        </fieldset>
        <fieldset class="radio-group" data-dx-import-conflicts="" hidden>
          <legend class="label">{t("l-conflicts")}</legend>
          <Radio name="conflicts" id="dx-im-error" value="error" label={t("c-error")} checked />
          <Radio name="conflicts" id="dx-im-replace" value="replace" label={t("c-replace")} />
          <Radio name="conflicts" id="dx-im-skip" value="skip" label={t("c-skip")} />
        </fieldset>
        <div class="dialog-footer">
          <Cancel />
          <button class="btn" type="submit" value="ok">
            <span>{t("import")}</span>
          </button>
        </div>
      </form>
    </dialog>

    {/* a MongoDB pipeline becomes the aggregation builder's rows (pipeline.ts) */}
    <dialog class="dialog" id="dx-pipeline-dialog" role="dialog" aria-modal="true" aria-labelledby="dx-pipeline-title">
      <form class="dialog-content dx-form" method="dialog" data-dx-pipeline-form="" onSubmit={(e: Event) => submit(e, handlers.pipeline)}>
        <div class="dialog-header">
          <h2 class="dialog-title" id="dx-pipeline-title">
            {t("pipeline-title")}
          </h2>
          <p class="dialog-description">{t("pipeline-desc")}</p>
        </div>
        <div class="field">
          <label class="label" for="dx-pipeline-text">
            {t("l-pipeline")}
          </label>
          <textarea
            class="textarea dx-mono"
            id="dx-pipeline-text"
            name="pipeline"
            rows="9"
            spellcheck="false"
            required
            placeholder={"[\n  { $match: { status: 'shipped' } },\n  { $group: { _id: '$country', orders: { $sum: 1 }, revenue: { $sum: '$amount' } } },\n  { $sort: { revenue: -1 } }\n]"}
          ></textarea>
        </div>
        <Alert hook="pipeline-error" />
        <div class="dialog-footer">
          <Cancel />
          <button class="btn" type="submit" value="ok">
            <Icon name="play" />
            <span>{t("pipeline-ok")}</span>
          </button>
        </div>
      </form>
    </dialog>

    {/* confirm what cannot be undone */}
    <dialog class="alert-dialog" id="dx-confirm" role="alertdialog" aria-modal="true" aria-labelledby="dx-confirm-title" aria-describedby="dx-confirm-text">
      <div class="alert-dialog-content">
        <div class="alert-dialog-header">
          <h2 class="alert-dialog-title" id="dx-confirm-title" data-dx-confirm-title=""></h2>
          <p class="alert-dialog-description" id="dx-confirm-text" data-dx-confirm-text=""></p>
        </div>
        <div class="alert-dialog-footer">
          <button class="btn" data-variant="outline" type="button" data-alert-dialog-close="" onClick={closeDialog}>
            <span>{t("cancel")}</span>
          </button>
          <button class="btn" data-variant="destructive" type="button" data-alert-dialog-close="" data-dx-confirm-ok="" onClick={(e: Event) => ((confirmed = true), closeDialog(e))}>
            <span data-dx-confirm-label="">{t("confirm-ok")}</span>
          </button>
        </div>
      </div>
    </dialog>
  </>
);

// -- the host and the handlers its markup calls
type Submit = (form: HTMLFormElement) => Promise<unknown>;
const none: Submit = async () => false;
const handlers = { coll: none, restore: none, insert: none, export: none, import: none, pipeline: none, putBack: async () => {} };
let confirmed = false;
let host: HTMLElement | null = null;
let builtFor = "";

/** A form's submit: the handler's false keeps the dialog open; a failure is said and keeps it open too. */
async function submit(e: Event, run: Submit) {
  e.preventDefault();
  const form = e.currentTarget as HTMLFormElement;
  const button = form.querySelector<HTMLButtonElement>('button[type="submit"]');
  if (button) button.disabled = true;
  try {
    if ((await run(form)) !== false) form.closest("dialog")?.close();
  } catch (error) {
    sayError(error);
  } finally {
    if (button) button.disabled = false;
  }
}

const $ = <T extends Element = HTMLElement>(selector: string) => host!.querySelector<T>(selector)!;
const $$ = <T extends Element = HTMLElement>(selector: string) => [...host!.querySelectorAll<T>(selector)];

/** The host, built in the current language (again after a language change). */
function dialogs() {
  if (host?.isConnected && builtFor === locale.locale) return host;
  host?.remove();
  host = document.createElement("div");
  host.className = "dx dx-dialogs";
  host.setAttribute("data-dx-dialogs", "");
  document.body.append(host);
  morph(host, <Dialogs />);
  builtFor = locale.locale;
  bindInsert();
  bindVersions();
  bindExport();
  bindImport();
  return host;
}
const show = (id: string) => (dialogs(), $<HTMLDialogElement>("#" + id).showModal());
const alertText = (hook: string, message: string | null) => {
  $("[data-dx-" + hook + "]").hidden = !message;
  $("[data-dx-" + hook + "-text]").textContent = message ?? "";
};

/** Asks before what cannot be undone; `okLabel` turns something on instead of deleting (the button says so and is not
 * red). Resolves whether the person confirmed. */
export function confirmDialog(title: string, text: string, okLabel?: string) {
  dialogs();
  const d = $<HTMLDialogElement>("#dx-confirm");
  $("[data-dx-confirm-title]").textContent = title;
  $("[data-dx-confirm-text]").textContent = text;
  const ok = $("[data-dx-confirm-ok]");
  if (okLabel) ok.removeAttribute("data-variant");
  else ok.setAttribute("data-variant", "destructive");
  $("[data-dx-confirm-label]").textContent = okLabel ?? t("confirm-ok");
  confirmed = false;
  return new Promise<boolean>((resolve) => {
    d.addEventListener("close", () => resolve(confirmed), { once: true });
    d.showModal();
  });
}

/** Asks before a structural change outside tenant default of an app that mirrors it (core/structure.tsx); true when
 * the change may go ahead. */
export async function departureOk(route: Pick<Route, "app" | "tenant">) {
  if (!(await departs(route))) return true;
  return confirmDialog(structureText("departure-title"), structureText("departure-text", { app: route.app, tenant: route.tenant }), structureText("departure-ok"));
}

/** New collection in the tenant's database, with history and timestamps when asked for; `done` gets its name. */
export function collectionDialog(scope: DbScope, done: (name: string) => unknown) {
  dialogs();
  const form = $<HTMLFormElement>("[data-dx-coll-form]");
  form.reset();
  $("[data-dx-coll-target]").textContent = scope.tenant;
  handlers.coll = async (f) => {
    const name = (f.elements.namedItem("coll") as HTMLInputElement).value.trim();
    const history = (f.elements.namedItem("history") as HTMLInputElement).checked;
    const timestamps = (f.elements.namedItem("timestamps") as HTMLInputElement).checked;
    await call("createCollection", { ...scope, bucket: name }, { history, timestamps });
    f.reset();
    f.closest("dialog")?.close();
    await done(name);
  };
  show("dx-coll-dialog");
}

/** An id as typed: a number, a quoted string or NumberLong as the shell writes them, anything else as text. */
function parseId(text: string): unknown {
  try {
    return (parseDocument(`{ v: ${text} }`, "id") as { v: unknown }).v;
  } catch {
    return text;
  }
}
/** Restores a deleted document of a collection that tracks history. */
export function restoreDialog(scope: CollScope, done: () => unknown) {
  dialogs();
  $<HTMLFormElement>("[data-dx-restore-form]").reset();
  handlers.restore = async (f) => {
    const id = parseId((f.elements.namedItem("id") as HTMLInputElement).value.trim());
    if (!(await call("restore", scope, id as string))) {
      say(t("not-deleted", { id: idText(id) }), true);
      return false;
    }
    say(t("restored", { id: idText(id) }));
    // the dialog closes at once; the list and the counts follow behind it
    f.closest("dialog")?.close();
    void done();
  };
  show("dx-restore-dialog");
}

// -- a document's versions: a list (newest first), the chosen one as Extended JSON, Put back writes it as the next
type Version = Awaited<ReturnType<typeof call<"history">>>[number];
let versionsOf: { versions: Version[]; shown: number } | null = null;
function showVersion(i: number) {
  if (!versionsOf) return;
  const v = versionsOf.versions[i]!;
  for (const b of $$("[data-dx-versions] [data-dx-version]")) b.setAttribute("aria-pressed", String(Number(b.dataset.dxVersion) === i));
  morph($("[data-dx-version-json]"), v.document ? highlight(stringify(v.document)) : "");
  // the newest version is the document as it is; a delete has nothing to put back
  $<HTMLButtonElement>("[data-dx-put-back]").disabled = !v.document || i === 0;
  versionsOf.shown = i;
}
function bindVersions() {
  $("[data-dx-versions]").addEventListener("click", (e) => {
    const b = (e.target as HTMLElement).closest<HTMLElement>("[data-dx-version]");
    if (b) showVersion(Number(b.dataset.dxVersion));
  });
}
/** A document's versions; Put back writes the chosen one as the newest (without the stamps a stamped collection
 * sets itself). */
export async function historyDialog(scope: CollScope, id: unknown, stamped: boolean, done: () => unknown) {
  const versions = await call("history", scope, id as string);
  dialogs();
  versionsOf = { versions, shown: 0 };
  $("[data-dx-versions-title]").textContent = t("history-of", { id: idText(id) });
  $("[data-dx-versions-count]").textContent = versions.length === 1 ? t("versions-one") : t("versions", { n: fmt(versions.length) });
  morph(
    $("[data-dx-versions]"),
    versions.map((v, i) => (
      <li>
        <button class="btn dx-version" data-variant="ghost" data-size="sm" type="button" data-dx-version={String(i)} aria-pressed="false">
          <span class="badge" data-variant={v.kind === "delete" ? "destructive" : v.kind === "seed" ? "outline" : "secondary"}>
            {t(("vk-" + v.kind) as "vk-put")}
          </span>
          <span class="dx-version-when">{when(v.from)}</span>
          <small>{t("revision", { r: v.revision })}</small>
        </button>
      </li>
    )),
  );
  showVersion(0);
  handlers.putBack = async () => {
    if (!versionsOf) return;
    try {
      // a stamped collection sets the stamps itself and refuses an old _updatedAt: the version goes back without them
      const doc = { ...versionsOf.versions[versionsOf.shown]!.document } as Doc;
      if (stamped) {
        delete doc._createdAt;
        delete doc._updatedAt;
      }
      await call("put", scope, doc);
      $<HTMLDialogElement>("#dx-history-dialog").close();
      say(t("put-back-done", { id: idText(id) }));
      await done();
    } catch (error) {
      sayError(error);
    }
  };
  show("dx-history-dialog");
}

// -- insert: JSON (the shell's relaxed syntax, painted like the JSON view) or a Property Tree built from scratch; a
// switch carries the value over
let insMode: "json" | "tree" = "json";
let insertDone: (count: number) => unknown = () => {};
let insertScope: CollScope | null = null;
const insText = () => $<HTMLTextAreaElement>('[data-dx-insert-form] textarea[name="doc"]');
const insTree = () => $("[data-dx-ins-tree]");
function paintInsert() {
  const paint = $("[data-dx-ins-paint]");
  // the trailing newline keeps the painted box as tall as a text that ends in one
  morph(paint, [...highlight(insText().value), "\n"]);
  paint.scrollTop = insText().scrollTop;
}
async function showInsertTree(value: unknown) {
  const tree = insTree();
  S.propertyTree.setValue(tree, value);
  for (let k = 0; !(tree as { store?: unknown }).store && k < 120; k++) await frame();
  S.propertyTree.expandAll(tree, 2);
}
function readInsert(): unknown {
  const text = insText().value.trim();
  if (!text) return {};
  return text.startsWith("[") ? (parseDocument(`{ "list": ${text} }`, "document") as { list: unknown }).list : parseDocument(text, "document");
}
function bindInsert() {
  insMode = "json";
  insText().addEventListener("input", paintInsert);
  insText().addEventListener("scroll", () => ($("[data-dx-ins-paint]").scrollTop = insText().scrollTop));
  // the Tree mode takes only a text that reads: caught before the Tabs' own click on the trigger (capture), the text
  // stays with the reason under it
  $(".dx-ins-tabs > .tab-list").addEventListener(
    "click",
    (e) => {
      if (!(e.target as HTMLElement).closest?.('[data-dx-ins-mode="tree"]') || insMode === "tree") return;
      try {
        readInsert();
      } catch (error) {
        e.stopPropagation();
        e.preventDefault();
        alertText("insert-error", (error as Error).message);
      }
    },
    { capture: true },
  );
  for (const trigger of $$("[data-dx-ins-mode]"))
    trigger.addEventListener("click", async () => {
      const next = trigger.dataset.dxInsMode as "json" | "tree";
      if (next === insMode) return;
      insMode = next;
      if (next === "tree") {
        alertText("insert-error", null);
        await showInsertTree(readInsert());
      } else {
        const value = S.propertyTree.value(insTree());
        const empty = !!value && typeof value === "object" && !Array.isArray(value) && !Object.keys(value).length;
        insText().value = empty ? "" : stringify(value);
        paintInsert();
      }
    });
  S.propertyTree.configure(insTree(), { value: {} });
}
/** Inserts a document (or an array of them) into a collection; `done` gets how many. */
export function insertDialog(scope: CollScope, done: (count: number) => unknown) {
  dialogs();
  insertScope = scope;
  insertDone = done;
  $("[data-dx-insert-target]").textContent = t("insert-into", { coll: scope.bucket });
  alertText("insert-error", null);
  paintInsert();
  if (insMode === "tree") {
    const v = S.propertyTree.value(insTree());
    if (v == null || typeof v !== "object") void showInsertTree({});
  }
  handlers.insert = async (f) => {
    alertText("insert-error", null);
    let value: unknown;
    try {
      value = insMode === "tree" ? structuredClone(S.propertyTree.value(insTree())) : readInsert();
    } catch (error) {
      alertText("insert-error", (error as Error).message);
      return false;
    }
    const docs = (Array.isArray(value) ? value : [value]) as Doc[];
    try {
      for (const d of docs) await call("insert", insertScope!, d);
    } catch (error) {
      alertText("insert-error", (error as Error).message);
      return false;
    }
    say(docs.length === 1 ? t("inserted-one") : t("inserted", { n: fmt(docs.length) }));
    (f.elements.namedItem("doc") as HTMLTextAreaElement).value = "";
    paintInsert();
    if (insMode === "tree") await showInsertTree({});
    f.closest("dialog")?.close();
    await insertDone(docs.length);
  };
  show("dx-insert-dialog");
  insText().focus();
}

// -- export: the database archive, or a collection's documents (JSON / NDJSON / CSV, gzip / Brotli / plain)
export type ExportFrom = { scope: DbScope; collections: string[]; bucket: string | null; query: () => { filter: string; sort: string } };
let exporting: ExportFrom | null = null;
const exportForm = () => $<HTMLFormElement>("[data-dx-export-form]");
const field = <T,>(form: HTMLFormElement, name: string) => form.elements.namedItem(name) as unknown as T;
const radio = (form: HTMLFormElement, name: string) => field<RadioNodeList>(form, name).value;
function exportFile() {
  const f = exportForm();
  if (radio(f, "what") === "db") return exporting!.scope.tenant + DATABASE_EXTENSION;
  return field<HTMLSelectElement>(f, "source").value + extension(radio(f, "format") as TransferFormat, field<HTMLSelectElement>(f, "compression").value as Compression);
}
function refreshExport(fill = false) {
  const f = exportForm();
  const from = exporting!;
  const what = radio(f, "what");
  if (fill) {
    const options = what === "db" ? [from.scope.tenant] : from.collections;
    const chosen = what === "db" ? from.scope.tenant : from.bucket;
    morph(
      field<HTMLSelectElement>(f, "source"),
      options.map((o) => (
        <option value={o} selected={o === chosen}>
          {o}
        </option>
      )),
    );
  }
  $("[data-dx-ex-docs]").hidden = what === "db";
  // the query bar's documents only for the collection it queries, and only when it filters
  const filtered = what === "coll" && !!from.bucket && field<HTMLSelectElement>(f, "source").value === from.bucket && !!from.query().filter.trim();
  $("[data-dx-ex-filter-row]").hidden = !filtered;
  if (!filtered) field<HTMLInputElement>(f, "filtered").checked = false;
  $("[data-dx-ex-name]").textContent = exportFile();
}
function bindExport() {
  exportForm().addEventListener("change", (e) => exporting && refreshExport((e.target as HTMLInputElement).name === "what"));
}
export function exportDialog(from: ExportFrom) {
  dialogs();
  exporting = from;
  const f = exportForm();
  field<RadioNodeList>(f, "what").value = from.bucket ? "coll" : "db";
  refreshExport(true);
  handlers.export = async (form) => {
    const name = exportFile();
    if (radio(form, "what") === "db") {
      const response = await transfer("export", from.scope, { database: "1" });
      const blob = await response.blob();
      save(blob, name);
      say(t("exported", { name, size: sizeText(blob.size) }));
      return;
    }
    const bucket = field<HTMLSelectElement>(form, "source").value;
    const q = field<HTMLInputElement>(form, "filtered").checked ? from.query() : null;
    const response = await transfer("exportCollection", { ...from.scope, bucket }, {
      format: radio(form, "format"),
      compression: field<HTMLSelectElement>(form, "compression").value,
      ...(q ? { filter: q.filter, sort: q.sort } : {}),
    });
    const blob = await response.blob();
    save(blob, name);
    say(t("exported-docs", { n: fmt(Number(response.headers.get("x-count") ?? 0)), name, size: sizeText(blob.size) }));
  };
  show("dx-export-dialog");
}

// -- import: what the file is decides the rest (an archive goes into the database, documents into a collection)
export type ImportInto = { scope: DbScope; bucket: string | null; archived: () => unknown; imported: (bucket: string) => unknown };
let importInto: ImportInto | null = null;
let importing: { file: File; kind: "archive" | "docs"; format: TransferFormat | null; compression: Compression | null } | null = null;
const importForm = () => $<HTMLFormElement>("[data-dx-import-form]");
const slug = (s: string) => s.replace(/[^A-Za-z0-9_-]+/g, "-").replace(/^[^A-Za-z]+/, "").slice(0, 64);
function showImport(kind: "archive" | "docs" | "error" | null, text = "", sample = "") {
  const info = $("[data-dx-import-info]");
  info.hidden = !kind;
  if (kind === "error") info.setAttribute("data-variant", "destructive");
  else info.removeAttribute("data-variant");
  $("[data-dx-import-kind]").textContent = text;
  const pre = $("[data-dx-import-sample]");
  pre.hidden = !sample;
  pre.textContent = sample;
  for (const el of $$("[data-dx-import-docs]")) el.hidden = kind !== "docs";
  $("[data-dx-import-db]").hidden = kind !== "archive";
  showConflicts();
  field<HTMLInputElement>(importForm(), "coll").required = kind === "docs";
}
const showConflicts = () => ($("[data-dx-import-conflicts]").hidden = $("[data-dx-import-db]").hidden || radio(importForm(), "dbmode") !== "merge");
async function readImport() {
  importing = null;
  showImport(null);
  const f = importForm();
  const file = field<HTMLInputElement>(f, "file").files?.[0];
  if (!file || !importInto) return;
  const d = detect(file.name);
  const base = file.name.replace(/\.(gz|br)$/i, "").replace(/\.(defussdb|ndjson|jsonl|json|csv)$/i, "");
  if (d.archive) {
    importing = { file, kind: "archive", format: null, compression: null };
    showImport("archive", t("kind-archive"));
    return;
  }
  try {
    const query: Record<string, string> = { preview: "1", ...(d.format ? { format: d.format } : {}), ...(d.compression ? { compression: d.compression } : {}) };
    const response = await transfer("previewImport", { ...importInto.scope, bucket: importInto.bucket ?? (slug(base) || "documents") }, query, { method: "POST", body: file });
    const p = (await response.json()) as { count: number; format: string; sample: unknown[] };
    importing = { file, kind: "docs", format: d.format, compression: d.compression };
    const how = [d.format ? d.format.toUpperCase() : t("auto"), d.compression].filter(Boolean).join(" · ");
    showImport("docs", t("kind-docs", { n: fmt(p.count), how }), p.sample.map((x) => stringify(x, 0).slice(0, 160)).join("\n"));
    const coll = field<HTMLInputElement>(f, "coll");
    if (!coll.value) coll.value = slug(base) || "documents";
  } catch (error) {
    showImport("error", (error as Error).message);
  }
}
function bindImport() {
  field<HTMLInputElement>(importForm(), "file").addEventListener("change", () => void readImport());
  importForm().addEventListener("change", (e) => (e.target as HTMLInputElement).name === "dbmode" && showConflicts());
}
/** The import went in: the dialog closes at once, empty; the pages follow behind it. */
function done(form: HTMLFormElement) {
  importing = null;
  form.reset();
  showImport(null);
  form.closest("dialog")?.close();
}
/** Imports a file; a dropped `file` starts it with that file. */
export function importDialog(into: ImportInto, file?: File) {
  dialogs();
  importInto = into;
  const f = importForm();
  f.reset();
  showImport(null);
  if (file) {
    const dt = new DataTransfer();
    dt.items.add(file);
    field<HTMLInputElement>(f, "file").files = dt.files;
    void readImport();
  }
  handlers.import = async (form) => {
    if (!importing) await readImport();
    if (!importing) return false;
    if (importing.kind === "archive") {
      const mode = radio(form, "dbmode");
      const response = await transfer("import", into.scope, { database: "1", mode, ...(mode === "merge" ? { conflicts: radio(form, "conflicts") } : {}) }, { method: "POST", body: importing.file });
      const r = (await response.json()) as { imported: number; skipped: number; collections: number };
      say(t("imported-db", { tenant: into.scope.tenant, imported: fmt(r.imported), collections: fmt(r.collections), skipped: fmt(r.skipped) }));
      done(form);
      await into.archived();
      return;
    }
    const coll = field<HTMLInputElement>(form, "coll").value.trim();
    const query: Record<string, string> = {
      mode: radio(form, "mode"),
      ...(importing.format ? { format: importing.format } : {}),
      ...(importing.compression ? { compression: importing.compression } : {}),
    };
    const response = await transfer("importCollection", { ...into.scope, bucket: coll }, query, { method: "POST", body: importing.file });
    const { imported } = (await response.json()) as { imported: number };
    say(t("imported-docs", { n: fmt(imported), coll }));
    done(form);
    await into.imported(coll);
  };
  show("dx-import-dialog");
}

/** A pasted MongoDB pipeline: `convert` reads it into the builder and runs it, or throws its reason, which stays in
 * the dialog. */
export function pipelineDialog(start: string | null, convert: (text: string) => void) {
  dialogs();
  const text = $<HTMLTextAreaElement>("#dx-pipeline-text");
  if (start) text.value = start;
  alertText("pipeline-error", null);
  handlers.pipeline = async (f) => {
    try {
      convert((f.elements.namedItem("pipeline") as HTMLTextAreaElement).value);
    } catch (error) {
      alertText("pipeline-error", (error as Error).message);
      return false;
    }
  };
  show("dx-pipeline-dialog");
}
