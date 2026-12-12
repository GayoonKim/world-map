import type { MergedPull } from "./remote-sync.js";

type PullResult = MergedPull | undefined;
type Lookup = {
  query: () => Promise<PullResult>;
  resolve: (result: PullResult) => void;
  reject: (error: unknown) => void;
};

export function pullQueryQueue(limit: number) {
  const collecting = new Map<string, Lookup>();
  const ready = new Map<string, Lookup>();
  const pending = new Map<string, Promise<PullResult>>();
  let running = 0;
  let closed = false;

  function drain() {
    while (!closed && running < limit) {
      const next = ready.entries().next();
      if (next.done) return;
      const [key, lookup] = next.value;
      ready.delete(key);
      running++;
      void Promise.resolve().then(lookup.query).then(lookup.resolve, lookup.reject).finally(() => {
        pending.delete(key);
        running--;
        drain();
      });
    }
  }

  function promote(key: string, lookup: Lookup) {
    collecting.delete(key);
    ready.set(key, lookup);
  }

  return {
    request(key: string, query: Lookup["query"], due: boolean) {
      if (closed) return Promise.resolve(undefined);
      let result = pending.get(key);
      if (!result) {
        result = new Promise<PullResult>((resolve, reject) => {
          collecting.set(key, { query, resolve, reject });
        });
        pending.set(key, result);
      }
      if (due) {
        const lookup = collecting.get(key);
        if (lookup) promote(key, lookup);
        drain();
      }
      return result;
    },
    poll() {
      for (const [key, lookup] of collecting) promote(key, lookup);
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
