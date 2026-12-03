/** VERIFIED: scripts/e2e-admin.ts drives the header, the sidebar and every route through it. The console's frame:
 * the header's scope (the app select, Backplane first for an admin, and the tenant autocomplete), the sidebar's tree
 * in a resizable divider, and the outlet each route's view mounts into. Routes are hashes that name their scope
 * (`#/apps/<app>/tenants/<tenant>/<service>/<bucket>`), so a link or a reload lands in the same place. */
import { createRouter } from "defuss-dom-router";
import { morph, reactive } from "defuss-morph";
import df$ from "defuss-query";
import { api, faultOf } from "./client.ts";
import { attempt, bindDialog, openDialog } from "./dialogs.tsx";
import { ready, toast, ui } from "./env.ts";
import { clearDetails } from "./details.tsx";
import { Nav } from "./nav.tsx";
import { suggest } from "./parts.tsx";
import { changePassword, signOut } from "./session.ts";
import { appStore, BACKPLANE, BUCKET_SERVICES, changed, go, href, type Route, store } from "./store.ts";
import { common, locale, strings } from "./text.ts";
import { type View, viewKey } from "./view.ts";

const t = strings(
  {
    backplane: "Backplane",
    "tenant-placeholder": "Tenant…",
    "tenant-empty": "No tenant with data starts so. Enter opens it anyway.",
    "own-password": "Change your password",
    "own-password-lead": "Your session ends with it; sign in again with the new password.",
    current: "Current password",
    next: "New password, at least 15 characters",
    missing: "No such page",
    "missing-lead": "This address names no page of the console.",
    failed: "This page could not load",
  },
  {
    backplane: "Backplane",
    "tenant-placeholder": "Mandant…",
    "tenant-empty": "Kein Mandant mit Daten beginnt so. Enter öffnet ihn trotzdem.",
    "own-password": "Eigenes Passwort ändern",
    "own-password-lead": "Deine Sitzung endet damit; melde dich mit dem neuen Passwort wieder an.",
    current: "Aktuelles Passwort",
    next: "Neues Passwort, mindestens 15 Zeichen",
    missing: "Keine solche Seite",
    "missing-lead": "Diese Adresse nennt keine Seite der Konsole.",
    failed: "Diese Seite konnte nicht laden",
  },
);

/** The tenant pages, which switching the tenant keeps. */
const TENANT_PAGES = new Set(["overview", "users", "keys", "db", "vfs", "cache", "scheduler", "logs"]);

const MISSING: View = {
  render: () => (
    <header class="console-heading">
      <div>
        <h1>{t("missing")}</h1>
        <p class="console-muted">{t("missing-lead")}</p>
      </div>
    </header>
  ),
};

/** Every app the header offers: those the caller's account reaches and those holding data, sorted. */
export async function loadApps() {
  const [reached, held] = await Promise.all([api().account.apps(), api().catalog.apps({ limit: 500 })]);
  store.apps = [...new Set([...reached, ...held.names])].sort();
  changed();
}

/** The first page of each service's buckets in the selected tenant, for the sidebar. */
async function loadBuckets(route: Route) {
  store.buckets = {};
  store.collections = {};
  changed();
  if (!route.tenant) return;
  const scope = { app: route.app, tenant: route.tenant };
  const [collections, ...pages] = await Promise.all([
    api().explorer.collections(scope).catch(() => []),
    ...BUCKET_SERVICES.map((service) => api().catalog.buckets(scope, { service, limit: 50 }).catch(() => ({ names: [], next: null }))),
  ]);
  if (store.route.app !== route.app || store.route.tenant !== route.tenant) return;
  BUCKET_SERVICES.forEach((service, i) => (store.buckets[service] = { names: pages[i]!.names, more: pages[i]!.next !== null }));
  store.collections = Object.fromEntries(collections.map((c) => [c.name, { count: c.count, history: c.history, timestamps: c.timestamps }]));
  changed();
}
/** Refreshes the sidebar's buckets of the current tenant, after a view created or removed one. */
export const refreshBuckets = () => loadBuckets(store.route);

