/** VERIFIED: a throwaway Playwright probe against a fresh daemon (2026-11-30) ran the builder (a key, count and sum)
 * and a pasted $dateTrunc pipeline. The Aggregations tab, as defuss-shadcn's explorer has it: keys (a field and how it
 * groups: its value, case, each element, a date unit or a date part) and measures (an operator over a field), row by
 * row, with the order, the number of groups and a time zone; the result is a table with a bar per group. The MongoDB
 * pipeline dialog starts from the builder written as a pipeline and reads a pasted one back into the rows
 * (pipeline.ts). A field's type, from the sampled schema, decides how it groups and what measures it. */
import { morph } from "defuss-morph";
import { stringify } from "defuss-db/mongo";
import type { AggregateSpec, GroupBy, KeySpec, MeasureOp, MeasureSpec } from "../../src/db/explorer.ts";
import { Icon } from "../core/icons.tsx";
import type { Ctx } from "./context.ts";
import { pipelineDialog } from "./dialogs.tsx";
import { call } from "./explorer.tsx";
import { fromPipeline, parsePipeline } from "./pipeline.ts";
import { fmt, lang, t } from "./text.ts";

// defuss-db: the start of a unit (minute too, binned, weeks from any day) or a part of the date, in a time zone
const DATE_UNITS = ["year", "quarter", "month", "week", "day", "hour", "minute"] as const;
const DATE_PARTS = ["hourOfDay", "weekday", "dayOfMonth", "monthOfYear", "dayOfYear", "isoWeek"] as const;
const WEEKDAYS = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"];
const OPS: MeasureOp[] = ["count", "countDistinct", "distinct", "sum", "avg", "min", "max", "median", "p90", "p95", "p99", "stdDevPop", "stdDevSamp"];
const NUMERIC_OPS: MeasureOp[] = ["sum", "avg", "median", "p90", "p95", "p99", "stdDevPop", "stdDevSamp"];
const byFor = (type: string | undefined): GroupBy[] =>
  type === "string"
    ? ["value", "lower", "upper"]
    : type === "array"
      ? ["each", "value"]
      : type === "date"
        ? ["value", ...DATE_UNITS, ...DATE_PARTS]
        : type === undefined
          ? ["value", "lower", "upper", "each", ...DATE_UNITS, ...DATE_PARTS]
          : ["value"];
const opsFor = (type: string | undefined) => (type === "number" || type === "bigint" || type === undefined ? OPS : OPS.filter((o) => !NUMERIC_OPS.includes(o)));
const byName = (b: string) => t(("by-" + b) as "by-value");
const opName = (op: string, type?: string) =>
  op === "min" && type === "string"
    ? t("text-min")
    : op === "max" && type === "string"
      ? t("text-max")
      : op === "min" && type === "date"
        ? t("date-min")
        : op === "max" && type === "date"
          ? t("date-max")
          : t(("opn-" + op) as "opn-count");
// the zones the platform knows; a typed one must be one of them
const ZONES = new Set(["UTC", ...((Intl as { supportedValuesOf?: (k: string) => string[] }).supportedValuesOf?.("timeZone") ?? [])]);

