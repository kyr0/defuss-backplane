/** VERIFIED: scripts/e2e-admin.ts visits these pages, saves an origin, creates and renames a tenant and reads a
 * tenant's structure. An app's own pages: its overview with every tenant that holds data, paged from the catalog, with
 * New tenant (it gets tenant default's structure, src/structure/structure.ts) and Rename; its sign-in registration; and
 * a tenant's overview with its buckets, its structure against tenant default and its latest warnings. */
import { morph } from "defuss-morph";
import { api } from "../core/client.ts";
import { attempt, openDialog, showSecret } from "../core/dialogs.tsx";
import { actions } from "../backplane/views.tsx";
import { DEFAULT_TENANT, mirrors } from "../core/structure.tsx";
import { toast } from "../core/env.ts";
import { Button, Card, cursorPages, field, fill, Grid, Heading } from "../core/parts.tsx";
import { Icon } from "../core/icons.tsx";
import { BUCKET_SERVICES, go, href, type Route } from "../core/store.ts";
import { LogPanel, mountLog } from "../logs/views.tsx";
import { common, strings } from "../core/text.ts";
import type { View } from "../core/view.ts";

const t = strings(
  {
    overview: "App {app}",
    "overview-lead": "Its tenants with data. Pick one in the header, or open it here, to see its database, storage, cache, scheduler, users and logs.",
    tenants: "Tenants",
    tenant: "Tenant",
    "no-tenants": "No tenant of this app holds data yet.",
    signin: "Sign-in",
    "signin-lead": "The origins whose pages may sign people in to {app}, through the app's own /auth proxy.",
    state: "State",
    off: "Off: the daemon has no BACKPLANE_AUTH_MASTER_KEY.",
    unregistered: "Not registered yet.",
    registered: "Registered",
    origin: "Origin",
    origins: "Origins",
    aliases: "Aliases",
    hops: "Trusted proxy hops",
    issuer: "Issuer",
    audience: "Audience",
    "origin-hint": "The app's exact public origins, such as https://tracker.example, separated by commas; the first is the primary. Registering again replaces the list and keeps the accounts.",
    register: "Register",
    saved: "Sign-in registered",
    "tenant-title": "Tenant {tenant}",
    "tenant-lead": "What tenant {tenant} of {app} holds, and its latest warnings and errors.",
    db: "Collections",
    vfs: "Storage buckets",
    cache: "Cache buckets",
    scheduler: "Scheduler queues",
    "at-least": "{count}+",
    recent: "Latest warnings and errors",
    "new-tenant": "New tenant",
    "new-tenant-lead": "A new tenant gets the structure of tenant default: its collections, buckets and CRON schedules, never its data.",
    "tenant-made": "Tenant {tenant} created",
    "tenant-made-detail": "{count} elements from tenant default; {collisions} collisions",
    rename: "Rename",
    "rename-lead": "Moves everything tenant {tenant} holds to the new name: data, logs, schedules, people and agents. Agents get new API keys; their old keys stop working. People sign in again.",
    "new-name": "New name",
    renamed: "Tenant {tenant} renamed to {to}",
    "renamed-keys": "New API keys",
    "renamed-keys-body": "The agents of the renamed tenant have new keys, shown only now. Their old keys no longer work.",
    actions: "Actions",
    structure: "Structure",
    "structure-default": "This is tenant default: every other tenant of {app} mirrors its collections, buckets and CRON schedules. Change the structure here, and every tenant gets it.",
    "structure-none": "{app} has no tenant default, so no tenant mirrors another.",
    "structure-lead": "Tenant {tenant} mirrors tenant default: {count} elements came from it.",
    inherited: "Inherited",
    departures: "Departures",
    collisions: "Collisions",
    "no-departures": "None: the structure matches tenant default.",
    "no-collisions": "None.",
    "how-own": "only here",
    "how-changed": "changed here",
    "how-dropped": "dropped here",
    reconcile: "Reconcile now",
    reconciled: "Reconciled: {added} added, {updated} updated, {removed} removed, {collisions} collisions",
  },
  {
    overview: "App {app}",
    "overview-lead": "Ihre Mandanten mit Daten. Wähle oben einen aus, oder öffne ihn hier, um Datenbank, Speicher, Cache, Scheduler, Benutzer und Logs zu sehen.",
    tenants: "Mandanten",
    tenant: "Mandant",
    "no-tenants": "Noch kein Mandant dieser App hält Daten.",
    signin: "Anmeldung",
    "signin-lead": "Die Origins, deren Seiten Personen bei {app} anmelden dürfen, über den eigenen /auth-Proxy der App.",
    state: "Zustand",
    off: "Aus: Der Daemon hat keinen BACKPLANE_AUTH_MASTER_KEY.",
    unregistered: "Noch nicht registriert.",
    registered: "Registriert",
    origin: "Origin",
    origins: "Origins",
    aliases: "Aliasse",
    hops: "Vertrauenswürdige Proxy-Hops",
    issuer: "Issuer",
    audience: "Audience",
    "origin-hint": "Die exakten öffentlichen Origins der App, etwa https://tracker.example, durch Kommas getrennt; der erste ist der primäre. Eine erneute Registrierung ersetzt die Liste und behält die Konten.",
    register: "Registrieren",
    saved: "Anmeldung registriert",
    "tenant-title": "Mandant {tenant}",
    "tenant-lead": "Was der Mandant {tenant} von {app} hält, und seine letzten Warnungen und Fehler.",
    db: "Collections",
    vfs: "Speicher-Buckets",
    cache: "Cache-Buckets",
    scheduler: "Scheduler-Warteschlangen",
    "at-least": "{count}+",
    recent: "Letzte Warnungen und Fehler",
    "new-tenant": "Neuer Mandant",
    "new-tenant-lead": "Ein neuer Mandant bekommt die Struktur des Mandanten default: seine Collections, Buckets und CRON-Zeitpläne, nie seine Daten.",
    "tenant-made": "Mandant {tenant} angelegt",
    "tenant-made-detail": "{count} Elemente vom Mandanten default; {collisions} Kollisionen",
    rename: "Umbenennen",
    "rename-lead": "Verschiebt alles, was der Mandant {tenant} hält, unter den neuen Namen: Daten, Logs, Zeitpläne, Personen und Agenten. Agenten bekommen neue API-Schlüssel; ihre alten gelten nicht mehr. Personen melden sich neu an.",
    "new-name": "Neuer Name",
    renamed: "Mandant {tenant} in {to} umbenannt",
    "renamed-keys": "Neue API-Schlüssel",
    "renamed-keys-body": "Die Agenten des umbenannten Mandanten haben neue Schlüssel, nur jetzt sichtbar. Ihre alten Schlüssel gelten nicht mehr.",
    actions: "Aktionen",
    structure: "Struktur",
    "structure-default": "Das ist der Mandant default: Jeder andere Mandant von {app} spiegelt seine Collections, Buckets und CRON-Zeitpläne. Ändere die Struktur hier, dann bekommt sie jeder Mandant.",
    "structure-none": "{app} hat keinen Mandanten default, also spiegelt kein Mandant einen anderen.",
    "structure-lead": "Der Mandant {tenant} spiegelt den Mandanten default: {count} Elemente kamen von dort.",
    inherited: "Geerbt",
    departures: "Abweichungen",
    collisions: "Kollisionen",
    "no-departures": "Keine: Die Struktur entspricht dem Mandanten default.",
    "no-collisions": "Keine.",
    "how-own": "nur hier",
    "how-changed": "hier geändert",
    "how-dropped": "hier gelöscht",
    reconcile: "Jetzt abgleichen",
    reconciled: "Abgeglichen: {added} hinzugefügt, {updated} geändert, {removed} entfernt, {collisions} Kollisionen",
  },
);

