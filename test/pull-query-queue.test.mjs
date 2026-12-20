import { pullQueryBudget } from "../dist/pull-query-budget.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as wait } from "node:timers/promises";
import { remoteCompletion } from "../dist/remote-completion.js";
import { setImmediate as turn } from "node:timers/promises";
import { test } from "node:test";
import { pullQueryQueue as scheduledQueue, PullRetryError } from "../dist/pull-query-queue.js";
import { PullQueryError } from "../dist/remote-sync.js";

function pullQueryQueue(limit, readBatch, now = Date.now) {
  return scheduledQueue(limit, (targets, control) => {
    control.observeGraphqlQuota({ remaining: 4999, resetAt: (Math.floor(now() / 3_600_000) + 1) * 3_600_000 });
    return readBatch(targets, control);
  }, now);
}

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

test("첫 실제 묶음의 응답을 기다렸다가 같은 주기에 최대 12묶음을 보낸다", async () => {
  let now = 0;
  const starts = [];
  const queue = scheduledQueue(8, async (targets, control) => {
    const gate = Promise.withResolvers();
    const batch = { first: targets[0].ref.number, gate, control };
    starts.push(batch);
    await gate.promise;
    return targets.map(() => Promise.resolve(undefined));
  }, () => now);
  const requests = indexes(1, 1000).map(number => register(queue, number));
  queue.poll();
  assert.deepEqual(starts.map(batch => batch.first), [1]);
  starts[0].control.observeGraphqlQuota({ remaining: 4999, resetAt: 3_600_000 });
  await turn();
  assert.equal(starts.length, 8);
  for (const batch of starts.slice()) batch.gate.resolve();
  await turn();
  assert.deepEqual(starts.map(batch => batch.first), indexes(0, 12).map(i => 1 + i * 50));
  for (const batch of starts) batch.gate.resolve();
  await turn();
  assert.equal(starts.length, 12);
  const next = indexes(1, 50).map(number => register(queue, number));
  now += 10_000;
  queue.poll();
  assert.deepEqual(starts.slice(12).map(batch => batch.first), indexes(12, 8).map(i => 1 + i * 50));
  for (const batch of starts) batch.gate.resolve();
  await turn();
  assert.equal(starts.at(-1).first, 1);
  starts.at(-1).gate.resolve();
  await Promise.all([...requests, ...next]);
  await queue.close();
});

test("한 주기에 1점 미만이면 다음 주기로 이월해 가장 오래 기다린 PR을 먼저 확인한다", async () => {
  let now = 0;
  const starts = [];
  const queue = scheduledQueue(8, async (targets, control) => {
    starts.push([now, targets[0].ref.number]);
    control.observeGraphqlQuota({ remaining: 16 - starts.length, resetAt: 310_000 });
    return targets.map(() => Promise.resolve(undefined));
  }, () => now);
  const requests = indexes(1, 150).map(number => register(queue, number));
  queue.poll();
  await turn();
  now = 10_000;
  queue.poll();
  await turn();
  assert.deepEqual(starts, [[0, 1]]);
  now = 20_000;
  queue.poll();
  await turn();
  assert.deepEqual(starts, [[0, 1], [20_000, 51]]);
  await queue.close();
  await Promise.all(requests);
});

test("동시 요청을 예약하고 늦게 온 큰 잔액으로 대기열을 다시 열지 않는다", async () => {
  let now = 0;
  const batches = [];
  const queue = scheduledQueue(8, async (targets, control) => {
    const gate = Promise.withResolvers();
    batches.push({ first: targets[0].ref.number, gate, control });
    await gate.promise;
    return targets.map(() => Promise.resolve(undefined));
  }, () => now);
  const requests = indexes(1, 300).map(number => register(queue, number));
  queue.poll();
  batches[0].control.observeGraphqlQuota({ remaining: 2, resetAt: 10_000 });
  batches[0].gate.resolve();
  await turn();
  assert.deepEqual(batches.map(batch => batch.first), [1, 51, 101]);
  batches[2].control.observeGraphqlQuota({ remaining: 0, resetAt: 10_000 });
  batches[1].control.observeGraphqlQuota({ remaining: 1, resetAt: 10_000 });
  for (const batch of batches) batch.gate.resolve();
  await turn();
  now = 9_999;
  queue.poll();
  assert.equal(batches.length, 3);
  now = 10_000;
  queue.poll();
  assert.deepEqual(batches.map(batch => batch.first), [1, 51, 101, 151]);
  for (const batch of batches) batch.gate.resolve();
  await queue.close();
  await Promise.all(requests);
});

