/** VERIFIED: RPC and MCP reach one defuss-scheduler authority through these methods, which take the scope first like
 * the cache, db and vfs services. */
import type { Definition, Job, Patch, Queue, Schedule, Scheduler } from "defuss-scheduler";
import { callback, RPC_HANDLER } from "./callbacks.js";
import { checkedScope, type Scope } from "../core/scope.js";

/** Every queue method. The record type fails the build if defuss-scheduler adds or removes one. */
const methods: Record<keyof Queue, true> = {
  create: true,
  submit: true,
  getJob: true,
  get: true,
  list: true,
  update: true,
  pause: true,
  resume: true,
  remove: true,
  getRun: true,
  listRuns: true,
  scheduleHistory: true,
  runHistory: true,
  terminate: true,
  claim: true,
  renew: true,
  complete: true,
  fail: true,
};
export type ScopedQueue = {
  [K in keyof Queue]: (
    scope: Scope,
    ...args: Parameters<Queue[K]>
  ) => ReturnType<Queue[K]>;
};

/** The definition a schedule was created from, as `create` takes it: an app image and the tenant structure mirror
 * (structure/structure.ts) create schedules from it. */
export function definitionOf(schedule: Schedule): Definition {
  return {
    id: schedule.id,
    cron: schedule.cron,
    handler: schedule.handler,
    ...(schedule.ref !== undefined ? { ref: schedule.ref } : {}),
    ...(schedule.payload !== undefined ? { payload: schedule.payload } : {}),
    timezone: schedule.timezone,
    capabilities: schedule.capabilities,
    ...(schedule.concurrencyKey !== undefined ? { concurrencyKey: schedule.concurrencyKey } : {}),
    parallel: schedule.parallel,
    misfire: schedule.misfire,
    graceMs: schedule.graceMs,
    retry: schedule.retry,
  } as Definition;
}

/** A handler name starting with `_` is the daemon's: only `_rpc` exists, and no app worker may claim it. */
function handler(name: unknown) {
  if (typeof name === "string" && name.startsWith("_") && name !== RPC_HANDLER)
    throw new TypeError("Handler names starting with _ are reserved; use _rpc for an RPC callback");
}

/** Every queue method, with `_rpc` payloads checked when a schedule is created or changed and when a job is submitted,
 * its follow-ups included, so a callback the daemon would refuse fails at once instead of when it is due. `origins`
 * are the operator's callback origins. */
export function schedulerApi(owner: Scheduler, origins: ReadonlySet<string>) {
  const api = Object.fromEntries(
    Object.keys(methods).map((name) => [
      name,
      (scope: Scope, ...args: unknown[]) => {
        const queue = owner.scope(checkedScope(scope));
        const method = queue[name as keyof Queue] as (
          ...input: unknown[]
        ) => Promise<unknown>;
        return method(...args);
      },
    ]),
  ) as ScopedQueue;
  return {
    ...api,
    create(scope, definition: Definition, ...rest) {
      handler(definition?.handler);
      if (definition?.handler === RPC_HANDLER) callback(definition.payload, origins);
      return api.create(scope, definition, ...rest);
    },
    submit(scope, job: Job, ...rest) {
      handler(job?.handler);
      if (job?.handler === RPC_HANDLER) callback(job.payload, origins);
      for (const next of Object.values(job?.on ?? {})) {
        handler(next?.handler);
        if (next?.handler === RPC_HANDLER) callback(next.payload, origins);
      }
      return api.submit(scope, job, ...rest);
    },
    async update(scope, id, patch: Patch, change) {
      handler(patch?.handler);
      if (patch?.handler === RPC_HANDLER || patch?.payload !== undefined) {
        const current = await api.get(scope, id);
        if ((patch.handler ?? current?.handler) === RPC_HANDLER)
          callback(patch.payload !== undefined ? patch.payload : current?.payload, origins);
      }
      return api.update(scope, id, patch, change);
    },
    claim(scope, input) {
      if (input?.handlers?.some((name) => typeof name === "string" && name.startsWith("_")))
        throw new TypeError("The daemon runs handlers starting with _ itself");
      return api.claim(scope, input);
    },
  } satisfies ScopedQueue;
}
