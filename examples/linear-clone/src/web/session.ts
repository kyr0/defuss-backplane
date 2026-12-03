/** VERIFIED: scripts/e2e.ts signs in through it in Chromium, Firefox and WebKit and resumes after a reload. The
 * browser's sign-in: defuss-auth's client on the app's own `/auth`, which the server forwards to the backplane, so the
 * page talks to its origin only. Its `fetch` carries the access token for every RPC call; a call refused with 401 is
 * refreshed and sent once more, because the client replays only GET and HEAD itself. The refresh token lives in a
 * defuss-store store persisted to localStorage, so a reload or another tab resumes the session. Why not an HttpOnly
 * cookie, which page scripts cannot read: defuss-auth 0.3.0 has no cookie mode, which needed CSRF checks and HTTPS in
 * WebKit. Any script on this page can read the token. UNKNOWN: the page sends no Content-Security-Policy yet, which
 * would limit which scripts run. */
import { createAuthClient } from "defuss-auth/client";
import df$ from "defuss-query";
import { createStore } from "defuss-store";
import { attachPersistence } from "defuss-store/persist";
import { createWebStorage } from "defuss-store/storage";

type SessionInfo = { workspace: string };
const info: SessionInfo = await (await fetch("/session.json")).json();

const refreshToken = createStore<string | null>(null);
const saved = attachPersistence(refreshToken, {
  key: "vector:session",
  storage: createWebStorage("local"),
  version: 1,
  validate: (value): value is string | null => value === null || (typeof value === "string" && value.length < 1024),
  sync: true,
});
const auth = createAuthClient({
  baseUrl: location.origin + "/auth",
  refreshTokens: {
    // Read storage again before each use: the client asks inside its Web Lock, after another tab may have rotated the
    // token, and that tab's storage event can still be on its way.
    get: () => (saved.rehydrate(), refreshToken.value),
    set: (token) => refreshToken.setRaw(token),
  },
});

/** The RPC context's fetch: the access token on every call, and one refresh and retry after a 401. */
export async function rpcFetch(input: RequestInfo | URL, init: RequestInit = {}) {
  const url = input instanceof Request ? input.url : input;
  const first = await auth.fetch(url, init);
  if (first.status !== 401 || !(await auth.refresh().catch(() => false))) return first;
  return auth.fetch(url, init);
}

/** Resumes the session a reload or another tab left behind; false when there is none. Without a stored token the
 * client sends nothing, so a first visit logs no refused request. */
export const resume = () => auth.refresh().catch(() => false);

/** Shows the sign-in form until a sign-in succeeds. */
export function prompt() {
  const page = df$<HTMLElement>("[data-pm-signin]");
  const form = df$<HTMLFormElement>("[data-pm-signin-form]");
  const error = df$<HTMLElement>("[data-pm-signin-error]");
  df$("[data-pm]").prop("hidden", true);
  page.prop("hidden", false);
  df$<HTMLInputElement>('[name="email"]', form[0]!)[0]!.focus();
  return new Promise<void>((done) => {
    form.on("submit", async (event: Event) => {
      event.preventDefault();
      const fields = new FormData(form[0]!);
      const button = df$<HTMLButtonElement>('button[type="submit"]', form[0]!).prop("disabled", true);
      try {
        await auth.login({ email: String(fields.get("email")), password: String(fields.get("password")), tenantId: info.workspace });
        page.prop("hidden", true);
        df$("[data-pm]").prop("hidden", false);
        done();
      } catch (e) {
        const status = (e as { status?: number }).status;
        error
          .text(status === 429 ? "Too many attempts. Wait a few minutes." : status === 401 ? "Email or password is wrong." : "Sign-in failed.")
          .prop("hidden", false);
      } finally {
        button.prop("disabled", false);
      }
    });
  });
}

/** Ends the session here and at the backplane, which also clears the stored token, then shows the sign-in form again. */
export async function signOut() {
  await auth.logout().catch(() => {});
  location.reload();
}