test("시간 초과로 한도를 모르면 같은 주기의 추가 요청을 보류하고 다음 주기에 가장 오래된 PR부터 보낸다", async () => {
  let now = 0;
  const starts = [];
  const queue = scheduledQueue(8, async (targets, control) => {
    starts.push([now, targets[0].ref.number]);
    if (starts.length === 1) throw new PullQueryError("timeout");
    control.observeGraphqlQuota({ remaining: 2, resetAt: 20_000 });
    return targets.map(() => Promise.resolve(undefined));
  }, () => now);
  const requests = indexes(1, 150).map(number => register(queue, number));
  const results = Promise.allSettled(requests);
  queue.poll();
  await turn();
  assert.deepEqual(starts, [[0, 1]]);
  now = 10_000;
  queue.poll();
  await turn();
  assert.deepEqual(starts, [[0, 1], [10_000, 51], [10_000, 101]]);
  assert.equal((await results).filter(result => result.status === "rejected").length, 50);
  await queue.close();
});

test("다른 초기화 시각의 응답도 각 구간이 유효한 동안 작은 잔액을 적용한다", async () => {
  let now = 0;
  const batches = [];
  const queue = scheduledQueue(8, async (targets, control) => {
    const gate = Promise.withResolvers();
    batches.push({ first: targets[0].ref.number, gate, control });
    await gate.promise;
    return targets.map(() => Promise.resolve(undefined));
  }, () => now);
  const requests = indexes(1, 300).map(number => register(queue, number));
  queue.poll();
  batches[0].control.observeGraphqlQuota({ remaining: 5, resetAt: 20_000 });
  batches[0].gate.resolve();
  await turn();
  assert.deepEqual(batches.map(batch => batch.first), [1, 51, 101]);
  batches[2].control.observeGraphqlQuota({ remaining: 9, resetAt: 30_000 });
  batches[1].control.observeGraphqlQuota({ remaining: 0, resetAt: 20_000 });
  for (const batch of batches) batch.gate.resolve();
  await turn();
  now = 10_000;
  queue.poll();
  assert.equal(batches.length, 3);
  now = 20_000;
  queue.poll();
  assert.equal(batches.at(-1).first, 151);
  for (const batch of batches) batch.gate.resolve();
  await queue.close();
  await Promise.all(requests);
});

test("15점을 30주기에 배분하면 이월을 포함해 정확히 두 주기마다 보낸다", () => {
  let now = -10_000;
  const resetAt = 300_000;
  const budget = pullQueryBudget(() => now);
  let remaining = 15;
  budget.poll();
  budget.reserve().observe({ remaining, resetAt });
  const starts = [];
  for (let tick = 0; tick < 30; tick++) {
    now = tick * 10_000;
    budget.poll();
    const reservation = budget.reserve();
    if (reservation) {
      starts.push(tick + 1);
      reservation.observe({ remaining: --remaining, resetAt });
    }
    assert.equal(budget.reserve(), undefined);
  }
  assert.deepEqual(starts, indexes(1, 15).map(tick => tick * 2));
  assert.equal(remaining, 0);
});

