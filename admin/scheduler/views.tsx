/** VERIFIED: scripts/e2e-admin.ts creates, pauses, resumes and removes a schedule and submits and terminates a job.
 * A tenant's scheduler: its queues, and per queue its schedules and its runs, each paged from the daemon as the grid
 * scrolls. Every change carries the revision the reader saw and a fresh request ID, so a stale page cannot overwrite
 * a newer change and a retried click does not act twice. */
import { morph } from "defuss-morph";
import { parseDocument, revive } from "defuss-db/mongo";
import { BucketPicker, mountBucketPicker } from "../core/buckets.tsx";
import { api } from "../core/client.ts";
import { confirmThen, openDialog } from "../core/dialogs.tsx";
import { type Row, toast } from "../core/env.ts";
import { Icon } from "../core/icons.tsx";
import { Button, Card, cursorPages, fill, Grid, Heading } from "../core/parts.tsx";
import { refreshBuckets } from "../core/shell.tsx";
import { departing } from "../core/structure.tsx";
import { go, href, type Route } from "../core/store.ts";
import { common, strings, when } from "../core/text.ts";
import type { View } from "../core/view.ts";

const t = strings(
  {
    "new-bucket": "New queue",
    "open-bucket": "Open a queue…",
    "no-match": "No queue starts so. Enter opens it anyway.",
    queues: "Scheduler queues",
    "queues-lead": "The scheduler queues of tenant {tenant}. A queue exists once it holds a schedule or a job.",
    queue: "Queue",
    "no-queues": "This tenant schedules nothing yet.",
    "queue-lead": "Schedules and runs of tenant {tenant}.",
    schedules: "Schedules",
    runs: "Runs",
    id: "ID",
    cron: "Cron",
    handler: "Handler",
    source: "From",
    "from-job": "job {id}",
    "from-schedule": "schedule {id}",
    state: "State",
    next: "Next due",
    scheduled: "Scheduled",
    attempt: "Attempt",
    finished: "Finished",
    error: "Last error",
    actions: "Actions",
    "no-schedules": "No schedule in this queue.",
    "no-runs": "No run in this queue yet.",
    "new-schedule": "New CRON job",
    "new-queue-lead": "A queue exists once it holds a CRON job, so the new queue starts with one.",
    "submit-job": "Submit job",
    payload: "Payload",
    "payload-hint": "JSON or MongoDB shell syntax; empty for none.",
    timezone: "Time zone, such as Europe/Berlin; empty for UTC",
    "cron-hint": "Five fields, such as 0 3 * * * for 03:00 every day.",
    pause: "Pause",
    resume: "Resume",
    remove: "Remove",
    terminate: "Terminate",
    "remove-q": "Remove schedule {id}?",
    "remove-body": "It creates no further runs; its past runs stay.",
    "terminate-q": "Terminate run {id}?",
    "terminate-body": "The run ends now as terminated; a worker holding it loses its lease.",
    created: "CRON job {id} created",
    submitted: "Job {id} submitted",
    changed: "Schedule {id} changed",
    terminated: "Run {id} terminated",
  },
  {
    "new-bucket": "Neue Warteschlange",
    "open-bucket": "Warteschlange öffnen…",
    "no-match": "Keine Warteschlange beginnt so. Enter öffnet sie trotzdem.",
    queues: "Scheduler-Warteschlangen",
    "queues-lead": "Die Warteschlangen des Mandanten {tenant}. Eine gibt es, sobald sie einen Zeitplan oder Job hält.",
    queue: "Warteschlange",
    "no-queues": "Dieser Mandant plant noch nichts.",
    "queue-lead": "Zeitpläne und Läufe des Mandanten {tenant}.",
    schedules: "Zeitpläne",
    runs: "Läufe",
    id: "ID",
    cron: "Cron",
    handler: "Handler",
    source: "Aus",
    "from-job": "Job {id}",
    "from-schedule": "Zeitplan {id}",
    state: "Zustand",
    next: "Nächste Fälligkeit",
    scheduled: "Geplant",
    attempt: "Versuch",
    finished: "Beendet",
    error: "Letzter Fehler",
    actions: "Aktionen",
    "no-schedules": "Kein Zeitplan in dieser Warteschlange.",
    "no-runs": "Noch kein Lauf in dieser Warteschlange.",
    "new-schedule": "Neuer CRON-Job",
    "new-queue-lead": "Eine Warteschlange gibt es, sobald sie einen CRON-Job hält; die neue beginnt deshalb mit einem.",
    "submit-job": "Job einreichen",
    payload: "Payload",
    "payload-hint": "JSON oder MongoDB-Shell-Syntax; leer für keinen.",
    timezone: "Zeitzone, etwa Europe/Berlin; leer für UTC",
    "cron-hint": "Fünf Felder, etwa 0 3 * * * für 03:00 jeden Tag.",
    pause: "Pausieren",
    resume: "Fortsetzen",
    remove: "Entfernen",
    terminate: "Beenden",
    "remove-q": "Zeitplan {id} entfernen?",
    "remove-body": "Er erzeugt keine weiteren Läufe; seine bisherigen Läufe bleiben.",
    "terminate-q": "Lauf {id} beenden?",
    "terminate-body": "Der Lauf endet jetzt als beendet; ein Worker, der ihn hält, verliert seine Lease.",
    created: "CRON-Job {id} angelegt",
    submitted: "Job {id} eingereicht",
    changed: "Zeitplan {id} geändert",
    terminated: "Lauf {id} beendet",
  },
);

