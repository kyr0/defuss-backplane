/** VERIFIED: scripts/e2e-admin.ts navigates through it in every browser. The sidebar's tree, built from the scope: the
 * Backplane's own pages for an admin; an app's pages; and inside a tenant its services, each one group of its buckets
 * (the first page of them from the catalog; the database's collections with their document counts and options). Why a tree in the sidebar instead of lists inside the page: a collection or
 * a bucket is one click away from anywhere, and the page keeps its width for the data. The open groups are kept in
 * the store, so a re-render keeps what the reader opened. */
import type { VNodeChild } from "defuss-morph";
import { Icon } from "./icons.tsx";
import { confirmThen, openDialog } from "./dialogs.tsx";
import { defaultHas, departs, structureText } from "./structure.tsx";
import { BACKPLANE, BUCKET_SERVICES, type BucketService, go, href, type Route, store } from "./store.ts";
import { common, strings } from "./text.ts";

const t = strings(
  {
    overview: "Overview",
    apps: "Apps",
    bots: "Bots",
    admins: "Admin users",
    "daemon-log": "Daemon log",
    "app-overview": "App overview",
    signin: "Sign-in",
    "app-log": "App log",
    tenant: "Tenant {name}",
    "tenant-overview": "Tenant overview",
    auth: "Authentication",
    users: "Users",
    keys: "API keys",
    db: "DB Collections",
    vfs: "Storage Buckets",
    cache: "Cache Buckets",
    scheduler: "Scheduler Queues",
    "new-db": "New collection",
    "insert-db": "Insert document into {bucket}",
    "insert-scheduler": "New CRON job in {bucket}",
    "new-vfs": "New storage bucket",
    "new-cache": "New cache bucket",
    "new-scheduler": "New queue",
    "bucket-name": "Name",
    open: "Open",
    docs: "{count} documents",
    history: "Keeps history",
    timestamps: "Stamps writes",
    logs: "Logs",
    "no-tenant": "Pick a tenant in the header for its database, storage, cache, scheduler, users and logs.",
  },
  {
    overview: "Übersicht",
    apps: "Apps",
    bots: "Bots",
    admins: "Admin-Benutzer",
    "daemon-log": "Daemon-Log",
    "app-overview": "App-Übersicht",
    signin: "Anmeldung",
    "app-log": "App-Log",
    tenant: "Mandant {name}",
    "tenant-overview": "Mandanten-Übersicht",
    auth: "Authentifizierung",
    users: "Benutzer",
    keys: "API-Schlüssel",
    db: "DB-Collections",
    vfs: "Speicher-Buckets",
    cache: "Cache-Buckets",
    scheduler: "Scheduler-Warteschlangen",
    "new-db": "Neue Collection",
    "insert-db": "Dokument in {bucket} einfügen",
    "insert-scheduler": "Neuer CRON-Job in {bucket}",
    "new-vfs": "Neuer Speicher-Bucket",
    "new-cache": "Neuer Cache-Bucket",
    "new-scheduler": "Neue Warteschlange",
    "bucket-name": "Name",
    open: "Öffnen",
    docs: "{count} Dokumente",
    history: "Führt Historie",
    timestamps: "Stempelt Schreibvorgänge",
    logs: "Logs",
    "no-tenant": "Wähle oben einen Mandanten für seine Datenbank, seinen Speicher, Cache, Scheduler, Benutzer und Logs.",
  },
);

const SERVICE_ICON: Record<BucketService, string> = { db: "database", vfs: "hard-drive", cache: "zap", scheduler: "calendar-clock" };
const BUCKET_ICON: Record<BucketService, string> = { db: "table-2", vfs: "folder", cache: "box", scheduler: "clock" };

function Link({ to, icon, label, current }: { to: string; icon?: string; label: string; current: boolean }) {
  return (
    <a class="sidebar-link" href={to} data-router-link="" aria-current={current ? "page" : undefined} title={label}>
      {icon ? <Icon name={icon} /> : null}
      <span>{label}</span>
    </a>
  );
}

