/** VERIFIED: make e2e runs it against the packed daemon of each phase. The admin console in real browsers, as a person
 * uses it: the root key makes the people and the data, then Chromium signs in and drives every route and every
 * action - the Backplane's bots and admin users, the header's app and tenant scope, a bucket autocomplete, an app's sign-in and log, a
 * tenant's users, API keys, Database explorer (collections, query bar, JSON editor, schema), storage tree (upload,
 * folder, download, delete), cache and scheduler - visits every route again in German, resizes the sidebar, opens
 * the mobile navigation, changes its own password, resumes after a reload and in a second tab, and signs out; an
 * app-scoped person sees only their app. Firefox and WebKit sign in, open every route, resume after a reload and in
 * a second tab, and sign out. A page fails on any console error, CSP violation, uncaught exception, failed request or
 * unexpected HTTP error, and on an icon placeholder left in the page. Prints one JSON line.
 * `node e2e-admin.ts <phase> <browser,...> [output dir]` (a failed journey leaves e2e-admin-failure.png there), with PORT and API_KEY of the running daemon in the environment. */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { connectBackplane } from "defuss-backplane/client";
import { type Browser, type BrowserContext, chromium, firefox, type Page, webkit } from "playwright-core";

const [phase = "e2e", browsers = "chromium", outputDir = "output"] = process.argv.slice(2);
const base = "http://127.0.0.1:" + (process.env.PORT ?? 43127);
const app = ("ui-" + phase).toLowerCase().replace(/[^a-z0-9-]/g, "-");
const tenant = "_e2e_test_acme";
const password = "correct horse battery staple " + phase;
const ops = `ops-${app}@example.com`;
const clerk = `clerk-${app}@example.com`;
const steps: string[] = [];

// -- the data the routes show, made with the root key
const root = await connectBackplane({ app });
for (const person of await root.admins.list()) if (person.email === ops || person.email === clerk) await root.admins.remove(person.id);
await root.admins.create({ email: ops, password, admin: true });
await root.admins.create({ email: clerk, password, apps: [app] });
await root.auth.configure({ origin: "http://127.0.0.1:1" });
const acme = root.tenant(tenant);
const queue = acme.scheduler("ui");
const far = { cron: "0 0 1 1 *", timezone: "UTC", handler: "nightly" };
for (const id of ["keep", "drop"]) await queue.create({ id: `${id}-${phase}`, ...far }, { requestId: `${id}-${phase}` }).catch(() => {});
await acme.vfs("files").put("docs/readme.txt", "hello " + phase);
await acme.cache("sessions").set("s1", { user: "ada" }, 3_600_000);
await root.logs().write([{ level: "warn", message: "ui check " + phase }]);
await acme.logs().write([{ level: "error", message: "tenant check " + phase }]);
// An app whose tenant default every other tenant mirrors: a collection, a file, a cache value and a CRON schedule.
const mirrorApp = ("mirror-" + phase).toLowerCase().replace(/[^a-z0-9-]/g, "-");
const mirror = await connectBackplane({ app: mirrorApp });
const home = mirror.tenant("default");
await home.db("orders").insert({ id: "o1", total: 1 });
await home.vfs("files").put("readme.txt", "hi");
await home.cache("hot").set("k", 1);
await home.scheduler("jobs").create({ id: "nightly", ...far }, { requestId: "nightly-" + phase }).catch(() => {});

/** The route hashes of the console, as its links write them. */
const t = `#/apps/${app}/tenants/${tenant}`;
const ROUTES = [
  "#/backplane/overview",
  "#/backplane/apps",
  "#/backplane/bots",
  "#/backplane/admins",
  "#/backplane/log",
  `#/apps/${app}`,
  `#/apps/${app}/signin`,
  `#/apps/${app}/logs`,
  t,
  `${t}/users`,
  `${t}/keys`,
  `${t}/db`,
  `${t}/db/orders`,
  `${t}/vfs`,
  `${t}/vfs/files`,
  `${t}/cache`,
  `${t}/cache/sessions`,
  `${t}/scheduler`,
  `${t}/scheduler/ui`,
  `${t}/logs`,
];

/** A page that records every problem: console errors (CSP violations included), uncaught exceptions, failed requests
 * and HTTP errors other than those a step allows. A context opens a further tab of the same browser profile. */
/** Requests each page has in flight. */
const inFlight = new WeakMap<Page, () => number>();
/** Waits until the page has had no request in flight for 300 ms. Why not waitForLoadState("networkidle"): it returns at
 * once when the page reached that state before, while a re-render started new calls. */
async function settled(page: Page) {
  for (let quiet = 0; quiet < 3; ) {
    await page.waitForTimeout(100);
    quiet = inFlight.get(page)!() === 0 ? quiet + 1 : 0;
  }
}
async function open(target: Browser | BrowserContext) {
  // A page Browser.newPage opens owns its context, which then takes no second tab.
  const context = "newContext" in target ? await target.newContext({ viewport: { width: 1400, height: 900 }, acceptDownloads: true }) : target;
  const page = await context.newPage();
  const problems: string[] = [];
  // Requests in flight, so a deliberate reload can wait until none would be aborted (see settled()).
  let pending = 0;
  page.on("request", () => pending++);
  page.on("requestfinished", () => pending--);
  page.on("requestfailed", () => pending--);
  inFlight.set(page, () => pending);
  const allowed = new Map<string, number>();
  const ok = (status: string | undefined) => !!status && [...allowed.keys()].some((k) => k.startsWith(status + " "));
  // A browser logs every HTTP error to the console too, without the URL; an allowed status is not a problem there.
  page.on("console", (m) => {
    if (m.type() === "error" && !ok(/status of (\d+)/.exec(m.text())?.[1])) problems.push("console: " + m.text());
  });
  page.on("pageerror", (e) => problems.push("exception: " + e.message));
  page.on("requestfailed", (r) => {
    // A download link's blob URL is revoked after use; aborting it is not a failure of the page.
    if (!r.url().startsWith("blob:")) problems.push("failed: " + r.url());
  });
  page.on("response", (r) => {
    const key = r.status() + " " + new URL(r.url()).pathname;
    // An RPC problem names its call, which the path alone does not.
    if (r.status() >= 400 && !allowed.has(key)) problems.push("http: " + key + " " + (r.request().postData() ?? "").slice(0, 160));
  });
  // Every page opens at the daemon's root URL, which leads the browser to the console.
  await page.goto(base + "/");
  assert.equal(new URL(page.url()).pathname, "/admin/");
  /** Allows one HTTP error while `step` runs. */
  async function allow(status: number, path: string, step: () => Promise<unknown>) {
    const key = status + " " + path;
    allowed.set(key, (allowed.get(key) ?? 0) + 1);
    try {
      await step();
    } finally {
      const left = allowed.get(key)! - 1;
      if (left) allowed.set(key, left);
      else allowed.delete(key);
    }
  }
  return { page, problems, allow };
}

