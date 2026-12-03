/** VERIFIED: scripts/e2e-admin.ts uploads, opens a folder, downloads and deletes an object. A tenant's storage: its
 * buckets, and per bucket a tree grid of folders and objects. A folder's level loads when it opens, a page at a
 * time, from vfs.list with the "/" delimiter, so a bucket of any size shows level by level. Objects stream through
 * /admin/vfs/object as the signed-in person: an upload sends the file as it is read, a download arrives as a file. */
import { morph } from "defuss-morph";
import { BucketPicker, mountBucketPicker } from "../core/buckets.tsx";
import { api } from "../core/client.ts";
import { attempt, confirmThen } from "../core/dialogs.tsx";
import { type Row, toast } from "../core/env.ts";
import { Icon } from "../core/icons.tsx";
import { Button, Card, cursorPages, fill, Grid, Heading } from "../core/parts.tsx";
import { rpcFetch } from "../core/session.ts";
import { createBucket } from "../core/nav.tsx";
import { refreshBuckets } from "../core/shell.tsx";
import { href, type Route } from "../core/store.ts";
import { bytes, common, strings, when } from "../core/text.ts";
import type { View } from "../core/view.ts";

const t = strings(
  {
    "open-bucket": "Open a bucket…",
    "no-match": "No bucket with files starts so. Enter opens it anyway.",
    buckets: "Storage buckets",
    "buckets-lead": "The file buckets of tenant {tenant}. A bucket exists once it holds an object.",
    bucket: "Bucket",
    "no-buckets": "This tenant stores no files yet.",
    "new-bucket": "New bucket",
    "bucket-lead": "Files of tenant {tenant}. Open a folder to load its contents.",
    name: "Name",
    size: "Size",
    modified: "Modified",
    actions: "Actions",
    upload: "Upload files",
    "upload-here": "Upload into {folder}",
    uploading: "Uploading {name}…",
    uploaded: "{count} files uploaded",
    download: "Download {name}",
    "delete-q": "Delete {key}?",
    "delete-body": "The object is gone at once.",
    deleted: "Object deleted",
    empty: "This bucket holds no objects. Upload files to start it.",
    loading: "Loading…",
    more: "Load more…",
  },
  {
    "open-bucket": "Bucket öffnen…",
    "no-match": "Kein Bucket mit Dateien beginnt so. Enter öffnet ihn trotzdem.",
    buckets: "Speicher-Buckets",
    "buckets-lead": "Die Datei-Buckets des Mandanten {tenant}. Einen Bucket gibt es, sobald er ein Objekt hält.",
    bucket: "Bucket",
    "no-buckets": "Dieser Mandant speichert noch keine Dateien.",
    "new-bucket": "Neuer Bucket",
    "bucket-lead": "Dateien des Mandanten {tenant}. Öffne einen Ordner, um seinen Inhalt zu laden.",
    name: "Name",
    size: "Größe",
    modified: "Geändert",
    actions: "Aktionen",
    upload: "Dateien hochladen",
    "upload-here": "In {folder} hochladen",
    uploading: "Lade {name} hoch…",
    uploaded: "{count} Dateien hochgeladen",
    download: "{name} herunterladen",
    "delete-q": "{key} löschen?",
    "delete-body": "Das Objekt ist sofort weg.",
    deleted: "Objekt gelöscht",
    empty: "Dieser Bucket hält keine Objekte. Lade Dateien hoch, um ihn zu beginnen.",
    loading: "Lädt…",
    more: "Mehr laden…",
  },
);

const scopeOf = (route: Route, bucket = route.bucket) => ({ app: route.app, tenant: route.tenant, bucket });
const objectUrl = (route: Route, key: string) => "/admin/vfs/object?" + new URLSearchParams({ ...scopeOf(route), key });
const base = (path: string) => path.replace(/\/$/, "").split("/").pop() ?? path;
/** Row IDs of the tree: an object's key, a folder's prefix (ending in "/"), and two marker rows per level. */
const PLACEHOLDER = "\u0000";
const MORE = "\u0001more";

