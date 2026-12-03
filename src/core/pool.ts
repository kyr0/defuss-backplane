/** VERIFIED: A lease spans the complete storage operation so idle eviction cannot close a handle underneath a request. */
import { BackplaneError } from "./errors.js";
type Handle = { close(): Promise<void> };
type Entry<T> = { handle: T; users: number };
/** How long `exclusive` waits for uses in flight before it fails with BUSY. */
export const EXCLUSIVE_DRAIN_MS = 30_000;

/** Only cold opens and idle evictions serialize. A lease pins its handle for the whole operation. */
export class HandlePool<T extends Handle> {
  private entries = new Map<string, Entry<T>>();
  private queue = Promise.resolve();
  private stopped = false;
  /** Prefixes an `exclusive` holds; a use of a path under one waits until it ends. */
  private blocked: { prefix: string; done: Promise<void> }[] = [];
  constructor(
    private open: (path: string, create: boolean) => Promise<T>,
    private capacity = 32,
    private present?: (path: string) => Promise<boolean>,
  ) {}

  private lease(path: string) {
    if (this.stopped) throw new Error("Store is closing");
    const entry = this.entries.get(path);
    if (entry) {
      entry.users++;
      this.entries.delete(path);
      this.entries.set(path, entry);
    }
    return entry;
  }

  async use<R>(
    path: string,
    work: (handle: T) => Promise<R>,
    absent?: () => R,
  ): Promise<R> {
    for (let gate = this.gateOf(path); gate; gate = this.gateOf(path)) await gate.done;
    let entry = this.lease(path);
    if (!entry) {
      const pending = this.queue.then(async () => {
        const existing = this.lease(path);
        if (existing) return existing;
        // Resolve cold absence in the same queue as opens. Recheck after every miss.
        const present = this.present ? await this.present(path) : undefined;
        if (absent && present === false) return undefined;
        if (this.entries.size >= this.capacity) {
          const idle = [...this.entries].find(([, item]) => item.users === 0);
          if (!idle)
            throw new BackplaneError("BUSY", "All store handles are busy");
          this.entries.delete(idle[0]);
          await idle[1].handle.close();
        }
        // Create only for a write into a confirmed-missing store, or when no presence check exists and the caller has
        // no absent result. An existing store opens with creation disabled, so a damaged one fails instead of being
        // recreated empty.
        const fresh = {
          handle: await this.open(
            path,
            present === false || (!absent && present === undefined),
          ),
          users: 1,
        };
        this.entries.set(path, fresh);
        return fresh;
      });
      this.queue = pending.then(
        () => {},
        () => {},
      );
      entry = await pending;
      if (!entry) return absent!();
    }
    try {
      return await work(entry.handle);
    } finally {
      entry.users--;
    }
  }

  private gateOf(path: string) {
    return this.blocked.find((b) => path === b.prefix || path.startsWith(b.prefix + "/"));
  }

  /** Runs `work` while no handle under `prefix` (a directory) is open: new uses of those paths wait, uses in flight
   * finish, and their handles close first, so `work` may read, replace or remove the files. App delete, export and
   * import run under this, one at a time per prefix. */
  async exclusive<R>(prefix: string, work: () => Promise<R>, drainMs = EXCLUSIVE_DRAIN_MS): Promise<R> {
    const under = (path: string) => path === prefix || path.startsWith(prefix + "/") || prefix.startsWith(path + "/");
    for (let earlier = this.blocked.find((b) => under(b.prefix)); earlier; earlier = this.blocked.find((b) => under(b.prefix))) await earlier.done;
    let release!: () => void;
    const gate = { prefix, done: new Promise<void>((done) => (release = done)) };
    this.blocked.push(gate);
    try {
      // A use that passed the gate before it went up has queued its cold open already (gate check, lease and queueing
      // run in one tick); waiting for the queue puts its handle into `entries`, where the drain below sees it.
      await this.queue;
      const deadline = Date.now() + drainMs;
      for (;;) {
        const mine = [...this.entries].filter(([path]) => under(path));
        if (mine.every(([, entry]) => entry.users === 0)) {
          for (const [path, entry] of mine) {
            this.entries.delete(path);
            await entry.handle.close();
          }
          break;
        }
        // A stalled download holds its lease; the app's other calls wait behind the gate, so give up instead.
        if (Date.now() > deadline) throw new BackplaneError("BUSY", "The app's stores are still in use; try again later");
        await new Promise((done) => setTimeout(done, 10));
      }
      return await work();
    } finally {
      this.blocked.splice(this.blocked.indexOf(gate), 1);
      release();
    }
  }

  /** Open handles, and how many of them a running operation holds. */
  stats() {
    let busy = 0;
    for (const item of this.entries.values()) if (item.users) busy++;
    return { open: this.entries.size, busy };
  }

  /** The owner drains HTTP requests before closing the pool. */
  async close() {
    this.stopped = true;
    await this.queue;
    const entries = [...this.entries.values()];
    if (entries.some((item) => item.users))
      throw new Error("Store handles still in use");
    this.entries.clear();
    await Promise.all(entries.map((item) => item.handle.close()));
  }
}
