/** VERIFIED: scripts/e2e-admin.ts signs in through it in Chromium, Firefox and WebKit, resumes after a reload and in a
 * second tab, and signs out. The browser's sign-in: defuss-auth's client on the daemon's `/admin/auth`. Its `fetch`
 * carries the access token on every RPC call; a call refused with 401 is refreshed and sent once more, because the
 * client replays only GET and HEAD itself. The refresh token lives in a defuss-store store persisted to localStorage,
 * so a reload or another tab resumes the session. Why not an HttpOnly cookie, which page scripts cannot read:
 * defuss-auth 0.3.0 has no cookie mode, which needed CSRF checks and HTTPS in WebKit. A script on this page could read
 * the token, so the daemon serves the page with `script-src 'self'`. */
import { createAuthClient } from "defuss-auth/client";
import df$ from "defuss-query";
import { createStore } from "defuss-store";
import { attachPersistence } from "defuss-store/persist";
import { createWebStorage } from "defuss-store/storage";

export type AdminConfig = { auth: boolean };
export const config: AdminConfig = await (await fetch("/admin/config.json")).json();

const refreshToken = createStore<string | null>(null);
const saved = attachPersistence(refreshToken, {
  key: "backplane-admin:session",
  storage: createWebStorage("local"),
  version: 1,
  validate: (value): value is string | null => value === null || (typeof value === "string" && value.length < 1024),
  sync: true,
});
const auth = createAuthClient({
  baseUrl: location.origin + "/admin/auth",
  refreshTokens: {
    // Read storage again before each use: the client asks inside its Web Lock, after another tab may have rotated the
    // token, and that tab's storage event can still be on its way.
    get: () => (saved.rehydrate(), refreshToken.value),
    set: (token) => refreshToken.setRaw(token),
  },
});

/** The fetch of every call to the daemon (RPC and object transfers): the access token on it, and one refresh and
 * retry after a 401. */
export async function rpcFetch(input: RequestInfo | URL, init: RequestInit = {}) {
  const url = input instanceof Request ? input.url : input;
  const first = await auth.fetch(url, init);
  if (first.status !== 401 || !(await auth.refresh().catch(() => false))) return first;
  return auth.fetch(url, init);
}

/** Resumes the session a reload or another tab left behind; false when there is none. Without a stored token the
 * client sends nothing, so a first visit logs no refused request. */
export const resume = () => auth.refresh().catch(() => false);

const failure = (status: number | undefined) =>
  status === 429 ? "signin-busy" : status === 401 ? "signin-wrong" : "signin-failed";

/** Shows the sign-in page until a sign-in succeeds. Its messages are the page's own translated templates. */
export function prompt() {
  const page = df$<HTMLElement>("[data-signin]");
  const form = df$<HTMLFormElement>("[data-signin-form]");
  df$("[data-console]").prop("hidden", true);
  page.prop("hidden", false);
  df$<HTMLInputElement>('[name="email"]', form[0]!)[0]!.focus();
  // One listener per prompt, removed once it succeeds, so a later prompt does not sign in twice.
  const signedIn = new AbortController();
  return new Promise<void>((done) => {
    form[0]!.addEventListener("submit", async (event: Event) => {
      event.preventDefault();
      const fields = new FormData(form[0]!);
      const button = df$<HTMLButtonElement>('button[type="submit"]', form[0]!).prop("disabled", true);
      try {
        await auth.login({ email: String(fields.get("email")), password: String(fields.get("password")), tenantId: "_backplane" });
        page.prop("hidden", true);
        df$("[data-console]").prop("hidden", false);
        signedIn.abort();
        done();
      } catch (e) {
        const shown = failure((e as { status?: number }).status);
        df$("[data-signin-error]", page[0]!).each((_i, el) => void df$(el).prop("hidden", el.getAttribute("data-signin-error") !== shown));
      } finally {
        button.prop("disabled", false);
      }
    }, { signal: signedIn.signal });
  });
}

/** Changes the signed-in person's password. defuss-auth ends the session with it and the client forgets the stored
 * token, so the sign-in page asks for the new password and then shows the same page again. Why not reload: the
 * person stays where they were, and no reload cuts off a response the browser is still finishing. */
export async function changePassword(current: string, next: string) {
  await auth.changePassword(current, next);
  void prompt();
}

/** Ends the session here and at the daemon, which also clears the stored token, then shows the sign-in page again. */
export async function signOut() {
  await auth.logout().catch(() => {});
  location.reload();
}
