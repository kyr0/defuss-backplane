/** VERIFIED: tests/admins.test.ts. The people who sign in to the admin UI. They are users of the `_backplane` authority
 * that bots.ts opens, next to the bots and with the same claims (`app:<name>`, `admin`), so access.ts applies one rule
 * to keys and people. Why not an app of the auth host: the UI would then be an app whose members' claims had to be
 * translated into backplane permissions, and host app names cannot be `_backplane`. There is no self sign-up: the root
 * key or an admin creates every account, and `make admin` creates the first one. */
import { AuthError } from "defuss-auth";
import { createAuthHandler } from "defuss-auth/serve";
import { remoteAddress } from "defuss-serve";
import { type Caller, caller, mayUseApp } from "../core/access.js";
import { type Bots, claimsFor, reachOf, TENANT } from "./bots.js";
import { BackplaneError } from "../core/errors.js";

export const ADMIN_AUTH = "/admin/auth";
/** The sign-in routes the UI uses. The others stay closed: there is no email for registration, invitations or resets,
 * and a person's own API keys would not reach /admin/rpc, which takes signed-in sessions only. */
const ROUTES = new Set(["/login", "/refresh", "/logout", "/me", "/password/change"]);

/** An admin user as `admins.list` reports it. */
export type Admin = { id: string; email: string; apps: string[]; admin: boolean; status: string; createdAt: number };
export type NewAdmin = { email: string; password: string; apps?: string[]; admin?: boolean };
export type Access = { apps?: string[]; admin?: boolean };
/** Who the caller is: the root key, a bot or a signed-in person, and what it reaches. */
export type Me = { kind: Caller["kind"]; id: string | null; email: string | null; apps: string[]; admin: boolean };

