import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, realpath, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { RequestError } from "./local-http.js";
import { git } from "./remote-sync.js";

const exec = promisify(execFile);

export function remoteRepositoryUrl(value: string) {
  const invalid = () => new RequestError(400, "자격 증명이 포함되지 않은 HTTPS 또는 SSH Git 저장소 주소를 지정해 주세요.");
  if (value !== value.trim() || /[\x00-\x20\x7f\\?#]/u.test(value)) throw invalid();
  const scp = /^(?:([a-z0-9_][a-z0-9._-]*)@)?([a-z0-9][a-z0-9.-]*):([^/:][^:]*)$/i.exec(value);
  let address: URL;
  let segments: string[];
  try {
    address = new URL(scp ? `ssh://${scp[1] ? scp[1] + "@" : ""}${scp[2]}/${scp[3]}` : value);
    segments = address.pathname.replace(/\/$/, "").slice(1).split("/").map(decodeURIComponent);
  } catch { throw invalid(); }
  if (!address.hostname || address.password || address.search || address.hash ||
      (address.protocol !== "https:" && address.protocol !== "ssh:") ||
      (address.protocol === "https:" ? address.username !== "" : !/^(?:[a-z0-9_][a-z0-9._-]*)?$/i.test(address.username)) ||
      segments.some(part => !part || part === "." || part === ".." || /[/\\\x00-\x1f\x7f]/u.test(part))) throw invalid();
  const github = address.hostname === "github.com" && !address.port;
  const last = segments.at(-1)!.replace(/\.git$/i, "");
  const label = (github ? last.toLowerCase() : last).replace(/[^\p{L}\p{N}_.-]+/gu, "-").slice(0, 80);
  if (!label || label === "." || label === "..") throw invalid();
  const url = scp ? `${address.username ? address.username + "@" : ""}${address.hostname}:${scp[3].replace(/\/$/, "")}` : address.href.replace(/\/$/, "");
  const identity = github ? `github.com/${segments.join("/").replace(/\.git$/i, "").toLowerCase()}` : url;
  return { url, identity, name: label };
}

export async function prepareMcpRepository(config: string, input: string, signal: AbortSignal) {
  const remote = remoteRepositoryUrl(input);
  const root = join(config, "repositories");
  await mkdir(root, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "EEXIST") throw error;
  });
  if (await realpath(root) !== root || !(await lstat(root)).isDirectory()) {
    throw new Error("World Map 저장소 폴더의 실제 경로를 확인해 주세요.");
  }
  const folder = join(root, createHash("sha256").update(remote.identity).digest("hex"));
  const existing = await lstat(folder).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  const path = join(folder, remote.name);
  if (existing) {
    if (!existing.isDirectory() || await realpath(path).catch(() => "") !== path ||
        await git(path, "rev-parse", "--show-toplevel").catch(() => "") !== path) {
      throw new Error("이 URL의 기존 World Map 저장소 폴더를 확인해 주세요.");
    }
    const origin = await git(path, "config", "--local", "--get", "remote.origin.url").catch(() => "");
    if (!origin || remoteRepositoryUrl(origin).identity !== remote.identity) {
      throw new Error("등록할 저장소와 기존 복제본의 원격 주소가 다릅니다.");
    }
    return { path, reused: true };
  }
  const staging = await mkdtemp(join(root, ".clone-"));
  const destination = join(staging, remote.name);
  const nullDevice = process.platform === "win32" ? "NUL" : "/dev/null";
  const gitFlags = ["-c", "core.hooksPath=" + nullDevice, "-c", "submodule.recurse=false"];
  const options = { cwd: root, signal, timeout: 180_000, maxBuffer: 256 * 1024 };
  try {
    await exec("git", [...gitFlags, "clone", "--template=", "--no-checkout", "--no-recurse-submodules", "--origin", "origin",
      "--", remote.url, destination], {
      ...options,
      env: { ...process.env, GIT_ALLOW_PROTOCOL: "https:ssh", GIT_TERMINAL_PROMPT: "0", GIT_NO_REPLACE_OBJECTS: "1" },
    }).catch(() => { throw new Error("원격 저장소를 복제하지 못했습니다. HTTPS 또는 SSH 주소와 Git 접근 권한을 확인해 주세요."); });
    const checkoutEnvironment = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
    await exec("git", [...gitFlags, "-C", destination, "checkout", "--quiet", "--force"], {
      ...options,
      env: { ...checkoutEnvironment, GIT_CONFIG_GLOBAL: nullDevice, GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" },
    }).catch(() => { throw new Error("복제한 저장소의 기본 브랜치와 로컬 파일을 확인해 주세요."); });
    signal.throwIfAborted();
    await rename(staging, folder);
    return { path, reused: false };
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}
