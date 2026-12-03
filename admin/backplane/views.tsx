/** VERIFIED: scripts/e2e-admin.ts visits each page and runs each action. The Backplane's own pages, for admins: an
 * overview of the daemon, every app, the bot users with their keys, the people who sign in here, and the daemon's
 * log. Every list is a Data Grid; a row's actions are buttons in its last cell. */
import { morph, type VNodeChild } from "defuss-morph";
import { api } from "../core/client.ts";
import { attempt, confirmThen, openDialog, showSecret } from "../core/dialogs.tsx";
import { type Row, toast } from "../core/env.ts";
import { rpcFetch } from "../core/session.ts";
import { IMAGE_EXTENSION } from "../../src/db/formats.ts";
import { Icon } from "../core/icons.tsx";
import { Button, Card, fill, Grid, Heading } from "../core/parts.tsx";
import { loadApps } from "../core/shell.tsx";
import { BACKPLANE, href, store } from "../core/store.ts";
import { common, strings } from "../core/text.ts";
import type { View } from "../core/view.ts";
import { LogPanel, mountLog } from "../logs/views.tsx";

const t = strings(
  {
    overview: "Backplane",
    "overview-lead": "The daemon, its apps, bots and admin users, and its latest warnings and errors.",
    apps: "Apps",
    "apps-lead": "Every app that holds data or that an account reaches, with its sign-in registration.",
    bots: "Bots",
    "bots-lead": "API keys of the backplane for apps and agents. A key is shown once, when it is made or rotated.",
    admins: "Admin users",
    "admins-lead": "The people who sign in to this console, and the apps they reach.",
    log: "Daemon log",
    "log-lead": "The daemon's own log: requests that failed, admin calls, maintenance.",
    recent: "Latest warnings and errors",
    "kpi-apps": "Apps",
    "kpi-bots": "Bots",
    "kpi-bots-live": "{live} with a live key",
    "kpi-admins": "Admin users",
    "kpi-auth": "Sign-in",
    on: "On",
    off: "Off",
    app: "App",
    signin: "Sign-in",
    origin: "Origin",
    configured: "Configured",
    "not-configured": "Not configured",
    reach: "Reach",
    key: "Key",
    expires: "Expires",
    email: "Email",
    status: "Status",
    created: "Created",
    actions: "Actions",
    "new-bot": "New bot",
    "new-admin": "New admin user",
    "bot-name": "Name",
    "bot-apps": "Apps, comma-separated",
    "bot-admin": "Admin: every app, bots and admin users",
    "admin-email": "Email",
    "admin-password": "Password, at least 15 characters",
    rotate: "Rotate key",
    revoke: "Revoke",
    access: "Change access",
    password: "Set password",
    "key-of": "The key of {name}",
    "key-once": "Copy it now: it is not shown again.",
    "rotate-q": "Rotate the key of {name}?",
    "rotate-body": "Its current key stops working at once; the new one is shown once.",
    "revoke-q": "Revoke {name}?",
    "revoke-body": "Its key stops working at once.",
    "remove-q": "Remove {email}?",
    "remove-body": "They can no longer sign in, and their session ends at once.",
    "no-bots": "No bots yet.",
    "no-admins": "No admin users yet.",
    "no-apps": "No app holds data yet.",
    "import-app": "Import app",
    "export-app": "Export {app}",
    "delete-app": "Delete {app}",
    "delete-app-q": "Delete the app {app}?",
    "delete-app-body": "Every tenant's database, storage, cache, schedules, logs and sign-in data of {app} are deleted. Export it first to keep a copy.",
    "replace-app-q": "Replace the app {app}?",
    "replace-app-body": "{app} exists. Importing the image deletes its current data and puts the image's in its place.",
    "app-deleted": "{app} deleted",
    "app-imported": "{app} imported: {files} files, {schedules} schedules",
    exporting: "Exporting {app}…",
    importing: "Importing {name}…",
    replace: "Replace",
    "every-app": "Every app",
  },
  {
    overview: "Backplane",
    "overview-lead": "Der Daemon, seine Apps, Bots und Admin-Benutzer und seine letzten Warnungen und Fehler.",
    apps: "Apps",
    "apps-lead": "Jede App, die Daten hält oder die ein Konto erreicht, mit ihrer Anmelde-Registrierung.",
    bots: "Bots",
    "bots-lead": "API-Schlüssel des Backplane für Apps und Agenten. Ein Schlüssel wird einmal gezeigt, beim Anlegen oder Rotieren.",
    admins: "Admin-Benutzer",
    "admins-lead": "Die Personen, die sich an dieser Konsole anmelden, und die Apps, die sie erreichen.",
    log: "Daemon-Log",
    "log-lead": "Das eigene Log des Daemons: fehlgeschlagene Anfragen, Admin-Aufrufe, Wartung.",
    recent: "Letzte Warnungen und Fehler",
    "kpi-apps": "Apps",
    "kpi-bots": "Bots",
    "kpi-bots-live": "{live} mit gültigem Schlüssel",
    "kpi-admins": "Admin-Benutzer",
    "kpi-auth": "Anmeldung",
    on: "An",
    off: "Aus",
    app: "App",
    signin: "Anmeldung",
    origin: "Origin",
    configured: "Eingerichtet",
    "not-configured": "Nicht eingerichtet",
    reach: "Reichweite",
    key: "Schlüssel",
    expires: "Läuft ab",
    email: "E-Mail",
    status: "Status",
    created: "Angelegt",
    actions: "Aktionen",
    "new-bot": "Neuer Bot",
    "new-admin": "Neuer Admin-Benutzer",
    "bot-name": "Name",
    "bot-apps": "Apps, durch Kommas getrennt",
    "bot-admin": "Admin: jede App, Bots und Admin-Benutzer",
    "admin-email": "E-Mail",
    "admin-password": "Passwort, mindestens 15 Zeichen",
    rotate: "Schlüssel rotieren",
    revoke: "Widerrufen",
    access: "Zugriff ändern",
    password: "Passwort setzen",
    "key-of": "Der Schlüssel von {name}",
    "key-once": "Kopiere ihn jetzt: Er wird nicht noch einmal angezeigt.",
    "rotate-q": "Den Schlüssel von {name} rotieren?",
    "rotate-body": "Sein aktueller Schlüssel funktioniert sofort nicht mehr; der neue wird einmal gezeigt.",
    "revoke-q": "{name} widerrufen?",
    "revoke-body": "Sein Schlüssel funktioniert sofort nicht mehr.",
    "remove-q": "{email} entfernen?",
    "remove-body": "Die Person kann sich nicht mehr anmelden, und ihre Sitzung endet sofort.",
    "no-bots": "Noch keine Bots.",
    "no-admins": "Noch keine Admin-Benutzer.",
    "no-apps": "Noch keine App hält Daten.",
    "import-app": "App importieren",
    "export-app": "{app} exportieren",
    "delete-app": "{app} löschen",
    "delete-app-q": "Die App {app} löschen?",
    "delete-app-body": "Datenbank, Speicher, Cache, Zeitpläne, Logs und Anmeldedaten jedes Mandanten von {app} werden gelöscht. Exportiere sie vorher, um eine Kopie zu behalten.",
    "replace-app-q": "Die App {app} ersetzen?",
    "replace-app-body": "{app} existiert. Der Import löscht ihre aktuellen Daten und setzt die des Abbilds an ihre Stelle.",
    "app-deleted": "{app} gelöscht",
    "app-imported": "{app} importiert: {files} Dateien, {schedules} Zeitpläne",
    exporting: "{app} wird exportiert …",
    importing: "{name} wird importiert …",
    replace: "Ersetzen",
    "every-app": "Jede App",
  },
);

