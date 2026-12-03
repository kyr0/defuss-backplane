/** VERIFIED: scripts/e2e-admin.ts switches the language and reads translated regions. The one locale of the page, and
 * `strings()`, which each module calls with its own English and German words. Why per module: a service's folder then
 * holds everything about it, and TypeScript checks that both languages name the same keys. The static shell (the
 * sign-in page in index.html) follows the same locale through defuss-i18n's templates; JSX regions take their words
 * from here, because text written into a region by defuss-i18n would be undone by the next morph. */
import { createI18n } from "defuss-i18n/core";
import { ui } from "./env.ts";

export const LOCALES = ["en", "de"] as const;
type Locale = (typeof LOCALES)[number];
const saved = ui.store.persisted<Locale>("backplane-admin:locale", "en");
/** The one locale of the page; its choice persists, as the theme does. */
export const locale = createI18n({ locale: saved.value });
locale.subscribe((snapshot) => saved.set(snapshot.locale as Locale));

const fill = (text: string, values: Record<string, string | number> = {}) =>
  text.replace(/\{(\w+)\}/g, (_m, name: string) => String(values[name] ?? ""));

/** A module's words: `t(key, values)` gives the current language's text with `{name}` placeholders filled. */
export function strings<const E extends Record<string, string>>(en: E, de: { [K in keyof E]: string }) {
  return (key: keyof E & string, values?: Record<string, string | number>) => fill((locale.locale === "de" ? de : en)[key], values);
}

/** Words every module uses. */
export const common = strings(
  {
    save: "Save",
    cancel: "Cancel",
    create: "Create",
    delete: "Delete",
    remove: "Remove",
    close: "Close",
    refresh: "Refresh",
    copy: "Copy",
    copied: "Copied to the clipboard",
    failed: "{what} failed",
    done: "Done",
    none: "—",
    yes: "Yes",
    no: "No",
    open: "Open {name}",
    name: "Name",
    more: "More…",
    "pick-tenant": "Pick a tenant in the header to see its data.",
    "loading": "Loading…",
  },
  {
    save: "Speichern",
    cancel: "Abbrechen",
    create: "Anlegen",
    delete: "Löschen",
    remove: "Entfernen",
    close: "Schließen",
    refresh: "Aktualisieren",
    copy: "Kopieren",
    copied: "In die Zwischenablage kopiert",
    failed: "{what} fehlgeschlagen",
    done: "Erledigt",
    none: "—",
    yes: "Ja",
    no: "Nein",
    open: "{name} öffnen",
    name: "Name",
    more: "Mehr…",
    "pick-tenant": "Wähle oben einen Mandanten, um seine Daten zu sehen.",
    "loading": "Lädt…",
  },
);

/** A date and time in the current language; "—" for none. */
export const when = (ms: number | string | null | undefined) =>
  ms == null || ms === "" ? common("none") : locale.formatDate(new Date(ms), { dateStyle: "medium", timeStyle: "medium" });
/** A byte count in B, KiB, MiB or GiB, the unit that keeps the number below 1024. */
export function bytes(n: number | null | undefined) {
  if (n == null) return common("none");
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let i = 0;
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024;
    i++;
  }
  return (i ? n.toFixed(1) : String(n)) + " " + units[i];
}