export const AggPanel = () => (
  <div class="tab-content" role="tabpanel" id="dx-p-agg" aria-labelledby="dx-tab-agg" tabindex="0" hidden>
    <form class="dx-query dx-agg" data-dx-agg="" autocomplete="off">
      <div class="dx-q-row">
        <label class="dx-q-label" for="dx-agg-filter">
          <Icon name="funnel" />
          <span>{t("l-filter")}</span>
        </label>
        <input class="input dx-mono" id="dx-agg-filter" name="filter" spellcheck="false" placeholder="{ }" data-size="sm" data-dx-complete="filter" />
        <button class="btn" data-variant="outline" data-size="sm" type="button" data-dx-pipeline-open="">
          <Icon name="import" />
          <span>{t("pipeline-open")}</span>
        </button>
      </div>
      <div class="dx-agg-parts">
        <fieldset class="dx-agg-part">
          <legend class="dx-agg-legend">
            <Icon name="group" />
            <span>{t("l-group")}</span>
          </legend>
          <ol class="dx-agg-list" data-dx-keys=""></ol>
          <button class="btn" data-variant="ghost" data-size="sm" type="button" data-dx-add-key="">
            <Icon name="plus" />
            <span>{t("add-key")}</span>
          </button>
        </fieldset>
        <fieldset class="dx-agg-part">
          <legend class="dx-agg-legend">
            <Icon name="sigma" />
            <span>{t("l-measure")}</span>
          </legend>
          <ol class="dx-agg-list" data-dx-measures=""></ol>
          <button class="btn" data-variant="ghost" data-size="sm" type="button" data-dx-add-measure="">
            <Icon name="plus" />
            <span>{t("add-measure")}</span>
          </button>
        </fieldset>
      </div>
      <div class="dx-q-row">
        <label class="dx-q-label" for="dx-agg-order">
          <Icon name="arrow-down-wide-narrow" />
          <span>{t("l-order")}</span>
        </label>
        <select class="select" id="dx-agg-order" name="order" data-size="sm">
          <option value="measure">{t("o-by-measure")}</option>
          <option value="key">{t("o-by-key")}</option>
        </select>
        <label class="dx-q-label" for="dx-agg-limit">
          <Icon name="hash" />
          <span>{t("l-groups")}</span>
        </label>
        <select class="select" id="dx-agg-limit" name="limit" data-size="sm">
          <option>10</option>
          <option selected>50</option>
          <option>200</option>
          <option>1000</option>
        </select>
        <label class="dx-q-label" for="dx-agg-zone">
          <Icon name="globe" />
          <span>{t("l-zone")}</span>
        </label>
        <input class="input dx-mono dx-zone" id="dx-agg-zone" name="zone" list="dx-zones" value="UTC" spellcheck="false" autocomplete="off" data-size="sm" />
        <datalist id="dx-zones">
          {[...ZONES].map((z) => (
            <option value={z}></option>
          ))}
        </datalist>
        <span class="flex-1"></span>
        <button class="btn" data-size="sm" type="submit">
          <Icon name="play" />
          <span>{t("run")}</span>
        </button>
      </div>
    </form>
    <div data-dx-agg-result=""></div>
    <div class="dx-idx-empty" data-dx-agg-empty="">
      <section class="mk-empty-state" aria-labelledby="dx-agg-empty-title">
        <span class="mk-empty-state-icon" aria-hidden="true">
          <Icon name="chart-column" />
        </span>
        <h2 class="mk-empty-state-title" id="dx-agg-empty-title">
          {t("agg-empty-title")}
        </h2>
        <p class="mk-empty-state-text">{t("agg-empty-text")}</p>
      </section>
    </div>
  </div>
);