/** What the "+" of a service's group does; a service view registers its own dialog (db: New collection). The
 * default asks for a name and opens the empty bucket, which its first write creates. */
const creators: Partial<Record<BucketService, (route: Route) => void>> = {};
export const setCreator = (service: BucketService, create: (route: Route) => void) => void (creators[service] = create);
/** What the "+" on a bucket's row does: the db view registers Insert document, the scheduler New CRON job. */
type Inserting = "db" | "scheduler";
const inserters: Partial<Record<Inserting, (route: Route, bucket: string) => void>> = {};
export const setInserter = (service: Inserting, insert: (route: Route, bucket: string) => void) => void (inserters[service] = insert);

export function createBucket(service: BucketService, route: Route) {
  if (creators[service]) return creators[service](route);
  openDialog({
    kind: "form",
    id: "new-" + service,
    title: t(`new-${service}` as const),
    action: t("open"),
    fields: [{ name: "bucket", label: t("bucket-name"), required: true }],
    submit: async (v) => {
      const bucket = String(v.bucket).trim();
      const open = () => go({ app: route.app, tenant: route.tenant, page: service, bucket });
      // A bucket default lacks departs from its structure once written; one default has is mirrored, so no question.
      if ((service === "vfs" || service === "cache") && (await departs(route)) && !(await defaultHas(route.app, service, bucket)))
        return confirmThen(structureText("departure-title"), structureText("departure-text", { app: route.app, tenant: route.tenant }), structureText("departure-ok"), async () => open());
      open();
    },
  });
}

/** One service: its label opens the service's page, the "+" beside it (shown on hover or focus) creates a bucket, and
 * the group lists the buckets. The open state lives in `store.open`. Why one level: a tenant has one database and one
 * store per service, so a group per service and its buckets below it is the whole tree. */
function Service({ service, route }: { service: BucketService; route: Route }) {
  const { app, tenant } = route;
  const at = (bucket = "") => href({ app, tenant, page: service, bucket });
  const known = store.buckets[service];
  const label = t(service);
  return (
    <details
      class="sidebar-submenu console-nav-group"
      key={"g-" + service}
      data-group={service}
      open={store.open.has(service)}
      onToggle={(event: Event) => {
        const open = (event.currentTarget as HTMLDetailsElement).open;
        if (open) store.open.add(service);
        else store.open.delete(service);
      }}
    >
      <summary>
        <Icon name={SERVICE_ICON[service]} />
        <a href={at()} data-router-link="" data-service-link={service} aria-current={is(route, service) ? "page" : undefined}>
          {label}
        </a>
        <button
          type="button"
          class="console-nav-add"
          data-nav-add={service}
          title={t(`new-${service}` as const)}
          aria-label={t(`new-${service}` as const)}
          onClick={(event: Event) => {
            event.preventDefault();
            event.stopPropagation();
            createBucket(service, route);
          }}
        >
          <Icon name="plus" />
        </button>
        <Icon name="chevron-right" />
      </summary>
      <nav class="sidebar-nav">
        {(known?.names ?? []).map((bucket) => {
          const meta = service === "db" ? store.collections[bucket] : undefined;
          const insert = service === "db" || service === "scheduler" ? inserters[service] : undefined;
          const link = (
            <a class="sidebar-link" href={at(bucket)} data-router-link="" aria-current={is(route, service, bucket) ? "page" : undefined} title={bucket}>
              <Icon name={BUCKET_ICON[service]} />
              <span>{bucket}</span>
              {meta ? (
                <span class="console-nav-badges">
                  {meta.history ? <span title={t("history")}><Icon name="history" /></span> : null}
                  {meta.timestamps ? <span title={t("timestamps")}><Icon name="clock" /></span> : null}
                  <span class="badge" data-variant="secondary" title={t("docs", { count: meta.count })}>
                    {String(meta.count)}
                  </span>
                </span>
              ) : null}
            </a>
          );
          if (!insert) return link;
          return (
            <div class="console-nav-row">
              {link}
              <button
                type="button"
                class="console-nav-add"
                data-nav-insert={bucket}
                title={t(`insert-${service as Inserting}`, { bucket })}
                aria-label={t(`insert-${service as Inserting}`, { bucket })}
                onClick={() => insert(route, bucket)}
              >
                <Icon name="plus" />
              </button>
            </div>
          );
        })}
        {known?.more ? <Link to={at()} label={common("more")} current={false} /> : null}
      </nav>
    </details>
  );
}