/** A row's actions, morphed into its cell. */
export const actions = (el: HTMLElement, buttons: VNodeChild) => morph(el, <div class="console-row-actions">{buttons}</div>);
const reach = (r: { apps: string[]; admin: boolean }) => (r.admin ? t("every-app") : r.apps.join(", "));
const apps = (text: unknown) =>
  String(text ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

function Kpi({ icon, label, value, sub }: { icon: string; label: string; value: string; sub?: string }) {
  return (
    <div class="card console-kpi">
      <span class="console-kpi-icon" aria-hidden="true">
        <Icon name={icon} />
      </span>
      <div>
        <p class="console-muted">{label}</p>
        <p class="console-kpi-value">{value}</p>
        {sub ? <p class="console-muted">{sub}</p> : null}
      </div>
    </div>
  );
}

const overview: View = {
  render: () => (
    <div class="console-stack">
      <Heading title={t("overview")} lead={t("overview-lead")} />
      <div class="console-kpis" data-kpis=""></div>
      <Card title={t("recent")}>
        <LogPanel id="recent" levels="warn" since="h24" />
      </Card>
    </div>
  ),
  async mount(el, _route, signal) {
    const [bots, admins] = await Promise.all([api().bots.list(), api().admins.list()]);
    morph(
      el.querySelector<HTMLElement>("[data-kpis]")!,
      <>
        <Kpi icon="boxes" label={t("kpi-apps")} value={String(store.apps.length)} />
        <Kpi icon="bot" label={t("kpi-bots")} value={String(bots.length)} sub={t("kpi-bots-live", { live: bots.filter((b) => b.keyId).length })} />
        <Kpi icon="shield-user" label={t("kpi-admins")} value={String(admins.length)} />
        <Kpi icon="lock" label={t("kpi-auth")} value={store.authOn ? t("on") : t("off")} />
      </>,
    );
    await mountLog(el, "recent", { app: BACKPLANE }, signal);
  },
};

/** A failed file route's message: its JSON `error`, else the status. */
async function failure(response: Response) {
  const text = await response.text();
  try {
    return new Error((JSON.parse(text) as { error?: string }).error || String(response.status));
  } catch {
    return new Error(text || String(response.status));
  }
}

/** Every app, with its sign-in registration; per app an export of its whole `.backplane` image and a delete, and an
 * import of an image. The image travels through /admin/apps/image, because it is larger than an RPC body may be. */
const appsPage: View = {
  render: () => (
    <div class="console-stack">
      <Heading
        title={t("apps")}
        lead={t("apps-lead")}
        actions={
          <>
            <Button icon="upload" label={t("import-app")} data="import-app" />
            <Button icon="refresh-cw" label={common("refresh")} data="refresh" />
          </>
        }
      />
      <input type="file" accept={IMAGE_EXTENSION} hidden data-image-input="" aria-label={t("import-app")} />
      <Card>
        <Grid
          id="apps"
          label={t("apps")}
          empty={t("no-apps")}
          columns={[
            { field: "id", label: t("app"), width: "minmax(12rem, 1fr)", filter: "text", locked: true },
            { field: "signin", label: t("signin"), width: "10rem", filter: "select" },
            { field: "origin", label: t("origin"), width: "minmax(14rem, 1fr)", filter: "text" },
            { field: "actions", label: t("actions"), width: "7rem", sortable: false },
          ]}
        />
      </Card>
    </div>
  ),
  async mount(el, _route, signal) {
    const grid = el.querySelector<HTMLElement>("#apps")!;
    const picker = el.querySelector<HTMLInputElement>("[data-image-input]")!;
    const load = async () => {
      await loadApps();
      const statuses = await Promise.all(store.apps.map((app) => api().auth.status({ app }).catch(() => null)));
      await fill(
        grid,
        store.apps.map((app, i) => ({
          id: app,
          signin: statuses[i]?.configured ? t("configured") : t("not-configured"),
          origin: statuses[i]?.origin ?? "",
        })),
        {
          cells: {
            id: (cell, r) => morph(cell, <a href={href({ app: String(r.id) })}>{String(r.id)}</a>),
            actions: (cell, r) =>
              actions(
                cell,
                <>
                  <Button icon="download" label={t("export-app", { app: String(r.id) })} hideLabel data="export-app" onClick={() => void attempt(t("export-app", { app: String(r.id) }), () => exportApp(String(r.id)))} />
                  <Button
                    icon="trash-2"
                    label={t("delete-app", { app: String(r.id) })}
                    hideLabel
                    variant="ghost"
                    data="delete-app"
                    onClick={() =>
                      confirmThen(t("delete-app-q", { app: String(r.id) }), t("delete-app-body", { app: String(r.id) }), common("delete"), async () => {
                        await api().apps.remove(String(r.id));
                        toast(t("app-deleted", { app: String(r.id) }));
                        await load();
                      })
                    }
                  />
                </>,
              ),
          },
        },
      );
    };
    async function exportApp(app: string) {
      toast(t("exporting", { app }));
      const response = await rpcFetch("/admin/apps/image?" + new URLSearchParams({ app }));
      if (!response.ok) throw await failure(response);
      const link = document.createElement("a");
      link.href = URL.createObjectURL(await response.blob());
      link.download = app + IMAGE_EXTENSION;
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 10_000);
    }
    /** Imports the picked image; an app of the same name is replaced only after the reader confirms it. */
    async function importApp(file: File, replace = false): Promise<void> {
      toast(t("importing", { name: file.name }));
      const response = await rpcFetch("/admin/apps/image" + (replace ? "?replace=1" : ""), { method: "POST", body: file });
      if (response.status === 409 && !replace) {
        const app = file.name.replace(/\.backplane$/i, "");
        confirmThen(t("replace-app-q", { app }), t("replace-app-body", { app }), t("replace"), () => importApp(file, true));
        return;
      }
      if (!response.ok) throw await failure(response);
      const done = (await response.json()) as { app: string; files: number; schedules: number };
      toast(t("app-imported", { app: done.app, files: done.files, schedules: done.schedules }));
      await load();
    }
    el.querySelector('[data-action="import-app"]')!.addEventListener(
      "click",
      () => {
        picker.value = "";
        picker.click();
      },
      { signal },
    );
    picker.addEventListener("change", () => {
      const file = picker.files?.[0];
      // Cleared at once, so picking the same file again is a change too.
      picker.value = "";
      if (file) void attempt(t("import-app"), () => importApp(file));
    }, { signal });
    el.querySelector('[data-action="refresh"]')!.addEventListener("click", () => void attempt(common("refresh"), load), { signal });
    await load();
  },
};