/** The builder in MongoDB's pipeline language - the pipeline dialog starts from it (pipeline.ts reads it back). */
export function pipelineText(spec: Omit<AggregateSpec, "groupBy"> & { filter: string; groupBy: KeySpec[]; order: string; limit: number }) {
  const ref = (f: string) => `'$${f}'`;
  const name = (f: string) => f.replace(/\./g, "_");
  const zone = spec.timeZone ? `, timezone: '${spec.timeZone}'` : "";
  const PART_OP: Record<string, string> = { hourOfDay: "$hour", weekday: "$isoDayOfWeek", dayOfMonth: "$dayOfMonth", monthOfYear: "$month", dayOfYear: "$dayOfYear", isoWeek: "$isoWeek" };
  const keyExpr = (k: KeySpec) =>
    k.by === "lower"
      ? `{ $toLower: ${ref(k.field)} }`
      : k.by === "upper"
        ? `{ $toUpper: ${ref(k.field)} }`
        : (DATE_UNITS as readonly string[]).includes(k.by ?? "")
          ? `{ $dateTrunc: { date: ${ref(k.field)}, unit: '${k.by}'${(k.bin ?? 0) > 1 ? `, binSize: ${k.bin}` : ""}${k.by === "week" ? `, startOfWeek: '${k.weekStart ?? "monday"}'` : ""}${zone} } }`
          : PART_OP[k.by ?? ""]
            ? `{ ${PART_OP[k.by!]}: ${zone ? `{ date: ${ref(k.field)}${zone} }` : ref(k.field)} }`
            : ref(k.field);
  const alias = (m: MeasureSpec) => (m.field ? `${m.op}_${name(m.field)}` : m.op);
  const acc = (m: MeasureSpec) =>
    m.op === "count"
      ? m.field
        ? `{ $sum: { $cond: [{ $gt: [${ref(m.field)}, null] }, 1, 0] } }`
        : "{ $sum: 1 }"
      : m.op === "countDistinct" || m.op === "distinct"
        ? `{ $addToSet: ${ref(m.field!)} }`
        : m.op === "median"
          ? `{ $median: { input: ${ref(m.field!)}, method: 'approximate' } }`
          : /^p\d\d$/.test(m.op)
            ? `{ $percentile: { input: ${ref(m.field!)}, p: [0.${m.op.slice(1)}], method: 'approximate' } }`
            : `{ $${m.op}: ${ref(m.field!)} }`;
  const stages: string[] = [];
  if (spec.filter.trim()) stages.push(`{ $match: ${spec.filter.trim()} }`);
  for (const k of spec.groupBy) if (k.by === "each") stages.push(`{ $unwind: ${ref(k.field)} }`);
  const id = spec.groupBy.length ? `{ ${spec.groupBy.map((k) => `${name(k.field)}: ${keyExpr(k)}`).join(", ")} }` : "null";
  stages.push(`{ $group: { _id: ${id}, ${spec.measures.map((m) => `${alias(m)}: ${acc(m)}`).join(", ")} } }`);
  const sets = spec.measures
    .filter((m) => m.op === "countDistinct" || m.op === "distinct")
    .map((m) => (m.op === "countDistinct" ? `${alias(m)}: { $size: '$${alias(m)}' }` : `${alias(m)}: { $sortArray: { input: '$${alias(m)}', sortBy: 1 } }`));
  if (sets.length) stages.push(`{ $set: { ${sets.join(", ")} } }`);
  const first = spec.measures[0]!;
  stages.push(
    spec.order === "key" && spec.groupBy.length ? `{ $sort: { '_id.${name(spec.groupBy[0]!.field)}': 1 } }` : `{ $sort: { ${alias(first)}: ${first.op === "distinct" ? 1 : -1} } }`,
  );
  stages.push(`{ $limit: ${spec.limit} }`);
  return `[\n  ${stages.join(",\n  ")}\n]`;
}

