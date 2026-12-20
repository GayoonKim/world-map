import { pullQueryBudget } from "./pull-query-budget.js";
import { PullQueryError, type MergedPull, type PullLookup, type PullReadControl } from "./remote-sync.js";

type PullResult = MergedPull | undefined;
type ReadBatch = (targets: readonly PullLookup[], control: PullReadControl) => Promise<readonly Promise<PullResult>[]>;
type RetryBatch = { size: number };
export type PullRetry = { failures: number; timeouts: number; batch?: RetryBatch };
export class PullRetryError extends Error {
  constructor(cause: PullQueryError, readonly retry: PullRetry) {
    super(cause.message, { cause });
  }
}
type Lookup = {
  target: PullLookup;
  retry?: PullRetry;
  resolve: (result: PullResult) => void;
  reject: (error: unknown) => void;
};

export function pullQueryQueue(limit: number, readBatch: ReadBatch, now = Date.now) {
  const budget = pullQueryBudget(now);
  const collecting = new Map<string, Lookup>();
  const ready = new Map<string, Lookup>();
  const pending = new Map<string, { lookup: Lookup; result: Promise<PullResult> }>();
  let running = 0;
  let closed = false;
  let pausedUntil = 0;
  let implicitPauses = 0;
  let pauseRevision = 0;

  const control: PullReadControl = {
    blocked: () => closed || now() < pausedUntil,
    pause(until) {
      pauseRevision++;
      if (until === undefined && !control.blocked()) implicitPauses = Math.min(implicitPauses + 1, 6);
      const fallback = now() + 60_000 * 2 ** Math.max(0, implicitPauses - 1);
      pausedUntil = Math.max(pausedUntil, until ?? fallback);
    },
  };

  function fail(lookup: Lookup, error: unknown, original: RetryBatch, smaller: RetryBatch) {
    if (!(error instanceof PullQueryError) || error.kind === "rate") {
      lookup.reject(error);
      return;
    }
    if (lookup.retry?.failures === 4) {
      lookup.reject(new PullRetryError(error, lookup.retry));
      return;
    }
    const failures = (lookup.retry?.failures ?? 0) + 1;
    const timeouts = error.kind === "timeout" ? (lookup.retry?.timeouts ?? 0) + 1 : 0;
    const batch = timeouts ? (timeouts === 2 ? smaller : original) : lookup.retry?.batch;
    lookup.reject(new PullRetryError(error, { failures, timeouts, batch }));
  }

  async function read(batch: [string, Lookup][], reservation: NonNullable<ReturnType<typeof budget.reserve>>) {
    const revision = pauseRevision;
    const original = { size: batch.length };
    const smaller = { size: Math.min(25, Math.ceil(batch.length / 2)) };
    try {
      let results: Awaited<ReturnType<ReadBatch>>;
      try {
        results = await readBatch(batch.map(([, lookup]) => lookup.target), {
          ...control,
          observeGraphqlQuota(quota) {
            reservation.observe(quota);
            queueMicrotask(drain);
          },
        });
      } finally {
        reservation.finish();
      }
      await Promise.all(batch.map(async ([key, lookup], index) => {
        try {
          const result = await results[index];
          pending.delete(key);
          lookup.resolve(result);
        } catch (error) {
          pending.delete(key);
          fail(lookup, error, original, smaller);
        }
      }));
      if (revision === pauseRevision && !control.blocked()) implicitPauses = 0;
    } catch (error) {
      for (const [key, lookup] of batch) {
        pending.delete(key);
        fail(lookup, error, original, smaller);
      }
    }
  }

  function drain() {
    while (!closed && !control.blocked() && running < limit && ready.size) {
      const reservation = budget.reserve();
      if (!reservation) return;
      const batch: [string, Lookup][] = [];
      const retryBatch = ready.values().next().value?.retry?.batch;
      const size = retryBatch?.size ?? 50;
      for (const entry of ready) {
        if (batch.length >= size) break;
        if (entry[1].retry?.batch !== retryBatch) break;
        batch.push(entry);
        ready.delete(entry[0]);
      }
      running++;
      void read(batch, reservation).finally(() => {
        running--;
        drain();
      });
    }
  }

  return {
    request(key: string, target: PullLookup, retry?: PullRetry, thisRound?: Promise<PullResult>) {
      if (closed) return Promise.resolve(undefined);
      const existing = pending.get(key);
      if (existing && (!thisRound || existing.result === thisRound)) {
        if (target.verifyTarget) existing.lookup.target.verifyTarget = true;
        if (retry && retry.failures > (existing.lookup.retry?.failures ?? 0)) existing.lookup.retry = retry;
        return existing.result;
      }
      if (thisRound) return thisRound;
      let lookup!: Lookup;
      const result = new Promise<PullResult>((resolve, reject) => { lookup = { target, retry, resolve, reject }; });
      collecting.set(key, lookup);
      pending.set(key, { lookup, result });
      return result;
    },
    poll() {
      budget.poll();
      for (const [key, lookup] of collecting) ready.set(key, lookup);
      collecting.clear();
      drain();
    },
    close() {
      closed = true;
      for (const waiting of [collecting, ready]) {
        for (const [key, lookup] of waiting) {
          pending.delete(key);
          lookup.resolve(undefined);
        }
        waiting.clear();
      }
    },
  };
}
