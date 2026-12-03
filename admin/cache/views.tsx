/** VERIFIED: scripts/e2e-admin.ts sets, reads, changes and deletes a cache entry. A tenant's caches: its buckets, and
 * per bucket the live keys with their expiry, paged from the daemon as the grid scrolls. A value opens in a form as
 * Extended JSON, so dates and big integers keep their types when it is saved again. */
import { morph } from "defuss-morph";
import { parseDocument, revive, stringify } from "defuss-db/mongo";
import { BucketPicker, mountBucketPicker } from "../core/buckets.tsx";
import { api } from "../core/client.ts";
import { confirmThen, openDialog } from "../core/dialogs.tsx";
import { toast } from "../core/env.ts";
import { Icon } from "../core/icons.tsx";
import { Button, Card, cursorPages, fill, Grid, Heading } from "../core/parts.tsx";
import { createBucket } from "../core/nav.tsx";
import { refreshBuckets } from "../core/shell.tsx";
import { href, type Route } from "../core/store.ts";
import { common, strings, when } from "../core/text.ts";
import type { View } from "../core/view.ts";

const t = strings(
  {
    "new-bucket": "New bucket",
    "open-bucket": "Open a bucket…",
    "no-match": "No bucket with keys starts so. Enter opens it anyway.",
    buckets: "Cache buckets",
    "buckets-lead": "The caches of tenant {tenant}. A bucket exists once it holds a key.",
    bucket: "Bucket",
    "no-buckets": "This tenant caches nothing yet.",
    "bucket-lead": "Live keys of tenant {tenant}; expired keys are left out.",
    key: "Key",
    expires: "Expires",
    never: "Never",
    actions: "Actions",
    "no-keys": "No live key in this bucket.",
    set: "Set a key",
    edit: "Change {key}",
    value: "Value",
    "value-hint": "JSON or MongoDB shell syntax; a bare text is stored as text.",
    ttl: "Lifetime in seconds; empty keeps it forever",
    saved: "{key} saved",
    gone: "{key} expired or was deleted.",
    "delete-q": "Delete {key}?",
    "delete-body": "The key is gone at once.",
    deleted: "Key deleted",
  },
  {
    "new-bucket": "Neuer Bucket",
    "open-bucket": "Bucket öffnen…",
    "no-match": "Kein Bucket mit Schlüsseln beginnt so. Enter öffnet ihn trotzdem.",
    buckets: "Cache-Buckets",
    "buckets-lead": "Die Caches des Mandanten {tenant}. Einen Bucket gibt es, sobald er einen Schlüssel hält.",
    bucket: "Bucket",
    "no-buckets": "Dieser Mandant cacht noch nichts.",
    "bucket-lead": "Gültige Schlüssel des Mandanten {tenant}; abgelaufene fehlen.",
    key: "Schlüssel",
    expires: "Läuft ab",
    never: "Nie",
    actions: "Aktionen",
    "no-keys": "Kein gültiger Schlüssel in diesem Bucket.",
    set: "Schlüssel setzen",
    edit: "{key} ändern",
    value: "Wert",
    "value-hint": "JSON oder MongoDB-Shell-Syntax; ein bloßer Text wird als Text gespeichert.",
    ttl: "Lebensdauer in Sekunden; leer hält ihn für immer",
    saved: "{key} gespeichert",
    gone: "{key} ist abgelaufen oder wurde gelöscht.",
    "delete-q": "{key} löschen?",
    "delete-body": "Der Schlüssel ist sofort weg.",
    deleted: "Schlüssel gelöscht",
  },
);

