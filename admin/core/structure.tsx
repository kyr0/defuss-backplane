/** VERIFIED: scripts/e2e-admin.ts confirms a departure and a drop in default through these texts. What the console
 * needs to warn about tenant structure (src/structure/structure.ts): whether a structural change in the route's
 * tenant departs from the app's `default` tenant, and how many tenants a change in `default` reaches. Why ask the
 * catalog each time instead of caching: a tenant made in another tab or by an agent changes both answers. */
import { api } from "./client.ts";
import { confirmThen } from "./dialogs.tsx";
import type { Route } from "./store.ts";
import { strings } from "./text.ts";

export const DEFAULT_TENANT = "default";

export const structureText = strings(
  {
    "departure-title": "Depart from default's structure?",
    "departure-text":
      "Every tenant of {app} mirrors the structure of tenant default. This change applies to tenant {tenant} only, so its structure departs from the others. That suits a special case; normally, make the change in tenant default instead, and every tenant gets it.",
    "departure-ok": "Change this tenant only",
    "mirror-drop": "Tenant default's structure reaches every tenant: the collection is dropped, with its documents, in {count} other tenants too.",
  },
  {
    "departure-title": "Von der Struktur von default abweichen?",
    "departure-text":
      "Jeder Mandant von {app} spiegelt die Struktur des Mandanten default. Diese Änderung gilt nur für den Mandanten {tenant}, seine Struktur weicht damit von den anderen ab. Das passt für einen Sonderfall; normalerweise ändere stattdessen den Mandanten default, dann bekommt jeder Mandant die Änderung.",
    "departure-ok": "Nur diesen Mandanten ändern",
    "mirror-drop": "Die Struktur des Mandanten default erreicht jeden Mandanten: Die Collection wird samt Dokumenten auch in {count} weiteren Mandanten gelöscht.",
  },
);

/** Whether the app has a `default` tenant, which every other tenant mirrors. */
export async function mirrors(app: string) {
  const page = await api().catalog.tenants({ app }, { prefix: DEFAULT_TENANT, limit: 1 });
  return page.names[0] === DEFAULT_TENANT;
}

/** Whether a structural change in the route's tenant departs from `default` (a tenant other than default of an app
 * that has one). */
export const departs = async (route: Pick<Route, "app" | "tenant">) => route.tenant !== DEFAULT_TENANT && (await mirrors(route.app));

/** How many tenants besides `default` a change in `default` reaches. */
export async function mirrorCount(app: string) {
  let count = 0;
  let after: string | undefined;
  do {
    const page = await api().catalog.tenants({ app }, { limit: 500, ...(after ? { after } : {}) });
    count += page.names.filter((n) => n !== DEFAULT_TENANT).length;
    after = page.next ?? undefined;
  } while (after);
  return count;
}

/** Runs `then` at once, or after the departure question when the change departs from default (pages on the console's
 * own dialog; the explorer asks with its own, db/dialogs.tsx `departureOk`). */
export async function departing(route: Pick<Route, "app" | "tenant">, then: () => unknown) {
  if (!(await departs(route))) return void then();
  confirmThen(structureText("departure-title"), structureText("departure-text", { app: route.app, tenant: route.tenant }), structureText("departure-ok"), async () => void then());
}

/** Whether tenant default has a bucket of this name: a first write into it in another tenant mirrors, not departs. */
export async function defaultHas(app: string, service: "vfs" | "cache", bucket: string) {
  const page = await api().catalog.buckets({ app, tenant: DEFAULT_TENANT }, { service, prefix: bucket, limit: 1 });
  return page.names[0] === bucket;
}
