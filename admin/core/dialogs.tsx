/** VERIFIED: scripts/e2e-admin.ts submits forms, answers questions and reads secrets through it. The console's one
 * dialog: a form any module describes with fields, a question before a change that cannot be undone, or a secret
 * shown once. Why one dialog described by data: every module gets the same validation, error line and busy state,
 * and none writes dialog markup. */
import { reactive } from "defuss-morph";
import df$ from "defuss-query";
import { faultOf } from "./client.ts";
import { toast } from "./env.ts";
import { Icon } from "./icons.tsx";
import { appStore, changed, type Dialog, type Field, store } from "./store.ts";
import { common } from "./text.ts";

export function openDialog(dialog: Dialog) {
  store.dialog = dialog;
  store.dialogError = "";
  changed();
}
export const confirmThen = (title: string, body: string, action: string, run: () => Promise<unknown>) =>
  openDialog({ kind: "confirm", title, body, action, run });
export const showSecret = (title: string, body: string, secret: string) => openDialog({ kind: "secret", title, body, secret });
function close() {
  store.dialog = null;
  changed();
}

/** Runs an action of a view: a toast names a failure with the daemon's message, and the result comes back. */
export async function attempt<T>(what: string, run: () => Promise<T>): Promise<T | undefined> {
  try {
    return await run();
  } catch (error) {
    const { code, message } = faultOf(error);
    toast(common("failed", { what }), message || code);
    return undefined;
  }
}

function values(form: HTMLFormElement, fields: Field[]) {
  const data = new FormData(form);
  const out: Record<string, string | boolean> = {};
  for (const f of fields) out[f.name] = f.type === "checkbox" ? data.get(f.name) === "on" : String(data.get(f.name) ?? "").trim();
  return out;
}

function Input({ field, id }: { field: Field; id: string }) {
  const common = { id, name: field.name, required: field.required, placeholder: field.placeholder };
  if (field.type === "checkbox")
    return (
      <label class="label console-check" for={id}>
        <input class="input" type="checkbox" {...common} checked={field.value === true} /> {field.label}
      </label>
    );
  if (field.type === "textarea" || field.type === "json")
    return <textarea class={"textarea" + (field.type === "json" ? " console-code" : "")} rows={field.type === "json" ? "14" : "4"} spellcheck="false" {...common} value={String(field.value ?? "")} />;
  if (field.type === "select")
    return (
      <select class="select" {...common}>
        {(field.options ?? []).map((o) => (
          <option value={o} selected={o === field.value}>
            {o}
          </option>
        ))}
      </select>
    );
  return <input class="input" type={field.type ?? "text"} autocomplete="off" {...common} value={String(field.value ?? "")} />;
}

function Body({ dialog }: { dialog: Dialog }) {
  if (dialog.kind === "secret")
    return (
      <div class="dialog-content">
        <div class="dialog-header">
          <h2 class="dialog-title" id="console-dialog-title">{dialog.title}</h2>
          <p class="dialog-description">{dialog.body}</p>
        </div>
        <div class="dialog-body">
          <code class="console-secret" data-secret="">{dialog.secret}</code>
        </div>
        <div class="dialog-footer">
          <button class="btn" data-variant="outline" type="button" onClick={() => void navigator.clipboard?.writeText(dialog.secret).then(() => toast(common("copied")))}>
            <Icon name="copy" /> {common("copy")}
          </button>
          <button class="btn" type="button" data-dialog-close="" onClick={close}>
            {common("done")}
          </button>
        </div>
      </div>
    );
  if (dialog.kind === "confirm")
    return (
      <div class="dialog-content">
        <div class="dialog-header">
          <h2 class="dialog-title" id="console-dialog-title">{dialog.title}</h2>
          <p class="dialog-description">{dialog.body}</p>
        </div>
        {store.dialogError ? <p class="console-error">{store.dialogError}</p> : null}
        <div class="dialog-footer">
          <button class="btn" data-variant="outline" type="button" onClick={close}>
            {common("cancel")}
          </button>
          <button
            class="btn"
            data-variant="destructive"
            type="button"
            data-confirm=""
            onClick={async () => {
              try {
                await dialog.run();
                // The action may have opened the next dialog, such as a key shown once; that one stays.
                if (store.dialog === dialog) close();
              } catch (error) {
                store.dialogError = faultOf(error).message || faultOf(error).code;
                changed();
              }
            }}
          >
            {dialog.action}
          </button>
        </div>
      </div>
    );
  return (
    <form
      class="dialog-content"
      data-form={dialog.id}
      onSubmit={async (event: Event) => {
        event.preventDefault();
        const form = event.currentTarget as HTMLFormElement;
        const button = df$<HTMLButtonElement>('button[type="submit"]', form).prop("disabled", true);
        const entered = values(form, dialog.fields);
        try {
          await dialog.submit(entered);
          if (store.dialog === dialog) close();
        } catch (error) {
          // The error renders the form again from its fields, so they take what was typed.
          for (const f of dialog.fields) f.value = entered[f.name];
          const { code, message } = faultOf(error);
          store.dialogError = message || code;
          changed();
        } finally {
          button.prop("disabled", false);
        }
      }}
    >
      <div class="dialog-header">
        <h2 class="dialog-title" id="console-dialog-title">{dialog.title}</h2>
        {dialog.lead ? <p class="dialog-description">{dialog.lead}</p> : null}
      </div>
      <div class="dialog-body console-fields">
        {dialog.fields.map((f) => {
          const id = `f-${dialog.id}-${f.name}`;
          return (
            <div class="console-field" key={id}>
              {f.type === "checkbox" ? null : (
                <label class="label" for={id}>
                  {f.label}
                </label>
              )}
              <Input field={f} id={id} />
              {f.hint ? <p class="console-muted console-hint">{f.hint}</p> : null}
            </div>
          );
        })}
        {store.dialogError ? <p class="console-error" role="alert">{store.dialogError}</p> : null}
      </div>
      <div class="dialog-footer">
        <button class="btn" data-variant="outline" type="button" onClick={close}>
          {common("cancel")}
        </button>
        <button class="btn" type="submit">
          {dialog.action}
        </button>
      </div>
    </form>
  );
}

/** Binds the static `<dialog>` of index.html: its content follows `store.dialog`, and it opens and closes with it. */
export function bindDialog(el: HTMLDialogElement) {
  el.addEventListener("close", () => {
    if (store.dialog) close();
  });
  reactive(
    {
      store: appStore,
      render: () => (store.dialog ? <Body dialog={store.dialog} /> : <div class="dialog-content" />),
    },
    el,
  );
  appStore.subscribe(() => {
    if (store.dialog && !el.open) el.showModal();
    else if (!store.dialog && el.open) el.close();
  });
}
