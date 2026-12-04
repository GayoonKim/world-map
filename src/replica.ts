import { constants as flags } from "node:fs";
import { copyFile, stat, statfs } from "node:fs/promises";
import { constants as os } from "node:os";
import { dirname } from "node:path";
import { performance } from "node:perf_hooks";
import type { Replication } from "./graph.js";

async function nativeClone(source: string, target: string): Promise<boolean> {
  if (process.platform === "darwin") {
    const { default: koffi } = await import("koffi");
    const library = koffi.load("/usr/lib/libSystem.B.dylib");
    try {
      const clonefile = library.func("int clonefile(const char *src, const char *dst, int flags)");
      if (clonefile(source, target, 0) === 0) return true;
      const error = koffi.errno();
      if (error === os.errno.ENOTSUP || error === os.errno.EXDEV) return false;
      if (error === os.errno.ENOSPC) throw new Error("DB를 복제할 공간이 부족합니다. 저장 공간을 확보한 뒤 다시 시도해 주세요.");
      const code = Object.keys(os.errno).find((key) => os.errno[key as keyof typeof os.errno] === error) ?? error;
      throw new Error(`DB를 복제할 수 없습니다 (${code}). 저장 위치와 권한을 확인해 주세요.`);
    } finally {
      library.unload();
    }
  }

  try {
    await copyFile(source, target, flags.COPYFILE_EXCL | flags.COPYFILE_FICLONE_FORCE);
    return true;
  } catch (error) {
    if (["ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EXDEV"].includes((error as NodeJS.ErrnoException).code ?? "")) return false;
    throw error;
  }
}

export async function prepareReplica(source: string, target: string): Promise<Replication> {
  const { size } = await stat(source, { bigint: true });
  let start = performance.now();
  let method: Replication["method"] = "cow";
  let spaceRequiredBytes: number | undefined;
  if (!(await nativeClone(source, target))) {
    method = "copy";
    const { bavail, bsize } = await statfs(dirname(target), { bigint: true });
    // 검색 색인을 포함한 작은 DB의 갱신 실측을 바탕으로 로그 및 임시 파일 예비 공간에 하한을 둔다.
    const minimumWriteReserve = 3n * 1024n * 1024n;
    const required = size + (size > minimumWriteReserve ? size : minimumWriteReserve);
    if (bavail * bsize < required) {
      throw new Error("DB를 일반 복사할 여유 공간이 부족합니다. 저장 공간을 확보한 뒤 다시 시도해 주세요.");
    }
    spaceRequiredBytes = Number(required);
    start = performance.now();
    await copyFile(source, target, flags.COPYFILE_EXCL).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOSPC") throw new Error("DB를 복사할 공간이 부족합니다. 저장 공간을 확보한 뒤 다시 시도해 주세요.");
      throw error;
    });
  }
  return { method, databaseBytes: Number(size), milliseconds: Math.round((performance.now() - start) * 100) / 100, spaceRequiredBytes };
}