export function mountAgg(ctx: Ctx) {
  const { root, scope, signal } = ctx;
  const form = root.querySelector<HTMLFormElement>("[data-dx-agg]")!;
  const keysEl = form.querySelector<HTMLElement>("[data-dx-keys]")!;
  const measuresEl = form.querySelector<HTMLElement>("[data-dx-measures]")!;
  const out = root.querySelector<HTMLElement>("[data-dx-agg-result]")!;
  const empty = root.querySelector<HTMLElement>("[data-dx-agg-empty]")!;
  const el = <T extends Element>(name: string) => form.elements.namedItem(name) as unknown as T;
  const typeOfField = (path: string) => ctx.fields.find((x) => x.path === path)?.type;
  ctx.suggest.bind(el<HTMLInputElement>("filter"));

  const FieldInput = ({ value, label, placeholder }: { value: string; label: string; placeholder: string }) => (
    <input class="input dx-mono" data-size="sm" data-dx-complete="field" spellcheck="false" autocomplete="off" value={value} placeholder={placeholder} aria-label={label} />
  );
  const Remove = () => (
    <button class="btn" data-variant="ghost" data-size="icon-sm" type="button" data-dx-remove="" aria-label={t("remove-row")}>
      <Icon name="x" />
    </button>
  );
  const keyOptions = (type: string | undefined, chosen: string) =>
    byFor(type).map((b) => (
      <option value={b} selected={b === chosen}>
        {byName(b)}
      </option>
    ));
  const opOptions = (type: string | undefined, chosen: string) =>
    OPS.map((o) => (
      <option value={o} selected={o === chosen} disabled={!opsFor(type).includes(o)}>
        {opName(o, type)}
      </option>
    ));
  const row = (content: unknown, attrs: Record<string, string>) => {
    const li = document.createElement("li");
    li.className = "dx-agg-row";
    for (const [k, v] of Object.entries(attrs)) li.setAttribute(k, v);
    morph(li, content as never);
    li.querySelectorAll<HTMLInputElement>("input").forEach((i) => ctx.suggest.bind(i));
    return li;
  };
  // a pasted pipeline's bin (every 15 minutes) and week start stay on the row until its unit changes
  function addKey(field = "", by: string = "value", extra: { bin?: number; weekStart?: string } = {}) {
    const type = field ? typeOfField(field) : undefined;
    const li = row(
      <>
        <FieldInput value={field} label={t("key-field")} placeholder={t("field-ph")} />
        <select class="select" data-size="sm" aria-label={t("groups-by")}>
          {keyOptions(type, by)}
        </select>
        <Remove />
      </>,
      { "data-dx-key": "", ...((extra.bin ?? 0) > 1 ? { "data-dx-bin": String(extra.bin) } : {}), ...(extra.weekStart ? { "data-dx-week-start": extra.weekStart } : {}) },
    );
    keysEl.append(li);
    return li;
  }
  function addMeasure(op: string = "count", field = "") {
    const type = field ? typeOfField(field) : undefined;
    const li = row(
      <>
        <select class="select" data-size="sm" aria-label={t("measure-op")}>
          {opOptions(type, op)}
        </select>
        <FieldInput value={field} label={t("measure-field")} placeholder={op === "count" ? t("documents-ph") : t("field-ph")} />
        <Remove />
      </>,
      { "data-dx-measure": "" },
    );
    measuresEl.append(li);
    return li;
  }
  // a field's type decides how it groups and what measures it
  function refreshRow(li: HTMLElement) {
    const input = li.querySelector("input")!;
    const select = li.querySelector("select")!;
    const type = input.value.trim() ? typeOfField(input.value.trim()) : undefined;
    if (li.hasAttribute("data-dx-key")) {
      const keep = byFor(type).includes(select.value as GroupBy) ? select.value : byFor(type)[0]!;
      morph(select, keyOptions(type, keep));
      select.value = keep;
    } else {
      const keep = opsFor(type).includes(select.value as MeasureOp) ? select.value : "count";
      morph(select, opOptions(type, keep));
      select.value = keep;
      input.placeholder = keep === "count" ? t("documents-ph") : t("field-ph");
    }
  }
  form.addEventListener(
    "change",
    (e) => {
      const target = e.target as HTMLElement;
      const li = target.closest<HTMLElement>(".dx-agg-row");
      if (!li) return;
      if (target.matches("select")) {
        li.removeAttribute("data-dx-bin");
        li.removeAttribute("data-dx-week-start");
      }
      refreshRow(li);
    },
    { signal },
  );
  form.addEventListener("click", (e) => (e.target as HTMLElement).closest("[data-dx-remove]")?.closest(".dx-agg-row")?.remove(), { signal });
  form.querySelector("[data-dx-add-key]")!.addEventListener("click", () => addKey().querySelector("input")!.focus(), { signal });
  form.querySelector("[data-dx-add-measure]")!.addEventListener("click", () => addMeasure().querySelector("select")!.focus(), { signal });
  function reset() {
    keysEl.replaceChildren();
    measuresEl.replaceChildren();
    addKey();
    addMeasure("count");
    el<HTMLInputElement>("zone").value = "UTC";
    out.replaceChildren();
    empty.hidden = false;
  }
  const rowsOf = (list: HTMLElement) =>
    [...list.querySelectorAll<HTMLElement>(".dx-agg-row")].map((li) => ({
      field: li.querySelector("input")!.value.trim(),
      choice: li.querySelector("select")!.value,
      ...(li.dataset.dxBin ? { bin: Number(li.dataset.dxBin) } : {}),
      ...(li.dataset.dxWeekStart ? { weekStart: li.dataset.dxWeekStart } : {}),
    }));
  const zone = () => el<HTMLInputElement>("zone").value.trim() || "UTC";
  const spec = () => ({
    filter: el<HTMLInputElement>("filter").value,
    groupBy: rowsOf(keysEl)
      .filter((r) => r.field)
      .map((r) => ({ field: r.field, by: r.choice as GroupBy, ...(r.bin ? { bin: r.bin } : {}), ...(r.weekStart ? { weekStart: r.weekStart as KeySpec["weekStart"] } : {}) })),
    measures: rowsOf(measuresEl).map((r) => ({ op: r.choice as MeasureOp, ...(r.field ? { field: r.field } : {}) })),
    order: el<HTMLSelectElement>("order").value as "measure" | "key",
    limit: Number(el<HTMLSelectElement>("limit").value),
    ...(zone() !== "UTC" ? { timeZone: zone() } : {}),
  });

  // -- the result: the groups' dates read in the zone they were grouped in
  let shownZone = "UTC";
  const fmtDate = (d: Date, opts: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat(lang(), { timeZone: shownZone, ...opts }).format(d);
  // an ISO weekday (1 = Monday) or a month (1-12) by its name: 2024-01-01 was a Monday
  const weekdayName = (n: number) => new Intl.DateTimeFormat(lang(), { weekday: "long", timeZone: "UTC" }).format(Date.UTC(2024, 0, n));
  const monthName = (n: number) => new Intl.DateTimeFormat(lang(), { month: "long", timeZone: "UTC" }).format(Date.UTC(2024, n - 1, 1));
  const showKey = (v: unknown, by?: string) => {
    if (v === null || v === undefined) return <span class="dx-none">{t("no-value")}</span>;
    if (typeof v === "number" && by === "hourOfDay") return `${String(v).padStart(2, "0")}:00`;
    if (typeof v === "number" && by === "weekday") return weekdayName(v);
    if (typeof v === "number" && by === "monthOfYear") return monthName(v);
    if (v instanceof Date)
      return by === "year"
        ? fmtDate(v, { year: "numeric" })
        : by === "quarter"
          ? `Q${Math.ceil(Number(fmtDate(v, { month: "numeric" })) / 3)} ${fmtDate(v, { year: "numeric" })}`
          : by === "month"
            ? fmtDate(v, { month: "long", year: "numeric" })
            : by === "week"
              ? t("week-of", { day: fmtDate(v, { dateStyle: "medium" }) })
              : by === "hour" || by === "minute"
                ? fmtDate(v, { dateStyle: "medium", timeStyle: "short" })
                : fmtDate(v, { dateStyle: "medium" });
    return typeof v === "object" ? stringify(v, 0) : String(v);
  };
  const showValue = (v: unknown) =>
    Array.isArray(v) ? (
      <span class="dx-values">
        {v.slice(0, 8).map((x) => (
          <span class="badge" data-variant="secondary">
            {showKey(x)}
          </span>
        ))}
        {v.length > 8 ? <span class="dx-none">+{v.length - 8}</span> : null}
      </span>
    ) : v instanceof Date ? (
      fmtDate(v, { dateStyle: "medium" })
    ) : typeof v === "number" ? (
      fmt(Math.round(v * 100) / 100)
    ) : v === null || v === undefined ? (
      "-"
    ) : (
      String(v)
    );
  const keyHead = (k: KeySpec) =>
    k.by === "value"
      ? k.field
      : `${k.field} · ${(k.bin ?? 0) > 1 ? t("every", { n: k.bin!, unit: byName(k.by!) }) : byName(k.by!)}${k.weekStart ? ` (${t("week-from", { day: weekdayName(WEEKDAYS.indexOf(k.weekStart) + 1) })})` : ""}`;
  const measureHead = (m: MeasureSpec) => (m.field ? `${t(("opn-" + m.op) as "opn-count")}(${m.field})` : t(("opn-" + m.op) as "opn-count"));

  async function runAgg() {
    ctx.suggest.close();
    empty.hidden = true;
    const s = spec();
    if (!s.measures.length) s.measures = [{ op: "count" }];
    try {
      if (!ZONES.has(zone())) throw new Error(t("unknown-zone", { zone: zone() }));
      const r = await call("aggregate", scope, s);
      if (signal.aborted) return;
      shownZone = s.timeZone ?? "UTC";
      const numeric = r.rows.every((x) => typeof x.values[0] === "number" || x.values[0] === null);
      const max = Math.max(1, ...r.rows.map((x) => Math.abs(Number(x.values[0]) || 0)));
      morph(
        out,
        <>
          <div class="table-container">
            <table class="table" data-size="sm" data-dx-agg-table="">
              <thead class="table-header">
                <tr class="table-row">
                  {s.groupBy.length ? s.groupBy.map((k) => <th class="table-head">{keyHead(k)}</th>) : <th class="table-head"></th>}
                  {s.measures.map((m, i) => (
                    <th class="table-head" style={i === 0 && numeric ? "text-align:right" : undefined}>
                      {measureHead(m)}
                    </th>
                  ))}
                  {numeric ? <th class="table-head">{t("share")}</th> : null}
                </tr>
              </thead>
              <tbody class="table-body">
                {r.rows.map((x) => (
                  <tr class="table-row">
                    {(s.groupBy.length ? x.keys.map((k, i) => showKey(k, s.groupBy[i]!.by)) : [t("total")]).map((k) => (
                      <td class="table-cell">{k}</td>
                    ))}
                    {x.values.map((v) => (
                      <td class="table-cell" style={typeof v === "number" ? "text-align:right;font-variant-numeric:tabular-nums" : undefined}>
                        {showValue(v)}
                      </td>
                    ))}
                    {numeric ? (
                      <td class="table-cell">
                        <div class="dx-bars">
                          <progress class="progress" max={String(max)} value={String(Math.abs(Number(x.values[0]) || 0))}></progress>
                        </div>
                      </td>
                    ) : null}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p class="dx-hint" data-dx-agg-hint="">
            {t("groups-shown", { n: fmt(r.rows.length), all: fmt(r.groups ?? r.rows.length), ms: r.ms })}
          </p>
        </>,
      );
    } catch (error) {
      morph(
        out,
        <div class="alert" data-variant="destructive" role="alert">
          <div class="alert-content">
            <p class="alert-description">{(error as Error).message}</p>
          </div>
        </div>,
      );
    }
  }
  form.addEventListener("submit", (e) => (e.preventDefault(), void runAgg()), { signal });

  // a pasted MongoDB pipeline: the builder's rows, then a run (an error stays in the dialog)
  form.querySelector("[data-dx-pipeline-open]")!.addEventListener(
    "click",
    () => {
      const s = spec();
      pipelineDialog(s.measures.length ? pipelineText(s) : null, (text) => {
        const p = fromPipeline(parsePipeline(text));
        el<HTMLInputElement>("filter").value = p.filter;
        keysEl.replaceChildren();
        measuresEl.replaceChildren();
        for (const k of p.groupBy) addKey(k.field, k.by ?? "value", k);
        for (const m of p.measures) addMeasure(m.op, m.field ?? "");
        el<HTMLInputElement>("zone").value = p.timeZone ?? "UTC";
        if (!p.groupBy.length) addKey();
        el<HTMLSelectElement>("order").value = p.order;
        const limit = el<HTMLSelectElement>("limit");
        if (![...limit.options].some((o) => o.value === String(p.limit))) limit.append(new Option(fmt(p.limit), String(p.limit)));
        limit.value = String(p.limit);
        form.requestSubmit();
      });
    },
    { signal },
  );
  reset();
  return { reset };
}
