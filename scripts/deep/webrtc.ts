/** VERIFIED: scripts/deep/run.ts runs it once per suite, over RPC, because peers signal over RPC or HTTP and MCP only
 * reads rooms. Every `webrtc` method runs with the typed client: two peers pair through an offer and its answer, a late
 * offer repairs the pair, a protected room refuses a wrong password, and both read-only tools see the same rooms
 * without a signal. The scenario's peers leave, which ends its rooms. */
import { recorded } from "./drivers.ts";
import { assert, type Ctx, rejects } from "./kit.ts";
import type { connectBackplane } from "defuss-backplane/client";

type Client = Awaited<ReturnType<typeof connectBackplane>>;
type Tool = (name: string, args: Record<string, unknown>) => Promise<unknown>;

const offer = (peerId: string, sessionId: string) => ({ kind: "offer", peerId, sessionId, description: { type: "offer", sdp: "v=0" } });
const answer = (peerId: string, sessionId: string) => ({ kind: "answer", peerId, sessionId, replyTo: sessionId, description: { type: "answer", sdp: "v=0" } });

export async function webrtcScenario({ app, tenant, bucket, step }: Ctx, env: { client: Client; tool: Tool }) {
  const rooms = recorded("webrtc", env.client.tenant(tenant).webrtc);
  const scope = { app, tenant };
  const room = bucket.replace(/[^a-zA-Z0-9_-]/g, "-").slice(0, 60);
  const vault = room.slice(0, 58) + "-vault";
  await step("a creates the room and b joins with an offer to a", async () => {
    await rooms.create(room, { peerId: "a", nickname: "A" });
    const joined = await rooms.join(room, { peerId: "b", nickname: "B", offers: [{ to: "a", bundle: offer("b", "ab") }] });
    assert.deepEqual(joined.members.map((m) => [m.peerId, m.role]), [["a", "moderator"], ["b", "member"]]);
  });
  await step("a's poll is its heartbeat and shows the offer, which its answer consumes", async () => {
    const state = await rooms.state(room, { peerId: "a" });
    assert.deepEqual(state.offers.map((o) => o.sessionId), ["ab"]);
    await rooms.answer(room, { from: "a", to: "b", sessionId: "ab", bundle: answer("a", "ab") });
    const after = await rooms.state(room, { peerId: "b" });
    assert.deepEqual([after.offers.length, after.answers.map((a) => a.sessionId)], [0, ["ab"]]);
  });
  await step("a late offer repairs the pair, and a second one with its session ID conflicts", async () => {
    await rooms.offer(room, { from: "b", to: "a", bundle: offer("b", "ba") });
    await rejects(rooms.offer(room, { from: "b", to: "a", bundle: offer("b", "ba") }), "ALREADY_EXISTS", 409);
  });
  await step("the tools list the room and show its members without a signal", async () => {
    const listed = (await env.tool("webrtc.rooms", { scope })) as { name: string; memberCount: number }[];
    assert.deepEqual(listed.find((r) => r.name === room)?.memberCount, 2);
    const seen = await env.tool("webrtc.inspect", { scope, room });
    assert.deepEqual(seen, await rooms.inspect(room));
    assert.ok(!JSON.stringify(seen).includes("sdp"), "a tool returned a signal");
  });
  await step("a protected room wants its password on every face", async () => {
    await rooms.create(vault, { peerId: "a", nickname: "A", password: "deep sësame" });
    await rejects(rooms.join(vault, { peerId: "b", nickname: "B", offers: [], password: "wrong" }), "UNAUTHORIZED", 401);
    assert.equal(((await env.tool("webrtc.inspect", { scope, room: vault, input: { password: "deep sësame" } })) as { protected: boolean }).protected, true);
    await rooms.leave(vault, { peerId: "a", password: "deep sësame" });
  });
  await step("both peers leave, which ends the room", async () => {
    await rooms.leave(room, { peerId: "a" });
    await rooms.leave(room, { peerId: "b" });
    await rejects(rooms.state(room), "NOT_FOUND", 404);
    assert.ok(!(await rooms.rooms()).some((r) => r.name === room || r.name === vault));
  });
}
