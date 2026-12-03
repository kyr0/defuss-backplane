/** VERIFIED: scripts/e2e-admin.ts drives every route in Chromium and every route's first view in Firefox and WebKit.
 * The console in the browser: sets the theme, translates the static shell, signs in or resumes the session, connects
 * to /admin/rpc and starts the shell with every service's views. Each service folder owns its views; this file only
 * names which route each one serves. */
import { createDomI18n } from "defuss-i18n/core";
import df$ from "defuss-query";
import { createIcons } from "lucide";
import { connect, api } from "./core/client.ts";
import { ui } from "./core/env.ts";
import { ICONS } from "./core/icons.tsx";
import { config, prompt, resume } from "./core/session.ts";
import { loadApps, startShell } from "./core/shell.tsx";
import { store } from "./core/store.ts";
import { locale } from "./core/text.ts";
import type { View } from "./core/view.ts";
import { backplaneViews } from "./backplane/views.tsx";
import { appViews } from "./apps/views.tsx";
import { authViews } from "./auth/views.tsx";
import { dbViews, insertInto, newCollection } from "./db/views.tsx";
import { setCreator, setInserter } from "./core/nav.tsx";
import { vfsViews } from "./vfs/views.tsx";
import { cacheViews } from "./cache/views.tsx";
import { newCronJob, newQueue, schedulerViews } from "./scheduler/views.tsx";
import { logViews } from "./logs/views.tsx";

if (document.readyState === "loading") await new Promise((done) => df$(document).on("DOMContentLoaded", done));

// -- the theme: the saved choice, else the system's; set here because the page allows no inline script
const saved = ui.store.persisted<"" | "dark" | "light">("backplane-admin:theme", "");
df$(document.documentElement).toggleClass("dark", saved.value ? saved.value === "dark" : matchMedia("(prefers-color-scheme: dark)").matches);

// -- the static shell's words and icons
createDomI18n(ui as never).mount(document.body, locale);
createIcons({ icons: ICONS });

// -- sign-in: every call runs as the signed-in person
if (!config.auth) {
  df$("[data-signin]").prop("hidden", false);
  df$('[data-signin-error="auth-off"]').prop("hidden", false);
  df$("[data-signin-form] :is(input, button)").prop("disabled", true);
  await new Promise(() => {});
}
if (!(await resume())) await prompt();
df$("[data-console]").prop("hidden", false);
await connect();
store.me = await api().account.me();
store.authOn = config.auth;
await loadApps();

const views: Record<string, View> = {
  ...backplaneViews,
  ...appViews,
  ...authViews,
  ...dbViews,
  ...vfsViews,
  ...cacheViews,
  ...schedulerViews,
  ...logViews,
};
// The sidebar's "+" of DB Collections opens the explorer's New collection dialog.
setCreator("db", newCollection);
setInserter("db", insertInto);
setCreator("scheduler", newQueue);
setInserter("scheduler", newCronJob);
await startShell(views);
