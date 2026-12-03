import { test, expect } from "bun:test";
import { randomBytes } from "node:crypto";
import { createServer } from "defuss-serve";
import { BackplaneError, connectBackplane, type SignalingProxy } from "../src/client.js";
import { createRooms, RoomError } from "../src/webrtc/rooms.js";
import { freePort, start } from "./daemon.js";

const offer = (peerId: string, sessionId: string) => ({ kind: "offer", peerId, sessionId, description: { type: "offer", sdp: "v=0" } });
const answer = (peerId: string, sessionId: string) => ({ kind: "answer", peerId, sessionId, replyTo: sessionId, description: { type: "answer", sdp: "v=0" } });
/** A protocol fault as `<status> <code>`, or OK. */
const outcome = (work: () => unknown) => {
  try {
    work();
    return "OK";
  } catch (error) {
    if (error instanceof RoomError) return `${error.status} ${error.code}`;
    throw error;
  }
};
const fault = (promise: Promise<unknown>) =>
  promise.then(
    () => "OK",
    (e: unknown) => (e instanceof BackplaneError ? `${e.code} ${e.status} ${e.message}` : String(e)),
  );
const masterKey = () => randomBytes(32).toString("base64url");

/** One tenant's store with a clock the test moves. */
function rooms() {
  let now = 1_000_000;
  const all = createRooms({ now: () => now, sweepMs: 1e9 });
  return { all, store: all.store({ app: "shop", tenant: "acme" }, true), tick: (ms: number) => (now += ms) };
}

test("rooms: names, conflicts, an atomic join, and answers that consume their offer once", () => {
  const { all, store } = rooms();
  try {
    expect(outcome(() => store.createRoom("no spaces", { peerId: "a", nickname: "A" }))).toBe("400 BAD_ROOM_NAME");
    expect(outcome(() => store.createRoom("lobby", { peerId: "a", nickname: " " }))).toBe("400 BAD_NICKNAME");
    const created = store.createRoom("lobby", { peerId: "a", nickname: " Ada " });
    expect(created.members).toMatchObject([{ peerId: "a", nickname: "Ada", role: "moderator" }]);
    expect(outcome(() => store.createRoom("lobby", { peerId: "x", nickname: "X" }))).toBe("409 ROOM_EXISTS");
    // A bad second offer leaves no member behind, and no first offer.
    expect(outcome(() => store.joinRoom("lobby", { peerId: "b", nickname: "B", offers: [{ to: "a", bundle: offer("b", "s1") }, { to: "ghost", bundle: offer("b", "s2") }] }))).toBe("400 BAD_OFFERS");
    expect(store.getState("lobby").members.map((m) => m.peerId)).toEqual(["a"]);
    expect(store.getState("lobby").offers).toEqual([]);
    expect(outcome(() => store.joinRoom("lobby", { peerId: "b", nickname: "B", offers: [{ to: "a", bundle: offer("x", "s1") }] }))).toBe("400 BAD_BUNDLE");
    store.joinRoom("lobby", { peerId: "b", nickname: "B", offers: [{ to: "a", bundle: offer("b", "s1") }] });
    expect(outcome(() => store.joinRoom("lobby", { peerId: "b", nickname: "B", offers: [] }))).toBe("409 ALREADY_JOINED");
    // The answer must come from the offer's target to its sender.
    expect(outcome(() => store.addAnswer("lobby", { from: "b", to: "a", sessionId: "s1", bundle: answer("b", "s1") }))).toBe("400 ANSWER_MISMATCH");
    store.addAnswer("lobby", { from: "a", to: "b", sessionId: "s1", bundle: answer("a", "s1") });
    store.addAnswer("lobby", { from: "a", to: "b", sessionId: "s1", bundle: answer("a", "s1") });
    const state = store.getState("lobby");
    expect(state.offers).toEqual([]);
    expect(state.answers.map((a) => [a.from, a.to, a.sessionId])).toEqual([["a", "b", "s1"]]);
    expect(outcome(() => store.addAnswer("lobby", { from: "a", to: "b", sessionId: "s9", bundle: answer("a", "s9") }))).toBe("404 OFFER_NOT_FOUND");
    // A late offer repairs a pair; its session ID is unique in the room.
    store.addOffer("lobby", { from: "b", to: "a", bundle: offer("b", "s2") });
    expect(outcome(() => store.addOffer("lobby", { from: "b", to: "a", bundle: offer("b", "s2") }))).toBe("409 OFFER_EXISTS");
    expect(outcome(() => store.addOffer("lobby", { from: "b", to: "nobody", bundle: offer("b", "s3") }))).toBe("404 NOT_A_MEMBER");
    expect(outcome(() => store.getState("nope"))).toBe("404 ROOM_NOT_FOUND");
  } finally {
    all.close();
  }
});

