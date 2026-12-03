/** VERIFIED: defuss-webrtc's conformance suite passes through a packed consumer's proxy in `make e2e`. Protocol v1 of
 * defuss-webrtc over HTTP, for one tenant's rooms: the transport of the reference server (`server/src/index.ts` at
 * commit 220508f) with its statuses, codes and messages, so a browser built for that server works against an app's
 * own origin unchanged. Why keep the protocol's own envelope `{ error, message }` instead of the backplane's: the
 * clients that exist read that one.
 *
 * The app's proxy (client.ts `webrtc.proxy`) forwards `<mount>/v1/...` here. The proxy sends the server password it was
 * given in `X-Backplane-Server-Password`, so the check lives beside the rest of the protocol. */
import { readPasswordHeader, RoomError, safeEqual, type Rooms, type RoomScope } from "./rooms.js";

export const SERVER_PASSWORD_FIELD = "X-Backplane-Server-Password";
const LIMIT = 256 * 1024;
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "Content-Type, X-Server-Password, X-Room-Password",
  "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
};
const answer = (status: number, body: unknown) => Response.json(body, { status, headers: CORS });
const problem = (status: number, error: string, message: string) => answer(status, { error, message });

/** The JSON body as Express's `json({ limit: "256kb" })` reads it: only with a JSON content type, and an empty one as
 * `{}`. The whole body is read even past the limit, so the client gets the 413 and not a reset socket (the reason is
 * in daemon/server.ts `bounded`). */
async function json(request: Request): Promise<unknown> {
  if (!/^application\/json\b/i.test(request.headers.get("content-type") ?? "")) return {};
  const chunks: Uint8Array[] = [];
  let length = 0;
  if (request.body)
    for await (const chunk of request.body) {
      length += chunk.length;
      if (length <= LIMIT) chunks.push(chunk);
    }
  if (length > LIMIT) throw new RoomError(413, "BAD_REQUEST", "Request body exceeds 256 KB");
  const text = Buffer.concat(chunks).toString("utf8");
  if (!text.trim()) return {};
  try {
    const value = JSON.parse(text);
    // Express parses only objects and arrays in its default strict mode.
    if (value === null || typeof value !== "object") throw new SyntaxError();
    return value;
  } catch {
    throw new RoomError(400, "BAD_REQUEST", "Malformed JSON body");
  }
}

/** Answers one protocol request. `path` is the request's path below the tenant, still percent-encoded: `/v1/...`. */
export function createRoutes(rooms: Rooms, report: (error: unknown) => void) {
  return async function route(request: Request, scope: RoomScope, path: string): Promise<Response> {
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
    try {
      // The server password comes first, so not even a malformed body is observable without it (PROTOCOL.md §2.1).
      const expected = readPasswordHeader(request.headers.get(SERVER_PASSWORD_FIELD));
      if (expected !== undefined && (path === "/v1" || path.startsWith("/v1/"))) {
        const provided = readPasswordHeader(request.headers.get("x-server-password"));
        if (provided === undefined || !safeEqual(provided, expected))
          throw new RoomError(401, "BAD_SERVER_PASSWORD", provided === undefined ? "This server requires a password" : "Wrong server password");
      }
      const input = request.method === "POST" ? ((await json(request)) as Record<string, unknown>) : {};
      const parts = path.split("/");
      // `/v1/rooms`, `/v1/rooms/<name>` and `/v1/rooms/<name>/<action>`.
      if (parts.length >= 3 && parts.length <= 5 && parts[0] === "" && parts[1] === "v1" && parts[2] === "rooms") {
        if (parts.length === 3 && request.method === "GET") return answer(200, rooms.store(scope).listRooms());
        if (parts.length > 3 && parts[3]) {
          const action = parts[4];
          const known =
            request.method === "POST" ? [undefined, "join", "offers", "answers", "leave"].includes(action) : action === "members" && request.method === "GET";
          if (known) {
            let name: string;
            try {
              name = decodeURIComponent(parts[3]);
            } catch {
              throw new RoomError(400, "BAD_ROOM_NAME", "Room name is not valid URL encoding");
            }
            // Only a create makes the tenant a store; the sweep drops one whose rooms are gone.
            if (action === undefined) return answer(201, rooms.store(scope, true).createRoom(name, input));
            const store = rooms.store(scope);
            store.authorize(name, readPasswordHeader(request.headers.get("x-room-password")));
            if (action === "join") return answer(200, store.joinRoom(name, input));
            if (action === "members") {
              const peerId = new URL(request.url).searchParams.get("peerId") ?? undefined;
              return answer(200, store.getState(name, peerId));
            }
            if (action === "offers") return (store.addOffer(name, input), answer(201, { ok: true }));
            if (action === "answers") return (store.addAnswer(name, input), answer(201, { ok: true }));
            return (store.leave(name, input), answer(200, { ok: true }));
          }
        }
      }
      return problem(404, "NOT_FOUND", `Unknown route: ${request.method} ${path}`);
    } catch (error) {
      if (error instanceof RoomError) return problem(error.status, error.code, error.message);
      report(error);
      return problem(500, "INTERNAL", "Internal server error");
    }
  };
}
