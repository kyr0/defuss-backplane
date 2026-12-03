/** VERIFIED: tests/client.test.ts calls the daemon through a plain defuss-rpc client typed with this, and `make e2e`
 * type-checks a packed consumer that does the same. The daemon's RPC namespace as one type: every method takes the
 * scope `{ app, tenant, bucket }` first (logs `{ app, tenant? }`, auth `{ app, tenant }` or `{ app }`), then the
 * arguments that `connectBackplane`'s handles take. `bots`, `admins`, `account` and `callbacks` take no scope. Why derive it from the services instead of writing it out: the type then cannot drift from what the daemon
 * serves. This module holds types only, so a client imports no server code. */
import type { createServices } from "./daemon/services.js";
import type { ScopedQueue } from "./scheduler/scheduler.js";
import type { AuthApi } from "./auth/auth.js";
import type { BotsApi } from "./auth/bots.js";
import type { AccountApi, AdminsApi } from "./auth/admins.js";
import type { CallbackTokens } from "./scheduler/callbacks.js";
import type { CatalogApi } from "./catalog/catalog.js";
import type { ExplorerApi } from "./db/explorer.js";
import type { Apps, AppsApi } from "./apps/apps.js";
import type { StructureApi } from "./structure/structure.js";
import type { WebrtcApi } from "./webrtc/rooms.js";

export type BackplaneApi = ReturnType<typeof createServices>["api"] & {
  scheduler: ScopedQueue;
  auth: AuthApi;
  bots: BotsApi;
  admins: AdminsApi;
  account: AccountApi;
  callbacks: CallbackTokens["api"];
  catalog: CatalogApi;
  explorer: ExplorerApi;
  apps: AppsApi;
  /** Tenants: `create` gives a new tenant its app's `default` structure; `rename` (admin) moves all its data. */
  tenants: { create: StructureApi["create"]; rename: Apps["renameTenant"] };
  /** Tenant structure mirroring from the app's `default` tenant (structure/structure.ts). */
  structure: { status: StructureApi["status"]; reconcile: StructureApi["reconcile"] };
  /** WebRTC signaling rooms of a tenant `{ app, tenant }`; absent while BACKPLANE_WEBRTC=0 (webrtc/rooms.ts). */
  webrtc: WebrtcApi;
};
