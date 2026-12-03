/** VERIFIED: tests/webrtc.test.ts, and defuss-webrtc's conformance suite in `make e2e`. WebRTC signaling rooms: a
 * rendezvous where peers that join one named room exchange their offers and answers until each holds a direct data
 * channel to every other one. Protocol v1 of defuss-webrtc (`server/PROTOCOL.md`): the joiner offers to every member,
 * polling is the presence heartbeat, members silent for 90 s are dropped and signals older than 120 s are deleted.
 *
 * `RoomStore` is a port of defuss-webrtc's `server/src/store.ts` (commit 220508f), with its rules and messages, so the
 * HTTP face answers byte for byte like the reference server. Why a port and not a dependency: the reference server is
 * not published, and it is an Express app. Why in memory: signaling state lives 120 s at most by protocol, and after a
 * restart peers find themselves gone and rejoin (§7), so a durable store would keep nothing worth keeping.
 *
 * Rooms live per app and tenant: one tenant's `lobby` is not another's. */
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { BackplaneError } from "../core/errors.js";
import { appComponent, component } from "../core/scope.js";

export type Member = { peerId: string; nickname: string; role: "moderator" | "member"; joinedAt: number; lastSeen: number };
export type Signal = { from: string; to: string; sessionId: string; bundle: unknown; createdAt: number };
export type RoomSummary = { name: string; memberCount: number; createdAt: number; protected: boolean };
export type RoomState = { name: string; createdAt: number; protected: boolean; members: Member[]; offers: Signal[]; answers: Signal[] };
/** A room without its signals, for agents: the bundles hold peers' IP addresses (ICE candidates). */
export type RoomOverview = { name: string; createdAt: number; protected: boolean; members: Member[]; offers: number; answers: number };

type PasswordHash = { salt: string; hash: string };
type Room = {
  name: string;
  createdAt: number;
  password: PasswordHash | null;
  members: Map<string, Member>;
  offers: Map<string, Signal>;
  answers: Map<string, Signal>;
};
type Bundle = { kind: string; sessionId: string; peerId: string };

/** A protocol fault: the HTTP status and the `error` code of PROTOCOL.md §5. */
export class RoomError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const ROOM_NAME = /^[a-zA-Z0-9_-]{1,64}$/;
const MAX_PASSWORD_LENGTH = 256;

/** Salted HMAC-SHA256, as the reference: rooms are ephemeral, so a fast hash keeps plaintext out and the check per
 * poll cheap; guessing is limited by who can reach the room, not by hash cost. */
function hashPassword(password: string): PasswordHash {
  const salt = randomBytes(16).toString("base64");
  return { salt, hash: digest(salt, password) };
}
function verifyPassword(stored: PasswordHash, provided: string | undefined) {
  return provided !== undefined && safeEqual(stored.hash, digest(stored.salt, provided));
}
/** Constant-time comparison; both sides are hashed first, so their lengths always match. */
export function safeEqual(a: string, b: string) {
  return timingSafeEqual(createHash("sha256").update(a).digest(), createHash("sha256").update(b).digest());
}
const digest = (salt: string, password: string) => createHmac("sha256", salt).update(password, "utf8").digest("base64");
/** A percent-encoded password header; a malformed encoding counts as no password (PROTOCOL.md §2.1). */
export function readPasswordHeader(raw: string | null) {
  if (!raw) return undefined;
  try {
    return decodeURIComponent(raw);
  } catch {
    return undefined;
  }
}

function checkName(name: unknown): string {
  if (typeof name !== "string" || !ROOM_NAME.test(name)) throw new RoomError(400, "BAD_ROOM_NAME", "Room name must match ^[a-zA-Z0-9_-]{1,64}$");
  return name;
}
function checkId(value: unknown, field: string): string {
  if (typeof value !== "string" || !value || value.length > 256)
    throw new RoomError(400, "BAD_ID", `${field} must be a non-empty string of at most 256 chars`);
  return value;
}
function checkNickname(value: unknown): string {
  if (typeof value !== "string" || !value.trim() || value.length > 64)
    throw new RoomError(400, "BAD_NICKNAME", "nickname must be a non-empty string of at most 64 chars");
  return value.trim();
}
function checkPassword(value: unknown): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string" || value.length > MAX_PASSWORD_LENGTH)
    throw new RoomError(400, "BAD_PASSWORD", `password must be a string of at most ${MAX_PASSWORD_LENGTH} chars`);
  return value;
}
function checkBundle(value: unknown, kind: "offer" | "answer"): Bundle {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new RoomError(400, "BAD_BUNDLE", "bundle must be an object");
  const bundle = value as Record<string, unknown>;
  if (bundle.kind !== kind) throw new RoomError(400, "BAD_BUNDLE", `bundle.kind must be "${kind}"`);
  if (typeof bundle.sessionId !== "string" || !bundle.sessionId) throw new RoomError(400, "BAD_BUNDLE", "bundle.sessionId must be a non-empty string");
  if (typeof bundle.peerId !== "string" || !bundle.peerId) throw new RoomError(400, "BAD_BUNDLE", "bundle.peerId must be a non-empty string");
  return bundle as unknown as Bundle;
}
type Body = Record<string, unknown>;
const body = (value: unknown): Body => (value && typeof value === "object" ? (value as Body) : {});