test("rooms: leaving hands the moderator role to the oldest member, drops its signals, and ends an empty room", () => {
  const { all, store, tick } = rooms();
  try {
    store.createRoom("lobby", { peerId: "a", nickname: "A" });
    tick(1);
    store.joinRoom("lobby", { peerId: "b", nickname: "B", offers: [{ to: "a", bundle: offer("b", "ab") }] });
    tick(1);
    store.joinRoom("lobby", { peerId: "c", nickname: "C", offers: [{ to: "a", bundle: offer("c", "ac") }, { to: "b", bundle: offer("c", "bc") }] });
    store.leave("lobby", { peerId: "a" });
    const state = store.getState("lobby");
    expect(state.members.map((m) => [m.peerId, m.role])).toEqual([["b", "moderator"], ["c", "member"]]);
    expect(state.offers.map((o) => o.sessionId)).toEqual(["bc"]);
    expect(outcome(() => store.leave("lobby", { peerId: "a" }))).toBe("404 NOT_A_MEMBER");
    store.leave("lobby", { peerId: "b" });
    store.leave("lobby", { peerId: "c" });
    expect(store.listRooms()).toEqual([]);
  } finally {
    all.close();
  }
});

test("rooms: members silent for 90 s and signals older than 120 s are swept; polling is the heartbeat", () => {
  const { all, store, tick } = rooms();
  try {
    store.createRoom("lobby", { peerId: "a", nickname: "A" });
    store.joinRoom("lobby", { peerId: "b", nickname: "B", offers: [{ to: "a", bundle: offer("b", "ab") }] });
    tick(60_000);
    store.getState("lobby", "a");
    store.getState("lobby", "b");
    tick(60_000);
    all.sweep();
    // Both polled 60 s ago, so both stay; the offer is 120 s old, which is not yet older than 120 s.
    expect(store.getState("lobby").offers).toHaveLength(1);
    tick(1);
    store.getState("lobby", "a");
    all.sweep();
    expect(store.getState("lobby").offers).toEqual([]);
    tick(30_000);
    all.sweep();
    // b last polled 90 001 + 30 000 ms ago; a 30 000 ms ago.
    expect(store.getState("lobby").members.map((m) => [m.peerId, m.role])).toEqual([["a", "moderator"]]);
    tick(90_001);
    all.sweep();
    expect(store.listRooms()).toEqual([]);
  } finally {
    all.close();
  }
});

