/** VERIFIED: a throwaway Playwright probe against a fresh daemon (2026-11-30) read both views, As of on a tracked
 * collection and its refusal on an untracked one. The Schema tab, as defuss-shadcn's explorer has it: the Fields view
 * (a sample's paths, their types and how often they appear, explorer.schema) or the JSON Schema view (defuss-db's
 * analyzeSchema over a sample spread across the collection, explorer.jsonSchema), whose As of reads the collection at
 * a past time when it tracks history. Reading the Fields view also refreshes the fields the suggestions and the
 * builder use. */
import { morph } from "defuss-morph";
import { Icon } from "../core/icons.tsx";
import { asFields, type Ctx } from "./context.ts";
import { call, copyText } from "./explorer.tsx";
import { highlight } from "./format.tsx";
import { fmt, t } from "./text.ts";

export const SchemaPanel = () => (
  <div class="tab-content" role="tabpanel" id="dx-p-schema" aria-labelledby="dx-tab-schema" tabindex="0" hidden>
    <div class="dx-results-bar">
      <div class="toggle-group" role="group" data-type="single" aria-label={t("schema-view")} data-dx-schema-views="">
        <button class="toggle" data-size="sm" aria-pressed="true" value="fields" type="button">
          <Icon name="list-tree" />
          <span>{t("sv-fields")}</span>
        </button>
        <button class="toggle" data-size="sm" aria-pressed="false" value="json" type="button">
          <Icon name="braces" />
          <span>{t("sv-json")}</span>
        </button>
      </div>
      <span class="flex-1"></span>
      <label class="dx-q-label" for="dx-schema-at" data-dx-schema-at-label="" hidden>
        <Icon name="history" />
        <span>{t("l-at")}</span>
      </label>
      <input class="input dx-schema-at" type="datetime-local" step="1" id="dx-schema-at" data-size="sm" data-dx-schema-at="" hidden />
    </div>
    <div class="alert" data-variant="destructive" role="alert" data-dx-schema-error="" hidden>
      <div class="alert-content">
        <p class="alert-description" data-dx-schema-error-text=""></p>
      </div>
    </div>
    <div data-dx-schema=""></div>
    <div class="dx-foot" role="status">
      <Icon name="info" />
      <span class="dx-hint" data-dx-schema-hint=""></span>
    </div>
  </div>
);

const show = (v: unknown) => (v instanceof Date ? v.toISOString().slice(0, 10) : typeof v === "bigint" ? `${v}n` : JSON.stringify(v));

export function mountSchema(ctx: Ctx) {
  const { root, scope, signal } = ctx;
  const q = <T extends Element = HTMLElement>(sel: string) => root.querySelector<T>(sel)!;
  const box = q("[data-dx-schema]");
  const hint = q("[data-dx-schema-hint]");
  const at = q<HTMLInputElement>("[data-dx-schema-at]");
  let view: "fields" | "json" = "fields";
  let schemaText = "";

  async function render() {
    const json = view === "json";
    for (const el of root.querySelectorAll<HTMLElement>("[data-dx-schema-at], [data-dx-schema-at-label]")) el.hidden = !json;
    q("[data-dx-schema-error]").hidden = true;
    if (json) return renderJson();
    const s = await call("schema", scope, 500);
    if (signal.aborted) return;
    ctx.fields = asFields(s);
    hint.textContent = t("sampled", { n: fmt(s.sampled) });
    morph(
      box,
      <div class="table-container">
        <table class="table" data-size="sm" data-dx-schema-table="">
          <thead class="table-header">
            <tr class="table-row">
              <th class="table-head">{t("field")}</th>
              <th class="table-head">{t("types")}</th>
              <th class="table-head">{t("presence")}</th>
              <th class="table-head">{t("examples")}</th>
            </tr>
          </thead>
          <tbody class="table-body">
            {s.fields.map((f) => (
              <tr class="table-row">
                <td class="table-cell">
                  <code>{f.path}</code>
                </td>
                <td class="table-cell">
                  {Object.entries(f.types).map(([type, n]) => (
                    <>
                      <span class="badge" data-variant="secondary" title={fmt(n)}>
                        {type}
                      </span>{" "}
                    </>
                  ))}
                </td>
                <td class="table-cell">
                  <div class="dx-bars">
                    <progress class="progress" max={String(s.sampled)} value={String(f.count)}></progress>
                    <span>{Math.round((f.count / Math.max(1, s.sampled)) * 100)} %</span>
                  </div>
                </td>
                <td class="table-cell">
                  <code>{f.examples.map(show).join(", ")}</code>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>,
    );
  }
  async function renderJson() {
    const when = at.value ? new Date(at.value) : null;
    let r: Awaited<ReturnType<typeof call<"jsonSchema">>>;
    try {
      r = await call("jsonSchema", scope, { sample: 1000, ...(when && !Number.isNaN(when.getTime()) ? { at: when.toISOString() } : {}) });
    } catch (error) {
      const message = (error as Error).message;
      q("[data-dx-schema-error-text]").textContent = /history is disabled/i.test(message) ? t("schema-no-history") : message;
      q("[data-dx-schema-error]").hidden = false;
      box.replaceChildren();
      hint.textContent = "";
      return;
    }
    if (signal.aborted) return;
    schemaText = JSON.stringify(r.schema, null, 2);
    const stamp = r.at ? new Date(r.at).toISOString().replace("T", " ").slice(0, 19) + " UTC" : "";
    hint.textContent = t("schema-sampled", { n: fmt(r.sampled), t: fmt(r.total), at: stamp ? t("schema-at", { at: stamp }) : "" });
    box.replaceChildren();
    morph(
      box,
      <div class="dx-json-view">
        <div class="dx-json-bar" role="toolbar" aria-label="JSON Schema">
          <span>{t("schema-json", { n: fmt(r.sampled), t: fmt(r.total) })}</span>
          <button class="btn" data-variant="ghost" data-size="xs" type="button" data-dx-copy-schema="">
            <Icon name="copy" />
            {t("copy-all")}
          </button>
        </div>
        <pre class="dx-json" data-dx-json-schema="">
          {highlight(schemaText)}
        </pre>
      </div>,
    );
  }
  const views = q("[data-dx-schema-views]");
  views.addEventListener(
    "click",
    async (e) => {
      const b = (e.target as HTMLElement).closest<HTMLButtonElement>("button[value]");
      if (!b) return;
      view = b.value as typeof view;
      for (const x of views.querySelectorAll("button")) x.setAttribute("aria-pressed", String(x === b));
      box.replaceChildren();
      await render().catch(showError);
    },
    { signal },
  );
  at.addEventListener("change", () => void render().catch(showError), { signal });
  box.addEventListener("click", (e) => (e.target as HTMLElement).closest("[data-dx-copy-schema]") && void copyText(schemaText), { signal });
  function showError(error: unknown) {
    q("[data-dx-schema-error-text]").textContent = (error as Error).message;
    q("[data-dx-schema-error]").hidden = false;
  }
  return { render: () => render().catch(showError), clear: () => (box.replaceChildren(), (hint.textContent = "")) };
}
