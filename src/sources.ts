import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync, type Stats } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import createIgnore, { type Ignore } from "ignore";
import type { AnalysisRuleInput } from "./graph.js";

const defaultRules = createIgnore({ ignorecase: false }).add([
  "build/", "dist/", "target/", ".build/", "DerivedData/",
  "tests/", "test/", "Tests/", "UITests/", "examples/", "Examples/", "Samples/",
]);
const protectedDirectory = /^(?:\.git|\.worldmap|\.aws|\.ssh|\.gnupg|\.config|\.codex|\.agents|\.kube|node_modules|Pods|Carthage)$/i;
const protectedFile = /^(?:\.env(?:$|\.)|\.npmrc$|\.netrc$|\.git-credentials$|id_(?:rsa|ecdsa|ed25519|dsa)(?:$|\.)|(?:.*[._-])?(?:credentials?|secrets?|private[._-]?keys?|api[._-]?keys?)(?:$|[._-])|.*\.(?:key|pem|p12|pfx|jks|mobileprovision)$)/i;

export function isProtected(root: string, path: string): boolean {
  const parts = relative(root, path).split(sep);
  return parts.some((part) => protectedDirectory.test(part) || protectedFile.test(part));
}

const readFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

function isRegularInput(root: string, filename: string, canonical: string, opened: Stats, current: Stats): boolean {
  return canonical === filename && !isProtected(root, canonical) && opened.isFile() &&
    opened.dev === current.dev && opened.ino === current.ino;
}

async function readRegularFile(root: string, path: string, maximumBytes?: number): Promise<string> {
  const file = await open(path, readFlags);
  try {
    const canonical = await realpath(path);
    const opened = await file.stat();
    const current = await lstat(path);
    if (!isRegularInput(root, path, canonical, opened, current)) {
      throw new Error("분석 입력의 실제 경로와 파일을 다시 확인해 주세요.");
    }
    if (maximumBytes === undefined) return await file.readFile({ encoding: "utf8" });
    const bounded = Buffer.alloc(maximumBytes + 1);
    let size = 0;
    while (size < bounded.length) {
      const { bytesRead } = await file.read(bounded, size, bounded.length - size, size);
      if (!bytesRead) break;
      size += bytesRead;
    }
    if (size > maximumBytes || bounded.subarray(0, size).includes(0)) throw new Error("텍스트 미리보기 범위를 초과했습니다.");
    return new TextDecoder("utf-8", { fatal: true }).decode(bounded.subarray(0, size));
  } finally {
    await file.close();
  }
}

const ruleDigest = (text: string): string => createHash("sha256").update(text).digest("hex");

async function rulesAt(
  root: string, filename: string, rulesInUse: Set<string>, inputs?: AnalysisRuleInput[],
): Promise<Ignore> {
  const path = relative(root, filename).split(sep).join("/");
  try {
    await lstat(filename);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      if (rulesInUse.has(path)) throw new Error(`기존 제외 규칙 ${path}을 찾을 수 없습니다. 파일을 복원해 주세요.`);
      inputs?.push({ path, digest: null });
      return createIgnore({ ignorecase: false });
    }
    throw error;
  }
  try {
    const text = await readRegularFile(root, filename);
    const rules = createIgnore({ ignorecase: false }).add(text);
    inputs?.push({ path, digest: ruleDigest(text) });
    rulesInUse.add(path);
    return rules;
  } catch {
    throw new Error(`제외 규칙을 읽을 수 없습니다. ${relative(root, filename)}의 경로와 권한을 확인해 주세요.`);
  }
}

export async function verifyAnalysisRules(root: string, inputs: AnalysisRuleInput[]): Promise<boolean> {
  for (const { path, digest } of inputs) {
    try {
      if (ruleDigest(await readRegularFile(root, join(root, path))) !== digest) return false;
    } catch (error) {
      if (digest !== null || (error as NodeJS.ErrnoException).code !== "ENOENT") return false;
    }
  }
  return true;
}

interface RuleLayer {
  base: string;
  rules: Ignore;
}