test("rooms: a password guards a room for its life and never leaves the store; tenants never share rooms", () => {
  const { all, store } = rooms();
  try {
    expect(outcome(() => store.createRoom("x", { peerId: "a", nickname: "A", password: "p".repeat(257) }))).toBe("400 BAD_PASSWORD");
    const created = store.createRoom("vault", { peerId: "a", nickname: "A", password: "sësame" });
    expect(JSON.stringify(created)).not.toMatch(/salt|hash|sësame/);
    expect(store.listRooms()).toMatchObject([{ name: "vault", memberCount: 1, protected: true }]);
    expect(outcome(() => store.authorize("vault", undefined))).toBe("401 BAD_ROOM_PASSWORD");
    expect(outcome(() => store.authorize("vault", "wrong"))).toBe("401 BAD_ROOM_PASSWORD");
    expect(outcome(() => store.authorize("vault", "sësame"))).toBe("OK");
    const other = all.store({ app: "shop", tenant: "beta" }, true);
    expect(other.listRooms()).toEqual([]);
    other.createRoom("vault", { peerId: "z", nickname: "Z" });
    expect(other.getState("vault").protected).toBe(false);
    expect(store.getState("vault").members.map((m) => m.peerId)).toEqual(["a"]);
    expect(() => all.store({ app: "_backplane", tenant: "acme" })).toThrow(TypeError);
  } finally {
    all.close();
  }
});

test("RPC: three peers form a full mesh through the typed client; keys, passwords and MCP see their part", async () => {
  const { agent, stop } = await start({ BACKPLANE_AUTH_MASTER_KEY: masterKey() });
  try {
    const backplane = await connectBackplane({ app: "shop" });
    const lobby = backplane.tenant("acme").webrtc;
    await lobby.create("lobby", { peerId: "a", nickname: "A" });
    await lobby.join("lobby", { peerId: "b", nickname: "B", offers: [{ to: "a", bundle: offer("b", "ab") }] });
    await lobby.join("lobby", { peerId: "c", nickname: "C", offers: [{ to: "a", bundle: offer("c", "ac") }, { to: "b", bundle: offer("c", "bc") }] });
    // Each member answers the offers addressed to it, as a poller would.
    for (const peer of ["a", "b"]) {
      const { offers } = await lobby.state("lobby", { peerId: peer });
      for (const o of offers.filter((o) => o.to === peer)) await lobby.answer("lobby", { from: peer, to: o.from, sessionId: o.sessionId, bundle: answer(peer, o.sessionId) });
    }
    const state = await lobby.state("lobby", { peerId: "c" });
    expect(state.members.map((m) => m.peerId)).toEqual(["a", "b", "c"]);
    expect(state.offers).toEqual([]);
    expect(state.answers.map((a) => `${a.from}>${a.to}`).sort()).toEqual(["a>b", "a>c", "b>c"]);
    expect(await fault(lobby.join("lobby", { peerId: "c", nickname: "C", offers: [] }))).toMatch(/^ALREADY_EXISTS 409 ALREADY_JOINED: /);
    expect(await fault(lobby.state("gone"))).toMatch(/^NOT_FOUND 404 ROOM_NOT_FOUND: /);

    await lobby.create("vault", { peerId: "a", nickname: "A", password: "pw" });
    expect(await fault(lobby.join("vault", { peerId: "b", nickname: "B", offers: [], password: "nope" }))).toBe('UNAUTHORIZED 401 BAD_ROOM_PASSWORD: Wrong password for room "vault"');
    expect(await fault(lobby.inspect("vault"))).toBe('UNAUTHORIZED 401 BAD_ROOM_PASSWORD: Room "vault" requires a password');
    expect((await lobby.inspect("vault", { password: "pw" })).members).toHaveLength(1);

    // Another app's key reaches none of this app's rooms.
    const other = await backplane.bots.create({ name: "other app", apps: ["other"] });
    const foreign = await connectBackplane({ app: "shop", apiKey: other.key });
    expect(await fault(foreign.tenant("acme").webrtc.rooms())).toMatch(/^FORBIDDEN 403/);

    // MCP reads the same rooms, and never a signal.
    const tool = async (name: string, args: Record<string, unknown>) =>
      ((await agent.callTool({ name, arguments: { scope: { app: "shop", tenant: "acme" }, ...args } })) as { structuredContent: { value: unknown } }).structuredContent.value;
    expect(await tool("webrtc.rooms", {})).toEqual(await lobby.rooms());
    const seen = await tool("webrtc.inspect", { room: "lobby" });
    expect(seen).toEqual(await lobby.inspect("lobby"));
    expect(seen).toMatchObject({ offers: 0, answers: 3 });
    expect(JSON.stringify(seen)).not.toContain("sdp");
    expect(await tool("webrtc.inspect", { room: "vault", input: { password: "pw" } })).toMatchObject({ name: "vault", protected: true });

    for (const peer of ["a", "b", "c"]) await lobby.leave("lobby", { peerId: peer });
    await lobby.leave("vault", { peerId: "a", password: "pw" });
    expect(await lobby.rooms()).toEqual([]);
  } finally {
    await stop();
  }
}, 60000);

