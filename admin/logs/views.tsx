/** VERIFIED: scripts/e2e-admin.ts reads the daemon log, an app log and a tenant log through it. A log as a Data Grid
 * that pages from the daemon as it scrolls, newest first, narrowed by level and age on the daemon. The Backplane's
 * daemon log, an app's log and a tenant's log are one component with different scopes. */
import { morph } from "defuss-morph";
import { api } from "../core/client.ts";
import type { Row } from "../core/env.ts";
import { Card, cursorPages, fill, Grid, Heading } from "../core/parts.tsx";
import type { Route } from "../core/store.ts";
import { strings, when } from "../core/text.ts";
import type { View } from "../core/view.ts";

const t = strings(
  {
    "app-log": "App log",
    "app-log-lead": "What {app} wrote to its own log, newest first.",
    "tenant-log": "Tenant log",
    "tenant-log-lead": "What {app} wrote to the log of tenant {tenant}, newest first.",
    time: "Time",
    level: "Level",
    message: "Message",
    levels: "Levels",
    since: "Since",
    all: "All levels",
    warn: "Warnings and errors",
    error: "Errors",
    "h1": "1 hour",
    "h24": "24 hours",
    "d7": "7 days",
    ever: "Ever",
    empty: "Nothing was written in this time.",
  },
  {
    "app-log": "App-Log",
    "app-log-lead": "Was {app} in sein eigenes Log schrieb, das Neueste zuerst.",
    "tenant-log": "Mandanten-Log",
    "tenant-log-lead": "Was {app} in das Log des Mandanten {tenant} schrieb, das Neueste zuerst.",
    time: "Zeit",
    level: "Stufe",
    message: "Meldung",
    levels: "Stufen",
    since: "Seit",
    all: "Alle Stufen",
    warn: "Warnungen und Fehler",
    error: "Fehler",
    "h1": "1 Stunde",
    "h24": "24 Stunden",
    "d7": "7 Tage",
    ever: "Immer",
    empty: "In dieser Zeit wurde nichts geschrieben.",
  },
);

type Level = "debug" | "info" | "warn" | "error" | "fatal";
const LEVELS: Record<string, Level[] | undefined> = { all: undefined, warn: ["warn", "error", "fatal"], error: ["error", "fatal"] };
const SINCE: Record<string, number | undefined> = { h1: 3_600_000, h24: 86_400_000, d7: 604_800_000, ever: undefined };

/** A log record as a grid row: its time, level and message. The whole record, its args and context included, shows
 * in the Details panel when the row is clicked (core/details.tsx). */
function row(record: Record<string, unknown>): Row {
  const { id, ts, level, message, context } = record;
  // An ALERT (the tenant structure mirror's collisions) is an error whose context says so; its level cell stands out.
  const alert = (context as { alert?: unknown } | undefined)?.alert === true;
  return { id, ts: ts instanceof Date ? ts.getTime() : ts, level: alert ? "alert" : level, message };
}

/** The grid, its level and age selects, and a mount that pages `scope`'s log. */
export function LogPanel({ id, levels = "all", since = "h24" }: { id: string; levels?: string; since?: string }) {
  return (
    <div class="console-stack" data-log={id}>
      <div class="console-toolbar">
        <label class="label" for={id + "-levels"}>
          {t("levels")}
        </label>
        <select class="select" id={id + "-levels"} data-log-levels="">
          {Object.keys(LEVELS).map((k) => (
            <option value={k} selected={k === levels}>
              {t(k as "all")}
            </option>
          ))}
        </select>
        <label class="label" for={id + "-since"}>
          {t("since")}
        </label>
        <select class="select" id={id + "-since"} data-log-since="">
          {Object.keys(SINCE).map((k) => (
            <option value={k} selected={k === since}>
              {t(k as "h1")}
            </option>
          ))}
        </select>
      </div>
      <Grid
        id={id}
        label={t("message")}
        paging="infinite"
        tall
        empty={t("empty")}
        columns={[
          { field: "ts", label: t("time"), format: "date", width: "12rem", sortable: false },
          { field: "level", label: t("level"), width: "6rem", filter: "select", sortable: false },
          { field: "message", label: t("message"), width: "minmax(16rem, 2fr)", filter: "text", sortable: false },
        ]}
      />
    </div>
  );
}

export function mountLog(el: HTMLElement, id: string, scope: { app: string; tenant?: string }, signal: AbortSignal) {
  const panel = el.querySelector<HTMLElement>(`[data-log="${id}"]`)!;
  const grid = panel.querySelector<HTMLElement>(".data-grid")!;
  const levels = panel.querySelector<HTMLSelectElement>("[data-log-levels]")!;
  const since = panel.querySelector<HTMLSelectElement>("[data-log-since]")!;
  const load = () => {
    const age = SINCE[since.value];
    const from = age === undefined ? undefined : new Date(Date.now() - age);
    const records = new Map<unknown, Record<string, unknown>>();
    return fill(grid, [], {
      persist: { area: "none" },
      details: (r) => ({ title: String(r.message ?? ""), value: records.get(r.id) ?? r }),
      cells: {
        ts: (cell, r) => morph(cell, <span class="console-mono">{when(r.ts as number)}</span>),
        level: (cell, r) =>
          morph(
            cell,
            r.level === "alert" ? (
              <span class="badge" data-variant="destructive" data-log-alert="">
                ALERT
              </span>
            ) : (
              <span>{String(r.level)}</span>
            ),
          ),
      },
      load: cursorPages(
        (after, limit) =>
          api()
            .logs.read(scope, { ...(from ? { from } : {}), levels: LEVELS[levels.value], limit, after: after ?? null })
            .then((page) => ({ rows: page.records as unknown as Record<string, unknown>[], next: page.nextAfter })),
        (record) => (records.set(record.id, record), row(record)),
      ),
    });
  };
  levels.addEventListener("change", () => void load(), { signal });
  since.addEventListener("change", () => void load(), { signal });
  return load();
}

function logPage(tenant: boolean): View {
  return {
    render: (route: Route) => (
      <div class="console-stack">
        <Heading
          title={tenant ? t("tenant-log") : t("app-log")}
          lead={tenant ? t("tenant-log-lead", { app: route.app, tenant: route.tenant }) : t("app-log-lead", { app: route.app })}
        />
        <Card>
          <LogPanel id="log" />
        </Card>
      </div>
    ),
    mount: (el, route, signal) => mountLog(el, "log", tenant ? { app: route.app, tenant: route.tenant } : { app: route.app }, signal),
  };
}

export const logViews: Record<string, View> = { "app:logs": logPage(false), "tenant:logs": logPage(true) };
