/** VERIFIED: tests/apps.test.ts fills an app in every service, exports it, deletes it and imports the image. The one
 * owner of "an app's data", which lives in several places: `<root>/<app>-<hash>/` (its tenants' databases, files,
 * caches and logs, and its own log), `<root>/auth/<app>/` with its registration in `apps.json`, the catalog's names,
 * and its schedules in the scheduler's one shared store. Deleting an app removes all of it; an image carries all of it.
 *
 * A `.backplane` image is one Brotli stream (`node:zlib`, native in Node.js and Bun) over frames: a manifest, then each
 * file of the two directories as its path, size and bytes, then the records that live in shared stores (registration,
 * catalog names, schedules), then an end frame. Why not tar: neither runtime ships a tar writer, and nothing else reads
 * this format. Why the files and not a dump per service: they are each store's own durable form. Bots and admin users
 * stay out: they are backplane identities whose claims can name several apps.
 *
 * Every operation holds the app's directory exclusively in every handle pool (core/pool.ts `exclusive`): new calls for
 * the app wait, calls in flight finish, and the handles close before a file is read or written. The app's auth is
 * detached meanwhile, so sign-ins for it fail until the operation ends. An import refuses an image whose master-key
 * fingerprint differs from the daemon's, because its auth store would not open. One-off jobs and run history are not
 * carried: the scheduler lists no job definitions. A schedule whose ID its scope reserved (a removed one) comes back
 * under a new ID that carries the old one as its `ref`. */
import { createHmac, randomBytes } from "node:crypto";
import { once } from "node:events";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, readdir, rename, rm, stat } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createBrotliCompress, createBrotliDecompress, constants } from "node:zlib";
import { DSON } from "defuss-dson";
import type { Definition, Scheduler, Schedule } from "defuss-scheduler";
import { BackplaneError } from "../core/errors.js";
import { appComponent, component } from "../core/scope.js";
import type { Catalog } from "../catalog/catalog.js";
import type { AuthService } from "../auth/auth.js";
import { definitionOf } from "../scheduler/scheduler.js";

type Registration = { origin: string };
const MAGIC = "defuss-backplane image 1\n";
type ScheduleRecord = { scope: { app: string; tenant: string; bucket: string }; definition: Definition; paused: boolean };
type Manifest = { format: 1; app: string; exportedAt: string; key: string | null };
type Records = { registration: Registration | null; catalog: string[]; schedules: ScheduleRecord[] };
/** One frame: a type letter and a DSON header; a file frame's bytes follow its header. */
type Frame = { type: "M"; head: Manifest } | { type: "F"; head: { root: "data" | "auth"; path: string; size: number } } | { type: "R"; head: Records } | { type: "E"; head: null };

export type AppsDeps = {
  root: string;
  catalog: Catalog;
  scheduler: Scheduler;
  auth: AuthService;
  masterKey: Uint8Array | undefined;
  exclusive: <R>(prefix: string, work: () => Promise<R>) => Promise<R>;
  /** The tenant structure mirror's ledger (structure/structure.ts): `rename` moves a tenant's entries, `clear` forgets
   * the app's and returns a function that puts them back. */
  ledger?: { rename(app: string, from: string, to: string): Promise<void>; clear(app: string): Promise<() => Promise<void>> };
};

/** A key's fingerprint: equal on two daemons only for the same master key, and the key cannot be read back from it. */
export const fingerprint = (key: Uint8Array | undefined) => (key ? createHmac("sha256", key).update("defuss-backplane app image").digest("hex").slice(0, 32) : null);