const overview: View = {
  render: (route) => (
    <div class="console-stack">
      <Heading
        title={t("overview", { app: route.app })}
        lead={t("overview-lead")}
        actions={<Button icon="plus" label={t("new-tenant")} variant="default" data="new-tenant" />}
      />
      <Card title={t("tenants")}>
        <Grid
          id="tenants"
          label={t("tenants")}
          paging="infinite"
          empty={t("no-tenants")}
          columns={[
            { field: "id", label: t("tenant"), filter: "text" },
            { field: "actions", label: t("actions"), width: "8rem", sortable: false },
          ]}
        />
      </Card>
    </div>
  ),
  async mount(el, route, signal) {
    const app = route.app;
    const load = () =>
      fill(el.querySelector<HTMLElement>("#tenants"), [], {
        cells: {
          id: (cell, r) => morph(cell, <a href={href({ app, tenant: String(r.id) })}>{String(r.id)}</a>),
          actions: (cell, r) =>
            actions(
              cell,
              <Button
                icon="pencil"
                label={t("rename")}
                hideLabel
                data="rename"
                onClick={() =>
                  openDialog({
                    kind: "form",
                    id: "rename-tenant",
                    title: t("rename") + " " + String(r.id),
                    lead: t("rename-lead", { tenant: String(r.id) }),
                    action: t("rename"),
                    fields: [{ name: "to", label: t("new-name"), required: true }],
                    submit: async (v) => {
                      const to = String(v.to);
                      const moved = await api().tenants.rename({ app, tenant: String(r.id) }, to);
                      toast(t("renamed", { tenant: String(r.id), to }));
                      await load();
                      if (moved.keys.length) showSecret(t("renamed-keys"), t("renamed-keys-body"), moved.keys.map((k) => `${k.name}: ${k.key}`).join("\n"));
                    },
                  })
                }
              />,
            ),
        },
        load: cursorPages(
          (after, limit) => api().catalog.tenants({ app }, { after, limit }).then((p) => ({ rows: p.names, next: p.next })),
          (name) => ({ id: name }),
        ),
      });
    el.querySelector('[data-action="new-tenant"]')!.addEventListener(
      "click",
      () =>
        openDialog({
          kind: "form",
          id: "new-tenant",
          title: t("new-tenant"),
          lead: t("new-tenant-lead"),
          action: common("create"),
          fields: [{ name: "tenant", label: t("tenant"), required: true }],
          submit: async (v) => {
            const tenant = String(v.tenant);
            const made = await api().tenants.create({ app, tenant });
            toast(t("tenant-made", { tenant }), t("tenant-made-detail", { count: made.added.length + made.adopted.length, collisions: made.collisions.length }));
            go({ app, tenant });
          },
        }),
      { signal },
    );
    await load();
  },
};

