import type { GraphqlQuota } from "./remote-sync.js";

export const pullPollingMilliseconds = 10_000;

const maxBatchesPerPoll = 12;
const hour = 60 * 60_000;
const roundingTolerance = 1e-9;

export function pullQueryBudget(now: () => number) {
  const windows = new Map<number, number>();
  const inFlight = new Set<symbol>();
  let unknownProbes: number[] = [];
  let tickAt = now();
  let sent = 0;
  let carry = 0;
  let probing = true;

  function allowance() {
    if (!windows.size) return 0;
    let share = Infinity;
    for (const [resetAt, remaining] of windows) {
      const ticks = Math.max(1, Math.ceil((resetAt - tickAt) / pullPollingMilliseconds));
      share = Math.min(share, Math.max(0, remaining + sent - carry) / ticks);
    }
    return Math.min(maxBatchesPerPoll, share + carry);
  }

  return {
    poll() {
      const unused = Math.max(0, allowance() - sent);
      const whole = Math.floor(unused + roundingTolerance);
      carry = Math.max(0, unused - whole);
      tickAt = now();
      sent = 0;
      for (const resetAt of windows.keys()) {
        if (resetAt > tickAt) continue;
        windows.delete(resetAt);
        probing = true;
        carry = 0;
      }
      unknownProbes = unknownProbes.filter(startedAt => startedAt + hour > tickAt);
    },
    reserve() {
      const startedAt = now();
      // 응답 처리가 주기 중간에 끝나면 다음 주기에서 새 한도를 확인한다.
      for (const [resetAt, remaining] of windows) {
        if (resetAt <= startedAt || remaining === 0) return;
      }
      if (probing) {
        if (sent || inFlight.size) return;
      } else if (sent >= Math.floor(allowance() + roundingTolerance)) {
        return;
      }

      sent++;
      for (const [resetAt, remaining] of windows) windows.set(resetAt, remaining - 1);
      const token = Symbol();
      const unknown = !windows.size;
      inFlight.add(token);
      return {
        observe({ remaining, resetAt }: GraphqlQuota) {
          if (resetAt <= now() || !inFlight.delete(token)) return;
          // 동시에 보낸 요청은 이 응답에 아직 차감되지 않았을 수 있다.
          const held = inFlight.size + unknownProbes.length;
          const available = Math.max(0, remaining - held);
          windows.set(resetAt, Math.min(windows.get(resetAt) ?? available, available));
          unknownProbes = [];
          probing = false;
        },
        finish() {
          if (inFlight.delete(token) && unknown && !windows.size) unknownProbes.push(startedAt);
        },
      };
    },
  };
}