function isExcluded(path: string, directory: boolean, layers: RuleLayer[]): boolean {
  let excluded = false;
  for (const { base, rules } of layers) {
    const scoped = relative(base, path);
    if (!scoped || scoped === ".." || scoped.startsWith(".." + sep) || isAbsolute(scoped)) continue;
    const match = rules.test(scoped.split(sep).join("/") + (directory ? "/" : ""));
    if (match.ignored) excluded = true;
    if (match.unignored) excluded = false;
  }
  return excluded;
}

export function isSourceRule(path: string): boolean {
  return basename(path) === ".gitignore" || path === ".worldmapignore";
}

// Chokidar는 경로를 열기 전에 동기 함수에서 감시 제외 여부를 확인한다.
function readWatchRuleText(root: string, filename: string): string | null | undefined {
  try {
    const file = openSync(filename, readFlags);
    try {
      if (isRegularInput(root, filename, realpathSync(filename), fstatSync(file), lstatSync(filename))) {
        return readFileSync(file, "utf8");
      }
    } finally {
      closeSync(file);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
  }
  // 읽을 수 없는 규칙은 분석 단계에서 오류로 보고하고 해당 범위의 감시는 제외한다.
  return undefined;
}

export function sourceWatchScope(root: string) {
  const folders = new Map<string, RuleLayer[] | undefined>();
  const ruleInputs = new Map<string, string | null | undefined>();
  const world = readRules(join(root, ".worldmapignore"));
  const overrides = world ? [{ base: root, rules: world }] : [];

  function readRules(filename: string): Ignore | undefined {
    const text = readWatchRuleText(root, filename);
    ruleInputs.set(filename, text);
    return text === undefined ? undefined : createIgnore({ ignorecase: false }).add(text ?? "");
  }

  function rulesFor(folder: string): RuleLayer[] | undefined {
    if (folders.has(folder)) return folders.get(folder);
    const parent = folder === root ? [{ base: root, rules: defaultRules }] : rulesFor(dirname(folder));
    const local = world && parent && !isExcluded(folder, true, [...parent, ...overrides])
      ? readRules(join(folder, ".gitignore"))
      : undefined;
    const layers = parent && local ? [...parent, { base: folder, rules: local }] : undefined;
    folders.set(folder, layers);
    return layers;
  }

  return {
    includesFile(path: string): boolean {
      const name = relative(root, path);
      if (!name || isAbsolute(name) || name === ".." || name.startsWith(".." + sep) || isProtected(root, path)) return false;
      const layers = rulesFor(dirname(path));
      return Boolean(layers && !isExcluded(path, false, [...layers, ...overrides]));
    },
    ignored(path: string, stats?: Stats): boolean {
      const name = relative(root, path);
      if (!name) return false;
      if (name === ".." || name.startsWith(".." + sep) || isAbsolute(name) || isProtected(root, path)) return true;
      const filename = join(root, name);
      const folder = dirname(filename);
      if (isSourceRule(name)) {
        if (folder === root) return false;
        const parent = rulesFor(dirname(folder));
        return !parent || isExcluded(folder, true, [...parent, ...overrides]);
      }
      const layers = rulesFor(folder);
      if (!layers) return true;
      const effective = [...layers, ...overrides];
      if (stats) return isExcluded(filename, stats.isDirectory(), effective);
      return isExcluded(filename, false, effective) && isExcluded(filename, true, effective);
    },
    forget(pathname: string): void {
      const folder = join(root, relative(root, pathname));
      for (const path of folders.keys()) {
        if (path === folder || path.startsWith(folder + sep)) folders.delete(path);
      }
    },
    *changedRules(): Iterable<string> {
      for (const [filename, text] of ruleInputs) {
        if (readWatchRuleText(root, filename) !== text) yield relative(root, filename).split(sep).join("/");
      }
    },
  };
}

export async function discoverSources(
  root: string, includes: (path: string) => boolean, previousRules: string[] = [], captureRules = false,
): Promise<{
  files: Map<string, string>; rulePaths: string[]; ruleInputs?: AnalysisRuleInput[];
}> {
  if (await realpath(root) !== root || (await lstat(root)).isSymbolicLink()) {
    throw new Error("등록된 저장소의 실제 경로를 확인해 주세요.");
  }
  const rulesInUse = new Set(previousRules);
  const ruleInputs: AnalysisRuleInput[] | undefined = captureRules ? [] : undefined;
  const worldMapRules = await rulesAt(root, join(root, ".worldmapignore"), rulesInUse, ruleInputs);
  const files = new Map<string, string>();
  async function scan(folder: string, parents: RuleLayer[]): Promise<void> {
    const gitRules = await rulesAt(root, join(folder, ".gitignore"), rulesInUse, ruleInputs);
    const layers = [...parents, { base: folder, rules: gitRules }];
    const effective = [...layers, { base: root, rules: worldMapRules }];
    for (const entry of await readdir(folder, { withFileTypes: true })) {
      const path = join(folder, entry.name);
      if (isProtected(root, path) || isExcluded(path, entry.isDirectory(), effective)) continue;
      if (entry.isDirectory()) {
        if (await realpath(path) !== path) throw new Error("분석 중 저장소의 폴더 경로가 바뀌었습니다.");
        // 등록된 Git 경계 안의 파일만 분석한다.
        const nestedGit = await lstat(join(path, ".git")).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error;
        });
        if (!nestedGit) await scan(path, layers);
      } else if (entry.isFile() && includes(entry.name)) {
        files.set(relative(root, path).split(sep).join("/"), path);
      }
    }
  }
  await scan(root, [{ base: root, rules: defaultRules }]);
  return { files: new Map([...files.keys()].sort().map((path) => [path, files.get(path)!])),
    rulePaths: [...rulesInUse].sort(), ruleInputs };
}