/** One tenant's rooms: the reference's RoomStore, method for method. */
export class RoomStore {
  readonly #rooms = new Map<string, Room>();
  constructor(
    private readonly now: () => number,
    private readonly memberTtlMs: number,
    private readonly signalTtlMs: number,
  ) {}
  get empty() {
    return this.#rooms.size === 0;
  }

  listRooms(): RoomSummary[] {
    return [...this.#rooms.values()]
      .map((room) => ({ name: room.name, memberCount: room.members.size, createdAt: room.createdAt, protected: room.password !== null }))
      .sort((a, b) => a.createdAt - b.createdAt);
  }

  /** Creates a room; a non-empty `password` makes every later access to it require that password. */
  createRoom(name: string, input: Body): RoomState {
    checkName(name);
    if (this.#rooms.has(name)) throw new RoomError(409, "ROOM_EXISTS", `Room "${name}" already exists`);
    const peerId = checkId(input.peerId, "peerId");
    const nickname = checkNickname(input.nickname);
    const password = checkPassword(input.password);
    const room: Room = {
      name,
      createdAt: this.now(),
      password: password === undefined ? null : hashPassword(password),
      members: new Map(),
      offers: new Map(),
      answers: new Map(),
    };
    this.#rooms.set(name, room);
    this.#addMember(room, peerId, nickname, "moderator");
    return this.#state(room);
  }

  joinRoom(name: string, input: Body): RoomState {
    const room = this.#room(name);
    const peerId = checkId(input.peerId, "peerId");
    const nickname = checkNickname(input.nickname);
    if (room.members.has(peerId)) throw new RoomError(409, "ALREADY_JOINED", `Peer ${peerId} is already in room "${name}"`);
    if (!Array.isArray(input.offers)) throw new RoomError(400, "BAD_OFFERS", "offers must be an array");
    // Everything is validated before anything is written, so a bad offer leaves no half-joined member behind.
    const known = new Set(room.offers.keys());
    const offers = input.offers.map((entry) => {
      const record = body(entry);
      const to = checkId(record.to, "offers[].to");
      const bundle = checkBundle(record.bundle, "offer");
      if (to === peerId) throw new RoomError(400, "BAD_OFFERS", "cannot address an offer to yourself");
      if (!room.members.has(to)) throw new RoomError(400, "BAD_OFFERS", `offer target ${to} is not a member of room "${name}"`);
      if (bundle.peerId !== peerId) throw new RoomError(400, "BAD_BUNDLE", "offer bundle peerId must match the joining peerId");
      if (known.has(bundle.sessionId)) throw new RoomError(400, "BAD_OFFERS", `duplicate offer sessionId ${bundle.sessionId}`);
      known.add(bundle.sessionId);
      return { to, bundle };
    });
    this.#addMember(room, peerId, nickname, "member");
    for (const offer of offers) this.#storeOffer(room, peerId, offer.to, offer.bundle);
    return this.#state(room);
  }

  /** The gate of every room operation but create: ROOM_NOT_FOUND, then BAD_ROOM_PASSWORD for a protected room whose
   * password is missing or wrong. Open rooms ignore any password. */
  authorize(name: string, password: string | undefined) {
    const room = this.#room(name);
    if (room.password && !verifyPassword(room.password, password))
      throw new RoomError(401, "BAD_ROOM_PASSWORD", password === undefined ? `Room "${name}" requires a password` : `Wrong password for room "${name}"`);
  }

  /** The room's state; a member named by `heartbeatPeerId` is seen now (the presence heartbeat). */
  getState(name: string, heartbeatPeerId?: string): RoomState {
    const room = this.#room(name);
    const member = heartbeatPeerId ? room.members.get(heartbeatPeerId) : undefined;
    if (member) member.lastSeen = this.now();
    return this.#state(room);
  }

  overview(name: string): RoomOverview {
    const { offers, answers, ...rest } = this.#state(this.#room(name));
    return { ...rest, offers: offers.length, answers: answers.length };
  }

  addOffer(name: string, input: Body) {
    const room = this.#room(name);
    const from = checkId(input.from, "from");
    const to = checkId(input.to, "to");
    this.#member(room, from);
    this.#member(room, to);
    if (from === to) throw new RoomError(400, "BAD_OFFER", "cannot address an offer to yourself");
    const bundle = checkBundle(input.bundle, "offer");
    if (bundle.peerId !== from) throw new RoomError(400, "BAD_BUNDLE", "offer bundle peerId must match from");
    this.#storeOffer(room, from, to, bundle);
  }

  /** Stores the answer and consumes its offer in one step; the same answer again changes nothing. */
  addAnswer(name: string, input: Body) {
    const room = this.#room(name);
    const from = checkId(input.from, "from");
    const to = checkId(input.to, "to");
    const sessionId = checkId(input.sessionId, "sessionId");
    this.#member(room, from);
    this.#member(room, to);
    const bundle = checkBundle(input.bundle, "answer");
    if (bundle.peerId !== from) throw new RoomError(400, "BAD_BUNDLE", "answer bundle peerId must match from");
    if (bundle.sessionId !== sessionId) throw new RoomError(400, "BAD_BUNDLE", "answer bundle sessionId must match sessionId");
    if (room.answers.has(sessionId)) return;
    const offer = room.offers.get(sessionId);
    if (!offer) throw new RoomError(404, "OFFER_NOT_FOUND", `No pending offer with sessionId ${sessionId}`);
    if (offer.from !== to || offer.to !== from) throw new RoomError(400, "ANSWER_MISMATCH", "answer does not correspond to the stored offer");
    room.offers.delete(sessionId);
    room.answers.set(sessionId, { from, to, sessionId, bundle, createdAt: this.now() });
  }

  leave(name: string, input: Body) {
    const room = this.#room(name);
    const peerId = checkId(input.peerId, "peerId");
    this.#member(room, peerId);
    this.#removeMember(room, peerId);
  }

  /** Drops members without a heartbeat for the member TTL and signals older than the signal TTL. */
  sweep() {
    const now = this.now();
    for (const room of this.#rooms.values()) {
      for (const member of room.members.values()) if (now - member.lastSeen > this.memberTtlMs) this.#removeMember(room, member.peerId);
      for (const [id, offer] of room.offers) if (now - offer.createdAt > this.signalTtlMs) room.offers.delete(id);
      for (const [id, answer] of room.answers) if (now - answer.createdAt > this.signalTtlMs) room.answers.delete(id);
    }
  }

  #room(name: string): Room {
    checkName(name);
    const room = this.#rooms.get(name);
    if (!room) throw new RoomError(404, "ROOM_NOT_FOUND", `Room "${name}" does not exist`);
    return room;
  }
  #member(room: Room, peerId: string): Member {
    const member = room.members.get(peerId);
    if (!member) throw new RoomError(404, "NOT_A_MEMBER", `Peer ${peerId} is not a member of room "${room.name}"`);
    return member;
  }
  #addMember(room: Room, peerId: string, nickname: string, role: Member["role"]) {
    const now = this.now();
    room.members.set(peerId, { peerId, nickname, role, joinedAt: now, lastSeen: now });
  }
  #storeOffer(room: Room, from: string, to: string, bundle: Bundle) {
    const sessionId = bundle.sessionId;
    if (room.offers.has(sessionId)) throw new RoomError(409, "OFFER_EXISTS", `An offer with sessionId ${sessionId} is already stored`);
    room.offers.set(sessionId, { from, to, sessionId, bundle, createdAt: this.now() });
  }
  /** Removes a member with its signals; the oldest remaining member becomes moderator, and an empty room goes. */
  #removeMember(room: Room, peerId: string) {
    room.members.delete(peerId);
    for (const [id, offer] of room.offers) if (offer.from === peerId || offer.to === peerId) room.offers.delete(id);
    for (const [id, answer] of room.answers) if (answer.from === peerId || answer.to === peerId) room.answers.delete(id);
    if (room.members.size === 0) {
      this.#rooms.delete(room.name);
      return;
    }
    if (![...room.members.values()].some((member) => member.role === "moderator"))
      [...room.members.values()].sort((a, b) => a.joinedAt - b.joinedAt)[0]!.role = "moderator";
  }
  #state(room: Room): RoomState {
    return {
      name: room.name,
      createdAt: room.createdAt,
      protected: room.password !== null,
      members: [...room.members.values()].sort((a, b) => a.joinedAt - b.joinedAt).map((member) => ({ ...member })),
      offers: [...room.offers.values()].map((offer) => ({ ...offer })),
      answers: [...room.answers.values()].map((answer) => ({ ...answer })),
    };
  }
}