function Facts({ facts }: { facts: [string, string][] }) {
  return (
    <dl class="console-facts">
      {facts.map(([k, v]) => (
        <>
          <dt>{k}</dt>
          <dd class="console-mono">{v}</dd>
        </>
      ))}
    </dl>
  );
}

const signin: View = {
  render: (route) => (
    <div class="console-stack">
      <Heading title={t("signin")} lead={t("signin-lead", { app: route.app })} />
      <Card title={t("state")}>
        <div data-signin-state="">{common("loading")}</div>
      </Card>
      <Card title={t("register")}>
        <form class="console-fields" data-form="signin">
          <div class="console-field">
            <label class="label" for="signin-origin">
              {t("origins")}
            </label>
            <input class="input" id="signin-origin" name="origins" type="text" required placeholder="https://tracker.example, https://issues.example" />
            <p class="console-muted console-hint">{t("origin-hint")}</p>
          </div>
          <div>
            <Button icon="save" label={t("register")} variant="default" type="submit" />
          </div>
        </form>
      </Card>
    </div>
  ),
  async mount(el, route: Route, signal) {
    const state = el.querySelector<HTMLElement>("[data-signin-state]")!;
    const form = el.querySelector<HTMLFormElement>('[data-form="signin"]')!;
    // The registration shown last: a save keeps its trusted proxy hops, which only the app's own configure sets.
    let hops: 0 | 1 = 0;
    const show = async () => {
      const s = await api().auth.status({ app: route.app });
      hops = s.forwardedHops ?? 0;
      if (s.origin) form.querySelector<HTMLInputElement>("input")!.value = (s.origins ?? [s.origin]).join(", ");
      morph(
        state,
        !s.enabled ? (
          <p class="console-muted">{t("off")}</p>
        ) : !s.configured ? (
          <p class="console-muted">{t("unregistered")}</p>
        ) : (
          <Facts
            facts={[
              [t("state"), t("registered")],
              [t("origin"), s.origin ?? ""],
              ...(s.origins ? [[t("aliases"), s.origins.slice(1).join(", ")] as [string, string]] : []),
              ...(s.forwardedHops ? [[t("hops"), String(s.forwardedHops)] as [string, string]] : []),
              [t("issuer"), s.issuer ?? ""],
              [t("audience"), s.audience ?? ""],
            ]}
          />
        ),
      );
    };
    form.addEventListener(
      "submit",
      (event) => {
        event.preventDefault();
        void attempt(t("register"), async () => {
          const origins = field(form, "origins").split(",").map((value) => value.trim()).filter(Boolean);
          await api().auth.configure({ app: route.app }, { origins, forwardedHops: hops });
          toast(t("saved"));
          await show();
        });
      },
      { signal },
    );
    await show();
  },
};

