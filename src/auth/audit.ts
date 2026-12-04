/** VERIFIED: tests/audit.test.ts. Account changes with who made them: one INFO line per change that succeeded. Admin
 * users and bots go to the daemon's log, the `_backplane` app log; an app's members and API keys go to their tenant's
 * log, which the app's operators read. Why here, around the RPC services, instead of inside them: RPC and MCP reach
 * the services only through these methods, and the caller is known here. Lines name accounts by ID, never by email,
 * and carry no password or key. Sign-ins and sign-outs are defuss-auth's routes and not logged here. */
import { caller } from "../core/access.js";

type Methods = Record<string, (...args: never[]) => Promise<unknown>>;
type Line = (args: unknown[], result: never) => Record<string, string | boolean>;
type Scope = { app: string; tenant: string };
/** Writes one line to a tenant's log; a failing write is reported, never thrown at the caller. */
export type TenantLine = (scope: Scope, message: string, context: Record<string, string | boolean>) => Promise<void>;

/** Who made the call: `root`, `bot:<id>` or `user:<id>`. */
export function by() {
  const who = caller();
  return who.kind === "root" ? "root" : who.kind + ":" + who.id;
}

/** A person's or bot's scopes as the members CLI names them: `admin` and `app:<name>`. */
const scopes = (r: { apps: string[]; admin: boolean }) => [...(r.admin ? ["admin"] : []), ...r.apps.map((a) => "app:" + a)].join(",");
const id = (args: unknown[], at = 0) => String(args[at]);

/** `api` with each listed method writing its line after it succeeded. */
type Write = (op: string, fields: Record<string, string | boolean>, args: unknown[]) => void | Promise<void>;
function logged<A extends Methods>(api: A, lines: Partial<Record<keyof A, Line>>, write: Write): A {
  const out: Record<string, unknown> = { ...api };
  for (const [name, line] of Object.entries(lines) as [string, Line][])
    out[name] = async (...args: never[]) => {
      const result = await api[name]!(...args);
      // Awaited, so the line is stored before the change is answered, and none is lost to a daemon that stops then.
      await write(name, { ...line(args, result as never), by: by() }, args);
      return result;
    };
  return out as A;
}

const daemonLine = (info: (line: string) => void) => (op: string, fields: Record<string, string | boolean>) =>
  info(["account " + op, ...Object.entries(fields).map(([k, v]) => k + "=" + v)].join(" "));

type Reach = { id: string; apps: string[]; admin: boolean };
export function auditAdmins<A extends Methods>(api: A, info: (line: string) => void) {
  return logged(
    api,
    {
      create: (_a, r: Reach) => ({ admin: r.id, scopes: scopes(r) }),
      setAccess: (_a, r: Reach) => ({ admin: r.id, scopes: scopes(r) }),
      setPassword: (a) => ({ admin: id(a) }),
      setStatus: (a, r: { status: string }) => ({ admin: id(a), status: r.status }),
      remove: (a) => ({ admin: id(a) }),
    } as Partial<Record<keyof A, Line>>,
    daemonLine(info),
  );
}

export function auditBots<A extends Methods>(api: A, info: (line: string) => void) {
  return logged(
    api,
    {
      create: (_a, r: Reach) => ({ bot: r.id, scopes: scopes(r) }),
      rotate: (a) => ({ bot: id(a) }),
      revoke: (a) => ({ bot: id(a) }),
    } as Partial<Record<keyof A, Line>>,
    daemonLine(info),
  );
}

/** The members and API keys of an app's tenants; the first argument of each method is the tenant's scope. */
export function auditMembers<A extends Methods>(api: A, write: TenantLine) {
  const subject = (a: unknown[]) => ({ subject: id(a, 1) });
  return logged(
    api,
    {
      addMember: (_a, r: { subjectId: string; claims: string[]; created: boolean }) => ({ subject: r.subjectId, scopes: r.claims.join(","), created: r.created }),
      setClaims: (_a, r: { subjectId: string; claims: string[] }) => ({ subject: r.subjectId, scopes: r.claims.join(",") }),
      setStatus: (a, r: { status: string }) => ({ ...subject(a), status: r.status }),
      setPassword: subject,
      removeMember: subject,
      createApiKey: (_a, r: { id: string; subjectId: string; claims: string[] }) => ({ key: r.id, subject: r.subjectId, scopes: r.claims.join(",") }),
      revokeApiKey: (a) => ({ key: id(a, 1) }),
    } as Partial<Record<keyof A, Line>>,
    (op, fields, args) => write(args[0] as Scope, "account " + op, fields),
  );
}
