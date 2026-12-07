import { constants } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import createIgnore, { type Ignore } from "ignore";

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

async function readRegularFile(root: string, path: string): Promise<string> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const canonical = await realpath(path);
    const opened = await file.stat();
    const current = await lstat(path);
    if (canonical !== path || isProtected(root, canonical) || !opened.isFile() ||
        opened.ino !== current.ino || opened.dev !== current.dev) {
      throw new Error("분석 입력의 실제 경로와 파일을 다시 확인해 주세요.");
    }
    return await file.readFile({ encoding: "utf8" });
  } finally {
    await file.close();
  }
}

async function rulesAt(root: string, filename: string, rulesInUse: Set<string>): Promise<Ignore> {
  const path = relative(root, filename).split(sep).join("/");
  try {
    await lstat(filename);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      if (rulesInUse.has(path)) throw new Error(`기존 제외 규칙 ${path}을 찾을 수 없습니다. 파일을 복원해 주세요.`);
      return createIgnore({ ignorecase: false });
    }
    throw error;
  }
  try {
    const rules = createIgnore({ ignorecase: false }).add(await readRegularFile(root, filename));
    rulesInUse.add(path);
    return rules;
  } catch {
    throw new Error(`제외 규칙을 읽을 수 없습니다. ${relative(root, filename)}의 경로와 권한을 확인해 주세요.`);
  }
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

export async function discoverSources(root: string, includes: (path: string) => boolean, previousRules: string[] = []): Promise<{
  files: Map<string, string>; rulePaths: string[];
}> {
  if (await realpath(root) !== root || (await lstat(root)).isSymbolicLink()) {
    throw new Error("등록된 저장소의 실제 경로를 확인해 주세요.");
  }
  const rulesInUse = new Set(previousRules);
  const worldMapRules = await rulesAt(root, join(root, ".worldmapignore"), rulesInUse);
  const files = new Map<string, string>();
  async function scan(folder: string, parents: RuleLayer[]): Promise<void> {
    const gitRules = await rulesAt(root, join(folder, ".gitignore"), rulesInUse);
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
  return { files: new Map([...files.keys()].sort().map((path) => [path, files.get(path)!])), rulePaths: [...rulesInUse].sort() };
}

export const isSwiftSource = (path: string): boolean => path.endsWith(".swift");
export const isTypeScriptSource = (path: string): boolean =>
  path.endsWith(".tsx") || (path.endsWith(".ts") && !path.endsWith(".d.ts"));
export const isJavaScriptSource = (path: string): boolean => path.endsWith(".js");
export const isScriptSource = (path: string): boolean => isJavaScriptSource(path) || isTypeScriptSource(path);
export const isAnalyzedSource = (path: string): boolean => isSwiftSource(path) || isScriptSource(path);
export { readRegularFile as readSource };

// 선택한 파일에 이르는 폴더와 그 경로에 적용되는 제외 규칙만 확인한다.
export async function readScopedSource(root: string, file: string, previousRules: string[], identity: { dev: number; ino: number }): Promise<{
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
  return { source: await readRegularFile(root, filename), rulePaths: [...rulePaths].sort() };
}
