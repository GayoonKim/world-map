import assert from "node:assert/strict";
import { setImmediate as turn } from "node:timers/promises";
import { test } from "node:test";
import { pullQueryQueue, PullRetryError } from "../dist/pull-query-queue.js";
import { PullQueryError } from "../dist/remote-sync.js";

const target = number => ({ ref: { repository: "worldmap/photos", number }, branch: "main" });
const indexes = (start, count) => Array.from({ length: count }, (_, i) => start + i);
const register = (queue, number, retry) => queue.request(String(number), target(number), retry);
const verified = { ...target(1).ref, base: "main", head: "a".repeat(40), merge: "b".repeat(40) };

test("한 주기에 최대 50건씩 모으고 아직 차례가 오지 않은 PR부터 조회한다", async () => {
  const started = [];
  const gates = [];
  const queue = pullQueryQueue(4, async targets => {
    started.push(targets.map(({ ref }) => ref.number));
    const gate = Promise.withResolvers();
    gates.push(gate);
    await gate.promise;
    return targets.map(() => Promise.resolve(undefined));
  });
  const initial = indexes(1, 210).map(number => register(queue, number));
  assert.equal(register(queue, 1), initial[0]);
  await turn();
  assert.equal(started.length, 0);
  queue.poll();
  assert.deepEqual(started.map(batch => batch.length), [50, 50, 50, 50]);
  assert.equal(register(queue, 1), initial[0]);

  gates[0].resolve();
  await initial[0];
  const next = register(queue, 1);
  queue.poll();
  await turn();
  assert.deepEqual(started[4], [...indexes(201, 10), 1]);

  for (const gate of gates) gate.resolve();
  await Promise.all([...initial, next]);
  queue.close();
});

test("타임아웃이 반복되면 작게 나누고 최초 요청 뒤 세 번까지 재시도한다", async () => {
  let call = 0;
  const sizes = [];
  const queue = pullQueryQueue(4, async targets => {
    sizes.push(targets.length);
    call++;
    if (call < 3) throw new PullQueryError("timeout");
    return targets.map(({ ref }) => ref.number <= 25 && call === 3
      ? Promise.resolve(ref.number === 1 ? verified : undefined)
      : Promise.reject(new PullQueryError("timeout")));
  });
  let retries = new Map(indexes(1, 50).map(number => [number, undefined]));
  const round = async () => {
    const members = [...retries];
    const completed = Promise.allSettled(members.map(([number, retry]) => register(queue, number, retry)));
    queue.poll();
    const results = await completed;
    retries = new Map(results.flatMap((result, i) => {
      if (result.status === "fulfilled") return [];
      assert(result.reason instanceof PullRetryError);
      return result.reason.retry ? [[members[i][0], result.reason.retry]] : [];
    }));
    return results;
  };
  await round();
  assert.deepEqual(sizes, [50]);
  await round();
  assert.deepEqual(sizes, [50, 50]);
  const split = await round();
  assert.equal(split[0].value, verified);
  assert.deepEqual(sizes, [50, 50, 25, 25]);
  assert.equal(retries.size, 25);
  await round();
  assert.deepEqual(sizes, [50, 50, 25, 25, 25]);
  assert.equal(retries.size, 25);
  assert.ok([...retries.values()].every(retry => retry.failures === 4));
  await round();
  assert.deepEqual(sizes, [50, 50, 25, 25, 25, 25]);
  assert.ok([...retries.values()].every(retry => retry.failures === 4));
  queue.close();
});

test("호출 한도까지 새 묶음을 보류하고 먼저 확인된 PR을 개별 전달한다", async () => {
  let now = 0;
  let calls = 0;
  const slow = Promise.withResolvers();
  const queue = pullQueryQueue(1, async (targets, control) => {
    if (++calls === 1) {
      control.pause(30_000);
      return targets.map(({ ref }) => ref.number === 1 ? Promise.resolve(verified) :
        ref.number === 2 ? slow.promise : Promise.resolve(undefined));
    }
    return targets.map(() => Promise.resolve(undefined));
  }, () => now);
  const pending = indexes(1, 51).map(number => register(queue, number));
  const failed = assert.rejects(pending[1], error => error.retry.failures === 1);
  queue.poll();
  assert.deepEqual(await pending[0], verified);
  slow.reject(new PullQueryError("unavailable"));
  await failed;
  now = 29_999;
  queue.poll();
  await turn();
  assert.equal(calls, 1);
  now = 30_000;
  queue.poll();
  await Promise.all(pending.slice(2));
  assert.equal(calls, 2);
  queue.close();
});

test("시간 초과 후 첫 재시도는 이전 묶음 크기를 유지한다", async () => {
  const sizes = [];
  const queue = pullQueryQueue(1, async targets => {
    sizes.push(targets.length);
    if (sizes.length === 1) throw new PullQueryError("timeout");
    return targets.map(() => Promise.resolve(undefined));
  });
  const original = indexes(1, 10);
  const failed = Promise.allSettled(original.map(number => register(queue, number)));
  queue.poll();
  const retry = (await failed).map((result, index) => register(queue, original[index], result.reason.retry));
  const newPulls = indexes(11, 40).map(number => register(queue, number));
  queue.poll();
  await Promise.all([...retry, ...newPulls]);
  assert.deepEqual(sizes, [10, 10, 40]);
  queue.close();
});

test("종료할 때 조회하지 않은 PR을 해제하고 실행 중 조회는 끝까지 받는다", async () => {
  const gate = Promise.withResolvers();
  let blocked;
  const queue = pullQueryQueue(1, async (targets, control) => {
    await gate.promise;
    blocked = control.blocked();
    return targets.map(() => Promise.resolve(verified));
  });
  const running = indexes(1, 50).map(number => register(queue, number));
  const ready = register(queue, 51);
  queue.poll();
  const waiting = register(queue, 52);
  queue.close();
  assert.equal(await ready, undefined);
  assert.equal(await waiting, undefined);
  gate.resolve();
  assert.deepEqual(await running[0], verified);
  assert.equal(blocked, true);
  await Promise.all(running);
});

test("25건보다 작은 묶음도 시간 초과가 반복되면 나눈다", async () => {
  const sizes = [];
  const queue = pullQueryQueue(1, async targets => {
    sizes.push(targets.length);
    if (sizes.length <= 2) throw new PullQueryError("timeout");
    return targets.map(() => Promise.resolve(undefined));
  });
  let retry = [];
  let promises;
  for (let round = 0; round < 3; round++) {
    promises = Promise.allSettled(indexes(1, 10).map((number, i) => register(queue, number, retry[i])));
    queue.poll();
    retry = (await promises).map(result => result.reason?.retry);
  }
  assert.deepEqual(sizes, [10, 10, 5, 5]);
  queue.close();
});

test("같은 PR의 조회를 먼저 등록한 새 작업이 재시도 횟수를 초기화하지 않는다", async () => {
  const batches = [];
  const queue = pullQueryQueue(1, async targets => {
    batches.push(targets.map(({ ref }) => ref.number));
    if (targets[0].ref.number === 1) throw new PullQueryError("timeout");
    return targets.map(() => Promise.resolve(undefined));
  });
  const request = register(queue, 1);
  const retry = { failures: 4, timeouts: 4, batch: { size: 1 } };
  assert.equal(queue.request("1", target(1), retry, request), request);
  const failed = assert.rejects(request, error => error.retry.failures === 4);
  const other = register(queue, 2);
  queue.poll();
  await Promise.all([failed, other]);
  assert.deepEqual(batches, [[1], [2]]);
  queue.close();
});
