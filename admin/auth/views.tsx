/** VERIFIED: scripts/e2e-admin.ts adds, edits and removes a user, and creates and revokes a key. A tenant's people and
 * agents: the users who sign in to the app in this tenant, paged from the daemon as the grid scrolls, and the API
 * keys of its agents, each shown once when it is made. */
import { morph } from "defuss-morph";
import { actions } from "../backplane/views.tsx";
import { api } from "../core/client.ts";
import { confirmThen, openDialog, showSecret } from "../core/dialogs.tsx";
import type { Row } from "../core/env.ts";
import { Button, Card, cursorPages, Empty, fill, Grid, Heading } from "../core/parts.tsx";
import { href, type Route } from "../core/store.ts";
import { common, strings } from "../core/text.ts";
import type { View } from "../core/view.ts";

const t = strings(
  {
    users: "Users",
    "users-lead": "The people who sign in to {app} in tenant {tenant}.",
    keys: "API keys",
    "keys-lead": "Keys of the agents of tenant {tenant}: each acts as a service account with its claims.",
    email: "Email",
    status: "Status",
    claims: "Claims",
    created: "Created",
    expires: "Expires",
    state: "State",
    live: "Live",
    revoked: "Revoked",
    expired: "Expired",
    actions: "Actions",
    "new-user": "New user",
    "new-key": "New API key",
    password: "Password, at least 15 characters",
    "set-password": "Set password",
    "claims-hint": "Comma-separated, such as member, admin",
    "key-name": "Name",
    "key-of": "The key of {name}",
    "key-once": "Copy it now: it is not shown again.",
    revoke: "Revoke",
    "revoke-q": "Revoke {name}?",
    "revoke-body": "The key stops working at once.",
    "remove-q": "Remove {email} from {tenant}?",
    "remove-body": "Their sessions in this tenant end at once.",
    "no-users": "No users in this tenant yet.",
    "no-keys": "No API keys in this tenant yet.",
    "auth-off": "Sign-in for this app is not registered, or the daemon runs without a master key: see the app's Sign-in page.",
    "open-signin": "Open the Sign-in page",
  },
  {
    users: "Benutzer",
    "users-lead": "Die Personen, die sich bei {app} im Mandanten {tenant} anmelden.",
    keys: "API-Schlüssel",
    "keys-lead": "Schlüssel der Agenten des Mandanten {tenant}: Jeder handelt als Dienstkonto mit seinen Claims.",
    email: "E-Mail",
    status: "Status",
    claims: "Claims",
    created: "Angelegt",
    expires: "Läuft ab",
    state: "Zustand",
    live: "Gültig",
    revoked: "Widerrufen",
    expired: "Abgelaufen",
    actions: "Aktionen",
    "new-user": "Neuer Benutzer",
    "new-key": "Neuer API-Schlüssel",
    password: "Passwort, mindestens 15 Zeichen",
    "set-password": "Passwort setzen",
    "claims-hint": "Durch Kommas getrennt, etwa member, admin",
    "key-name": "Name",
    "key-of": "Der Schlüssel von {name}",
    "key-once": "Kopiere ihn jetzt: Er wird nicht noch einmal angezeigt.",
    revoke: "Widerrufen",
    "revoke-q": "{name} widerrufen?",
    "revoke-body": "Der Schlüssel funktioniert sofort nicht mehr.",
    "remove-q": "{email} aus {tenant} entfernen?",
    "remove-body": "Ihre Sitzungen in diesem Mandanten enden sofort.",
    "no-users": "Noch keine Benutzer in diesem Mandanten.",
    "no-keys": "Noch keine API-Schlüssel in diesem Mandanten.",
    "auth-off": "Die Anmeldung dieser App ist nicht registriert, oder der Daemon läuft ohne Master-Schlüssel: siehe die Anmelde-Seite der App.",
    "open-signin": "Anmelde-Seite öffnen",
  },
);