export type RoomScope = { app: string; tenant: string };
export type RoomsOptions = { now?: () => number; memberTtlMs?: number; signalTtlMs?: number; sweepMs?: number };

/** The protocol's statuses as the backplane's fault codes. The protocol's own code leads the message, so a client
 * still tells ROOM_NOT_FOUND from NOT_A_MEMBER. */
const CODES = { 400: "INVALID_ARGUMENT", 401: "UNAUTHORIZED", 404: "NOT_FOUND", 409: "ALREADY_EXISTS", 413: "PAYLOAD_TOO_LARGE" } as const;
function fault(error: unknown): never {
  if (error instanceof RoomError) throw new BackplaneError(CODES[error.status as keyof typeof CODES] ?? "INVALID_ARGUMENT", `${error.code}: ${error.message}`);
  throw error;
}

/** Every tenant's rooms, swept every `sweepMs` (30 s, as the reference) until `close`. */
export function createRooms(options: RoomsOptions = {}) {
  const now = options.now ?? Date.now;
  const memberTtlMs = options.memberTtlMs ?? 90_000;
  const signalTtlMs = options.signalTtlMs ?? 120_000;
  const tenants = new Map<string, RoomStore>();
  const key = (scope: RoomScope) => {
    const { app, tenant } = (scope ?? {}) as Partial<RoomScope>;
    appComponent(app);
    component(tenant);
    return JSON.stringify([app, tenant]);
  };
  /** The tenant's store; `create` makes a missing one, other reads see an empty one. */
  function store(scope: RoomScope, create = false) {
    const id = key(scope);
    let found = tenants.get(id);
    if (!found) {
      found = new RoomStore(now, memberTtlMs, signalTtlMs);
      if (create) tenants.set(id, found);
    }
    return found;
  }
  function sweep() {
    for (const [id, rooms] of tenants) {
      rooms.sweep();
      if (rooms.empty) tenants.delete(id);
    }
  }
  const timer = setInterval(sweep, options.sweepMs ?? 30_000);
  timer.unref();
  /** Runs one room operation: the room's password first (PROTOCOL.md §2.1), then the operation. */
  const guarded = <T>(scope: RoomScope, room: string, password: unknown, work: (rooms: RoomStore) => T): T => {
    try {
      const rooms = store(scope);
      rooms.authorize(room, typeof password === "string" ? password : undefined);
      return work(rooms);
    } catch (error) {
      return fault(error);
    }
  };
  const ok = { ok: true } as const;
  return {
    store,
    sweep,
    close: () => clearInterval(timer),
    /** The `webrtc` RPC namespace. Each room call takes the room password of a protected room as `password`. */
    api: {
      /** The tenant's rooms by creation time: name, member count and whether a password protects it. */
      async rooms(scope: RoomScope): Promise<RoomSummary[]> {
        try {
          return store(scope).listRooms();
        } catch (error) {
          return fault(error);
        }
      },
      /** Creates the room with the caller as its moderator; a `password` protects it for its whole life. */
      async create(scope: RoomScope, room: string, input: { peerId: string; nickname: string; password?: string }): Promise<RoomState> {
        try {
          return store(scope, true).createRoom(room, body(input));
        } catch (error) {
          return fault(error);
        }
      },
      /** Joins with one offer per member the peer pairs with; nothing is stored unless every offer is valid. */
      async join(scope: RoomScope, room: string, input: { peerId: string; nickname: string; offers: { to: string; bundle: unknown }[]; password?: string }) {
        return guarded(scope, room, body(input).password, (rooms) => rooms.joinRoom(room, body(input)));
      },
      /** The room with its members, offers and answers; `peerId` names the caller, whose heartbeat this is. */
      async state(scope: RoomScope, room: string, input: { peerId?: string; password?: string } = {}) {
        const { peerId, password } = body(input);
        return guarded(scope, room, password, (rooms) => rooms.getState(room, typeof peerId === "string" ? peerId : undefined));
      },
      /** The room's members and how many offers and answers wait, without their bundles; no heartbeat. */
      async inspect(scope: RoomScope, room: string, input: { password?: string } = {}): Promise<RoomOverview> {
        return guarded(scope, room, body(input).password, (rooms) => rooms.overview(room));
      },
      /** A late offer from one member to another, to repair the mesh (PROTOCOL.md §6.4). */
      async offer(scope: RoomScope, room: string, input: { from: string; to: string; bundle: unknown; password?: string }) {
        return guarded(scope, room, body(input).password, (rooms) => (rooms.addOffer(room, body(input)), ok));
      },
      /** Answers a stored offer, which it consumes; the same answer twice changes nothing. */
      async answer(scope: RoomScope, room: string, input: { from: string; to: string; sessionId: string; bundle: unknown; password?: string }) {
        return guarded(scope, room, body(input).password, (rooms) => (rooms.addAnswer(room, body(input)), ok));
      },
      /** Removes the member and its signals; the room ends with its last member. */
      async leave(scope: RoomScope, room: string, input: { peerId: string; password?: string }) {
        return guarded(scope, room, body(input).password, (rooms) => (rooms.leave(room, body(input)), ok));
      },
    },
  };
}
export type Rooms = ReturnType<typeof createRooms>;
export type WebrtcApi = Rooms["api"];
