/** VERIFIED: scripts/e2e-admin.ts clicks grid rows and reads the Details panel. The console's Details panel, east of
 * the page: a row clicked in any grid (core/parts.tsx `fill`) shows its record here, read-only, as a Property Grid when
 * the record is flat and as a Property Tree when it holds nested objects or arrays. Why a panel instead of a column of
 * JSON text: nested data stays readable at any depth, and the grid keeps only the columns one scans. The panel starts
 * folded, opens with a record shown, and empties and folds again on a new page, as its record belongs to the old one. */
import { morph } from "defuss-morph";
import { ui } from "./env.ts";
import { strings } from "./text.ts";

const t = strings(
  { empty: "Click a row to see its details here.", value: "value" },
  { empty: "Klicke eine Zeile an, um hier ihre Details zu sehen.", value: "Wert" },
);

type Shadcn = {
  panel: { restore(el: HTMLElement): unknown; minimize(el: HTMLElement): unknown };
  propertyTree: { configure(el: HTMLElement, options: Record<string, unknown>): void };
  propertyGrid: { configure(el: HTMLElement, options: Record<string, unknown>): void };
};
const S = (ui as unknown as { shadcn: Shadcn }).shadcn;
const panel = () => document.querySelector<HTMLElement>("#console-details");
const body = () => document.querySelector<HTMLElement>("[data-details]");

/** A value whose fields hold objects or arrays with something in them (a Date is a value, an empty list is nothing to
 * unfold): a tree shows it, a grid shows a flat one. */
export function nested(value: unknown) {
  if (!value || typeof value !== "object") return false;
  return Object.values(value as Record<string, unknown>).some(
    (v) => v !== null && typeof v === "object" && !(v instanceof Date) && (v instanceof Map || v instanceof Set ? v.size > 0 : Object.keys(v).length > 0),
  );
}

/** Shows `value` under `title` in the Details panel, and opens the panel. */
export function showDetails(title: string, value: unknown) {
  const box = body();
  const host = panel();
  if (!box || !host) return;
  host.querySelector("[data-details-title]")!.textContent = title ? " · " + title : "";
  const record = value !== null && typeof value === "object" ? value : { [t("value")]: value };
  if (nested(record)) {
    // A fresh element each time: the runtime builds rows inside it, which a morph of the old one would fight.
    box.replaceChildren();
    morph(box, <div class="property-tree" data-readonly="" data-frame="none" data-hide-root="" data-details-tree="" aria-label={title}></div>);
    S.propertyTree.configure(box.firstElementChild as HTMLElement, { value: structuredClone(record) });
  } else {
    box.replaceChildren();
    morph(box, <div class="property-grid" data-details-grid="" aria-label={title}></div>);
    S.propertyGrid.configure(box.firstElementChild as HTMLElement, { source: structuredClone(record), getEditorFn: () => false });
  }
  if (host.hasAttribute("data-minimized")) S.panel.restore(host);
}

/** Empties and folds the panel: the page changed, so the record it showed belongs to the old one, and an empty panel
 * would only narrow the new page. The next clicked row opens it again. */
export function clearDetails() {
  const box = body();
  const host = panel();
  if (!box || !host) return;
  if (!host.hasAttribute("data-minimized")) S.panel.minimize(host);
  panel()!.querySelector("[data-details-title]")!.textContent = "";
  box.replaceChildren();
  morph(box, <p class="console-muted console-details-empty">{t("empty")}</p>);
}
