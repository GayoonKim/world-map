import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, realpath, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

const grammarName = "tree-sitter-swift-0.7.1.wasm";
const release = "https://github.com/alex-pinkus/tree-sitter-swift/releases/download/0.7.1/tree-sitter-swift.wasm";
const digest = "e179468b0f3c30c29d8dd8e57c5a79e67812623046cc18fa593f8563795c0b77";
const grammarSize = 3_316_692;

function verified(bytes: Uint8Array): boolean {
  return createHash("sha256").update(bytes).digest("hex") === digest;
}

export async function swiftGrammar(): Promise<Uint8Array> {
  const directory = join(await realpath(process.cwd()), ".worldmap");
  const destination = join(directory, grammarName);
  const canCache = await mkdir(directory, { recursive: true, mode: 0o700 })
    .then(() => realpath(directory)).then((path) => path === directory).catch(() => false);
  if (canCache) {
    const file = await open(destination, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
      .catch(() => undefined);
    if (file) {
      try {
        const info = await file.stat().catch(() => undefined);
        if (info?.isFile() && info.size === grammarSize) {
          const cached = await file.readFile().catch(() => undefined);
          if (cached && verified(cached)) return cached;
        }
      } finally {
        await file.close();
      }
    }
  }

  const response = await fetch(release, { signal: AbortSignal.timeout(45_000) }).catch(() => {
    throw new Error("Swift 대체 문법을 받지 못했습니다. 네트워크 연결을 확인한 뒤 다시 시도하세요.");
  });
  if (!response.ok) throw new Error(`Swift 대체 문법을 받지 못했습니다 (HTTP ${response.status}). 다시 시도하세요.`);
  const grammar = new Uint8Array(await response.arrayBuffer());
  if (!verified(grammar)) throw new Error("Swift 대체 문법의 체크섬이 일치하지 않습니다.");
  if (canCache) {
    const temporary = `${destination}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, grammar, { flag: "wx", mode: 0o600 });
      await rename(temporary, destination);
    } catch {
      // 문법은 메모리에 있으므로 사본을 저장할 수 없어도 이번 분석은 이어간다.
    } finally {
      await rm(temporary, { force: true }).catch(() => undefined);
    }
  }
  return grammar;
}
