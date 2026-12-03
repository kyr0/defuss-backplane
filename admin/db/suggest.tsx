/** VERIFIED: a throwaway Playwright probe against a fresh daemon (2026-11-30) typed `{ sta` into the filter, took
 * `status` with Tab and a sampled value with a click, and saw the syntax line name an unfinished filter. The query
 * fields' suggestions, as the explorer drew them: one list (`#dx-ac`, a manual popover anchored to the field being
 * typed in) fed by complete.ts at the caret, a field's values from a sample (`explorer.values`), braces and quotes
 * that close themselves, and the syntax checked when typing pauses. Ctrl+Space opens the list, Tab or Enter takes one,
 * Ctrl+Enter submits the field's form. */
import { morph } from "defuss-morph";
import { parseDocument } from "defuss-db/mongo";
import { type Completion, complete, type CompletionMode, type FieldInfo, type Suggestion } from "./complete.ts";
import { t } from "./text.ts";

const KIND_MARK = { field: "F", operator: "$", value: "=", snippet: "{}" } as const;
const PAIRS: Record<string, string> = { "{": "}", "[": "]", "(": ")", "'": "'", '"': '"' };
const opDetail = (s: Suggestion) => {
  if (s.kind === "snippet") return t("kind-snippet");
  if (s.kind === "operator") return t(("op-" + s.label) as "op-$eq") || s.detail;
  return s.detail;
};

export type Suggester = { bind(input: HTMLInputElement): void; close(): void };

