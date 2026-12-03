/** VERIFIED: a throwaway Playwright probe against a fresh daemon (2026-11-30) saw every call and transfer in the
 * operations log, which kept them across pages (tests/db-explorer.test.ts covers the namespace it calls). The Database
 * Explorer's link to the daemon and its operations log: every call to the `explorer` RPC namespace goes through
 * `call(op, ...args)`, and every file transfer through `transfer`, both timed by `track`, which writes one line to the
 * log (the south panel of a collection) as the explorer's own `call` did. Why the log lives in the module and not in a
 * page: a person moves between collections and the collections page, and the original's log kept every operation
 * across those moves; it keeps the newest 200. A failed call throws an Error with the daemon's own message, so every
 * view shows what the daemon said, as the explorer showed its database's errors. */
import { morph } from "defuss-morph";
import type { BackplaneApi } from "../../src/api.ts";
import { api, faultOf } from "../core/client.ts";
import { ui } from "../core/env.ts";
import { rpcFetch } from "../core/session.ts";
import type { Route } from "../core/store.ts";
import { lang, t } from "./text.ts";

type Ops = BackplaneApi["explorer"];
type Fn = (...args: never[]) => unknown;
export type Doc = Record<string, unknown> & { id?: unknown };
export type DbScope = { app: string; tenant: string };
export type CollScope = DbScope & { bucket: string };

export const dbScope = (route: Route): DbScope => ({ app: route.app, tenant: route.tenant });
export const collScope = (route: Route, bucket = route.bucket): CollScope => ({ app: route.app, tenant: route.tenant, bucket });

// -- the operations log
type Entry = { at: Date; op: string; where: string; ms: number; error?: string };
const entries: Entry[] = [];
let logEl: HTMLElement | null = null;
const LogLine = ({ e }: { e: Entry }) => (
  <li data-failed={e.error === undefined ? undefined : ""}>
    <time>{e.at.toLocaleTimeString(lang())}</time>
    <code>{e.op}</code>
    <span>
      {e.where}
      {e.error === undefined ? null : (
        <>
          {" "}
          <span data-failed="">
            {t("failed")}: {e.error}
          </span>
        </>
      )}
    </span>
    <span class="dx-ms">{e.ms} ms</span>
  </li>
);
function paintLog() {
  if (logEl?.isConnected) morph(logEl, entries.map((e) => <LogLine e={e} />));
}
/** Shows the log in `el` (the open collection's south panel) until the page goes. */
export function showLog(el: HTMLElement) {
  logEl = el;
  paintLog();
}
export function clearLog() {
  entries.length = 0;
  paintLog();
}

/** The daemon's message of a failure, as an Error the views show; `code` keeps the daemon's code. */
function failure(error: unknown): Error & { code?: string } {
  const { code, message } = faultOf(error);
  return Object.assign(new Error(message || code), { code });
}

/** Times `run` and logs it as `op` on `where`; a failure is logged and thrown with the daemon's message. */
async function track<T>(op: string, where: string, run: () => Promise<T>): Promise<T> {
  const t0 = performance.now();
  const done = (error?: string) => {
    entries.unshift({ at: new Date(), op, where, ms: Math.round(performance.now() - t0), ...(error === undefined ? {} : { error }) });
    entries.length = Math.min(entries.length, 200);
    paintLog();
  };
  try {
    const value = await run();
    done();
    return value;
  } catch (error) {
    const e = error instanceof Error && !(error as { body?: unknown }).body && (error as { code?: string }).code ? error : failure(error);
    done(e.message);
    throw e;
  }
}

/** One call of the explorer namespace: `call("find", scope, spec)`. */
export function call<K extends keyof Ops>(op: K, ...args: Parameters<Ops[K]>): Promise<Awaited<ReturnType<Ops[K]>>> {
  const scope = args[0] as unknown as Partial<CollScope>;
  const where = scope.bucket ?? scope.tenant ?? "";
  return track(op, where, () => (api().explorer[op] as unknown as Fn)(...(args as unknown as never[])) as Promise<Awaited<ReturnType<Ops[K]>>>);
}

/** A request to /admin/db/transfer as the signed-in person; an answer that is no success throws its message. */
export function transfer(op: string, scope: DbScope & { bucket?: string }, query: Record<string, string>, init?: RequestInit) {
  const url = "/admin/db/transfer?" + new URLSearchParams({ app: scope.app, tenant: scope.tenant, ...(scope.bucket ? { bucket: scope.bucket } : {}), ...query });
  return track(op, scope.bucket ?? scope.tenant, async () => {
    const response = await rpcFetch(url, init);
    if (response.ok) return response;
    const text = await response.text();
    let message = text || String(response.status);
    let code = "HTTP_" + response.status;
    try {
      const body = JSON.parse(text) as { code?: string; error?: string };
      message = body.error || message;
      code = body.code ?? code;
    } catch {
      // not JSON: the text is the message
    }
    throw Object.assign(new Error(message), { code });
  });
}

/** Saves bytes as a download named `name`. */
export function save(blob: Blob, name: string) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
}

// -- the components the explorer uses beyond what core/env.ts names
type PropertyTreeEl = HTMLElement & { store?: { subscribe(fn: () => void): () => void }; api?: { getState(): { config: { expanded?: string[] } } } };
type Shadcn = {
  toast: { show(options: { title: string; variant?: string }): void };
  dataGrid: { setSource(el: HTMLElement, rows: Record<string, unknown>[], options?: Record<string, unknown>): void };
  propertyTree: {
    configure(el: HTMLElement, options: Record<string, unknown>): void;
    value(el: HTMLElement): unknown;
    setValue(el: HTMLElement, value: unknown): void;
    expandAll(el: HTMLElement, depth?: number): void;
  };
  virtualList: { setData(el: HTMLElement, count: number, render: (row: HTMLElement, index: number) => void): void };
};
export const S = (ui as unknown as { shadcn: Shadcn }).shadcn;
export type { PropertyTreeEl };
/** A toast; `destructive` for a failure, as the explorer showed what the database refused. */
export const say = (title: string, destructive = false) => S.toast.show({ title, ...(destructive ? { variant: "destructive" } : {}) });
export const sayError = (error: unknown) => say(error instanceof Error ? error.message : String(error), true);
export const frame = () => new Promise<void>((done) => requestAnimationFrame(() => done()));
/** Waits until a component's runtime started on `el` (its MutationObserver gives it `store`). */
export async function started(el: HTMLElement) {
  for (let k = 0; !(el as { store?: unknown }).store && k < 120; k++) await frame();
  return el;
}

/** Copies text and says so. */
export async function copyText(text: string) {
  try {
    await navigator.clipboard.writeText(text);
    say(t("copied"));
  } catch (error) {
    sayError(error);
  }
}