const scopeOf = (route: Route, bucket = route.bucket) => ({ app: route.app, tenant: route.tenant, bucket });
/** A typed value: a document or array as Extended JSON, a number, true, false or null as JSON, else the text. */
function valueOf(text: string): unknown {
  const trimmed = text.trim();
  if (/^[[{]/.test(trimmed)) return trimmed.startsWith("[") ? revive(JSON.parse(trimmed)) : revive(parseDocument(trimmed, "value"));
  try {
    return JSON.parse(trimmed);
  } catch {
    return text;
  }
}
const shown = (value: unknown) => (typeof value === "string" ? value : stringify(value, 2));

const buckets: View = {
  render: (route) => (
    <div class="console-stack">
      <Heading title={t("buckets")} lead={t("buckets-lead", { tenant: route.tenant })} actions={
          <>
            <BucketPicker label={t("open-bucket")} empty={t("no-match")} />
            <Button icon="plus" label={t("new-bucket")} variant="default" data="new-bucket" />
          </>
        } />
      <Card>
        <Grid id="cache-buckets" label={t("buckets")} paging="infinite" empty={t("no-buckets")} columns={[{ field: "id", label: t("bucket") }]} />
      </Card>
    </div>
  ),
  mount: async (el, route, signal) => {
    await mountBucketPicker(el, route, "cache", signal);
    el.querySelector('[data-action="new-bucket"]')!.addEventListener("click", () => createBucket("cache", route), { signal });
    await fill(el.querySelector<HTMLElement>("#cache-buckets"), [], {
      persist: { area: "none" },
      cells: {
        id: (cell, r) =>
          morph(
            cell,
            <a href={href({ app: route.app, tenant: route.tenant, page: "cache", bucket: String(r.id) })}>
              <Icon name="box" /> {String(r.id)}
            </a>,
          ),
      },
      load: cursorPages(
        (after, limit) =>
          api()
            .catalog.buckets({ app: route.app, tenant: route.tenant }, { service: "cache", after, limit })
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
            <Button icon="plus" label={t("set")} variant="default" data="set" />
          </>
        }
      />
      <Card>
        <Grid
          id="cache-keys"
          label={route.bucket}
          paging="infinite"
          tall
          empty={t("no-keys")}
          columns={[
            { field: "id", label: t("key"), width: "minmax(16rem, 2fr)" },
            { field: "expires", label: t("expires"), width: "13rem" },
            { field: "actions", label: t("actions"), width: "8rem" },
          ]}
        />
      </Card>
    </div>
  ),
  async mount(el, route, signal) {
    const scope = scopeOf(route);
    const grid = el.querySelector<HTMLElement>("#cache-keys")!;
    const edit = (key?: string, value?: unknown) =>
      openDialog({
        kind: "form",
        id: "cache-entry",
        title: key ? t("edit", { key }) : t("set"),
        action: common("save"),
        fields: [
          ...(key ? [] : [{ name: "key", label: t("key"), required: true }]),
          { name: "value", label: t("value"), type: "json" as const, value: value === undefined ? "" : shown(value), hint: t("value-hint"), required: true },
          { name: "ttl", label: t("ttl"), type: "number" as const },
        ],
        submit: async (v) => {
          const name = key ?? String(v.key);
          const seconds = Number(v.ttl);
          await api().cache.set(scope, name, valueOf(String(v.value)), v.ttl ? seconds * 1000 : undefined);
          toast(t("saved", { key: name }));
          await load();
          if (!key) await refreshBuckets();
        },
      });
    const open = async (key: string) => {
      const entry = await api().cache.get(scope, key);
      if (!entry.hit) return toast(t("gone", { key }));
      edit(key, entry.value);
    };
    const load = () =>
      fill(grid, [], {
        persist: { area: "none" },
        cells: {
          id: (cell, r) =>
            morph(
              cell,
              <button class="btn console-link" data-variant="link" data-size="sm" type="button" data-open-key={String(r.id)} onClick={() => void open(String(r.id))}>
                {String(r.id)}
              </button>,
            ),
          expires: (cell, r) => morph(cell, <span>{r.expires == null ? t("never") : when(r.expires as number)}</span>),
          actions: (cell, r) =>
            morph(
              cell,
              <div class="console-row-actions">
                <Button
                  icon="trash-2"
                  label={common("delete")}
                  hideLabel
                  variant="ghost"
                  data="delete"
                  onClick={() =>
                    confirmThen(t("delete-q", { key: String(r.id) }), t("delete-body"), common("delete"), async () => {
                      await api().cache.delete(scope, String(r.id));
                      toast(t("deleted"));
                      await load();
                    })
                  }
                />
              </div>,
            ),
        },
        load: cursorPages(
          (after, limit) => api().cache.list(scope, { after, limit }).then((p) => ({ rows: p.entries, next: p.next })),
          (e) => ({ id: e.key, expires: e.expires }),
        ),
      });
    el.querySelector('[data-action="set"]')!.addEventListener("click", () => edit(), { signal });
    el.querySelector('[data-action="refresh"]')!.addEventListener("click", () => void load(), { signal });
    await load();
  },
};

export const cacheViews: Record<string, View> = { "tenant:cache": buckets, "tenant:cache:bucket": bucket };