export async function startShell(views: Record<string, View>) {
  const root = df$<HTMLElement>("[data-console]")[0]!;
  const outlet = df$<HTMLElement>("[data-view]")[0]!;
  bindDialog(df$<HTMLDialogElement>("#console-dialog")[0]!);

  // -- the account in the header
  const email = store.me.email ?? "";
  df$("[data-user-email]", root).text(email);
  df$("[data-user-initials]", root).text(email.slice(0, 2).toUpperCase());
  df$("[data-user-reach]", root).text(store.me.admin ? "admin" : store.me.apps.join(", "));

  // -- the scope: the app select and the tenant autocomplete
  const appSelect = df$<HTMLSelectElement>("[data-scope-app]", root)[0]!;
  reactive(
    {
      store: appStore,
      render: () =>
        [...(store.me.admin ? [BACKPLANE] : []), ...store.apps].map((app) => (
          <option value={app} selected={app === store.route.app}>
            {app === BACKPLANE ? t("backplane") : app}
          </option>
        )),
    },
    appSelect,
  );
  appSelect.addEventListener("change", () => go({ app: appSelect.value }));
  const tenantPicker = df$<HTMLElement>("[data-scope-tenant]", root)[0]!;
  const tenantInput = tenantPicker.querySelector("input")!;
  const forever = new AbortController().signal;
  await suggest(
    tenantPicker,
    (prefix, after) => api().catalog.tenants({ app: store.route.app }, { prefix, after, limit: 20 }),
    (tenant) => go({ app: store.route.app, tenant, page: TENANT_PAGES.has(store.route.page) && store.route.tenant ? store.route.page : "overview" }),
    forever,
    () => store.route.app,
  );
  df$("[data-scope-clear]", root).on("click", () => go({ app: store.route.app }));
  const scopeShown = () => {
    const inApp = store.route.app !== BACKPLANE;
    df$(".console-scope-sep, [data-scope-tenant]", root).prop("hidden", !inApp);
    df$("[data-scope-clear]", root).prop("hidden", !inApp || !store.route.tenant);
    if (document.activeElement !== tenantInput) tenantInput.value = store.route.tenant;
  };

  // -- the sidebar: the tree, its width and the mobile dialog
  reactive({ store: appStore, render: () => <Nav /> }, root.querySelectorAll<HTMLElement>("[data-nav]"));
  // The resizer runs controlled: it reports the edge, the console sets only the width. Why not its px mode: its reset
  // (a double-click on the edge) and setState write both axes, so the sidebar got a fixed height from its first
  // layout, clamped by data-max as if it were a width. The console owns the reset too, because the resizer measures
  // its default at startup, while the sign-in hides the console: it drops the inline width, so the stylesheet's applies.
  const resizer = df$<HTMLElement>(".console-resizer", root)[0]!;
  const sidebar = df$<HTMLElement>("#console-sidebar", root)[0]!;
  const width = ui.store.persisted<number>("backplane-admin:sidebar-width", 0);
  const [min, max] = [Number(resizer.dataset.min), Number(resizer.dataset.max)];
  const widen = (px: number) => sidebar.style.setProperty("width", `${Math.min(max, Math.max(min, Math.round(px)))}px`);
  resizer.addEventListener("resizer-resize", (event) => {
    const edge = (event as CustomEvent<{ axis: "w" | "h"; width: number }>).detail;
    if (edge.axis !== "w") return;
    widen(edge.width);
    width.set(Math.round(edge.width));
  });
  if (width.value) void ready(resizer).then(() => widen(width.value));
  resizer.addEventListener(
    "dblclick",
    (event) => {
      if (!(event.target as HTMLElement).closest(".resizer-handle")) return;
      event.stopPropagation();
      sidebar.style.removeProperty("width");
      width.set(0);
    },
    { capture: true },
  );
  const mobile = df$<HTMLDialogElement>("#console-mobile-nav")[0]!;
  df$("[data-mobile-nav]", root).on("click", () => mobile.showModal());
  df$(".sidebar-mobile-close", mobile).on("click", () => mobile.close());
  mobile.addEventListener("click", (event) => (event.target as HTMLElement).closest("a") && mobile.close());

  // -- the header's actions
  const page = df$(document.documentElement);
  const theme = ui.store.persisted<"" | "dark" | "light">("backplane-admin:theme", "");
  df$("[data-theme-toggle]", root).on("click", () => {
    const dark = !page.hasClass("dark");
    page.toggleClass("dark", dark);
    theme.set(dark ? "dark" : "light");
  });
  df$("[data-signout]", root).on("click", () => void signOut());
  df$("[data-own-password]", root).on("click", () =>
    openDialog({
      kind: "form",
      id: "own-password",
      title: t("own-password"),
      lead: t("own-password-lead"),
      action: common("save"),
      fields: [
        { name: "current", label: t("current"), type: "password", required: true },
        { name: "next", label: t("next"), type: "password", required: true },
      ],
      submit: (v) => changePassword(String(v.current), String(v.next)),
    }),
  );
  ui("[data-app-locale]").each((_i, el) => ui.shadcn.languageSwitcher.bind(el, locale));
  const words = () => {
    tenantInput.placeholder = t("tenant-placeholder");
    tenantPicker.setAttribute("data-empty-text", t("tenant-empty"));
  };
  words();

  // -- the routed view
  let leaving: AbortController | undefined;
  async function mount(route: Route) {
    leaving?.abort();
    const visit = new AbortController();
    leaving = visit;
    const key = viewKey(route, BACKPLANE);
    const view = views[key] ?? MISSING;
    // The page says which route it shows and, once its data is in, that it is ready: tests and tools wait on both.
    outlet.removeAttribute("data-ready");
    outlet.setAttribute("data-route", href(route));
    clearDetails();
    outlet.replaceChildren();
    morph(outlet, <div class="console-page" key={href(route)}>{view.render(route)}</div>);
    try {
      await view.mount?.(outlet, route, visit.signal);
    } catch (error) {
      if (visit.signal.aborted) return;
      const { code, message } = faultOf(error);
      toast(t("failed"), message || code);
    }
    if (!visit.signal.aborted) outlet.setAttribute("data-ready", key);
  }
  locale.subscribe(() => {
    words();
    changed();
    void mount(store.route);
  });

  const router = createRouter({
    mode: "hash",
    routes: [
      { id: "root", path: "/" },
      { id: "backplane", path: "/backplane/:page" },
      { id: "app", path: "/apps/:app" },
      { id: "app-page", path: "/apps/:app/:page" },
      { id: "tenant", path: "/apps/:app/tenants/:tenant" },
      { id: "tenant-page", path: "/apps/:app/tenants/:tenant/:page" },
      { id: "bucket", path: "/apps/:app/tenants/:tenant/:page/:bucket" },
      { id: "missing", path: "*" },
    ],
    prepare: async ({ to }) => {
      const p = to.params as Record<string, string | undefined>;
      const id = to.routeId ?? "missing";
      let route: Route | undefined;
      if (id === "backplane") route = { app: BACKPLANE, tenant: "", page: p.page ?? "overview", bucket: "" };
      else if (id !== "root" && id !== "missing")
        route = { app: p.app ?? "", tenant: p.tenant ?? "", page: p.page ?? "overview", bucket: p.bucket ?? "" };
      // The Backplane's pages need `admin`; the daemon refuses their calls anyway, so leaving spares a dead end.
      if (!route || (route.app === BACKPLANE && !store.me.admin)) {
        const home = store.me.admin ? { app: BACKPLANE } : { app: store.apps[0] ?? store.me.apps[0] ?? BACKPLANE };
        return { commit: () => go(home) };
      }
      return {
        commit: () => {
          const previous = store.route;
          store.route = route;
          scopeShown();
          if (previous.app !== route.app || previous.tenant !== route.tenant || (route.tenant && !store.buckets.db)) void attempt("load", () => loadBuckets(route));
          changed();
          void mount(route);
        },
      };
    },
  });
  router.attachLinks(root);
  await router.start();
  root.setAttribute("data-ready", "");
}
