import assert from "node:assert/strict";
import { setImmediate as turn } from "node:timers/promises";
import { test } from "node:test";
import { pullQueryQueue } from "../dist/pull-query-queue.js";

test("새 PR은 다음 조회 주기에 시작하고 같은 PR의 대기와 실행을 공유한다", async () => {
  const queue = pullQueryQueue(2);
  let calls = 0;
  const response = Promise.withResolvers();
  const query = () => { calls++; return response.promise; };

  queue.poll();
  const request = queue.request("photos/42", query, false);
  assert.equal(queue.request("photos/42", query, false), request);
  await turn();
  assert.equal(calls, 0);

  queue.poll();
  await turn();
  assert.equal(calls, 1);
  assert.equal(queue.request("photos/42", query, true), request);
  queue.poll();
  response.resolve(undefined);
  await request;
  await turn();
  assert.equal(calls, 1);

  await queue.request("photos/42", query, true);
  assert.equal(calls, 2);
  queue.close();
});

test("여러 조회 주기가 겹쳐도 동시 실행 상한과 대기 순서를 지킨다", async () => {
  const queue = pullQueryQueue(2);
  const calls = [];
  const gates = new Map(["app", "api", "desktop", "search"].map(key => [key, Promise.withResolvers()]));
  const register = (key, due = false) => queue.request(key, () => {
    calls.push(key);
    return gates.get(key).promise;
  }, due);
  const app = register("app");
  const api = register("api");
  const desktop = register("desktop");
  queue.poll();
  await turn();
  assert.deepEqual(calls, ["app", "api"]);

  const search = register("search", true);
  assert.equal(register("desktop", true), desktop);
  queue.poll();
  await turn();
  assert.deepEqual(calls, ["app", "api"]);

  gates.get("api").resolve(undefined);
  await api;
  await turn();
  assert.deepEqual(calls, ["app", "api", "desktop"]);

  gates.get("desktop").resolve(undefined);
  await desktop;
  await turn();
  assert.deepEqual(calls, ["app", "api", "desktop", "search"]);
  gates.get("app").resolve(undefined);
  gates.get("search").resolve(undefined);
  await Promise.all([app, search]);
  queue.close();
});

test("조회 실패 후에도 다른 PR을 처리하고 종료하면 대기 중인 조회는 시작하지 않는다", async () => {
  const queue = pullQueryQueue(1);
  const gate = Promise.withResolvers();
  const unexpected = async () => assert.fail("종료 후 대기 중인 PR을 조회했습니다.");
  const failed = queue.request("app", async () => { throw Error("조회 실패"); }, true);
  const other = queue.request("api", () => gate.promise, true);
  await assert.rejects(failed, /조회 실패/);
  await turn();
  gate.resolve(undefined);
  await other;
  await turn();

  const started = Promise.withResolvers();
  const response = Promise.withResolvers();
  const retry = queue.request("app", () => { started.resolve(); return response.promise; }, true);
  await started.promise;
  const ready = queue.request("desktop", unexpected, true);
  const waiting = queue.request("search", unexpected, false);
  queue.close();
  response.resolve({ repository: "worldmap/app", number: 42, base: "main", head: "head", merge: "merge" });
  assert.equal(await ready, undefined);
  assert.equal(await waiting, undefined);
  assert.equal(await queue.request("new", unexpected, true), undefined);
  assert.equal((await retry).number, 42);
});
