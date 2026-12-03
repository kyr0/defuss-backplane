/** VERIFIED: tests/apps.test.ts exports and imports through it. `/admin/apps/image`, a whole app as a `.backplane`
 * image: GET `?app=<name>` exports, POST imports (`?replace=1` overwrites an app of the same name). It needs the
 * `admin` claim: an image holds every tenant's data and the app's sign-in store. The server checks the session and
 * origin before this runs. */
import { demand } from "../core/access.js";
import type { ErrorCode } from "../core/errors.js";
import { capture } from "../core/faults.js";
import { fault } from "../vfs/transfer.js";
import { IMAGE_EXTENSION } from "../db/formats.js";
import type { createApps } from "./apps.js";

export function createImageRoute(apps: ReturnType<typeof createApps>, report: (code: ErrorCode, thrown: unknown) => void) {
  return async function image(request: Request) {
    if (request.method !== "GET" && request.method !== "POST") return fault(405, "GET or POST required", { Allow: "GET, POST" });
    const query = new URL(request.url).searchParams;
    try {
      demand("admin");
      if (request.method === "GET") {
        const app = query.get("app") ?? "";
        return new Response(await apps.exportImage(app), {
          headers: {
            "content-type": "application/octet-stream",
            "content-disposition": `attachment; filename="${app.replace(/[^\w.-]/g, "_")}${IMAGE_EXTENSION}"`,
          },
        });
      }
      if (!request.body) throw new TypeError("The image is the request body");
      return Response.json(await apps.importImage(request.body, { replace: query.get("replace") === "1" }));
    } catch (error) {
      const { code, message, status } = capture(error);
      report(code, error);
      return Response.json({ code, error: message, status }, { status });
    }
  };
}