test("한 단계의 나머지 PR을 기다리면서도 먼저 응답한 미병합 PR은 다음 주기에 등록한다",
  { timeout: 20_000 }, async t => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "worldmap-budget-job-")));
    const log = join(root, "pull-reads.jsonl");
    const oldPath = process.env.PATH;
    const oldFixtureRoot = process.env.WORLDMAP_PULL_FIXTURE_ROOT;
    const [config, tasks, bin] = ["config", "tasks", "bin"].map(name => join(root, name));
    const folder = join(tasks, "photos");
    await Promise.all([mkdir(config), mkdir(folder, { recursive: true }), mkdir(bin)]);
    t.after(async () => {
      process.env.PATH = oldPath;
      if (oldFixtureRoot === undefined) delete process.env.WORLDMAP_PULL_FIXTURE_ROOT;
      else process.env.WORLDMAP_PULL_FIXTURE_ROOT = oldFixtureRoot;
      await rm(root, { recursive: true, force: true });
    });
    const cli = fileURLToPath(new URL("./support/remote-pull-cli.mjs", import.meta.url));
    const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
    await writeFile(join(bin, "gh"), "#!/bin/sh\nexec " + [process.execPath, cli, "number"].map(quote).join(" ") + ' "$@"\n', { mode: 0o700 });
    process.env.PATH = bin + ":" + oldPath;
    process.env.WORLDMAP_PULL_FIXTURE_ROOT = root;
    const entries = Object.fromEntries(indexes(1, 620).map(number => [number, { number, state: "OPEN",
      baseRefName: "main", url: "https://github.com/worldmap/photos/pull/" + number }]));
    await writeFile(join(root, "pulls.json"), JSON.stringify(entries));
    const version = "a".repeat(64);
    const plan = { key: "photos", id: "photos", folder, title: "사진 검증", phases: [],
      planVersion: version, completionVersion: version, relinkVersion: version, summary: { changes: [], locations: [] },
      targets: [{ id: "photos", repositoryId: "photos", path: "photos" }],
      references: indexes(1, 620).map(number => target(number).ref) };
    const catalog = { root: tasks, list: () => ({ tasks: [plan] }), taskContext: () => plan, completion: async () => plan };
    let tick;
    const setInterval = globalThis.setInterval;
    globalThis.setInterval = callback => {
      tick = callback;
      return { unref() {} };
    };
    let completion;
    const registered = Promise.withResolvers();
    try {
      completion = remoteCompletion(config, () => catalog, {
        busy: async () => { registered.resolve(); return false; }, remote: () => ({ repository: "worldmap/photos", branch: "main" }), changed: () => {},
        sync: async () => assert.fail("아직 병합된 PR이 없습니다."),
        current: async () => false, cleanup: async () => [], remove: async () => assert.fail("작업을 유지해야 합니다."),
      });
    } finally {
      globalThis.setInterval = setInterval;
    }
    try {
      const request = randomUUID();
      completion.prepare(plan.key, plan.id, request);
      completion.start(plan.key, plan.id, request);
      await completion.arm(plan.key, plan.id, request, true);
      await registered.promise;
      await turn();
      const batches = async atLeast => {
        const until = Date.now() + 7500;
        while (Date.now() < until) {
          const lines = await readFile(log, "utf8").catch(error => {
            if (error.code === "ENOENT") return "";
            throw error;
          });
          const found = lines.trim().split("\n").filter(Boolean).map(JSON.parse);
          if (found.length >= atLeast) return found;
          await wait(20);
        }
        const calls = await readFile(log, "utf8").catch(() => "");
        assert.fail("예상한 조회 건수에 도달하지 못했습니다. " + calls.trim().split("\n").filter(Boolean).length +
          " " + JSON.stringify(await completion.view(plan.key, plan.id, request)));
      };
      tick();
      assert.equal((await batches(600)).length, 600);
      await wait(80);
      tick();
      const secondTick = (await batches(1200)).slice(600);
      assert.ok(secondTick.includes(1), "첫 묶음의 미병합 PR을 다음 주기에 다시 조회합니다.");
      assert.ok(secondTick.includes(620), "첫 주기에 차례가 오지 않은 PR을 확인합니다.");
    } finally {
      await completion.close();
    }
  });