/** The suggestions of the fields `bind` is given. `syntax` names a query field's syntax error under `form`. */
export function suggester(
  ac: HTMLElement,
  options: { fields: () => FieldInfo[]; values: (field: string) => Promise<unknown[]>; form: HTMLFormElement | null; syntax: HTMLElement | null; signal: AbortSignal },
): Suggester {
  const { signal } = options;
  let acInput: HTMLInputElement | null = null;
  let state: { completion: Completion; active: number } | null = null;
  const canvas = document.createElement("canvas").getContext("2d");
  // where a position of the field's text is, in px from its left edge (the list opens there)
  const caretX = (input: HTMLInputElement, pos: number) => {
    const cs = getComputedStyle(input);
    if (!canvas) return 0;
    canvas.font = `${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
    return canvas.measureText(input.value.slice(0, pos)).width + parseFloat(cs.paddingLeft) - input.scrollLeft;
  };
  const open = () => ac.matches(":popover-open");
  function close() {
    state = null;
    if (ac.isConnected && open()) ac.hidePopover();
    if (acInput) {
      acInput.setAttribute("aria-expanded", "false");
      acInput.removeAttribute("aria-activedescendant");
    }
  }
  function paint() {
    if (!state || !acInput) return;
    const { completion: c, active } = state;
    morph(
      ac,
      c.items.map((s, i) => (
        <div class="dx-ac-item" role="option" id={"dx-ac-" + i} data-kind={s.kind} aria-selected={String(i === active)}>
          <span class="dx-ac-kind" aria-hidden="true">
            {KIND_MARK[s.kind]}
          </span>
          <span class="dx-ac-label">{s.label}</span>
          {s.detail || s.kind === "snippet" ? <span class="dx-ac-detail">{opDetail(s) ?? ""}</span> : null}
        </div>
      )),
    );
    acInput.setAttribute("aria-activedescendant", "dx-ac-" + active);
    ac.querySelector("#dx-ac-" + active)?.scrollIntoView({ block: "nearest" });
  }
  const valueCache = new Map<string, Promise<unknown[]>>();
  const valuesOf = (field: string) => {
    if (!valueCache.has(field)) valueCache.set(field, options.values(field).catch(() => []));
    return valueCache.get(field)!;
  };
  async function update(input: HTMLInputElement, force = false) {
    const mode = input.dataset.dxComplete as CompletionMode;
    const caret = input.selectionStart ?? input.value.length;
    let c = complete(input.value, caret, mode, options.fields());
    if (c.context === "value" && mode === "filter" && c.field) {
      const values = await valuesOf(c.field);
      // the reader moved on while the values came
      if (document.activeElement !== input || input.selectionStart !== caret) return;
      c = complete(input.value, caret, mode, options.fields(), values);
    }
    // nothing fits, or the one suggestion is what is typed already
    if (!c.items.length || (!force && c.items.length === 1 && c.items[0]!.insert === input.value.slice(c.from, c.to))) return close();
    if (acInput && acInput !== input) acInput.style.removeProperty("anchor-name");
    acInput = input;
    input.style.setProperty("anchor-name", "--dx-ac");
    ac.style.setProperty("--dx-ac-x", `${Math.max(0, Math.min(caretX(input, c.from), input.clientWidth - 200))}px`);
    state = { completion: c, active: 0 };
    paint();
    if (!open()) ac.showPopover();
    input.setAttribute("aria-expanded", "true");
  }
  function accept(i = state?.active ?? 0) {
    const input = acInput;
    const c = state?.completion;
    const s = c?.items[i];
    if (!input || !c || !s) return false;
    input.value = input.value.slice(0, c.from) + s.insert + input.value.slice(c.to);
    const pos = c.from + (s.caret ?? s.insert.length);
    input.setSelectionRange(pos, pos);
    close();
    input.dispatchEvent(new Event("change", { bubbles: true }));
    validate(input);
    // a key or an operator asks for what follows it (the field's values, its operators)
    if (s.kind !== "value") void update(input);
    return true;
  }
  // the syntax, checked when the typing pauses: the field is marked, the query bar names the error
  let timer: ReturnType<typeof setTimeout> | undefined;
  function validate(input: HTMLInputElement) {
    clearTimeout(timer);
    input.removeAttribute("aria-invalid");
    const own = options.form && input.form === options.form;
    if (own && options.syntax) options.syntax.hidden = true;
    if (!["filter", "sort", "project"].includes(input.dataset.dxComplete ?? "")) return;
    timer = setTimeout(() => {
      try {
        parseDocument(input.value, input.labels?.[0]?.textContent?.trim() || input.name);
      } catch (error) {
        input.setAttribute("aria-invalid", "true");
        if (own && options.syntax) {
          options.syntax.hidden = false;
          options.syntax.textContent = (error as Error).message;
        }
      }
    }, 700);
  }
  signal.addEventListener("abort", () => (clearTimeout(timer), close()));
  // braces, brackets and quotes close themselves; typing the closer steps over it; Backspace removes an empty pair
  function onKey(e: KeyboardEvent) {
    const input = e.currentTarget as HTMLInputElement;
    const listed = state && acInput === input;
    if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
      e.preventDefault();
      close();
      input.form?.requestSubmit();
      return;
    }
    if (e.ctrlKey && (e.key === " " || e.code === "Space")) {
      e.preventDefault();
      void update(input, true);
      return;
    }
    if (listed && state) {
      const n = state.completion.items.length;
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        state.active = (state.active + (e.key === "ArrowDown" ? 1 : n - 1)) % n;
        paint();
        return;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        if (accept()) e.preventDefault();
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        close();
        return;
      }
    }
    if (e.ctrlKey || e.metaKey || e.altKey || input.dataset.dxComplete === "field") return;
    const { selectionStart: a, selectionEnd: b, value: v } = input;
    if (a === null || a !== b) return;
    const next = v[a] ?? "";
    if (["}", "]", ")", "'", '"'].includes(e.key) && next === e.key) {
      e.preventDefault();
      input.setSelectionRange(a + 1, a + 1);
      return;
    }
    if (PAIRS[e.key] && /^$|[\s,}\])]/.test(next)) {
      if ((e.key === "'" || e.key === '"') && /[\w$]/.test(v[a - 1] ?? "")) return;
      e.preventDefault();
      input.setRangeText(e.key + PAIRS[e.key], a, a, "end");
      input.setSelectionRange(a + 1, a + 1);
      input.dispatchEvent(new Event("input", { bubbles: true }));
      return;
    }
    if (e.key === "Backspace" && next && PAIRS[v[a - 1] ?? ""] === next) {
      e.preventDefault();
      input.setRangeText("", a - 1, a + 1, "end");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    }
  }
  function bind(input: HTMLInputElement) {
    input.setAttribute("role", "combobox");
    input.setAttribute("aria-autocomplete", "list");
    input.setAttribute("aria-controls", "dx-ac");
    input.setAttribute("aria-expanded", "false");
    input.addEventListener("keydown", onKey, { signal });
    input.addEventListener(
      "input",
      (e) => {
        validate(input);
        const type = (e as InputEvent).inputType;
        if (!type || /^(insert|deleteContent)/.test(type)) void update(input);
        else close();
      },
      { signal },
    );
    input.addEventListener("blur", () => setTimeout(() => document.activeElement !== input && acInput === input && close(), 0), { signal });
  }
  // a press on the list keeps the focus in the field; a click takes the suggestion
  ac.addEventListener("pointerdown", (e) => e.preventDefault(), { signal });
  ac.addEventListener(
    "click",
    (e) => {
      const o = (e.target as HTMLElement).closest<HTMLElement>('[role="option"]');
      if (o) accept(Number(o.id.slice("dx-ac-".length)));
    },
    { signal },
  );
  return { bind, close };
}