const botsPage: View = {
  render: () => (
    <div class="console-stack">
      <Heading title={t("bots")} lead={t("bots-lead")} actions={<Button icon="plus" label={t("new-bot")} variant="default" data="new-bot" />} />
      <Card>
        <Grid
          id="bots"
          label={t("bots")}
          empty={t("no-bots")}
          columns={[
            { field: "name", label: t("bot-name"), width: "minmax(10rem, 1fr)", filter: "text", locked: true },
            { field: "reach", label: t("reach"), width: "minmax(10rem, 1fr)", filter: "text" },
            { field: "keyId", label: t("key"), width: "12rem" },
            { field: "expiresAt", label: t("expires"), width: "12rem", format: "date" },
            { field: "actions", label: t("actions"), width: "9rem", sortable: false },
          ]}
        />
      </Card>
    </div>
  ),
  async mount(el, _route, signal) {
    const grid = el.querySelector<HTMLElement>("#bots")!;
    const load = async () => {
      const bots = await api().bots.list();
      await fill(
        grid,
        bots.map((b) => ({ ...b, reach: reach(b), keyId: b.keyId ?? common("none") }) as Row),
        {
          cells: {
            actions: (cell, r) =>
              actions(
                cell,
                <>
                  <Button
                    icon="rotate-cw"
                    label={t("rotate")}
                    hideLabel
                    data="rotate"
                    onClick={() =>
                      confirmThen(t("rotate-q", { name: String(r.name) }), t("rotate-body"), t("rotate"), async () => {
                        const bot = await api().bots.rotate(String(r.id));
                        await load();
                        showSecret(t("key-of", { name: bot.name }), t("key-once"), bot.key);
                      })
                    }
                  />
                  <Button
                    icon="trash-2"
                    label={t("revoke")}
                    hideLabel
                    variant="ghost"
                    data="revoke"
                    onClick={() => confirmThen(t("revoke-q", { name: String(r.name) }), t("revoke-body"), t("revoke"), () => api().bots.revoke(String(r.id)).then(load))}
                  />
                </>,
              ),
          },
        },
      );
    };
    el.querySelector('[data-action="new-bot"]')!.addEventListener(
      "click",
      () =>
        openDialog({
          kind: "form",
          id: "bot",
          title: t("new-bot"),
          action: common("create"),
          fields: [
            { name: "name", label: t("bot-name"), required: true },
            { name: "apps", label: t("bot-apps") },
            { name: "admin", label: t("bot-admin"), type: "checkbox" },
          ],
          submit: async (v) => {
            const bot = await api().bots.create({ name: String(v.name), apps: apps(v.apps), admin: v.admin === true });
            await load();
            showSecret(t("key-of", { name: bot.name }), t("key-once"), bot.key);
          },
        }),
      { signal },
    );
    await load();
  },
};

