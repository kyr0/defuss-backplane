/** VERIFIED: scripts/e2e-admin.ts drives every route. The console's state: who is signed in, the scope the header
 * selects (an app, Backplane among them, and inside an app a tenant), the route, the sidebar's bucket lists and the
 * open dialog. Rendered regions bind to `appStore` with defuss-morph's `reactive()`; actions change `store` and call
 * `changed()`. Why one store: the header, the sidebar and the view follow one scope, so they cannot disagree. The
 * types come from the daemon's API, so they cannot drift from what it serves. */
import { createStore } from "defuss-store";
import type { BackplaneApi } from "../../src/api.ts";

type Result<F> = F extends (...args: never[]) => Promise<infer R> ? R : never;
export type Me = Result<BackplaneApi["account"]["me"]>;
/** The tenant services whose buckets the sidebar lists. */
export const BUCKET_SERVICES = ["db", "vfs", "cache", "scheduler"] as const;
export type BucketService = (typeof BUCKET_SERVICES)[number];

/** The app the header names "Backplane": the daemon itself, with its bots, admin users and own log. No caller's app
 * can be named so, because names starting with `_` are reserved. */
export const BACKPLANE = "_backplane";

/** Where the console is: the scope and the page in it. `page` is a backplane or app page, or a tenant service. */
export type Route = { app: string; tenant: string; page: string; bucket: string };

/** A field of the form dialog. */
export type Field = {
  name: string;
  label: string;
  type?: "text" | "email" | "password" | "number" | "textarea" | "json" | "checkbox" | "select";
  value?: string | boolean;
  options?: readonly string[];
  required?: boolean;
  placeholder?: string;
  hint?: string;
};
/** The open dialog: a form, a question before a change that cannot be undone, or a secret shown once. */
export type Dialog =
  | { kind: "form"; id: string; title: string; lead?: string; fields: Field[]; action: string; submit: (values: Record<string, string | boolean>) => Promise<unknown> }
  | { kind: "confirm"; title: string; body: string; action: string; run: () => Promise<unknown> }
  | { kind: "secret"; title: string; body: string; secret: string };

export const store = {
  me: undefined as unknown as Me,
  authOn: false,
  /** The apps the header offers, Backplane first for an admin. */
  apps: [] as string[],
  route: { app: BACKPLANE, tenant: "", page: "overview", bucket: "" } as Route,
  /** The first page of each tenant service's buckets, for the sidebar; `more` when a further page exists. */
  buckets: {} as Partial<Record<BucketService, { names: string[]; more: boolean }>>,
  /** The database's collections by name: document count and options, for the sidebar's badges. */
  collections: {} as Record<string, { count: number; history: boolean; timestamps: boolean }>,
  /** The sidebar groups the reader has opened or closed, by ID. */
  open: new Set<string>(["auth", "db", "vfs", "cache", "scheduler"]),
  dialog: null as Dialog | null,
  dialogError: "",
};

/** The store every region renders from; `changed()` tells them all. */
export const appStore = createStore(0);
export const changed = () => appStore.set(appStore.value + 1);

const part = encodeURIComponent;
/** The hash of a route; every link and every navigation goes through it, so a name is encoded exactly once. */
export function href(route: Partial<Route> & { app: string }) {
  if (route.app === BACKPLANE) return "#/backplane/" + (route.page || "overview");
  const app = "#/apps/" + part(route.app);
  if (!route.tenant) return app + (route.page && route.page !== "overview" ? "/" + route.page : "");
  const tenant = app + "/tenants/" + part(route.tenant);
  if (!route.page || route.page === "overview") return tenant;
  return tenant + "/" + route.page + (route.bucket ? "/" + part(route.bucket) : "");
}
export const go = (route: Partial<Route> & { app: string }) => void (location.hash = href(route));