const scopeOf = (route: Route) => ({ app: route.app, tenant: route.tenant, bucket: route.bucket });
const payloadOf = (text: unknown) => (String(text ?? "").trim() ? (revive(parseDocument(String(text), "payload")) as never) : undefined);
const change = (revision: unknown) => ({ revision: String(revision), requestId: crypto.randomUUID() });
const ENDED = new Set(["succeeded", "failed", "terminated", "cancelled", "expired"]);
const queueRoute = (route: Route, bucket: string) => ({ app: route.app, tenant: route.tenant, page: "scheduler", bucket });

/** The open queue page's reload, so a CRON job made from the sidebar shows there at once. */
let reloadQueue: { bucket: string; run: () => Promise<unknown> } | null = null;

/** New CRON job: in `queue`, or with `queue` null in a new queue the form names. Why a new queue starts with a CRON
 * job: the scheduler has no empty queues, a queue is its schedules and jobs, so a name alone would create nothing and
 * the catalog, which the sidebar lists, would never hear of it. Afterwards the queue's page shows the new job. */
function cronJobDialog(route: Route, queue: string | null) {
  void departing(route, () => openDialog({
    kind: "form",
    id: queue === null ? "new-scheduler" : "schedule",
    title: queue === null ? t("new-bucket") : t("new-schedule"),
    ...(queue === null ? { lead: t("new-queue-lead") } : {}),
    action: common("create"),
    fields: [
      ...(queue === null ? [{ name: "bucket", label: t("queue"), required: true }] : []),
      { name: "id", label: t("id"), required: true },
      { name: "cron", label: t("cron"), required: true, hint: t("cron-hint"), placeholder: "0 3 * * *" },
      { name: "handler", label: t("handler"), required: true },
      { name: "timezone", label: t("timezone") },
      { name: "payload", label: t("payload"), type: "json", hint: t("payload-hint") },
    ],
    submit: async (v) => {
      const bucket = queue ?? String(v.bucket);
      const payload = payloadOf(v.payload);
      await api().scheduler.create(
        { app: route.app, tenant: route.tenant, bucket },
        { id: String(v.id), cron: String(v.cron), handler: String(v.handler), ...(v.timezone ? { timezone: String(v.timezone) } : {}), ...(payload === undefined ? {} : { payload }) },
        { requestId: crypto.randomUUID() },
      );
      toast(t("created", { id: String(v.id) }));
      await refreshBuckets();
      if (reloadQueue?.bucket === bucket) await reloadQueue.run();
      else go(queueRoute(route, bucket));
    },
  }));
}
/** The sidebar's "+" beside Scheduler Queues and the New queue button. */
export const newQueue = (route: Route) => cronJobDialog(route, null);
/** The sidebar's "+" on a queue's row and the queue page's New CRON job. */
export const newCronJob = (route: Route, queue: string) => cronJobDialog(route, queue);