const ready = (page: Page) => page.locator("[data-console][data-ready]").waitFor();
/** Opens a route by its hash and waits until its view has loaded its data. */
async function visit(page: Page, hash: string) {
  await page.evaluate((h) => (location.hash = h), hash);
  await view(page, hash);
}
const view = (page: Page, hash: string) => page.locator(`[data-view][data-route="${hash}"][data-ready]`).waitFor({ timeout: 15000 });
/** Follows a sidebar link, as a reader does: a page's link, or a service group's label, which opens its page. */
async function nav(page: Page, hash: string) {
  await page.locator(`.console-sidebar a[href="${hash}"]`).first().click();
  await view(page, hash);
}
/** Creates a bucket through the "+" a service group shows on hover, and waits for the bucket's page. */
async function plus(page: Page, service: string, bucket: string) {
  await page.locator(`.console-sidebar [data-group="${service}"] > summary`).hover();
  await page.locator(`.console-sidebar [data-nav-add="${service}"]`).click();
  await submit(page, "new-" + service, { bucket });
  await view(page, `${t}/${service}/${bucket}`);
}

async function signIn(page: Page, email: string, secret = password) {
  await page.locator("[data-signin]:not([hidden])").waitFor();
  await page.fill("#signin-email", email);
  await page.fill("#signin-password", secret);
  await page.click("[data-signin-form] button[type=submit]");
  await ready(page);
  // The page's view has loaded its data, so a reload or sign-out right after aborts no call.
  await page.locator("[data-view][data-ready]").waitFor();
}
const signOut = (page: Page) => async () => {
  await page.click(".console-user");
  await page.click("#console-user-menu [data-signout]");
  await page.locator("[data-signin]:not([hidden])").waitFor();
};
/** A reload and a second tab resume the session from the refresh token in localStorage, without the sign-in page.
 * Signing out in the first tab then signs the second out too. */
async function resumes(page: Page, signOutNow: () => Promise<void>) {
  // A reload aborts calls in flight, which the problem list would count as failed requests.
  await settled(page);
  await page.reload();
  await ready(page);
  assert.equal(await page.locator("[data-signin]").isVisible(), false);
  const tab = await open(page.context());
  await ready(tab.page);
  assert.equal(await tab.page.locator("[data-signin]").isVisible(), false);
  await signOutNow();
  await tab.page.reload();
  await tab.page.locator("[data-signin]:not([hidden])").waitFor();
  await clean(tab.problems, tab.page);
  await tab.page.close();
}

const dialog = (page: Page) => page.locator("#console-dialog");
async function submit(page: Page, name: string, fields: Record<string, string | boolean>) {
  const f = dialog(page).locator(`form[data-form="${name}"]`);
  await f.waitFor();
  for (const [field, value] of Object.entries(fields))
    if (typeof value === "boolean") await f.locator(`[name="${field}"]`).setChecked(value);
    else await f.locator(`[name="${field}"]`).fill(value);
  await f.locator("button[type=submit]").click();
  await f.waitFor({ state: "detached" });
}
/** Fills an explorer dialog (its fields by selector; true checks a box) and submits it; waits until it closes. */
async function dx(page: Page, dialogId: string, fields: Record<string, string | boolean>) {
  await page.locator(dialogId + "[open]").waitFor();
  for (const [field, value] of Object.entries(fields))
    if (typeof value === "boolean") await page.locator(field).setChecked(value);
    else await page.locator(field).fill(value);
  await page.locator(dialogId + " button[type=submit]").first().click();
  await page.locator(dialogId + "[open]").waitFor({ state: "detached" });
}
async function confirm(page: Page) {
  await dialog(page).locator("[data-confirm]").click();
  await dialog(page).locator("[data-confirm]").waitFor({ state: "detached" });
}
async function readSecret(page: Page) {
  const secret = (await dialog(page).locator("[data-secret]").innerText()).trim();
  await dialog(page).locator("[data-dialog-close]").click();
  await dialog(page).locator("[data-secret]").waitFor({ state: "detached" });
  return secret;
}
/** A grid's row holding `text`, and a button of it by its data-action. */
const row = (page: Page, grid: string, text: string) => page.locator(`${grid} .data-grid-body [role=row]`, { hasText: text });
/** Clicks a row's action as a reader does, after closing the toasts of earlier steps that may cover the row. */
async function act(page: Page, grid: string, text: string, action: string) {
  await page.evaluate(() => (globalThis as unknown as { df$: { shadcn: { toast: { dismiss(): void } } } }).df$.shadcn.toast.dismiss());
  await row(page, grid, text).locator(`[data-action="${action}"]`).click();
}
const heading = (page: Page, action: string) => page.locator(`.console-heading [data-action="${action}"]`).click();

function clean(problems: string[], page: Page) {
  return page.locator("i[data-lucide]").count().then((left) => {
    assert.equal(left, 0, "icon placeholders left in the page");
    assert.deepEqual(problems, []);
  });
}