const ICON = { db: "database", vfs: "hard-drive", cache: "zap", scheduler: "calendar-clock" } as const;
/** A tenant at a glance: how many buckets each service holds (up to 500, then "500+") and its recent log. */
const tenantOverview: View = {
  render: (route) => (
    <div class="console-stack">
      <Heading title={t("tenant-title", { tenant: route.tenant })} lead={t("tenant-lead", { app: route.app, tenant: route.tenant })} />
      <div class="console-kpis" data-kpis=""></div>
      <Card title={t("structure")}>
        <div data-structure=""></div>
      </Card>
      <Card title={t("recent")}>
        <LogPanel id="tenant-recent" levels="warn" since="d7" />
      </Card>
    </div>
  ),
  async mount(el, route, signal) {
    const counts = await Promise.all(
      BUCKET_SERVICES.map((service) => api().catalog.buckets({ app: route.app, tenant: route.tenant }, { service, limit: 500 })),
    );
    morph(
      el.querySelector<HTMLElement>("[data-kpis]")!,
      <>
        {BUCKET_SERVICES.map((service, i) => (
          <a class="card console-kpi" href={href({ app: route.app, tenant: route.tenant, page: service })} data-kpi={service}>
            <span class="console-kpi-icon" aria-hidden="true">
              <Icon name={ICON[service]} />
            </span>
            <div>
              <p class="console-muted">{t(service)}</p>
              <p class="console-kpi-value">{counts[i]!.next === null ? String(counts[i]!.names.length) : t("at-least", { count: counts[i]!.names.length })}</p>
            </div>
          </a>
        ))}
      </>,
    );
    await showStructure(el.querySelector<HTMLElement>("[data-structure]")!, route);
    await mountLog(el, "tenant-recent", { app: route.app, tenant: route.tenant }, signal);
  },
};

/** The tenant's structure against tenant default: what it inherited, where it departs, what collides, and a button that
 * reconciles it now. */
async function showStructure(box: HTMLElement, route: Route) {
  const scope = { app: route.app, tenant: route.tenant };
  const s = await api().structure.status(scope);
  const List = ({ items, empty }: { items: string[]; empty: string }) =>
    items.length ? (
      <ul class="console-structure-list">
        {items.map((i) => (
          <li class="console-mono">{i}</li>
        ))}
      </ul>
    ) : (
      <p class="console-muted">{empty}</p>
    );
  morph(
    box,
    !s.mirrors ? (
      <p class="console-muted" data-structure-state={route.tenant === DEFAULT_TENANT ? "default" : "none"}>
        {route.tenant === DEFAULT_TENANT && (await mirrors(route.app)) ? t("structure-default", { app: route.app }) : t("structure-none", { app: route.app })}
      </p>
    ) : (
      <div class="console-stack" data-structure-state="mirrors">
        <p class="console-muted">{t("structure-lead", { tenant: route.tenant, count: s.inherited.length })}</p>
        <h3 class="console-subtitle">{t("departures")}</h3>
        <List items={s.departures.map((d) => `${d.element} (${t(`how-${d.how}` as const)})`)} empty={t("no-departures")} />
        <h3 class="console-subtitle">{t("collisions")}</h3>
        <div data-structure-collisions="">
          <List items={s.collisions} empty={t("no-collisions")} />
        </div>
        <div>
          <Button
            icon="refresh-cw"
            label={t("reconcile")}
            data="reconcile"
            onClick={() =>
              void attempt(t("reconcile"), async () => {
                const [r] = await api().structure.reconcile(scope);
                toast(t("reconciled", { added: r!.added.length, updated: r!.updated.length, removed: r!.removed.length, collisions: r!.collisions.length }));
                await showStructure(box, route);
              })
            }
          />
        </div>
      </div>
    ),
  );
}

export const appViews: Record<string, View> = { "app:overview": overview, "app:signin": signin, "tenant:overview": tenantOverview };