const queues: View = {
  render: (route) => (
    <div class="console-stack">
      <Heading title={t("queues")} lead={t("queues-lead", { tenant: route.tenant })} actions={
          <>
            <BucketPicker label={t("open-bucket")} empty={t("no-match")} />
            <Button icon="plus" label={t("new-bucket")} variant="default" data="new-bucket" />
          </>
        } />
      <Card>
        <Grid id="queues" label={t("queues")} paging="infinite" empty={t("no-queues")} columns={[{ field: "id", label: t("queue") }]} />
      </Card>
    </div>
  ),
  mount: async (el, route, signal) => {
    await mountBucketPicker(el, route, "scheduler", signal);
    el.querySelector('[data-action="new-bucket"]')!.addEventListener("click", () => newQueue(route), { signal });
    await fill(el.querySelector<HTMLElement>("#queues"), [], {
      persist: { area: "none" },
      cells: {
        id: (cell, r) =>
          morph(
            cell,
            <a href={href(queueRoute(route, String(r.id)))}>
              <Icon name="clock" /> {String(r.id)}
            </a>,
          ),
      },
      load: cursorPages(
        (after, limit) =>
          api()
            .catalog.buckets({ app: route.app, tenant: route.tenant }, { service: "scheduler", after, limit })
            .then((p) => ({ rows: p.names, next: p.next })),
        (name) => ({ id: name }),
      ),
    });
  },
};