const adminsPage: View = {
  render: () => (
    <div class="console-stack">
      <Heading title={t("admins")} lead={t("admins-lead")} actions={<Button icon="user-plus" label={t("new-admin")} variant="default" data="new-admin" />} />
      <Card>
        <Grid
          id="admins"
          label={t("admins")}
          empty={t("no-admins")}
          columns={[
            { field: "email", label: t("email"), width: "minmax(14rem, 1fr)", filter: "text", locked: true },
            { field: "reach", label: t("reach"), width: "minmax(10rem, 1fr)", filter: "text" },
            { field: "status", label: t("status"), width: "8rem", filter: "select" },
            { field: "createdAt", label: t("created"), width: "12rem", format: "date" },
            { field: "actions", label: t("actions"), width: "11rem", sortable: false },
          ]}
        />
      </Card>
    </div>
  ),
  async mount(el, _route, signal) {
    const grid = el.querySelector<HTMLElement>("#admins")!;
    const accessFields = (r?: Row) => [
      { name: "apps", label: t("bot-apps"), value: r ? String((r.apps as string[]).join(", ")) : "" },
      { name: "admin", label: t("bot-admin"), type: "checkbox" as const, value: r?.admin === true },
    ];
    const load = async () => {
      const people = await api().admins.list();
      await fill(
        grid,
        people.map((p) => ({ ...p, reach: reach(p) }) as Row),
        {
          cells: {
            actions: (cell, r) =>
              actions(
                cell,
                <>
                  <Button
                    icon="user-pen"
                    label={t("access")}
                    hideLabel
                    data="access"
                    onClick={() =>
                      openDialog({
                        kind: "form",
                        id: "access",
                        title: t("access"),
                        lead: String(r.email),
                        action: common("save"),
                        fields: accessFields(r),
                        submit: (v) => api().admins.setAccess(String(r.id), { apps: apps(v.apps), admin: v.admin === true }).then(load),
                      })
                    }
                  />
                  <Button
                    icon="key-round"
                    label={t("password")}
                    hideLabel
                    data="password"
                    onClick={() =>
                      openDialog({
                        kind: "form",
                        id: "password",
                        title: t("password"),
                        lead: String(r.email),
                        action: common("save"),
                        fields: [{ name: "password", label: t("admin-password"), type: "password", required: true }],
                        submit: (v) => api().admins.setPassword(String(r.id), String(v.password)),
                      })
                    }
                  />
                  <Button
                    icon="trash-2"
                    label={common("remove")}
                    hideLabel
                    variant="ghost"
                    data="remove"
                    onClick={() => confirmThen(t("remove-q", { email: String(r.email) }), t("remove-body"), common("remove"), () => api().admins.remove(String(r.id)).then(load))}
                  />
                </>,
              ),
          },
        },
      );
    };
    el.querySelector('[data-action="new-admin"]')!.addEventListener(
      "click",
      () =>
        openDialog({
          kind: "form",
          id: "admin",
          title: t("new-admin"),
          action: common("create"),
          fields: [
            { name: "email", label: t("admin-email"), type: "email", required: true },
            { name: "password", label: t("admin-password"), type: "password", required: true },
            ...accessFields(),
          ],
          submit: (v) => api().admins.create({ email: String(v.email), password: String(v.password), apps: apps(v.apps), admin: v.admin === true }).then(load),
        }),
      { signal },
    );
    await load();
  },
};

const logPage: View = {
  render: () => (
    <div class="console-stack">
      <Heading title={t("log")} lead={t("log-lead")} />
      <Card>
        <LogPanel id="daemon-log" since="h24" />
      </Card>
    </div>
  ),
  mount: (el, _route, signal) => mountLog(el, "daemon-log", { app: BACKPLANE }, signal),
};

export const backplaneViews: Record<string, View> = {
  "backplane:overview": overview,
  "backplane:apps": appsPage,
  "backplane:bots": botsPage,
  "backplane:admins": adminsPage,
  "backplane:log": logPage,
};