const list = (text: unknown) =>
  String(text ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
const scopeOf = (route: Route) => ({ app: route.app, tenant: route.tenant });
/** Whether the app can hold users: its sign-in is registered and the daemon has a master key. Otherwise the page
 * says so, with a link to the app's Sign-in page, instead of a grid whose every call would fail. */
async function authReady(el: HTMLElement, route: Route) {
  const status = await api().auth.status({ app: route.app });
  if (status.enabled && status.configured) return true;
  morph(
    el.querySelector<HTMLElement>(".console-stack")!,
    <div class="console-stack">
      <Empty icon="lock" title={t("auth-off")}>
        <a class="btn" href={href({ app: route.app, page: "signin" })}>
          {t("open-signin")}
        </a>
      </Empty>
    </div>,
  );
  return false;
}

const users: View = {
  render: (route) => (
    <div class="console-stack">
      <Heading title={t("users")} lead={t("users-lead", { app: route.app, tenant: route.tenant })} actions={<Button icon="user-plus" label={t("new-user")} variant="default" data="new-user" />} />
      <Card>
        <Grid
          id="users"
          label={t("users")}
          paging="infinite"
          empty={t("no-users")}
          columns={[
            { field: "email", label: t("email"), width: "minmax(14rem, 1fr)", filter: "text", locked: true },
            { field: "claims", label: t("claims"), width: "minmax(8rem, 1fr)", filter: "text" },
            { field: "status", label: t("status"), width: "8rem", filter: "select" },
            { field: "createdAt", label: t("created"), width: "12rem", format: "date" },
            { field: "actions", label: t("actions"), width: "8rem", sortable: false },
          ]}
        />
      </Card>
    </div>
  ),
  async mount(el, route, signal) {
    if (!(await authReady(el, route))) return;
    const scope = scopeOf(route);
    const grid = el.querySelector<HTMLElement>("#users")!;
    const load = () =>
      fill(grid, [], {
        idField: "subjectId",
        cells: {
          actions: (cell, r) =>
            actions(
              cell,
              <>
                <Button
                  icon="key-round"
                  label={t("set-password")}
                  hideLabel
                  data="password"
                  onClick={() =>
                    openDialog({
                      kind: "form",
                      id: "member-password",
                      title: t("set-password"),
                      lead: String(r.email),
                      action: common("save"),
                      fields: [{ name: "password", label: t("password"), type: "password", required: true }],
                      submit: (v) => api().auth.setPassword(scope, String(r.subjectId), String(v.password)),
                    })
                  }
                />
                <Button
                  icon="trash-2"
                  label={common("remove")}
                  hideLabel
                  variant="ghost"
                  data="remove"
                  onClick={() =>
                    confirmThen(t("remove-q", { email: String(r.email), tenant: route.tenant }), t("remove-body"), common("remove"), () =>
                      api().auth.removeMember(scope, String(r.subjectId)).then(load),
                    )
                  }
                />
              </>,
            ),
        },
        load: cursorPages(
          (after, limit) => api().auth.members(scope, { limit, ...(after ? { after } : {}) }).then((p) => ({ rows: p.items, next: p.next })),
          (m) => ({ ...m, claims: m.claims.join(", ") }) as Row,
        ),
      });
    el.querySelector('[data-action="new-user"]')!.addEventListener(
      "click",
      () =>
        openDialog({
          kind: "form",
          id: "member",
          title: t("new-user"),
          action: common("create"),
          fields: [
            { name: "email", label: t("email"), type: "email", required: true },
            { name: "password", label: t("password"), type: "password", required: true },
            { name: "claims", label: t("claims"), hint: t("claims-hint") },
          ],
          submit: (v) => api().auth.addMember(scope, { email: String(v.email), password: String(v.password), claims: list(v.claims) }).then(load),
        }),
      { signal },
    );
    await load();
  },
};

const keys: View = {
  render: (route) => (
    <div class="console-stack">
      <Heading title={t("keys")} lead={t("keys-lead", { tenant: route.tenant })} actions={<Button icon="plus" label={t("new-key")} variant="default" data="new-key" />} />
      <Card>
        <Grid
          id="keys"
          label={t("keys")}
          empty={t("no-keys")}
          columns={[
            { field: "name", label: t("key-name"), width: "minmax(10rem, 1fr)", filter: "text", locked: true },
            { field: "claims", label: t("claims"), width: "minmax(8rem, 1fr)", filter: "text" },
            { field: "state", label: t("state"), width: "8rem", filter: "select" },
            { field: "createdAt", label: t("created"), width: "12rem", format: "date" },
            { field: "expiresAt", label: t("expires"), width: "12rem", format: "date" },
            { field: "actions", label: t("actions"), width: "6rem", sortable: false },
          ]}
        />
      </Card>
    </div>
  ),
  async mount(el, route, signal) {
    if (!(await authReady(el, route))) return;
    const scope = scopeOf(route);
    const grid = el.querySelector<HTMLElement>("#keys")!;
    const load = async () => {
      const now = Date.now();
      const all = await api().auth.listApiKeys(scope);
      await fill(
        grid,
        all.map((k) => ({ ...k, claims: k.claims.join(", "), state: k.revokedAt ? t("revoked") : k.expiresAt <= now ? t("expired") : t("live") }) as Row),
        {
          cells: {
            actions: (cell, r) =>
              r.state === t("live")
                ? actions(
                    cell,
                    <Button
                      icon="trash-2"
                      label={t("revoke")}
                      hideLabel
                      variant="ghost"
                      data="revoke"
                      onClick={() => confirmThen(t("revoke-q", { name: String(r.name) }), t("revoke-body"), t("revoke"), () => api().auth.revokeApiKey(scope, String(r.id)).then(load))}
                    />,
                  )
                : morph(cell, <span class="console-muted">{common("none")}</span>),
          },
        },
      );
    };
    el.querySelector('[data-action="new-key"]')!.addEventListener(
      "click",
      () =>
        openDialog({
          kind: "form",
          id: "api-key",
          title: t("new-key"),
          action: common("create"),
          fields: [
            { name: "name", label: t("key-name"), required: true },
            { name: "claims", label: t("claims"), hint: t("claims-hint") },
          ],
          submit: async (v) => {
            const key = await api().auth.createApiKey(scope, { name: String(v.name), claims: list(v.claims) });
            await load();
            showSecret(t("key-of", { name: key.name }), t("key-once"), key.key);
          },
        }),
      { signal },
    );
    await load();
  },
};

export const authViews: Record<string, View> = { "tenant:users": users, "tenant:keys": keys };
