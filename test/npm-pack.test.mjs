import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";

test("npm 포장에 실행 파일과 공개 문서만 포함한다", () => {
  const stdout = execFileSync("npm", ["pack", "--dry-run", "--ignore-scripts", "--offline", "--json"], {
    cwd: new URL("../", import.meta.url), encoding: "utf8",
  });
  const report = JSON.parse(stdout);
  const packed = Array.isArray(report) ? report[0] : Object.values(report)[0];
  const files = packed.files.map(({ path }) => path);

  assert.ok(files.every(path => !/^dist\/pr-review-(cli|publisher)\.js$/.test(path)),
    "이전에 빌드한 게시 명령은 포장에 포함하지 않는다");

  assert.deepEqual(files.filter(path => /^dist\/(?:chat|codex).*\.js$/.test(path)), [],
    "이전 빌드의 자체 대화 모듈은 포장에 포함하지 않는다");

  assert.deepEqual(files.filter((path) => /^HANDOFF\.md$|^docs\/(?:design|research)\//.test(path)), [],
    "내부 인계와 설계 및 조사 문서가 포함되면 안 된다");
  assert.deepEqual(files.filter((path) => /^node_modules\/|\.(?:node|wasm|dylib|so|dll)$/i.test(path)), [],
    "네이티브 의존성과 WASM은 원본 배포처에서 제공한다");
  for (const path of [
    "dist/server.js", "dist/analyze.js", "dist/mcp-server.js", "dist/flow-input.js", "dist/source-prism.js", "web/index.html", "web/style.css",
    "dist/swift-wasm.js", "scripts/add-repository.mjs", "scripts/world-map.mjs", "docs/examples/photo-upload.md",
    "README.md", "CONTRIBUTING.md", "LICENSE", "THIRD_PARTY_NOTICES.md", "licenses/tree-sitter-swift-0.7.1.txt",
  ]) {
    assert.ok(files.includes(path), `포장에 필요한 파일이 빠졌습니다. ${path}`);
  }
});
