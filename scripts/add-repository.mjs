import { resolve } from "node:path";

const [address, path, ...extra] = process.argv.slice(2);
const usage = "사용법: npm run repo:add -- <World Map 주소> <저장소 경로> [--sync-branch <브랜치>]";
try {
  if (!address || !path?.trim() || (extra.length && (extra.length !== 2 || extra[0] !== "--sync-branch" || !extra[1]?.trim()))) {
    throw new Error(usage);
  }
  const syncBranch = extra[1];
  const port = Number(/^http:\/\/127\.0\.0\.1:(\d{1,5})\/?$/.exec(address)?.[1]);
  if (!(port > 0 && port <= 65_535)) {
    throw new Error("실행 중인 World Map이 출력한 로컬 주소를 입력해 주세요.");
  }
  const server = new URL(address);
  const response = await fetch(new URL("/api/repository", server), {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: server.origin },
    body: JSON.stringify({ path: resolve(process.env.INIT_CWD ?? process.cwd(), path), syncBranch }),
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  }).catch(() => { throw new Error("World Map에 연결할 수 없습니다. 실행 중인 터미널의 주소를 확인해 주세요."); });
  const result = await response.json().catch(() => null);
  if (!response.ok) throw new Error(result?.error ?? "저장소를 등록할 수 없습니다.");
  if (typeof result?.repository?.path !== "string") throw new Error("World Map의 저장소 등록 응답을 확인할 수 없습니다.");
  console.log(`${result.existing ? "이미 등록된 저장소" : "저장소 등록 완료"} ${result.repository.path}`);
} catch (error) {
  console.error(error instanceof Error ? error.message : usage);
  process.exitCode = 1;
}