const queue: View = {
  render: (route) => (
    <div class="console-stack">
      <Heading
        title={route.bucket}
        lead={t("queue-lead", { tenant: route.tenant })}
        actions={
          <>
            <Button icon="refresh-cw" label={common("refresh")} data="refresh" />
            <Button icon="play" label={t("submit-job")} data="submit-job" />
            <Button icon="plus" label={t("new-schedule")} variant="default" data="new-schedule" />
          </>
        }
      />
      <Card title={t("schedules")}>
        <Grid
          id="schedules"
          label={t("schedules")}
          paging="infinite"
          empty={t("no-schedules")}
          columns={[
            { field: "id", label: t("id"), width: "minmax(10rem, 1fr)" },
            { field: "cron", label: t("cron"), width: "9rem" },
            { field: "handler", label: t("handler"), width: "minmax(8rem, 1fr)" },
            { field: "state", label: t("state"), width: "7rem" },
            { field: "nextDue", label: t("next"), width: "13rem" },
            { field: "actions", label: t("actions"), width: "8rem" },
          ]}
        />
      </Card>
      <Card title={t("runs")}>
        <Grid
          id="runs"
          label={t("runs")}
          paging="infinite"
          tall
          empty={t("no-runs")}
          columns={[
            { field: "id", label: t("id"), width: "minmax(10rem, 1fr)", locked: true },
            // The runs grid is wider than most screens, so its actions stay at the start, beside the ID.
            { field: "actions", label: t("actions"), width: "6rem", locked: true },
            { field: "source", label: t("source"), width: "minmax(10rem, 1fr)" },
            { field: "handler", label: t("handler"), width: "minmax(8rem, 1fr)" },
            { field: "state", label: t("state"), width: "7rem" },
            { field: "scheduledAt", label: t("scheduled"), width: "13rem" },
            { field: "attempt", label: t("attempt"), width: "6rem", type: "number" },
            { field: "finishedAt", label: t("finished"), width: "13rem" },
            { field: "lastError", label: t("error"), width: "minmax(10rem, 1fr)" },
          ]}
        />
      </Card>
    </div>
  ),
  async mount(el, route, signal) {
    const scope = scopeOf(route);
    const time = (field: string) => (cell: HTMLElement, r: Row) => morph(cell, <span>{when(r[field] as number | null)}</span>);
    const schedules = () =>
      fill(el.querySelector<HTMLElement>("#schedules"), [], {
        persist: { area: "none" },
        cells: {
          nextDue: time("nextDue"),
          actions: (cell, r) => {
            const act = (what: "pause" | "resume" | "remove") => async () => {
              await api().scheduler[what](scope, String(r.id), change(r.revision));
              toast(t("changed", { id: String(r.id) }));
              await schedules();
            };
            morph(
              cell,
              r.state === "removed" || r.state === "terminated" ? (
                <span class="console-muted">{common("none")}</span>
              ) : (
                <div class="console-row-actions">
                  {r.state === "paused" ? (
                    <Button icon="play" label={t("resume")} hideLabel data="resume" onClick={act("resume")} />
                  ) : (
                    <Button icon="pause" label={t("pause")} hideLabel data="pause" onClick={act("pause")} />
                  )}
                  <Button
                    icon="trash-2"
                    label={t("remove")}
                    hideLabel
                    variant="ghost"
                    data="remove"
                    onClick={() => void departing(route, () => confirmThen(t("remove-q", { id: String(r.id) }), t("remove-body"), t("remove"), act("remove")))}
                  />
                </div>
              ),
            );
          },
        },
        load: cursorPages(
          (after, limit) => api().scheduler.list(scope, { ...(after ? { cursor: after } : {}), limit }).then((p) => ({ rows: p.items, next: p.cursor })),
          (s) => s as unknown as Row,
        ),
      });
    const runs = () =>
      fill(el.querySelector<HTMLElement>("#runs"), [], {
        persist: { area: "none" },
        cells: {
          scheduledAt: time("scheduledAt"),
          finishedAt: time("finishedAt"),
          actions: (cell, r) =>
            morph(
              cell,
              ENDED.has(String(r.state)) ? (
                <span class="console-muted">{common("none")}</span>
              ) : (
                <div class="console-row-actions">
                  <Button
                    icon="circle-x"
                    label={t("terminate")}
                    hideLabel
                    variant="ghost"
                    data="terminate"
                    onClick={() =>
                      confirmThen(t("terminate-q", { id: String(r.id) }), t("terminate-body"), t("terminate"), async () => {
                        await api().scheduler.terminate(scope, { run: String(r.id) }, { cause: "terminated in the admin console" });
                        toast(t("terminated", { id: String(r.id) }));
                        await runs();
                      })
                    }
                  />
                </div>
              ),
            ),
        },
        load: cursorPages(
          (after, limit) => api().scheduler.listRuns(scope, { ...(after ? { cursor: after } : {}), limit }).then((p) => ({ rows: p.items, next: p.cursor })),
          (run) =>
            ({
              ...run,
              source: run.jobId ? t("from-job", { id: run.jobId }) : run.scheduleId ? t("from-schedule", { id: run.scheduleId }) : "",
              lastError: run.lastError ?? "",
            }) as unknown as Row,
        ),
      });
    const both = async () => {
      await Promise.all([schedules(), runs()]);
      await refreshBuckets();
    };
    el.querySelector('[data-action="new-schedule"]')!.addEventListener("click", () => newCronJob(route, route.bucket), { signal });
    const reload = { bucket: route.bucket, run: () => Promise.all([schedules(), runs()]) };
    reloadQueue = reload;
    signal.addEventListener("abort", () => reloadQueue === reload && (reloadQueue = null));
    el.querySelector('[data-action="submit-job"]')!.addEventListener(
      "click",
      () =>
        openDialog({
          kind: "form",
          id: "job",
          title: t("submit-job"),
          action: common("create"),
          fields: [
            { name: "id", label: t("id"), required: true, value: crypto.randomUUID() },
            { name: "handler", label: t("handler"), required: true },
            { name: "payload", label: t("payload"), type: "json", hint: t("payload-hint") },
          ],
          submit: async (v) => {
            const payload = payloadOf(v.payload);
            await api().scheduler.submit(scope, { id: String(v.id), handler: String(v.handler), ...(payload === undefined ? {} : { payload }) }, { requestId: crypto.randomUUID() });
            toast(t("submitted", { id: String(v.id) }));
            await both();
          },
        }),
      { signal },
    );
    el.querySelector('[data-action="refresh"]')!.addEventListener("click", () => void Promise.all([schedules(), runs()]), { signal });
    await Promise.all([schedules(), runs()]);
  },
};

export const schedulerViews: Record<string, View> = { "tenant:scheduler": queues, "tenant:scheduler:bucket": queue };