const buckets: View = {
  render: (route) => (
    <div class="console-stack">
      <Heading title={t("buckets")} lead={t("buckets-lead", { tenant: route.tenant })} actions={
          <>
            <BucketPicker label={t("open-bucket")} empty={t("no-match")} />
            <Button icon="plus" label={t("new-bucket")} variant="default" data="new-bucket" />
          </>
        }
      />
      <Card>
        <Grid id="vfs-buckets" label={t("buckets")} paging="infinite" empty={t("no-buckets")} columns={[{ field: "id", label: t("bucket") }]} />
      </Card>
    </div>
  ),
  async mount(el, route, signal) {
    await mountBucketPicker(el, route, "vfs", signal);
    // The sidebar's "+" and this button open the same dialog, which asks first when the bucket departs from default.
    el.querySelector('[data-action="new-bucket"]')!.addEventListener("click", () => createBucket("vfs", route), { signal });
    await fill(el.querySelector<HTMLElement>("#vfs-buckets"), [], {
      persist: { area: "none" },
      cells: {
        id: (cell, r) =>
          morph(
            cell,
            <a href={href({ app: route.app, tenant: route.tenant, page: "vfs", bucket: String(r.id) })}>
              <Icon name="folder" /> {String(r.id)}
            </a>,
          ),
      },
      load: cursorPages(
        (after, limit) =>
          api()
            .catalog.buckets({ app: route.app, tenant: route.tenant }, { service: "vfs", after, limit })
            .then((p) => ({ rows: p.names, next: p.next })),
        (name) => ({ id: name }),
      ),
    });
  },
};

