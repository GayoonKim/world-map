import { existsSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { constants } from "node:os";
import { basename, join } from "node:path";

const error = constants.errno[process.env.WORLDMAP_TEST_CLONE_ERROR];
if (error !== undefined) {
  // 파일 복사와 DB 처리에는 실제 구현을 사용하고 원시 복제 호출의 결과만 제어한다.
  const module = `export default { load: () => ({ func: () => () => -1, unload() {} }), errno: () => ${error} };`;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier !== "koffi" || !context.parentURL?.endsWith("/replica.js")) return nextResolve(specifier, context);
      return { url: "data:text/javascript," + encodeURIComponent(module), shortCircuit: true };
    },
  });
}

if (process.env.WORLDMAP_TEST_NO_COPY_SPACE) {
  const module = `export * from "node:fs/promises";
    export const statfs = async () => ({ bavail: 0n, bsize: 4096n });`;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier !== "node:fs/promises" || !context.parentURL?.endsWith("/replica.js")) {
        return nextResolve(specifier, context);
      }
      return { url: "data:text/javascript," + encodeURIComponent(module), shortCircuit: true };
    },
  });
}

if ((process.env.WORLDMAP_TEST_WATCH_GATE || process.env.WORLDMAP_TEST_WATCH_STALL || process.env.WORLDMAP_TEST_WATCH_PATHS ||
    process.env.WORLDMAP_TEST_RULE_BEFORE_WATCH) && process.argv[1]?.endsWith("/server.js")) {
  const url = new URL("./watch-controls.mjs", import.meta.url).href;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier !== "chokidar" || !context.parentURL?.endsWith("/server.js")) return nextResolve(specifier, context);
      return { url, shortCircuit: true };
    },
  });
}

const recoveryBarriers = process.env.WORLDMAP_TEST_RECOVERY_BARRIERS;
const updateBarriers = process.env.WORLDMAP_TEST_PUBLICATION_BARRIERS;
const initialBarriers = process.env.WORLDMAP_TEST_INITIAL_PUBLICATION_BARRIERS;
const flowBarriers = process.env.WORLDMAP_TEST_FLOW_BARRIERS;
if (flowBarriers && process.argv[1]?.endsWith("/analyze.js") && process.send) {
  let task;
  process.once("message", request => {
    if (request.mode === "implementation") task = basename(request.sourcePath);
  });
  const send = process.send.bind(process);
  process.send = (message, ...args) => {
    if (!task || !message.ok || !existsSync(join(flowBarriers, `hold-${task}`))) return send(message, ...args);
    const { analysisId } = message;
    const cancel = () => {
      writeFileSync(join(flowBarriers, `cancel-${analysisId}`), "");
      process.exit(0);
    };
    process.once("SIGTERM", cancel);
    writeFileSync(join(flowBarriers, `ready-${analysisId}`), task);
    const deadline = Date.now() + 8_000;
    const timer = setInterval(() => {
      if (existsSync(join(flowBarriers, `release-${analysisId}`)) || Date.now() >= deadline) {
        clearInterval(timer);
        process.removeListener("SIGTERM", cancel);
        send(message, ...args);
      }
    }, 10);
    return true;
  };
}
if ((recoveryBarriers || updateBarriers || initialBarriers) && process.argv[1]?.endsWith("/analyze.js") && process.send) {
  let mode;
  process.once("message", (request) => { mode = request.mode; });
  const send = process.send.bind(process);
  process.send = (message, ...args) => {
    const barriers = mode === "initial" ? initialBarriers :
      mode === "recover" ? recoveryBarriers : message.replication ? updateBarriers : undefined;
    if (!message.ok || !message.changed || !barriers) return send(message, ...args);
    writeFileSync(join(barriers, `ready-${message.analysisId}`), "");
    const deadline = Date.now() + 8_000;
    const timer = setInterval(() => {
      if (existsSync(join(barriers, `release-${message.analysisId}`))) {
        clearInterval(timer);
        send(message, ...args);
      } else if (existsSync(join(barriers, `fail-${message.analysisId}`))) {
        clearInterval(timer);
        send({ analysisId: message.analysisId, ok: false, error: "검증용 분석 오류" }, ...args);
      } else if (Date.now() >= deadline) {
        clearInterval(timer);
        send({ analysisId: message.analysisId, ok: false, error: "검증용 공개 대기 시간이 초과됐습니다." }, ...args);
      }
    }, 10);
    return true;
  };
}

const remoteTick = process.env.WORLDMAP_TEST_REMOTE_TICK;
const completionTick = process.env.WORLDMAP_TEST_COMPLETION_TICK;
if ((remoteTick || completionTick) && process.argv[1]?.endsWith("/server.js")) {
  const interval = globalThis.setInterval;
  globalThis.setInterval = (callback, delay, ...args) => {
    if (completionTick && delay === 10_000) return interval(callback, 650, ...args);
    if (!remoteTick || delay !== 10 * 60_000) return interval(callback, delay, ...args);
    return interval(() => {
      if (existsSync(remoteTick)) callback(...args);
    }, 250);
  };
}

const receiptGate = process.env.WORLDMAP_TEST_RECEIPT_GATE;
const pullDigestGate = process.env.WORLDMAP_TEST_PULL_DIGEST_GATE;
if ((receiptGate || pullDigestGate) && process.argv[1]?.endsWith("/server.js")) {
  const module = `export * from "node:fs/promises";
    import { access, readFile, rename as move, writeFile } from "node:fs/promises";
    import { setTimeout as wait } from "node:timers/promises";
    const fileIsParked = async path => (await readFile(path, "utf8").catch(() => undefined)) === "park-cleaning";
    export async function rename(from, to) {
      const record = JSON.parse(await readFile(from, "utf8"));
      const blockedState = ${JSON.stringify(receiptGate)}
        ? await readFile(${JSON.stringify(receiptGate)}, "utf8").catch(() => undefined) : undefined;
      if (blockedState === "park-cleaning" && record.state === "cleaning" && record.phaseId === undefined) {
        await move(from, to);
        const gate = ${JSON.stringify(receiptGate)};
        await writeFile(gate + ".entered", "");
        const deadline = Date.now() + 8_000;
        while (await fileIsParked(gate) && Date.now() < deadline) await wait(20);
        return;
      }
      if (blockedState && (record.state === blockedState ||
          blockedState === "parent-completed" && record.state === "completed" && record.phaseId === undefined)) {
        throw new Error("검증용 완료 기록 저장 실패");
      }
      if (record.state === "waiting" && record.pulls?.length === 2 && ${JSON.stringify(pullDigestGate)} &&
          await access(${JSON.stringify(pullDigestGate)}).then(() => true, () => false)) {
        throw new Error("검증용 PR 확인 해시 저장 실패");
      }
      return move(from, to);
    }`;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier !== "node:fs/promises" || !context.parentURL?.endsWith("/remote-completion.js")) {
        return nextResolve(specifier, context);
      }
      return { url: "data:text/javascript," + encodeURIComponent(module), shortCircuit: true };
    },
  });
}

const remoteClock = process.env.WORLDMAP_TEST_REMOTE_CLOCK;
if (remoteClock && process.argv[1]?.endsWith("/server.js")) {
  const now = Date.now;
  Date.now = () => now() + (existsSync(remoteClock) ? 31 * 60_000 : 0);
}