/** The journey's page, for a screenshot of what failed (output/e2e-admin-failure.png). */
let journeyPage: Page | undefined;
async function journey(browser: Browser) {
  const { page, problems, allow } = await open(browser);
  journeyPage = page;
  // A wrong password says so and stays on the sign-in page.
  await allow(401, "/admin/auth/login", async () => {
    await page.fill("#signin-email", ops);
    await page.fill("#signin-password", "wrong password");
    await page.click("[data-signin-form] button[type=submit]");
    await page.locator('[data-signin-error="signin-wrong"]:not([hidden])').waitFor();
  });
  await signIn(page, ops);
  await view(page, "#/backplane/overview");
  assert.match(await page.locator("[data-kpis]").innerText(), /Admin users\s+\d+/);
  steps.push("sign-in", "backplane overview");

  // Theme.
  const dark = await page.evaluate(() => document.documentElement.classList.contains("dark"));
  await page.click("[data-theme-toggle]");
  assert.equal(await page.evaluate(() => document.documentElement.classList.contains("dark")), !dark);
  steps.push("theme");

  // Backplane: every app with its sign-in state; bots with keys shown once; admin users.
  await nav(page, "#/backplane/apps");
  await row(page, "#apps", app).waitFor();
  await nav(page, "#/backplane/bots");
  await heading(page, "new-bot");
  await submit(page, "bot", { name: "ui bot " + phase, apps: app });
  const first = await readSecret(page);
  await act(page, "#bots", "ui bot " + phase, "rotate");
  await dialog(page).locator("[data-confirm]").click();
  const second = await readSecret(page);
  assert.ok(first.startsWith("dfa_") && second.startsWith("dfa_") && first !== second);
  await act(page, "#bots", "ui bot " + phase, "revoke");
  await confirm(page);
  await row(page, "#bots", "ui bot " + phase).waitFor({ state: "detached" });
  await nav(page, "#/backplane/admins");
  const added = `temp-${app}@example.com`;
  await heading(page, "new-admin");
  await submit(page, "admin", { email: added, password, apps: app });
  await act(page, "#admins", added, "access");
  await submit(page, "access", { apps: app + ", other", admin: false });
  await row(page, "#admins", added).filter({ hasText: "other" }).waitFor();
  await act(page, "#admins", added, "password");
  await submit(page, "password", { password: password + " reset" });
  await act(page, "#admins", added, "remove");
  await confirm(page);
  await row(page, "#admins", added).waitFor({ state: "detached" });
  await nav(page, "#/backplane/log");
  steps.push("apps", "bots", "admin users", "daemon log");

  // The header's scope: the app select, then the tenant autocomplete narrowed by a typed prefix.
  await page.selectOption("[data-scope-app]", app);
  await view(page, `#/apps/${app}`);
  await row(page, "#tenants", tenant).waitFor();
  await page.fill("#console-tenant-input", "_e2e_test_ac");
  await page.locator(".autocomplete-option", { hasText: tenant }).click();
  await view(page, t);
  assert.match(await page.locator('[data-kpi="vfs"]').innerText(), /1/);
  await page.click("[data-scope-clear]");
  await view(page, `#/apps/${app}`);
  steps.push("app select", "tenant autocomplete", "app overview", "tenant overview");

  // The app's sign-in registration and its log.
  await nav(page, `#/apps/${app}/signin`);
  await page.fill("#signin-origin", "http://127.0.0.1:2, https://alias.example");
  await page.click('[data-form="signin"] button[type=submit]');
  await page.locator("[data-signin-state]", { hasText: "https://alias.example" }).waitFor();
  assert.deepEqual(await root.auth.status().then((s) => [s.origin, s.origins]), ["http://127.0.0.1:2", ["http://127.0.0.1:2", "https://alias.example"]]);
  await nav(page, `#/apps/${app}/logs`);
  await row(page, "#log", "ui check " + phase).waitFor();
  steps.push("app sign-in", "app log");

  // A tenant's users and API keys; a typed tenant opens with Enter.
  await page.fill("#console-tenant-input", tenant);
  await page.press("#console-tenant-input", "Enter");
  await view(page, t);
  await nav(page, `${t}/users`);
  await heading(page, "new-user");
  await submit(page, "member", { email: "member@example.com", password, claims: "member" });
  await row(page, "#users", "member@example.com").waitFor();
  await act(page, "#users", "member@example.com", "password");
  await submit(page, "member-password", { password: password + " new" });
  await act(page, "#users", "member@example.com", "remove");
  await confirm(page);
  await row(page, "#users", "member@example.com").waitFor({ state: "detached" });
  await nav(page, `${t}/keys`);
  await heading(page, "new-key");
  await submit(page, "api-key", { name: "agent", claims: "member" });
  assert.match(await readSecret(page), /^dfa_/);
  await act(page, "#keys", "agent", "revoke");
  await confirm(page);
  await row(page, "#keys", "agent").filter({ hasText: "Revoked" }).waitFor();
  steps.push("users", "api keys");

  // Database Explorer. The DB Collections page: a collection from its button, with history.
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin: base });
  await nav(page, `${t}/db`);
  await page.locator(".dx-db [data-dx-db-empty]").waitFor();
  await page.click('.dx-db [data-dx-action="new-coll"]');
  await dx(page, "#dx-coll-dialog", { "#dx-coll-name": "orders", "#dx-coll-history": true });
  await view(page, `${t}/db/orders`);
  await page.locator(`.console-sidebar a[href="${t}/db/orders"]`).waitFor();
  // Insert: the tree mode and back, then three documents at once in Extended JSON.
  // "a-b of n": the cards in view of n matches; the total is what the steps check.
  const count = (n: number) => page.locator("[data-dx-count]", { hasText: new RegExp(`of ${n}\\b`) }).waitFor();
  await page.click('[data-dx-action="insert"]');
  await page.click("#dx-ins-t-tree");
  await page.locator("#dx-ins-p-tree:not([hidden]) [data-dx-ins-tree]").waitFor();
  await page.click("#dx-ins-t-json");
  await dx(page, "#dx-insert-dialog", {
    "#dx-insert-dialog textarea[name=doc]":
      '[{ "id": "o1", "total": 30, "city": "Berlin", "at": { "$date": "2026-01-02T00:00:00Z" } }, { "id": "o2", "total": 10, "city": "Paris", "at": { "$date": "2026-02-03T00:00:00Z" } }, { "id": "o3", "total": 20, "city": "Berlin", "at": { "$date": "2026-02-04T00:00:00Z" } }]',
  });
  await count(3);
  // The query bar: filter, sort and projection as typed, the plan, the help, completion and a refused filter.
  await page.fill("#dx-filter", "{ city: 'Berlin' }");
  await page.fill("#dx-sort", "{ total: -1 }");
  await page.fill("#dx-project", "{ total: 1, city: 1 }");
  await page.click("[data-dx-query] button[type=submit]");
  await count(2);
  await page.locator("[data-dx-plan]", { hasText: "full scan" }).waitFor();
  await page.click("[data-dx-reset]");
  await count(3);
  await page.click("[data-dx-help-open]");
  await page.locator("#dx-help [data-dx-help-ops]").waitFor();
  await page.keyboard.press("Escape");
  // Operators complete without a sample; field names come from the sample taken when the collection opened, as in the original.
  await page.fill("#dx-filter", "{ total: { $g");
  await page.keyboard.press("Control+Space");
  await page.locator("#dx-ac .dx-ac-item", { hasText: "$gt" }).first().waitFor();
  await page.keyboard.press("Escape");
  await allow(400, "/admin/rpc", async () => {
    await page.fill("#dx-filter", "{ total: { $nope: 1 } }");
    await page.click("[data-dx-query] button[type=submit]");
    await page.locator("[data-dx-error]:not([hidden])").waitFor();
  });
  await page.click("[data-dx-reset]");
  await count(3);
  // The Table and JSON views, and back to the list.
  await page.click('[data-dx-views] button[value="table"]');
  await page.locator("#dx-grid .data-grid-body [role=row]").first().waitFor();
  await page.click('[data-dx-views] button[value="json"]');
  await page.locator("#dx-json-lines").waitFor();
  await page.click('[data-dx-views] button[value="list"]');
  // A document card: an app writes a second revision; the console shows the older one, reverts, then saves it back.
  await acme.db("orders").update("o1", { total: 31 });
  await page.click('[data-dx-action="refresh"]');
  const card = page.locator(".dx-doc", { hasText: "o1" }).first();
  await card.locator("summary").click();
  await card.locator('[data-dx-doc-act="copy"]').click();
  await card.locator(".dx-revs [data-dx-rev]").first().click();
  await card.locator('[data-dx-doc-act="revert"]:not([hidden])').click();
  await card.locator('[data-dx-doc-act="revert"]').waitFor({ state: "hidden" });
  await card.locator(".dx-revs [data-dx-rev]").first().click();
  await card.locator('[data-dx-doc-act="save"]:not([hidden])').click();
  await card.locator('[data-dx-doc-act="save"]').waitFor({ state: "hidden" });
  assert.equal((await acme.db<{ id: string; total: number }>("orders").get("o1"))?.total, 30);
  await card.locator('[data-dx-doc-act="history"]').click();
  await page.locator("#dx-history-dialog[open] [data-dx-version]").first().waitFor();
  await page.keyboard.press("Escape");
  await card.locator('[data-dx-doc-act="duplicate"]').click();
  await count(4);
  // Delete o3, then the Restore dialog brings it back from its history.
  const o3 = page.locator(".dx-doc", { hasText: "o3" }).first();
  await o3.locator('[data-dx-doc-act="delete"]').click();
  await page.click("#dx-confirm [data-dx-confirm-ok]");
  await count(3);
  await page.click('[data-dx-action="restore"]');
  await dx(page, "#dx-restore-dialog", { "#dx-restore-id": "o3" });
  await count(4);
  // Timestamps, one way.
  await page.click("[data-dx-features]");
  // orders keeps history from its creation, so the menu offers only timestamps.
  await page.locator('#dx-features [data-dx-action="enable-history"][disabled]').waitFor({ state: "attached" });
  await page.click('#dx-features [data-dx-action="enable-timestamps"]');
  await page.click("#dx-confirm [data-dx-confirm-ok]");
  await page.locator('[data-dx-opt="timestamps"]:not([hidden])').waitFor();
  steps.push("db collections page", "new collection", "insert tree and json", "query bar", "plan", "help", "completion", "refused filter", "table and json views", "revisions, revert and save", "copy", "versions", "duplicate", "delete", "restore", "timestamps");

  // Aggregations: a key and a measure, then the same as a MongoDB pipeline.
  await page.click("#dx-tab-agg");
  await page.click("[data-dx-add-key]");
  await page.locator("[data-dx-keys] [data-dx-key] input").last().fill("city");
  await page.click("[data-dx-agg] button[type=submit]");
  await page.locator("[data-dx-agg-table]", { hasText: "Berlin" }).waitFor();
  await page.click("[data-dx-pipeline-open]");
  await page.locator("#dx-pipeline-dialog[open] #dx-pipeline-text").waitFor();
  await dx(page, "#dx-pipeline-dialog", {});
  await page.locator("[data-dx-agg-table]", { hasText: "Berlin" }).waitFor();
  // Schema: the fields, then the JSON Schema as of now.
  await page.click("#dx-tab-schema");
  await page.locator("[data-dx-schema-table]", { hasText: "total" }).waitFor();
  await page.click('[data-dx-schema-views] button[value="json"]');
  await page.locator("[data-dx-json-schema]").waitFor();
  await page.fill("#dx-schema-at", new Date(Date.now() + 60_000).toISOString().slice(0, 19));
  await page.locator("#dx-schema-at").dispatchEvent("change");
  await page.locator("[data-dx-json-schema]").waitFor();
  // Indexes: one created, used by an equality filter, dropped.
  await page.click("#dx-tab-idx");
  await page.fill("#dx-idx-name", "by_city");
  await page.fill("#dx-idx-fields", "city");
  await page.click("#dx-p-idx button[type=submit]");
  await page.locator('[data-dx-drop-index="by_city"]').waitFor();
  await page.click("#dx-tab-docs");
  await page.fill("#dx-filter", "{ city: 'Paris' }");
  await page.click("[data-dx-query] button[type=submit]");
  await page.locator("[data-dx-plan]", { hasText: "by_city" }).waitFor();
  await page.click("#dx-tab-idx");
  await page.click('[data-dx-drop-index="by_city"]');
  await page.click("#dx-confirm [data-dx-confirm-ok]");
  await page.locator("[data-dx-idx-empty]:not([hidden])").waitFor();
  await page.click("#dx-tab-docs");
  // The query history reruns a query; the operations log lists the calls and clears.
  // Both panels start minimized, as in the original; a reader opens them.
  await page.click("#dx-history-panel .panel-minimize");
  await page.locator("[data-dx-history] [data-dx-history-run]").first().click();
  await page.click("#dx-log-panel .panel-minimize");
  await page.locator("[data-dx-log] li").first().waitFor();
  await page.click("[data-dx-clear-log]");
  await page.locator("[data-dx-log] li").first().waitFor({ state: "detached" });
  steps.push("aggregation", "pipeline", "schema fields", "json schema as of", "indexes", "query history", "operations log");

  // Export the collection as gzipped NDJSON and import it into a new collection; the database as .defussdb, merged back.
  await page.click('[data-dx-action="export"]');
  await page.locator("#dx-export-dialog[open]").waitFor();
  await page.check("#dx-ex-ndjson");
  await page.selectOption("#dx-ex-compression", "gzip");
  const [docsFile] = await Promise.all([page.waitForEvent("download"), dx(page, "#dx-export-dialog", {})]);
  assert.equal(docsFile.suggestedFilename(), "orders.ndjson.gz");
  await page.click('[data-dx-action="import"]');
  await page.setInputFiles("#dx-import-file", { name: docsFile.suggestedFilename(), mimeType: "application/gzip", buffer: await readFile(await docsFile.path()) });
  await page.locator("[data-dx-import-info]", { hasText: "4" }).waitFor();
  await dx(page, "#dx-import-dialog", { "#dx-import-coll": "copied" });
  await page.locator(`.console-sidebar a[href="${t}/db/copied"]`).waitFor();
  await nav(page, `${t}/db`);
  await page.locator('[data-dx-db-rows] tr[data-dx-coll="copied"]').waitFor();
  await page.click('.dx-db [data-dx-action="export"]');
  await page.locator("#dx-export-dialog[open]").waitFor();
  await page.check("#dx-ex-db");
  const [archive] = await Promise.all([page.waitForEvent("download"), dx(page, "#dx-export-dialog", {})]);
  assert.equal(archive.suggestedFilename(), tenant + ".defussdb");
  await page.click('.dx-db [data-dx-action="import"]');
  // Playwright keeps a download under a random name; the dialog reads the kind from the file's name.
  await page.setInputFiles("#dx-import-file", { name: archive.suggestedFilename(), mimeType: "application/octet-stream", buffer: await readFile(await archive.path()) });
  await page.locator("[data-dx-import-db]:not([hidden])").waitFor();
  await page.check("#dx-im-merge");
  await page.check("#dx-im-skip");
  await dx(page, "#dx-import-dialog", {});
  // The sidebar's "+" makes a collection too; dropping it removes it from the sidebar.
  await page.locator('.console-sidebar [data-group="db"] > summary').hover();
  await page.click('.console-sidebar [data-nav-add="db"]');
  await dx(page, "#dx-coll-dialog", { "#dx-coll-name": "scratch" });
  await view(page, `${t}/db/scratch`);
  // The "+" on a collection's row: Insert document, from another page and on the collection's own page.
  const insertFromSidebar = async (doc: string) => {
    await page.locator(".console-sidebar .console-nav-row", { has: page.locator(`a[href="${t}/db/scratch"]`) }).hover();
    await page.click('.console-sidebar [data-nav-insert="scratch"]');
    await view(page, `${t}/db/scratch`);
    await page.locator("#dx-insert-dialog[open]").waitFor();
    await page.click("#dx-ins-t-json");
    await dx(page, "#dx-insert-dialog", { "#dx-insert-dialog textarea[name=doc]": doc });
  };
  await nav(page, `${t}/db`);
  await insertFromSidebar('{ "id": "s1" }');
  await count(1);
  await insertFromSidebar('{ "id": "s2" }');
  await count(2);
  await page.click('[data-dx-action="drop-coll"]');
  await page.click("#dx-confirm [data-dx-confirm-ok]");
  await page.locator(`.console-sidebar a[href="${t}/db/scratch"]`).waitFor({ state: "detached" });
  steps.push("export collection", "import collection", "export database", "import database merged", "new collection by hover +", "insert document by hover +", "drop collection");

  // Storage: a file uploaded at the root, a folder opened, a download, a delete.
  await nav(page, `${t}/vfs`);
  await row(page, "#vfs-buckets", "files").locator("a").click();
  await view(page, `${t}/vfs/files`);
  await page.setInputFiles("[data-file-input]", { name: "hello.txt", mimeType: "text/plain", buffer: Buffer.from("hi " + phase) });
  await row(page, "#vfs-tree", "hello.txt").waitFor();
  await row(page, "#vfs-tree", "docs/").locator(".data-grid-toggle").click();
  await row(page, "#vfs-tree", "readme.txt").waitFor();
  const [download] = await Promise.all([page.waitForEvent("download"), act(page, "#vfs-tree", "readme.txt", "download")]);
  assert.equal(download.suggestedFilename(), "readme.txt");
  const chooser = page.waitForEvent("filechooser");
  await act(page, "#vfs-tree", "docs/", "upload-here");
  await (await chooser).setFiles({ name: "inner.txt", mimeType: "text/plain", buffer: Buffer.from("in") });
  await row(page, "#vfs-tree", "inner.txt").waitFor();
  await act(page, "#vfs-tree", "hello.txt", "delete");
  await confirm(page);
  await row(page, "#vfs-tree", "hello.txt").waitFor({ state: "detached" });
  assert.equal((await acme.vfs("files").head("docs/inner.txt")).found, true);
  // In a tree grid too, the Details panel shows the clicked row (a file inside the opened folder), not a neighbour.
  await row(page, "#vfs-tree", "inner.txt").locator('[role="gridcell"]').nth(1).click();
  await page.locator("#console-details:not([data-minimized])", { hasText: "docs/inner.txt" }).waitFor();
  await plus(page, "vfs", "fresh");
  steps.push("storage buckets", "upload", "folder", "download", "upload into a folder", "delete object", "new storage bucket by hover +");

  // Cache: a value read and changed, a key set with a lifetime and deleted.
  await nav(page, `${t}/cache`);
  // A bucket opens through the list page's autocomplete, narrowed by a typed prefix.
  await page.fill("#bucket-picker-input", "sess");
  await page.locator(".autocomplete-option", { hasText: "sessions" }).click();
  await view(page, `${t}/cache/sessions`);
  await page.click('[data-open-key="s1"]');
  assert.match(await dialog(page).locator('[name="value"]').inputValue(), /ada/);
  await submit(page, "cache-entry", { value: "{ user: 'grace' }" });
  assert.deepEqual(await acme.cache("sessions").get("s1"), { hit: true, value: { user: "grace" } });
  await heading(page, "set");
  await submit(page, "cache-entry", { key: "s2", value: "plain text", ttl: "60" });
  await row(page, "#cache-keys", "s2").waitFor();
  await act(page, "#cache-keys", "s2", "delete");
  await confirm(page);
  await row(page, "#cache-keys", "s2").waitFor({ state: "detached" });
  await plus(page, "cache", "fresh");
  await nav(page, `${t}/cache`);
  await heading(page, "new-bucket");
  await submit(page, "new-cache", { bucket: "other" });
  await view(page, `${t}/cache/other`);
  steps.push("cache buckets", "bucket autocomplete", "cache value", "cache set", "cache delete", "new cache bucket by hover + and button");

  // Scheduler: pause, resume and remove schedules, a new schedule, a job submitted and terminated.
  await nav(page, `${t}/scheduler`);
  await nav(page, `${t}/scheduler/ui`);
  await act(page, "#schedules", `keep-${phase}`, "pause");
  await row(page, "#schedules", `keep-${phase}`).filter({ hasText: "paused" }).waitFor();
  await act(page, "#schedules", `keep-${phase}`, "resume");
  await row(page, "#schedules", `keep-${phase}`).filter({ hasText: "active" }).waitFor();
  await act(page, "#schedules", `drop-${phase}`, "remove");
  await confirm(page);
  await row(page, "#schedules", `drop-${phase}`).filter({ hasText: "removed" }).waitFor();
  await heading(page, "new-schedule");
  await submit(page, "schedule", { id: "made-" + phase, cron: "0 3 * * *", handler: "nightly", payload: "{ days: 1 }" });
  await row(page, "#schedules", "made-" + phase).waitFor();
  await heading(page, "submit-job");
  await submit(page, "job", { id: "job-" + phase, handler: "render" });
  await row(page, "#runs", "job-" + phase).waitFor();
  await act(page, "#runs", "job-" + phase, "terminate");
  await confirm(page);
  await row(page, "#runs", "job-" + phase).filter({ hasText: "terminated" }).waitFor();
  // A new queue starts with a CRON job, opens, and is listed in the sidebar; the "+" on a queue's row adds a CRON job.
  const cronJob = (id: string) => ({ id, cron: "0 4 * * *", handler: "nightly" });
  await page.locator('.console-sidebar [data-group="scheduler"] > summary').hover();
  await page.click('.console-sidebar [data-nav-add="scheduler"]');
  await submit(page, "new-scheduler", { bucket: "fresh", ...cronJob("first-" + phase) });
  await view(page, `${t}/scheduler/fresh`);
  await row(page, "#schedules", "first-" + phase).waitFor();
  await page.locator(`.console-sidebar a[href="${t}/scheduler/fresh"]`).waitFor();
  await nav(page, `${t}/scheduler`);
  await heading(page, "new-bucket");
  await submit(page, "new-scheduler", { bucket: "other", ...cronJob("second-" + phase) });
  await view(page, `${t}/scheduler/other`);
  await page.locator(`.console-sidebar a[href="${t}/scheduler/other"]`).waitFor();
  await nav(page, `${t}/scheduler/fresh`);
  await page.locator(".console-sidebar .console-nav-row", { has: page.locator(`a[href="${t}/scheduler/other"]`) }).hover();
  await page.click('.console-sidebar [data-nav-insert="other"]');
  await submit(page, "schedule", cronJob("third-" + phase));
  await view(page, `${t}/scheduler/other`);
  await row(page, "#schedules", "third-" + phase).waitFor();
  steps.push("scheduler queues", "schedules", "new cron job", "jobs", "new queue by hover + and button, listed in the sidebar", "cron job by a queue's hover +");

  // The tenant's log.
  await nav(page, `${t}/logs`);
  await row(page, "#log", "tenant check " + phase).waitFor();
  // A clicked row opens the Details panel with its record: a flat one as a Property Grid; a new page empties it.
  await page.locator("#console-details[data-minimized]").waitFor({ state: "attached" });
  await row(page, "#log", "tenant check " + phase).locator('[data-field="message"], [role="gridcell"]').first().click();
  await page.locator("#console-details:not([data-minimized]) [data-details-grid]", { hasText: "tenant check " + phase }).waitFor();
  await nav(page, `${t}/users`);
  await page.locator("#console-details[data-minimized] .console-details-empty").waitFor({ state: "attached" });
  steps.push("tenant log", "details panel");

  // Tenant structure: every tenant mirrors tenant default.
  const m = `#/apps/${mirrorApp}`;
  const mt = (name: string) => `${m}/tenants/${name}`;
  /** Waits until the daemon's background mirror has done what `check` looks for. */
  const until = async (check: () => Promise<boolean>, what: string) => {
    for (let i = 0; !(await check()); i++) {
      assert.ok(i < 150, what);
      await page.waitForTimeout(100);
    }
  };
  const collectionsOf = async (name: string) => (await mirror.catalog.buckets(name, "db")).names;
  // New tenant b gets default's structure and none of its data; c comes into being with a first write.
  await visit(page, m);
  await heading(page, "new-tenant");
  await submit(page, "new-tenant", { tenant: "b" });
  await view(page, mt("b"));
  await page.locator('[data-structure-state="mirrors"]').waitFor();
  await page.locator(`.console-sidebar a[href="${mt("b")}/db/orders"]`).waitFor();
  await page.locator(`.console-sidebar a[href="${mt("b")}/vfs/files"]`).waitFor();
  await page.locator(`.console-sidebar a[href="${mt("b")}/scheduler/jobs"]`).waitFor();
  await mirror.tenant("c").cache("hot").set("k", 2);
  assert.deepEqual(await collectionsOf("c"), ["orders"]);
  await visit(page, mt("default"));
  await page.locator('[data-structure-state="default"]').waitFor();
  // A collection made in default reaches b and c without a question.
  await visit(page, `${mt("default")}/db`);
  await page.click('.dx-db [data-dx-action="new-coll"]');
  await dx(page, "#dx-coll-dialog", { "#dx-coll-name": "items" });
  await view(page, `${mt("default")}/db/items`);
  await until(async () => (await collectionsOf("b")).includes("items") && (await collectionsOf("c")).includes("items"), "items reaches b and c");
  await visit(page, `${mt("b")}/db`);
  await page.locator("[data-dx-db-table]", { hasText: "items" }).waitFor();
  // A collection only in b: the console asks first, and b's log records the departure.
  await page.click('.dx-db [data-dx-action="new-coll"]');
  await page.locator("#dx-confirm[open] [data-dx-confirm-text]", { hasText: "tenant default" }).waitFor();
  await page.click("#dx-confirm [data-dx-confirm-ok]");
  await dx(page, "#dx-coll-dialog", { "#dx-coll-name": "x" });
  await view(page, `${mt("b")}/db/x`);
  await visit(page, `${mt("b")}/logs`);
  await row(page, "#log", "structure departure").waitFor();
  // default makes x with history: b keeps its own x and logs an ALERT; c gets it.
  await visit(page, `${mt("default")}/db`);
  await page.click('.dx-db [data-dx-action="new-coll"]');
  await dx(page, "#dx-coll-dialog", { "#dx-coll-name": "x", "#dx-coll-history": true });
  await view(page, `${mt("default")}/db/x`);
  await until(async () => (await collectionsOf("c")).includes("x"), "x reaches c");
  await until(async () => (await mirror.tenant("b").structure()).collisions.includes("db:x"), "b reports the collision");
  await visit(page, `${mt("b")}/logs`);
  await page.locator("#log [data-log-alert]").first().waitFor();
  // The ALERT's record nests its context, so the Details panel shows it as a Property Tree.
  await page.locator("#log [data-log-alert]").first().click();
  await page.locator("#console-details [data-details-tree]").waitFor();
  // The panel shows the clicked row's record, not a neighbour's (b's log holds departure warnings around it).
  await page.locator("#console-details", { hasText: "ALERT structure collision" }).waitFor();
  await visit(page, mt("b"));
  await page.locator("[data-structure-collisions]", { hasText: "db:x" }).waitFor();
  await page.click('[data-structure] [data-action="reconcile"]');
  await page.locator('[data-structure-state="mirrors"]').waitFor();
  // A drop in default says how many tenants lose the collection, and drops it there.
  await visit(page, `${mt("default")}/db/items`);
  await page.click('[data-dx-action="drop-coll"]');
  await page.locator("#dx-confirm[open] [data-dx-confirm-text]", { hasText: "2 other tenants" }).waitFor();
  await page.click("#dx-confirm [data-dx-confirm-ok]");
  await until(async () => !(await collectionsOf("b")).includes("items") && !(await collectionsOf("c")).includes("items"), "the drop reaches b and c");
  // A CRON job and a storage bucket only in b ask first too.
  await visit(page, `${mt("b")}/scheduler/jobs`);
  await heading(page, "new-schedule");
  await confirm(page);
  await submit(page, "schedule", { id: "own", cron: "0 5 * * *", handler: "own" });
  await row(page, "#schedules", "own").waitFor();
  await visit(page, `${mt("b")}/vfs`);
  await heading(page, "new-bucket");
  await submit(page, "new-vfs", { bucket: "own" });
  await confirm(page);
  await view(page, `${mt("b")}/vfs/own`);
  // A rename moves c with its data.
  await visit(page, m);
  await act(page, "#tenants", "c", "rename");
  await submit(page, "rename-tenant", { to: "c2" });
  await row(page, "#tenants", "c2").waitFor();
  assert.equal((await mirror.tenant("c2").cache("hot").get("k")).hit, true);
  steps.push("new tenant mirrors default", "implicit tenant mirrors default", "default change reaches tenants", "departure question and warning", "collision alert", "structure status and reconcile", "drop in default reaches tenants", "rename tenant");

  // A whole app: exported as a .backplane image, deleted from every service, imported again, then replaced.
  await visit(page, "#/backplane/apps");
  const [image] = await Promise.all([page.waitForEvent("download"), act(page, "#apps", app, "export-app")]);
  assert.equal(image.suggestedFilename(), app + ".backplane");
  const imageFile = await image.path();
  await act(page, "#apps", app, "delete-app");
  await confirm(page);
  // The app stays listed while an account's claims name it (here the clerk's), but its data and sign-in are gone.
  await row(page, "#apps", app).filter({ hasText: "Not configured" }).waitFor();
  assert.equal((await acme.vfs("files").head("docs/readme.txt")).found, false);
  await page.setInputFiles("[data-image-input]", imageFile);
  // Case-sensitive: "Not configured" holds a lowercase "configured".
  await row(page, "#apps", app).filter({ hasText: /Configured/ }).waitFor();
  assert.equal((await acme.vfs("files").head("docs/readme.txt")).found, true);
  // The app exists now, so the first answer is a 409 and the console asks before it replaces the app.
  await allow(409, "/admin/apps/image", async () => {
    await page.setInputFiles("[data-image-input]", imageFile);
    await confirm(page);
  });
  await page.locator(".toast", { hasText: "imported" }).first().waitFor();
  steps.push("app export", "app delete", "app import", "app replace");
  await visit(page, `${t}/logs`);

  // Language: every route again in German, then back.
  await page.click("[data-app-locale] button");
  await page.getByRole("option", { name: /Deutsch/ }).click();
  await page.locator(".console-sidebar", { hasText: "Mandanten-Übersicht" }).waitFor();
  for (const hash of ROUTES) await visit(page, hash);
  await visit(page, "#/backplane/overview");
  await page.locator(".console-sidebar", { hasText: "Admin-Benutzer" }).waitFor();
  await page.click("[data-app-locale] button");
  await page.getByRole("option", { name: /English/ }).click();
  await page.locator(".console-sidebar", { hasText: "Admin users" }).waitFor();
  steps.push("every route in German");

  // The sidebar's width: the keyboard moves its edge, and a reload keeps it.
  const width = () => page.locator(".console-sidebar").evaluate((el) => el.getBoundingClientRect().width);
  const before = await width();
  await page.locator(".console-resizer .resizer-handle").first().focus();
  for (let i = 0; i < 5; i++) await page.keyboard.press("ArrowRight");
  const wider = await width();
  assert.ok(wider > before, `sidebar ${before}px → ${wider}px`);
  await settled(page);
  await page.reload();
  await ready(page);
  assert.ok(Math.abs((await width()) - wider) < 2, "the sidebar keeps its width after a reload");
  // A double-click on the edge restores the authored width, and the sidebar keeps the full height of the page.
  const tall = () => page.locator(".console-sidebar").evaluate((el) => [el.getBoundingClientRect().height, el.parentElement!.parentElement!.getBoundingClientRect().height]);
  const [h0, frame] = await tall();
  assert.ok(Math.abs(h0 - frame) < 2, `the sidebar fills its frame: ${h0}px of ${frame}px`);
  await page.locator(".console-resizer .resizer-handle").first().dblclick();
  assert.ok(Math.abs((await width()) - before) < 2, `a double-click restores ${before}px, got ${await width()}px`);
  const [h1] = await tall();
  assert.ok(Math.abs(h1 - h0) < 2, `a double-click keeps the sidebar's height: ${h0}px → ${h1}px`);
  steps.push("resizable sidebar");

  // The mobile navigation on a narrow screen.
  await page.setViewportSize({ width: 600, height: 900 });
  await page.click("[data-mobile-nav]");
  await page.click('#console-mobile-nav a[href="#/backplane/bots"]');
  await view(page, "#/backplane/bots");
  await page.locator("#console-mobile-nav[open]").waitFor({ state: "detached" }).catch(() => {});
  await page.setViewportSize({ width: 1400, height: 900 });
  steps.push("mobile navigation");

  // Own password: the session ends, and the new password signs in.
  await page.click(".console-user");
  await page.click("#console-user-menu [data-own-password]");
  await submit(page, "own-password", { current: password, next: password + " own" });
  await signIn(page, ops, password + " own");
  steps.push("own password");

  await resumes(page, signOut(page));
  steps.push("resume after a reload and in a second tab", "sign-out");
  await clean(problems, page);
  await page.close();
  // The other browsers of this phase sign in with the first password.
  await root.admins.list().then((all) => all.find((a) => a.email === ops)!).then((me) => root.admins.setPassword(me.id, password));

  // An app-scoped person: no Backplane in the header, a Backplane route leads to their app, which is the only one.
  const scoped = await open(browser);
  await signIn(scoped.page, clerk);
  await view(scoped.page, `#/apps/${app}`);
  assert.deepEqual(await scoped.page.locator("[data-scope-app] option").evaluateAll((o) => o.map((x) => (x as HTMLOptionElement).value)), [app]);
  await scoped.page.evaluate(() => (location.hash = "#/backplane/bots"));
  await view(scoped.page, `#/apps/${app}`);
  await clean(scoped.problems, scoped.page);
  steps.push("app-scoped person");
}

async function smoke(browser: Browser, name: string) {
  const { page, problems } = await open(browser);
  await signIn(page, ops);
  for (const hash of ROUTES) await visit(page, hash);
  await resumes(page, signOut(page));
  await clean(problems, page);
  steps.push(name + " every route");
}

const engines = { chromium, firefox, webkit };
for (const name of browsers.split(",") as (keyof typeof engines)[]) {
  const browser = await engines[name].launch();
  try {
    if (name === "chromium") await journey(browser);
    else await smoke(browser, name);
  } catch (error) {
    await journeyPage?.screenshot({ path: outputDir + "/e2e-admin-failure.png", fullPage: true }).catch(() => {});
    throw error;
  } finally {
    await browser.close();
  }
}
console.log(JSON.stringify({ admin: "passed", phase, browsers, steps }));