const bucket: View = {
  render: (route) => (
    <div class="console-stack">
      <Heading
        title={route.bucket}
        lead={t("bucket-lead", { tenant: route.tenant })}
        actions={
          <>
            <Button icon="refresh-cw" label={common("refresh")} data="refresh" />
            <Button icon="upload" label={t("upload")} variant="default" data="upload" />
          </>
        }
      />
      <input type="file" multiple hidden data-file-input="" aria-label={t("upload")} />
      <Card>
        <Grid
          id="vfs-tree"
          label={route.bucket}
          parent="parent"
          tall
          empty={t("empty")}
          columns={[
            { field: "name", label: t("name"), width: "minmax(16rem, 2fr)", filter: "text" },
            { field: "size", label: t("size"), width: "8rem", type: "number" },
            { field: "modified", label: t("modified"), width: "13rem", type: "number" },
            { field: "actions", label: t("actions"), width: "8rem", sortable: false },
          ]}
        />
      </Card>
    </div>
  ),
  async mount(el, route, signal) {
    const scope = scopeOf(route);
    const grid = el.querySelector<HTMLElement>("#vfs-tree")!;
    const picker = el.querySelector<HTMLInputElement>("[data-file-input]")!;
    /** Every row by ID; a level's cursor after its last loaded page (null once complete). */
    const rows = new Map<string, Row>();
    const levels = new Map<string, string | null>();
    let target = "";

    const folderRow = (prefix: string, parent: string | null): Row => ({ id: prefix, parent, name: base(prefix) + "/", kind: "folder", size: null, modified: null });
    const placeholder = (prefix: string): Row => ({ id: prefix + PLACEHOLDER, parent: prefix, name: t("loading"), kind: "marker", size: null, modified: null });
    /** Loads the next page of the level under `prefix` ("" is the root) and shows it. */
    async function load(prefix: string) {
      const after = levels.get(prefix);
      if (after === null) return;
      const page = await api().vfs.list(scope, { prefix, delimiter: "/", limit: 200, after: after ?? null });
      const parent = prefix || null;
      rows.delete(prefix + PLACEHOLDER);
      rows.delete(prefix + MORE);
      for (const folder of page.prefixes ?? []) {
        if (rows.has(folder)) continue;
        rows.set(folder, folderRow(folder, parent));
        // A folder whose level already loaded keeps its rows; only an unread one gets the "Loading…" row.
        if (!levels.has(folder)) rows.set(folder + PLACEHOLDER, placeholder(folder));
      }
      for (const o of page.objects) rows.set(o.key, { id: o.key, parent, name: base(o.key), kind: "file", size: o.size, modified: o.mtimeMs });
      levels.set(prefix, page.nextAfter);
      if (page.nextAfter !== null) rows.set(prefix + MORE, { id: prefix + MORE, parent, name: t("more"), kind: "marker", size: null, modified: null });
      await show();
    }
    /** Hands the grid every row, folders first in each level, keeping the folders the reader opened. */
    async function show() {
      const expanded = ((grid as unknown as { store?: { value: { config: { expanded?: unknown[] } } } }).store?.value.config.expanded ?? []) as string[];
      const order = (r: Row) => (r.kind === "folder" ? 0 : r.kind === "file" ? 1 : 2);
      const all = [...rows.values()].sort((a, b) => order(a) - order(b) || String(a.id).localeCompare(String(b.id)));
      await fill(grid, all, {
        persist: { area: "none" },
        parentIdField: "parent",
        query: { expanded },
        cells: {
          name: (cell, r) =>
            morph(
              cell,
              String(r.id).endsWith(MORE) ? (
                <button class="btn console-link" data-variant="link" data-size="sm" type="button" data-more="" onClick={() => void attempt(t("more"), () => load(String(r.parent ?? "")))}>
                  {String(r.name)}
                </button>
              ) : (
                <span class={r.kind === "marker" ? "console-muted" : ""}>
                  {r.kind === "marker" ? null : <Icon name={r.kind === "folder" ? "folder" : "file"} />} {String(r.name)}
                </span>
              ),
            ),
          size: (cell, r) => morph(cell, <span>{r.kind === "file" ? bytes(r.size as number) : ""}</span>),
          modified: (cell, r) => morph(cell, <span>{r.kind === "file" ? when(r.modified as number) : ""}</span>),
          actions: (cell, r) =>
            morph(
              cell,
              r.kind === "file" ? (
                <div class="console-row-actions">
                  <Button icon="download" label={t("download", { name: String(r.name) })} hideLabel data="download" onClick={() => void attempt(t("download", { name: String(r.name) }), () => download(String(r.id)))} />
                  <Button icon="trash-2" label={common("delete")} hideLabel variant="ghost" data="delete" onClick={() => remove(String(r.id))} />
                </div>
              ) : r.kind === "folder" ? (
                <div class="console-row-actions">
                  <Button icon="upload" label={t("upload-here", { folder: String(r.id) })} hideLabel data="upload-here" onClick={() => pick(String(r.id))} />
                </div>
              ) : (
                <span />
              ),
            ),
        },
      });
    }
    async function download(key: string) {
      const response = await rpcFetch(objectUrl(route, key));
      if (!response.ok) throw new Error((await response.text()) || String(response.status));
      const link = document.createElement("a");
      link.href = URL.createObjectURL(await response.blob());
      link.download = base(key);
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 10_000);
    }
    function remove(key: string) {
      confirmThen(t("delete-q", { key }), t("delete-body"), common("delete"), async () => {
        await api().vfs.delete(scope, key);
        rows.delete(key);
        toast(t("deleted"));
        await show();
      });
    }
    function pick(prefix: string) {
      target = prefix;
      picker.value = "";
      picker.click();
    }
    picker.addEventListener(
      "change",
      () =>
        void attempt(t("upload"), async () => {
          const files = [...(picker.files ?? [])];
          for (const file of files) {
            toast(t("uploading", { name: file.name }));
            const response = await rpcFetch(objectUrl(route, target + file.name), { method: "PUT", body: file });
            if (!response.ok) throw new Error((await response.text()) || String(response.status));
          }
          toast(t("uploaded", { count: files.length }));
          // The level the files went to loads again from its start, and a new bucket appears in the sidebar.
          // A Map allows deleting the entry its iterator is on.
          for (const [id, r] of rows) if (r.parent === (target || null)) rows.delete(id);
          levels.delete(target);
          await load(target);
          await refreshBuckets();
        }),
      { signal },
    );
    // A folder that opens for the first time loads its level.
    await fill(grid, [], { persist: { area: "none" }, parentIdField: "parent" });
    const store = (grid as unknown as { store: { subscribe(fn: (s: { config: { expanded?: unknown[] } }) => void): () => void } }).store;
    const stop = store.subscribe((state) => {
      for (const id of (state.config.expanded ?? []) as string[]) if (id.endsWith("/") && !levels.has(id)) void attempt(t("loading"), () => load(id));
    });
    signal.addEventListener("abort", stop);
    el.querySelector('[data-action="upload"]')!.addEventListener("click", () => pick(""), { signal });
    el.querySelector('[data-action="refresh"]')!.addEventListener(
      "click",
      () => {
        rows.clear();
        levels.clear();
        void attempt(common("refresh"), () => load(""));
      },
      { signal },
    );
    await load("");
  },
};

export const vfsViews: Record<string, View> = { "tenant:vfs": buckets, "tenant:vfs:bucket": bucket };