export const isSwiftSource = (path: string): boolean => path.endsWith(".swift");
export const isTypeScriptSource = (path: string): boolean =>
  path.endsWith(".tsx") || (path.endsWith(".ts") && !path.endsWith(".d.ts"));
export const isJavaScriptSource = (path: string): boolean => path.endsWith(".js");
export const isScriptSource = (path: string): boolean => isJavaScriptSource(path) || isTypeScriptSource(path);
export const isAnalyzedSource = (path: string): boolean => isSwiftSource(path) || isScriptSource(path);
export { readRegularFile as readSource };

// 선택한 파일에 이르는 폴더와 그 경로에 적용되는 제외 규칙만 확인한다.
export async function readScopedSource(
  root: string, file: string, previousRules: string[], identity: { dev: number; ino: number }, maximumBytes?: number,
): Promise<{
  source: string; rulePaths: string[];
}> {
  const filename = join(root, file);
  const parts = file.split("/");
  if (isAbsolute(file) || parts.some((part) => !part || part === "." || part === "..") || isProtected(root, filename)) {
    throw new Error("분석할 수 있는 작업 공간 안의 파일을 지정해 주세요.");
  }
  const unavailable = "지정한 소스의 경로와 제외 규칙을 확인해 주세요.";
  const verifyRoot = async () => {
    const info = await lstat(root);
    if (await realpath(root) !== root || !info.isDirectory() || info.dev !== identity.dev || info.ino !== identity.ino) {
      throw new Error(unavailable);
    }
  };
  await verifyRoot();
  const rulePaths = new Set(previousRules);
  const worldMap = { base: root, rules: await rulesAt(root, join(root, ".worldmapignore"), rulePaths) };
  const layers = [{ base: root, rules: defaultRules }];
  let folder = root;
  for (const [index, part] of parts.entries()) {
    layers.push({ base: folder, rules: await rulesAt(root, join(folder, ".gitignore"), rulePaths) });
    const path = join(folder, part);
    const directory = index < parts.length - 1;
    if (isExcluded(path, directory, [...layers, worldMap])) throw new Error(unavailable);
    if (!directory) break;
    if (!(await lstat(path)).isDirectory() || await realpath(path) !== path) throw new Error(unavailable);
    const git = await lstat(join(path, ".git")).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    if (git) throw new Error(unavailable);
    folder = path;
  }
  await verifyRoot();
  return { source: await readRegularFile(root, filename, maximumBytes), rulePaths: [...rulePaths].sort() };
}
