import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import { git, validBranch, validRepository, type RemoteBranch } from "./remote-sync.js";

type RegisteredRepository = { path: string; remote?: RemoteBranch; mapExpandedPaths?: string[] };

export async function registeredRepositories(path: string): Promise<Map<string, RegisteredRepository>> {
  const repositories = new Map<string, RegisteredRepository>();
  try {
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.size > 1_048_576) throw new Error();
      const data = JSON.parse(await handle.readFile("utf8"));
      const list = data.repositories === undefined ? [data] : data.repositories;
      if (!Array.isArray(list) || !list.length) throw new Error();
      const paths = new Set<string>();
      for (const item of list) {
        if (typeof item?.id !== "string" || !item.id || typeof item.path !== "string" || !item.path ||
            repositories.has(item.id) || paths.has(item.path)) throw new Error();
        let remote: RemoteBranch | undefined;
        if (item.remote !== undefined) {
          if (!validRepository(item.remote?.repository) || !validBranch(item.remote?.branch)) throw new Error();
          remote = { repository: item.remote.repository.toLowerCase(), branch: item.remote.branch };
        }
        const mapExpandedPaths = Array.isArray(item.mapExpandedPaths) ? [...new Set<string>(
          item.mapExpandedPaths.filter((path: unknown): path is string => typeof path === "string" &&
            path.split("/").every(part => part !== "" && part !== "." && part !== "..")))] : undefined;
        repositories.set(item.id, { path: item.path, remote, mapExpandedPaths });
        paths.add(item.path);
      }
    } finally { await handle.close(); }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new Error("저장소 등록 설정을 읽을 수 없습니다. .worldmap/repository.json을 확인해 주세요.");
    }
  }
  return repositories;
}

export async function verifyWorktree(worktree: string, repository: string): Promise<{ dev: number; ino: number }> {
  try {
    const identity = await lstat(worktree);
    if (worktree === repository || await realpath(worktree) !== worktree || !(await lstat(join(worktree, ".git"))).isFile()) {
      throw new Error();
    }
    const [membership, working, base] = await Promise.all([
      git(repository, "worktree", "list", "--porcelain", "-z"),
      git(worktree, "rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir"),
      git(repository, "rev-parse", "--path-format=absolute", "--git-common-dir"),
    ]);
    const listed = membership.split("\0").filter(field => field.startsWith("worktree "))
      .map(field => resolve(field.slice("worktree ".length)));
    const [root, common, ...unexpected] = working.split(/\r?\n/);
    const current = await lstat(worktree);
    if (!common || unexpected.length || !listed.includes(worktree) || await realpath(root) !== worktree ||
        await realpath(common) !== await realpath(base) || identity.dev !== current.dev || identity.ino !== current.ino) throw new Error();
    return { dev: identity.dev, ino: identity.ino };
  } catch {
    throw new Error("등록된 저장소에 연결된 작업 전용 worktree 경로를 확인해 주세요.");
  }
}
