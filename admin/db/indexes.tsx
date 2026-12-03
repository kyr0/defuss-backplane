/** VERIFIED: a throwaway Playwright probe against a fresh daemon (2026-11-30) created and dropped an index. The Indexes
 * tab, as defuss-shadcn's explorer has it: a form that creates an index from "status, createdAt:-1" (a field per
 * comma, `:-1` descending, optionally unique), the definitions with a drop per index, or the empty state that says
 * every query scans. */
import { morph } from "defuss-morph";
import { Icon } from "../core/icons.tsx";
import type { Ctx } from "./context.ts";
import { confirmDialog, departureOk } from "./dialogs.tsx";
import { call, say, sayError } from "./explorer.tsx";
import { t } from "./text.ts";

export const IdxPanel = () => (
  <div class="tab-content" role="tabpanel" id="dx-p-idx" aria-labelledby="dx-tab-idx" tabindex="0" hidden>
    <form class="dx-query" data-dx-index-form="" autocomplete="off">
      <div class="dx-q-row">
        <label class="dx-q-label" for="dx-idx-name">
          <Icon name="tag" />
          <span>{t("l-name")}</span>
        </label>
        <input class="input dx-mono" id="dx-idx-name" name="name" required pattern="[A-Za-z][A-Za-z0-9_\-]{0,63}" placeholder="byStatus" data-size="sm" />
        <label class="dx-q-label" for="dx-idx-fields">
          <Icon name="list" />
          <span>{t("l-fields")}</span>
        </label>
        <input class="input dx-mono" id="dx-idx-fields" name="fields" required placeholder="status, createdAt:-1" data-size="sm" data-dx-complete="field" />
        <div class="flex items-center gap-2">
          <input class="switch" type="checkbox" role="switch" id="dx-idx-unique" name="unique" />
          <label class="label" for="dx-idx-unique">
            {t("l-unique")}
          </label>
        </div>
        <button class="btn" data-size="sm" type="submit">
          <Icon name="plus" />
          <span>{t("create-index")}</span>
        </button>
      </div>
    </form>
    <div class="dx-indexes" data-dx-indexes=""></div>
    <div class="dx-idx-empty" data-dx-idx-empty="" hidden>
      <section class="mk-empty-state" aria-labelledby="dx-idx-empty-title">
        <span class="mk-empty-state-icon" aria-hidden="true">
          <Icon name="key-round" />
        </span>
        <h2 class="mk-empty-state-title" id="dx-idx-empty-title">
          {t("idx-empty-title")}
        </h2>
        <p class="mk-empty-state-text">{t("idx-empty-text")}</p>
      </section>
    </div>
  </div>
);

export function mountIndexes(ctx: Ctx) {
  const { root, scope, signal } = ctx;
  const box = root.querySelector<HTMLElement>("[data-dx-indexes]")!;
  const form = root.querySelector<HTMLFormElement>("[data-dx-index-form]")!;
  const el = <T,>(name: string) => form.elements.namedItem(name) as T;
  ctx.suggest.bind(el<HTMLInputElement>("fields"));

  async function render() {
    const list = await call("indexes", scope);
    if (signal.aborted) return;
    morph(
      box,
      list.length ? (
        <div class="table-container">
          <table class="table" data-size="sm" data-dx-index-table="">
            <thead class="table-header">
              <tr class="table-row">
                <th class="table-head">{t("idx-name")}</th>
                <th class="table-head">{t("idx-fields")}</th>
                <th class="table-head">{t("idx-unique")}</th>
                <th class="table-head"></th>
              </tr>
            </thead>
            <tbody class="table-body">
              {list.map((i) => (
                <tr class="table-row">
                  <td class="table-cell">
                    <code>{i.name}</code>
                  </td>
                  <td class="table-cell">
                    <code>{i.fields.map((f, k) => ((i as { order?: string[] }).order?.[k] === "desc" ? `${f}:-1` : f)).join(", ")}</code>
                  </td>
                  <td class="table-cell">{(i as { unique?: boolean }).unique ? "✓" : ""}</td>
                  <td class="table-cell" style="text-align:right">
                    <button class="btn" data-variant="destructive" data-size="xs" type="button" data-dx-drop-index={i.name}>
                      <Icon name="trash-2" />
                      {t("idx-drop")}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null,
    );
    root.querySelector<HTMLElement>("[data-dx-idx-empty]")!.hidden = list.length > 0;
  }
  box.addEventListener(
    "click",
    async (e) => {
      const b = (e.target as HTMLElement).closest<HTMLElement>("[data-dx-drop-index]");
      if (!b) return;
      const name = b.dataset.dxDropIndex!;
      if (!(await departureOk(ctx.route))) return;
      if (!(await confirmDialog(t("drop-index-title", { name }), t("drop-index-text")))) return;
      try {
        await call("dropIndex", scope, name);
        say(t("index-dropped", { name }));
        await render();
        void ctx.refreshCounts();
      } catch (error) {
        sayError(error);
      }
    },
    { signal },
  );
  form.addEventListener(
    "submit",
    async (e) => {
      e.preventDefault();
      const parts = el<HTMLInputElement>("fields")
        .value.split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      const fields = parts.map((p) => p.split(":")[0]!.trim());
      const order = parts.map((p) => (/:\s*-1$/.test(p) ? "desc" : "asc")) as ("asc" | "desc")[];
      const name = el<HTMLInputElement>("name").value.trim();
      if (!(await departureOk(ctx.route))) return;
      try {
        await call("createIndex", scope, { name, fields, ...(order.includes("desc") ? { order } : {}), unique: el<HTMLInputElement>("unique").checked });
        say(t("index-created", { name }));
        form.reset();
        await render();
        void ctx.refreshCounts();
      } catch (error) {
        sayError(error);
      }
    },
    { signal },
  );
  return { render: () => render().catch(sayError) };
}