/** A group the reader opens and closes; its state lives in `store.open`. */
function Group({ id, icon, label, children }: { id: string; icon: string; label: string; children: VNodeChild | VNodeChild[] }) {
  return (
    <details
      class="sidebar-submenu console-nav-group"
      key={"g-" + id}
      data-group={id}
      open={store.open.has(id)}
      onToggle={(event: Event) => {
        const open = (event.currentTarget as HTMLDetailsElement).open;
        if (open) store.open.add(id);
        else store.open.delete(id);
      }}
    >
      <summary>
        <Icon name={icon} />
        <span>{label}</span>
        <Icon name="chevron-right" />
      </summary>
      <nav class="sidebar-nav">{children}</nav>
    </details>
  );
}

const is = (route: Route, page: string, bucket = "") => route.page === page && route.bucket === bucket;

function tenantTree(route: Route): VNodeChild[] {
  const { app, tenant } = route;
  const at = (page: string) => href({ app, tenant, page });
  return [
    <p class="sidebar-section-title console-nav-title">{t("tenant", { name: tenant })}</p>,
    <nav class="sidebar-nav">
      <Link to={at("overview")} icon="building-2" label={t("tenant-overview")} current={is(route, "overview")} />
    </nav>,
    <nav class="sidebar-nav">
      <Group id="auth" icon="shield-check" label={t("auth")}>
        <Link to={at("users")} icon="users" label={t("users")} current={is(route, "users")} />
        <Link to={at("keys")} icon="key-round" label={t("keys")} current={is(route, "keys")} />
      </Group>
      {BUCKET_SERVICES.map((service) => (
        <Service service={service} route={route} />
      ))}
      <Link to={at("logs")} icon="scroll-text" label={t("logs")} current={is(route, "logs")} />
    </nav>,
  ];
}

/** The tree for the current scope. */
export function Nav() {
  const route = store.route;
  if (route.app === BACKPLANE) {
    const at = (page: string) => href({ app: BACKPLANE, page });
    return (
      <nav class="sidebar-nav" key="backplane">
        <Link to={at("overview")} icon="layout-dashboard" label={t("overview")} current={route.page === "overview"} />
        <Link to={at("apps")} icon="boxes" label={t("apps")} current={route.page === "apps"} />
        <Link to={at("bots")} icon="bot" label={t("bots")} current={route.page === "bots"} />
        <Link to={at("admins")} icon="shield-user" label={t("admins")} current={route.page === "admins"} />
        <Link to={at("log")} icon="scroll-text" label={t("daemon-log")} current={route.page === "log"} />
      </nav>
    );
  }
  const appLevel = !route.tenant;
  const at = (page: string) => href({ app: route.app, page });
  return (
    <div class="console-nav" key={"app-" + route.app}>
      <nav class="sidebar-nav">
        <Link to={at("overview")} icon="layout-dashboard" label={t("app-overview")} current={appLevel && route.page === "overview"} />
        <Link to={at("signin")} icon="lock" label={t("signin")} current={appLevel && route.page === "signin"} />
        <Link to={at("logs")} icon="scroll-text" label={t("app-log")} current={appLevel && route.page === "logs"} />
      </nav>
      {route.tenant ? tenantTree(route) : <p class="console-muted console-nav-hint">{t("no-tenant")}</p>}
    </div>
  );
}