/** An app's listener that mounts the signaling proxy, as a consumer app would. */
async function appProxy(app: string, apiKey: string, options: SignalingProxy) {
  const port = await freePort();
  const server = createServer({ host: "127.0.0.1", port, plugins: [(await connectBackplane({ app, apiKey })).webrtc.proxy(options)] });
  await server.start();
  const base = `http://127.0.0.1:${port}/webrtc`;
  const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const response = await fetch(base + path, {
      method,
      headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
      body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
    });
    const text = await response.text();
    return { status: response.status, headers: response.headers, json: text ? JSON.parse(text) : undefined };
  };
  return { call, stop: () => server.stop() };
}

test("HTTP: the app's proxy serves protocol v1 from the tenant's rooms, with its transport and server password", async () => {
  const { daemon, stop } = await start({ BACKPLANE_AUTH_MASTER_KEY: masterKey() });
  const key = process.env.API_KEY!;
  const backplane = await connectBackplane({ app: "shop" });
  const open = await appProxy("shop", key, { tenant: "acme" });
  const picked = await appProxy("shop", key, { tenant: (request) => request.headers.get("x-tenant") ?? "acme", serverPassword: "sërver" });
  const other = await backplane.bots.create({ name: "other app", apps: ["other"] });
  const foreign = await appProxy("shop", other.key, { tenant: "acme" });
  try {
    const preflight = await open.call("OPTIONS", "/v1/rooms");
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-origin")).toBe("*");
    expect(preflight.headers.get("access-control-allow-methods")).toBe("GET,POST,OPTIONS");
    expect(await open.call("GET", "/v1/nope")).toMatchObject({ status: 404, json: { error: "NOT_FOUND", message: "Unknown route: GET /v1/nope" } });
    expect(await open.call("POST", "/v1/rooms/x", "{")).toMatchObject({ status: 400, json: { error: "BAD_REQUEST", message: "Malformed JSON body" } });
    expect(await open.call("POST", "/v1/rooms/x", JSON.stringify({ pad: "x".repeat(270_000) }))).toMatchObject({ status: 413, json: { error: "BAD_REQUEST", message: "Request body exceeds 256 KB" } });
    expect(await open.call("GET", "/v1/rooms/%E0%A4%A/members")).toMatchObject({ status: 400, json: { error: "BAD_ROOM_NAME", message: "Room name is not valid URL encoding" } });

    const created = await open.call("POST", "/v1/rooms/lobby", { peerId: "a", nickname: "A" });
    expect(created.status).toBe(201);
    expect(created.headers.get("access-control-allow-origin")).toBe("*");
    expect((await open.call("POST", "/v1/rooms/lobby/join", { peerId: "b", nickname: "B", offers: [{ to: "a", bundle: offer("b", "ab") }] })).status).toBe(200);
    expect((await open.call("POST", "/v1/rooms/lobby/answers", { from: "a", to: "b", sessionId: "ab", bundle: answer("a", "ab") })).status).toBe(201);
    const members = await open.call("GET", "/v1/rooms/lobby/members?peerId=b");
    expect(members.json.answers).toHaveLength(1);
    // HTTP and RPC share the tenant's rooms.
    expect((await backplane.tenant("acme").webrtc.rooms()).map((r) => r.name)).toEqual(["lobby"]);
    // A browser cannot set the server password the proxy passes on.
    expect((await open.call("GET", "/v1/rooms", undefined, { "x-backplane-server-password": "x" })).status).toBe(200);

    // The second proxy picks the tenant per request and wants its server password before anything else.
    expect(await picked.call("POST", "/v1/rooms/x", "{")).toMatchObject({ status: 401, json: { error: "BAD_SERVER_PASSWORD", message: "This server requires a password" } });
    expect(await picked.call("GET", "/v1/rooms", undefined, { "x-server-password": "wrong" })).toMatchObject({ status: 401, json: { message: "Wrong server password" } });
    const pass = { "x-server-password": encodeURIComponent("sërver"), "x-tenant": "beta" };
    expect((await picked.call("POST", "/v1/rooms/side", { peerId: "z", nickname: "Z" }, pass)).status).toBe(201);
    expect((await backplane.tenant("beta").webrtc.rooms()).map((r) => r.name)).toEqual(["side"]);
    expect((await picked.call("GET", "/v1/rooms", undefined, { ...pass, "x-tenant": "acme" })).json.map((r: { name: string }) => r.name)).toEqual(["lobby"]);

    // The daemon's route wants the proxy key of the app in the path.
    expect((await fetch(daemon.url + "/apps/shop/webrtc/acme/v1/rooms")).status).toBe(403);
    expect((await foreign.call("GET", "/v1/rooms")).status).toBe(403);
    expect((await fetch(daemon.url + "/apps/shop/webrtc/%20" + "x".repeat(60) + "/v1/rooms", { headers: { "X-Backplane-Key": key } })).status).toBe(400);
    // The route reads a tenant segment only for signaling; the rest of an auth path stays defuss-auth's to answer.
    const auth = await fetch(daemon.url + "/apps/shop/auth/%E0%A4%A", { headers: { "X-Backplane-Key": key } });
    expect(await auth.text()).not.toContain("Malformed percent-encoding in the path");
  } finally {
    await Promise.all([open.stop(), picked.stop(), foreign.stop()]);
    await stop();
  }
}, 60000);