/** Every file under `dir`, as paths relative to it; lock files are the open process's, not data. */
async function filesOf(dir: string): Promise<string[]> {
  try {
    const entries = await readdir(dir, { recursive: true, withFileTypes: true });
    return entries
      .filter((e) => e.isFile() && !e.name.endsWith(".lock"))
      .map((e) => relative(dir, join(e.parentPath, e.name)))
      .sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}
const exists = (path: string) => stat(path).then(() => true, () => false);

function frame(type: Frame["type"], head: unknown) {
  const text = Buffer.from(DSON.stringify(head));
  const out = Buffer.alloc(5 + text.length);
  out.write(type, 0, "latin1");
  out.writeUInt32BE(text.length, 1);
  text.copy(out, 5);
  return out;
}

/** Reads a decompressed image as frames; a file frame's bytes are read by `bytes`. */
class Reader {
  private chunks: Buffer[] = [];
  private length = 0;
  constructor(private source: AsyncIterator<Buffer>) {}
  private async fill(n: number) {
    while (this.length < n) {
      let next: IteratorResult<Buffer>;
      try {
        next = await this.source.next();
      } catch (error) {
        // zlib's own error, for a stream that ends or breaks inside a Brotli block.
        throw new TypeError("The image is damaged or truncated: " + (error as Error).message);
      }
      if (next.done) throw new TypeError("The image ends early: it is truncated or not an image");
      this.chunks.push(next.value);
      this.length += next.value.length;
    }
  }
  async take(n: number) {
    await this.fill(n);
    const all = Buffer.concat(this.chunks);
    this.chunks = [all.subarray(n)];
    this.length -= n;
    return all.subarray(0, n);
  }
  /** Yields the next `n` bytes in the chunks they arrived in. */
  async *bytes(n: number) {
    while (n > 0) {
      if (!this.length) await this.fill(1);
      const head = this.chunks[0]!;
      const part = head.subarray(0, Math.min(n, head.length));
      this.chunks[0] = head.subarray(part.length);
      if (!this.chunks[0].length) this.chunks.shift();
      this.length -= part.length;
      n -= part.length;
      yield part;
    }
  }
  async frame(): Promise<Frame> {
    const top = await this.take(5);
    const type = top.toString("latin1", 0, 1) as Frame["type"];
    if (!"MFRE".includes(type)) throw new TypeError("The image is damaged: unknown frame " + JSON.stringify(type));
    const head = DSON.parse((await this.take(top.readUInt32BE(1))).toString()) as never;
    return { type, head } as Frame;
  }
}

const exists_ = (app: string) => new BackplaneError("ALREADY_EXISTS", "The app " + JSON.stringify(app) + " exists; import with replace to overwrite it");

export function createApps(deps: AppsDeps) {
  const { root, catalog, scheduler, auth } = deps;
  const dataDir = (app: string) => join(root, appComponent(app));
  /** The app's auth directory, or null where auth is off or the name is not one auth accepts (it has none then). */
  const authDir = (app: string) => {
    if (!auth.enabled()) return null;
    try {
      return auth.directoryOf(app);
    } catch {
      return null;
    }
  };
  /** Runs `work` with the app's stores closed and its auth detached. At the end the app's auth opens under
   * `end.registration`, which starts as the app's own; `work` sets it to null to drop it (delete), or to "attached"
   * when it opened the auth itself (import). */
  type End = { registration: Registration | null | "attached" };
  async function locked<R>(app: string, work: (registration: Registration | null, end: End) => Promise<R>) {
    return deps.exclusive(dataDir(app), async () => {
      const detached = authDir(app) !== null;
      const registration = detached ? await auth.detach(app) : null;
      const end: End = { registration };
      try {
        return await work(registration, end);
      } finally {
        if (detached && end.registration !== "attached") {
          if (end.registration) await auth.attach(app, end.registration);
          else await auth.forget(app);
        }
      }
    });
  }
  /** The schedules of the app, or of one of its tenants, that still admit runs. Read from the scheduler itself
   * (defuss-scheduler `listSchedulesOf`), so a schedule whose scope the catalog does not name is found too. */
  async function schedulesOf(prefix: { app: string; tenant?: string }): Promise<{ scope: ScheduleRecord["scope"]; schedule: Schedule }[]> {
    const out = [];
    let cursor: string | null = null;
    do {
      const page = await scheduler.listSchedulesOf(prefix, { limit: 500, ...(cursor ? { cursor } : {}) });
      for (const item of page.items) if (item.schedule.state === "active" || item.schedule.state === "paused") out.push(item);
      cursor = page.cursor;
    } while (cursor);
    return out;
  }
  const change = (schedule: Schedule) => ({ revision: schedule.revision, requestId: randomBytes(12).toString("hex") });
  const removeSchedules = async (list: { scope: ScheduleRecord["scope"]; schedule: Schedule }[]) => {
    for (const { scope, schedule } of list) await scheduler.scope(scope).remove(schedule.id, change(schedule));
  };
  /** Creates schedules from records; returns what it created, so a failed import can remove them again. */
  async function recreate(records: ScheduleRecord[], created: { scope: ScheduleRecord["scope"]; schedule: Schedule }[] = []) {
    for (const { scope, definition, paused } of records) {
      const queue = scheduler.scope(scope);
      // A scope reserves a removed schedule's ID for good (defuss-scheduler README), and a delete or replace removes
      // them. Such a schedule comes back under a new ID whose ref is the old one, as a ref outlives the schedules
      // that carry it.
      const free = (await queue.get(definition.id)) === null;
      const wanted = free ? definition : { ...definition, id: definition.id + "-" + Date.now().toString(36), ref: definition.ref ?? definition.id };
      let schedule = await queue.create(wanted, { requestId: randomBytes(12).toString("hex") });
      created.push({ scope, schedule });
      if (paused) schedule = await queue.pause(schedule.id, change(schedule));
      created[created.length - 1] = { scope, schedule };
    }
    return created;
  }
  const record = ({ scope, schedule }: { scope: ScheduleRecord["scope"]; schedule: Schedule }): ScheduleRecord => ({
    scope,
    paused: schedule.state === "paused",
    definition: definitionOf(schedule),
  });
  /** Whether a catalog key names a scope of `app` (an image must not reach another app's names or schedules). */
  const ofApp = (app: string) => (k: string) => {
    if (!"atb".includes(k[0] ?? "-")) return false;
    try {
      const path = JSON.parse(k.slice(1)) as unknown;
      return Array.isArray(path) && path[0] === app && path.every((p) => typeof p === "string");
    } catch {
      return false;
    }
  };
  const known = async (app: string) => (await exists(dataDir(app))) || (await catalog.keysOf(app)).length > 0 || auth.registered().includes(app);

  return {
    api: {
      /** Deletes the app: every tenant's database, files, cache and logs, its auth, its schedules and its names. */
      async remove(app: string) {
        if (typeof app !== "string") throw new TypeError("app must be a name");
        appComponent(app);
        if (!(await known(app))) throw new BackplaneError("NOT_FOUND", "No app " + JSON.stringify(app));
        await locked(app, async (_registration, end) => {
          const keys = await catalog.keysOf(app);
          await removeSchedules(await schedulesOf({ app }));
          await rm(dataDir(app), { recursive: true, force: true });
          const dir = authDir(app);
          if (dir) await rm(dir, { recursive: true, force: true });
          await catalog.forget(keys);
          // The ledger names elements as inherited; a new app of this name must not drop its own by them.
          await deps.ledger?.clear(app);
          end.registration = null;
        });
        return { removed: true };
      },
    },
    /** Renames a tenant: its directory (database, files, caches, logs), its names in the catalog, its schedules (same
     * IDs, configuration and state, in the new scope), its ledger entries and its people and agents (auth.ts
     * `moveTenant`: agents get new keys, returned once). Runs while no store of the app is open. Each step is undone
     * when a later one fails; auth moves last, because a revoked key cannot be restored. A run's history and one-off
     * jobs stay with the old name, as the scheduler cannot move or list them. */
    async renameTenant(scope: { app: string; tenant: string }, to: string) {
      const { app, tenant: from } = (scope ?? {}) as { app?: unknown; tenant?: unknown };
      if (typeof app !== "string" || typeof from !== "string" || typeof to !== "string") throw new TypeError("rename needs an app, a tenant and a new name");
      appComponent(app);
      const tenantDir = (t: string) => join(dataDir(app), component(t));
      if (from === to) throw new TypeError("The new name is the old one");
      return deps.exclusive(dataDir(app), async () => {
        // Read under the lock: a call in flight when the rename began may still name a bucket of the old tenant.
        const all = await catalog.keysOf(app);
        const ofTenant = (t: string) => all.filter((k) => k[0] !== "a" && (JSON.parse(k.slice(1)) as string[])[1] === t);
        const oldKeys = ofTenant(from);
        if (!oldKeys.length && !(await exists(tenantDir(from)))) throw new BackplaneError("NOT_FOUND", "No tenant " + JSON.stringify(from));
        if (ofTenant(to).length || (await exists(tenantDir(to)))) throw new BackplaneError("ALREADY_EXISTS", "The tenant " + JSON.stringify(to) + " exists");
        const newKeys = oldKeys.map((k) => {
          const path = JSON.parse(k.slice(1)) as string[];
          path[1] = to;
          return k[0] + JSON.stringify(path);
        });
        const schedules = await schedulesOf({ app, tenant: from });
        const moved = schedules.map(({ scope: s, schedule }) => record({ scope: { ...s, tenant: to }, schedule }));
        const created: { scope: ScheduleRecord["scope"]; schedule: Schedule }[] = [];
        // Each step's undo is registered before the step, so a step that fails half-way is undone too.
        const undo: (() => Promise<unknown>)[] = [];
        try {
          if (await exists(tenantDir(from))) {
            await rename(tenantDir(from), tenantDir(to));
            undo.push(() => rename(tenantDir(to), tenantDir(from)));
          }
          undo.push(async () => (await catalog.forget(newKeys), await catalog.restore(oldKeys)));
          await catalog.restore(newKeys);
          await catalog.forget(oldKeys);
          undo.push(() => removeSchedules(created));
          await recreate(moved, created);
          if (deps.ledger) {
            // A rename to or from default changes which tenant every other one mirrors, so their entries are void.
            if (from === "default" || to === "default") undo.push(await deps.ledger.clear(app));
            else {
              await deps.ledger.rename(app, from, to);
              undo.push(() => deps.ledger!.rename(app, to, from));
            }
          }
          const people = await auth.moveTenant(app, from, to);
          // Last, because a removed schedule's ID stays reserved and could not come back under the old name: an old
          // schedule a concurrent change keeps from going stays behind, and the result counts it.
          let stale = 0;
          for (const old of schedules) await removeSchedules([old]).catch(() => stale++);
          return { tenant: to, schedules: schedules.length, stale, members: people.members, keys: people.keys };
        } catch (error) {
          for (const step of undo.reverse()) await step().catch(() => {});
          throw error;
        }
      });
    },
    /** The app's image as a stream. The lock holds until the stream ends or the reader cancels it. */
    async exportImage(app: string): Promise<ReadableStream<Uint8Array>> {
      appComponent(app);
      if (!(await known(app))) throw new BackplaneError("NOT_FOUND", "No app " + JSON.stringify(app));
      const brotli = createBrotliCompress({ params: { [constants.BROTLI_PARAM_QUALITY]: 5 } });
      const push = async (chunk: Buffer) => {
        if (brotli.destroyed) throw new Error("The reader stopped");
        if (brotli.write(chunk)) return;
        // The listener of the event that did not come is removed, so a long export adds none.
        const settled = new AbortController();
        try {
          await Promise.race([once(brotli, "drain", { signal: settled.signal }), once(brotli, "close", { signal: settled.signal })]);
        } finally {
          settled.abort();
        }
      };
      const writing = locked(app, async (registration) => {
        const keys = await catalog.keysOf(app);
        await push(Buffer.from(MAGIC));
        await push(frame("M", { format: 1, app, exportedAt: new Date().toISOString(), key: fingerprint(deps.masterKey) } satisfies Manifest));
        const auths = authDir(app);
        const roots = [["data", dataDir(app)], ...(auths ? [["auth", auths]] : [])] as const;
        for (const [name, dir] of roots)
          for (const path of await filesOf(dir)) {
            const full = join(dir, path);
            const { size } = await stat(full);
            await push(frame("F", { root: name, path: path.split(sep).join("/"), size }));
            let sent = 0;
            for await (const chunk of createReadStream(full, { end: Math.max(0, size - 1) })) {
              if (!size) break;
              sent += chunk.length;
              await push(chunk);
            }
            if (sent !== size) throw new Error("A file changed size during the export: " + path);
          }
        const schedules = (await schedulesOf({ app })).map(record);
        await push(frame("R", { registration, catalog: keys, schedules } satisfies Records));
        await push(frame("E", null));
        brotli.end();
      });
      writing.catch((error) => brotli.destroy(error));
      return Readable.toWeb(brotli) as unknown as ReadableStream<Uint8Array>;
    },
    /** Reads an image and puts its app in place. An existing app is refused unless `replace`, which overwrites it.
     * Files land in a directory under `_backplane` and move into place only after the whole image was read, so a
     * truncated or damaged image leaves nothing behind. Under the lock the old app moves aside rather than being
     * deleted, and a step that fails undoes every earlier one, so a failed import leaves the old app whole. Why not
     * delete first and import after: a rename, attach or schedule create that fails would leave no app at all. */
    async importImage(body: ReadableStream<Uint8Array>, options: { replace?: boolean } = {}) {
      const source = Readable.fromWeb(body as never).pipe(createBrotliDecompress());
      const reader = new Reader(source[Symbol.asyncIterator]() as AsyncIterator<Buffer>);
      const staging = join(root, "_backplane", "import-" + randomBytes(8).toString("hex"));
      try {
        let magic: Buffer;
        try {
          magic = await reader.take(MAGIC.length);
        } catch {
          throw new TypeError("Not a defuss-backplane image");
        }
        if (magic.toString() !== MAGIC) throw new TypeError("Not a defuss-backplane image");
        const first = await reader.frame();
        if (first.type !== "M" || first.head.format !== 1) throw new TypeError("The image has no manifest");
        const { app, key } = first.head;
        appComponent(app);
        let records: Records | undefined;
        let files = 0;
        for (let f = await reader.frame(); f.type !== "E"; f = await reader.frame()) {
          if (f.type === "R") records = f.head;
          else if (f.type === "F") {
            const { root: base, path, size } = f.head;
            if (base !== "data" && base !== "auth") throw new TypeError("The image is damaged: unknown root");
            const target = join(staging, base, path);
            if (!target.startsWith(join(staging, base) + sep) || path.split("/").includes("..")) throw new TypeError("The image is damaged: a path leaves its directory");
            await mkdir(dirname(target), { recursive: true, mode: 0o700 });
            // Why pipeline and not write and drain by hand: an image that ends inside this file must close the file before
            // `finally` removes the staging directory. A file still opening then failed with ENOENT or EINVAL, and with
            // no listener attached that error crashed the daemon.
            await pipeline(reader.bytes(size), createWriteStream(target, { mode: 0o600 }));
            files++;
          } else throw new TypeError("The image is damaged: a second manifest");
        }
        if (!records) throw new TypeError("The image has no records");
        const hasAuth = await exists(join(staging, "auth"));
        if (hasAuth && !auth.enabled()) throw new BackplaneError("UNAVAILABLE", "The image holds sign-in data, but auth is off here: set BACKPLANE_AUTH_MASTER_KEY");
        if (hasAuth && key !== fingerprint(deps.masterKey))
          throw new BackplaneError("INVALID_ARGUMENT", "The image comes from a daemon with another auth master key; its sign-in data would not open here");
        if ((await known(app)) && !options.replace) throw exists_(app);
        const done = { ...records, catalog: records.catalog.filter(ofApp(app)), schedules: records.schedules.filter((r) => r.scope?.app === app) };
        if (done.catalog.length !== records.catalog.length || done.schedules.length !== records.schedules.length)
          throw new TypeError("The image is damaged: it names another app's scopes");
        await locked(app, async (old, end) => {
          // Checked again under the lock: a write since the first check made the app exist.
          if (!options.replace && (await known(app))) throw exists_(app);
          const oldKeys = await catalog.keysOf(app);
          const oldSchedules = await schedulesOf({ app });
          const dir = authDir(app);
          const aside = join(staging, "old");
          await mkdir(aside, { recursive: true, mode: 0o700 });
          // Every step is undone in reverse when a later one fails, so a failed import leaves the old app as it was.
          const moved: [from: string, to: string][] = [];
          const move = async (from: string, to: string) => {
            if (!(await exists(from))) return;
            await rename(from, to);
            moved.push([from, to]);
          };
          const created: { scope: ScheduleRecord["scope"]; schedule: Schedule }[] = [];
          let removedOld = false;
          let namesSwapped = false;
          let ledgerBack: (() => Promise<void>) | undefined;
          try {
            await move(dataDir(app), join(aside, "data"));
            if (dir) await move(dir, join(aside, "auth"));
            await move(join(staging, "data"), dataDir(app));
            if (hasAuth && dir) await move(join(staging, "auth"), dir);
            namesSwapped = true;
            await catalog.forget(oldKeys);
            await catalog.restore(done.catalog);
            // The old app's ledger does not describe the imported tenants, which start with none.
            if (deps.ledger) ledgerBack = await deps.ledger.clear(app);
            if (done.registration && auth.enabled()) {
              await auth.attach(app, done.registration);
              end.registration = "attached";
            } else end.registration = null;
            await removeSchedules(oldSchedules);
            removedOld = true;
            await recreate(done.schedules, created);
          } catch (error) {
            await removeSchedules(created).catch(() => {});
            if (removedOld) await recreate(oldSchedules.map(record)).catch(() => {});
            await ledgerBack?.().catch(() => {});
            if (namesSwapped) {
              await catalog.forget(done.catalog).catch(() => {});
              await catalog.restore(oldKeys).catch(() => {});
            }
            for (const [from, to] of moved.reverse()) {
              await rm(from, { recursive: true, force: true });
              await rename(to, from);
            }
            end.registration = old;
            throw error;
          }
        });
        return { app, files, schedules: done.schedules.length };
      } finally {
        source.destroy();
        await rm(staging, { recursive: true, force: true });
      }
    },
  };
}
export type Apps = ReturnType<typeof createApps>;
export type AppsApi = Apps["api"];