export function createAdmins(
  bots: Bots,
  options: { origins: ReadonlySet<string>; registered: () => string[] },
) {
  const auth = bots.authority;
  let handler: ReturnType<typeof createAuthHandler> | undefined;
  const signInHandler = () =>
    (handler ??= createAuthHandler(auth, {
      prefix: ADMIN_AUTH,
      allowedOrigins: [...options.origins],
      // Per-client login limits key on the peer address, which defuss-serve takes from X-Forwarded-For only when a
      // trusted proxy on loopback sent it.
      rateKey: (request) => remoteAddress(request),
    }));
  async function person(id: unknown) {
    const user = typeof id === "string" ? await auth.getUser(id) : undefined;
    const claims = user ? await auth.getClaims(user.id, TENANT) : undefined;
    if (!user || claims === undefined) throw new BackplaneError("NOT_FOUND", "No admin user with this ID");
    return { user, claims };
  }
  const described = (u: { id: string; email: string; status: string; createdAt: number }, claims: readonly string[]): Admin => ({
    id: u.id,
    email: u.email,
    ...reachOf(claims),
    status: u.status,
    createdAt: u.createdAt,
  });
  const accessOf = (input: Access) => claimsFor((input ?? {}) as Access, "An admin user");
  function text(value: unknown, name: string) {
    if (typeof value !== "string") throw new TypeError(name + " must be a string");
    return value;
  }
  async function everyone() {
    const found: Admin[] = [];
    for (let after: string | undefined; ; ) {
      const users = await auth.listUsers({ limit: 500, ...(after ? { after } : {}) });
      for (const u of users) {
        const claims = u.status === "deleted" ? undefined : await auth.getClaims(u.id, TENANT);
        if (claims !== undefined) found.push(described(u, claims));
      }
      if (users.length < 500) return found;
      after = users.at(-1)!.id;
    }
  }
  return {
    /** The person a session's access token stands for, or null for anything else: no token, a key, a service, an
     * expired or revoked session. A storage fault throws, so the route answers 503 instead of 401. */
    async authenticate(authorization: string): Promise<Caller | null> {
      if (!bots.enabled() || !/^Bearer /i.test(authorization)) return null;
      try {
        const p = await auth.requireAuth(authorization, { tenantId: TENANT });
        if (p.subjectKind !== "user" || p.method !== "jwt") return null;
        return { kind: "user", id: p.subjectId, claims: new Set(p.claims) };
      } catch (error) {
        if (error instanceof AuthError && ["UNAUTHENTICATED", "FORBIDDEN", "NOT_FOUND"].includes(error.code)) return null;
        throw error;
      }
    },
    /** Serves a sign-in route under /admin/auth; any other route there answers 404. */
    signIn(request: Request) {
      const path = new URL(request.url).pathname.slice(ADMIN_AUTH.length);
      if (!ROUTES.has(path)) return Response.json({ error: "Not found", code: "NOT_FOUND" }, { status: 404 });
      return signInHandler().fetch(request);
    },
    /** Managing people; the RPC guard asks for `admin` before any of these runs. */
    api: {
      async list(): Promise<Admin[]> {
        return everyone();
      },
      /** Gives `email` a sign-in with `password` that reaches what `apps` and `admin` grant. An email removed before
       * gets its access back with the new password. */
      async create(input: NewAdmin): Promise<Admin> {
        const record = (input ?? {}) as Partial<NewAdmin>;
        const email = text(record.email, "email");
        const password = text(record.password, "password");
        const claims = accessOf(record);
        const known = await auth.getUserByEmail(email);
        if (known && (await auth.getClaims(known.id, TENANT)) !== undefined)
          throw new BackplaneError("ALREADY_EXISTS", "An admin user with this email exists");
        const user = known ?? (await auth.createUser({ email, password }));
        if (known) await auth.setPassword(known.id, password);
        return described(user, await auth.setClaims(user.id, TENANT, claims));
      },
      /** Replaces what the person reaches. VERIFIED by probe: the person's access token fails at once, as after a new
       * password or removal, because defuss-auth checks every token against the live account. */
      async setAccess(id: string, access: Access): Promise<Admin> {
        const claims = accessOf(access);
        const { user } = await person(id);
        return described(user, await auth.setClaims(user.id, TENANT, claims));
      },
      async setPassword(id: string, password: string): Promise<{ changed: true }> {
        text(password, "password");
        await person(id);
        await auth.setPassword(id, password);
        return { changed: true };
      },
      /** Disables the person's account or enables it again; access and password stay. Why not `remove`: enabling
       * again then needs no new password, as for an app's members, and the account keeps its history. */
      async setStatus(id: string, status: "active" | "disabled"): Promise<Admin> {
        if (status !== "active" && status !== "disabled") throw new TypeError('status must be "active" or "disabled"');
        const { claims } = await person(id);
        return described(await auth.updateUser(id, { status }), claims);
      },
      /** Ends the person's access, so they can no longer sign in or use a session. Why not delete the account:
       * VERIFIED from defuss-auth 0.2.0, a deleted account keeps its email for good, so the person could never be
       * added again; an account without access can. */
      async remove(id: string): Promise<{ removed: true }> {
        await person(id);
        await auth.revokeTenantAccess(id, TENANT);
        return { removed: true };
      },
    },
    /** What any caller may ask about itself; these calls need no claim. */
    account: {
      async me(): Promise<Me> {
        const who = caller();
        if (who.kind === "root") return { kind: "root", id: null, email: null, apps: [], admin: true };
        const email = who.kind === "user" ? ((await auth.getUser(who.id))?.email ?? null) : null;
        const { apps, admin } = reachOf([...who.claims]);
        return { kind: who.kind, id: who.id, email, apps: apps.sort(), admin };
      },
      /** The apps the caller may reach that the daemon knows of: those registered for auth and those a bot or a person
       * is granted. Why not the data root: app directories are slugs with a hash, which cannot be turned back into
       * names. */
      async apps(): Promise<string[]> {
        const names = new Set(options.registered());
        if (bots.enabled()) {
          for (const a of await auth.listServiceAccounts(TENANT, { limit: 1000 }))
            if (a.status !== "deleted") for (const app of reachOf((await auth.getClaims(a.id, TENANT)) ?? []).apps) names.add(app);
          for (const person of await everyone()) for (const app of person.apps) names.add(app);
        }
        return [...names].filter((app) => mayUseApp(app)).sort();
      },
    },
  };
}
export type Admins = ReturnType<typeof createAdmins>;
export type AdminsApi = Admins["api"];
export type AccountApi = Admins["account"];