test("signaling does not need auth: without a master key the route serves rooms while sign-in answers 404", async () => {
  const { daemon, stop } = await start();
  try {
    const key = { "X-Backplane-Key": process.env.API_KEY! };
    const rooms = await fetch(daemon.url + "/apps/shop/webrtc/acme/v1/rooms", { headers: key });
    expect([rooms.status, await rooms.json()]).toEqual([200, []]);
    expect((await fetch(daemon.url + "/apps/shop/auth/login", { headers: key })).status).toBe(404);
  } finally {
    await stop();
  }
}, 60000);

test("off: BACKPLANE_WEBRTC=0 leaves no namespace, tool or route; any value but 0 or 1 stops startup", async () => {
  await expect(start({ BACKPLANE_WEBRTC: "2" })).rejects.toThrow("BACKPLANE_WEBRTC must be 0 or 1");
  const { daemon, headers, agent, stop } = await start({ BACKPLANE_WEBRTC: "0" });
  try {
    const schema = await (await fetch(daemon.url + "/rpc/schema", { method: "POST", headers })).text();
    expect(schema).not.toContain("webrtc");
    expect(schema).toContain("scheduler");
    expect((await agent.listTools()).tools.filter((t) => t.name.startsWith("webrtc."))).toEqual([]);
    const route = await fetch(daemon.url + "/apps/shop/webrtc/acme/v1/rooms", { headers: { "X-Backplane-Key": process.env.API_KEY! } });
    expect(route.status).toBe(404);
    const backplane = await connectBackplane({ app: "shop" });
    expect(await fault(backplane.tenant("acme").webrtc.rooms())).toMatch(/^NOT_FOUND 404/);
    // The other services keep working.
    await backplane.tenant("acme").cache("c").set("k", 1);
  } finally {
    await stop();
  }
}, 60000);
