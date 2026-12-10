# World Map

World Map은 Git 저장소의 호출 관계를 탐색하고 변경 계획을 검토하는 로컬 개발 도구입니다. 브라우저에서 코드 원문을 열고, 작업 계획과 테스트 기준을 읽고, 연결된 PR의 다음 조치를 확인할 수 있습니다.

[빠른 시작](#빠른-시작) | [할 수 있는 일](#할-수-있는-일) | [합성 사진 업로드 예제](https://github.com/GayoonKim/world-map/blob/main/docs/examples/photo-upload.md) | [문서](#문서)

## 빠른 시작

Node.js 22와 Git을 준비하고, 분석할 Git 저장소의 최상위 폴더에서 실행하세요. npm 패키지 게시 전에는 [소스에서 실행](#로컬에서-첫-그래프-보기)할 수 있습니다.

```sh
npx @gy4054/worldmap
```

npm이 설치 여부를 물으면 `y`를 입력하세요. 처음 실행하면 World Map이 실행 위치에 `.worldmap/`을 만들고 현재 저장소를 등록해 분석합니다. 기본 브라우저가 열리며, 터미널에 나온 로컬 주소로도 접속할 수 있습니다. 종료하려면 터미널에서 `Ctrl+C`를 누르세요.

## 할 수 있는 일

| 궁금한 것 | World Map에서 할 일 |
| --- | --- |
| 이 기능은 어디에 구현되어 있나요? | **파일 탐색기**를 펼치거나 함수와 파일 이름을 검색해 코드 원문을 엽니다. |
| 이 함수는 무엇을 호출하나요? | 지도에서 직접 호출 연결을 따라갑니다. 소스를 저장하면 열린 탭의 지도와 검색 결과가 갱신됩니다. |
| 무엇을 바꾸고 어떻게 확인하나요? | **진행 중 작업**에서 작업을 골라 **작업 계획**과 **테스트 계획**을 확인합니다. |
| 이 PR은 왜 멈췄나요? | **PR 검토**에서 **멈춘 이유**와 **다음 조치**를 읽고, 검토 기록에 연결된 변경 파일, 원문과 검사 로그를 엽니다. |

합성 사진 업로드 예제에서는 사진 크기 검사 함수를 찾아 호출 대상을 바꾸고, 열린 지도가 갱신되는 것을 확인할 수 있습니다. [예제 따라 하기](https://github.com/GayoonKim/world-map/blob/main/docs/examples/photo-upload.md)

## Codex 연결

로그인한 Codex CLI를 준비한 뒤, 분석할 Git 저장소의 최상위 폴더에서 실행하세요.

```sh
npx @gy4054/worldmap --codex-chat
```

프로젝트 대화에서 계획을 요청하고, 목록에 저장된 작업을 선택하세요. 오른쪽 작업 대화에서 계획 수정을 요청하면 같은 탭에서 갱신된 내용과 검사를 다시 볼 수 있습니다. 구현을 요청하면 검토한 계획 버전과 기준 커밋을 사용해 지정된 저장소의 전용 Git worktree를 준비합니다. [계획 수정 예제](https://github.com/GayoonKim/world-map/blob/main/docs/examples/photo-upload.md#작업-대화에서-사진-업로드-계획-고치기)

입력창 아래 **권한**에서 모드를 고르고 **적용**을 누르면 현재 대화의 다음 요청부터 반영됩니다. **승인 요청**은 사용자가 확인하고, **나 대신 승인**은 Codex가 같은 접근 범위에서 먼저 검토합니다. **전체 권한**은 파일과 인터넷 접근 제한을 해제합니다. 승인 카드의 **상세 보기**에서 명령과 접근 범위를 확인할 수 있습니다. [대화 권한과 구현 승인](https://github.com/GayoonKim/world-map/blob/main/docs/architecture.md#대화-권한-모드는-codex가-확인한-설정을-표시)

## 작업과 PR 사용 흐름

1. **작업 계획**에서 변경 내용과 완료 기준을 읽고 **테스트 계획**에서 절차와 통과 조건을 확인합니다. 작업 폴더의 기본 위치는 `.worldmap/tasks`입니다.
2. 검토한 변경을 PR로 연결하려면 작업 대화에서 “커밋하고 푸시해서 PR 열어 줘”라고 요청하세요. **PR 검토**에서 상태를 확인하려면 해당 저장소에 접근할 수 있는 계정으로 GitHub CLI(`gh`)에 로그인하세요.
3. **리뷰 대기**가 표시되면 사람이 판단할 항목을 확인하세요. **검증 보류**가 표시되면 검사 누락, 선행 PR 대기 또는 계획과 커밋 변경 등 기록된 조건을 확인하세요. **멈춘 이유**와 **다음 조치**에서 해당 PR에 필요한 작업을 확인할 수 있습니다.

PR 생성, 검토 결과 게시와 병합은 팀의 절차에 따라 에이전트가 요청받은 범위에서 처리합니다.

<details>
<summary>병합 후 지도 갱신, 완료와 취소</summary>

저장소 등록 명령에 `--sync-branch main`처럼 브랜치를 지정하면 GitHub `origin`의 기준 브랜치를 10분마다 확인합니다. 지정한 로컬 브랜치를 체크아웃했고 미커밋 변경이 없을 때, fast-forward가 가능하면 로컬 브랜치와 지도를 갱신합니다. [추가 저장소 등록](#추가-저장소-등록)

World Map은 마무리 대기 중인 PR을 10초마다 확인합니다. 재실행 뒤에는 해당 작업을 열어 확인을 재개할 수 있습니다. 연결된 PR이 리뷰 조건을 충족하고 기준 브랜치에 병합되면 지도를 갱신합니다. 병합 코드가 검색에 반영되고 정리가 끝나면 요청한 탭에서 완료 요약을 볼 수 있습니다.

로컬 작업은 검증에 성공하고 사용자가 정리까지 요청했을 때 완료 처리합니다. 취소할 때는 작업 대화에서 “이 작업 취소하고 로컬 정리해줘”라고 요청하세요. 원격 브랜치나 PR 정리, 이미 병합된 변경의 원복 여부는 팀에서 결정합니다. 완료와 취소 시 정리 조건을 충족한 작업 전용 worktree, 브랜치와 계획 기록은 제거될 수 있으므로 보존할 자료는 처음부터 그 밖에 두세요. 로컬에만 남은 변경과 안전하게 지울 수 없는 공간은 이유와 함께 보존합니다. Git에서 따로 만든 worktree는 직접 관리하세요.

</details>

## 지원 범위

- Swift에서 소스 선언과 직접 호출을 볼 수 있습니다.
- 질문별 흐름에서는 Swift의 `URLSession.shared`에 있는 `data(from:)`, `data(for:)`, `upload(for:from:)`를 지원합니다. 같은 함수에서 URL 경로와 HTTP 메서드를 확인할 수 있으면 등록된 Express 라우트에 연결합니다. Swift 이름이나 서버 대상이 모호하면 확인된 구간까지 표시합니다.
- TypeScript와 JavaScript에서는 이름 있는 최상위 함수, 호출 대상을 확인할 수 있는 정적 메서드와 일부 객체 메서드를 연결합니다. 같은 파일 안의 선언과 저장소 안의 상대 경로 import를 따라갑니다. JavaScript는 ESM import를 지원하며, TypeScript는 `.tsx` 파일과 연결된 함수 원문을 열 수 있습니다.
- 로컬 패키지의 첫 지도는 Node.js 22와 OpenSSL 3 런타임을 갖춘 Mac의 Chrome에서 확인했습니다. LadybugDB의 바이너리는 macOS와 Linux의 ARM64 및 x64, Windows x64용으로 제공됩니다. npm 설치 시 선택 의존성을 포함하세요.

파일 감시가 중단되면 마지막 지도를 유지합니다. 재시도 안내가 표시되면 저장소의 경로와 접근 권한을 확인하고 **다시 시도**를 누르세요. [지도 갱신 설계](https://github.com/GayoonKim/world-map/blob/main/docs/architecture.md#갱신-중에는-마지막으로-공개한-지도를-조회)

## 문서

| 문서 | 볼 수 있는 내용 |
| --- | --- |
| [합성 사진 업로드 예제](https://github.com/GayoonKim/world-map/blob/main/docs/examples/photo-upload.md) | 저장소를 만들고 Swift 호출 관계와 계획 변경을 따라가는 실습 |
| [주요 설계 결정](https://github.com/GayoonKim/world-map/blob/main/docs/architecture.md) | 계획 입력 계약, 전용 작업 공간, 지도 갱신과 완료 요약 |
| [로컬 실행과 개발 검사](#개발-검사) | 소스 빌드, 추가 저장소 등록, 로컬 포장과 회귀 검사 |
| [기여 안내](https://github.com/GayoonKim/world-map/blob/main/CONTRIBUTING.md) | 변경 검증과 PR 제출 방법 |
| [PR 검토 기록과 YWYP 게시](#pr-검토-기록과-ywyp-게시) | 테스트 및 PR 검토 JSON 형식과 게시 CLI |

## 보안과 데이터

지도 분석은 등록한 저장소의 소스 본문을 이 컴퓨터에서 읽습니다. 비밀 키, 토큰, 비밀번호와 개인 키는 소스에서 분리하고, 민감한 경로는 `.gitignore` 또는 저장소 최상위의 `.worldmapignore`로 제외하세요. 하위 `.gitignore`는 각 파일이 있는 폴더를 기준으로 적용합니다. `!` 규칙은 제외된 일반 소스를 다시 포함할 수 있으며, 부모 폴더가 제외되어 있으면 함께 풀어야 합니다. 민감파일 보호에는 `!`로 예외를 둘 수 없습니다. [OWASP 비밀정보 관리 지침](https://cheatsheetseries.owasp.org/cheatsheets/Secrets_Management_Cheat_Sheet.html)

Codex 대화와 GitHub PR 조회를 사용하면 각각 로그인한 Codex CLI와 GitHub CLI를 사용합니다.

## 개발 검사

소스 저장소에서 Node.js 22, Git과 Chrome을 준비한 뒤 `npm ci`와 `npm test`를 실행하세요. 기본 경로 외의 Chrome은 `WORLDMAP_CHROME`으로 지정할 수 있습니다. 스테이징 검사만 실행하려면 `node scripts/check-staged.mjs`를, 커밋 훅으로 연결하려면 현재 훅 설정을 확인한 뒤 `git config --local core.hooksPath .githooks`를 사용하세요. [기여 안내](https://github.com/GayoonKim/world-map/blob/main/CONTRIBUTING.md)

### 로컬에서 첫 그래프 보기

World Map 소스 저장소에서 다음 명령을 실행한 뒤 출력된 주소를 브라우저에서 여세요. Codex 대화를 함께 켜려면 마지막 명령에 `-- --codex-chat`을 붙이세요. `npm start -- --tasks-dir ./진행작업`으로 작업 폴더를 지정할 수 있습니다.

```sh
npm ci
npm run build
npm start
```

### 추가 저장소 등록

서버를 켠 상태에서 다른 터미널을 열고 World Map 소스 폴더에서 실행하세요. 주소는 서버가 출력한 값으로, 경로는 분석할 저장소의 최상위 폴더로 바꾸세요. 여러 저장소에는 명령을 각각 실행합니다. [예제 저장소 준비](https://github.com/GayoonKim/world-map/blob/main/docs/examples/photo-upload.md#예제-저장소-준비)

```sh
npm run repo:add -- http://127.0.0.1:52100 ../photo-map-example
```

### 로컬 패키지로 첫 지도 보기

World Map 소스 폴더에서 `npm ci`와 `npm pack --pack-destination ..`을 실행합니다. 분석할 Git 저장소 최상위로 이동해 패키지 경로를 넘기세요. 아래 예시는 두 저장소가 같은 상위 폴더에 있을 때의 경로입니다.

```sh
npx --yes --package ../gy4054-worldmap-0.1.0.tgz world-map
```

`npm pack --dry-run`으로 포장 파일 목록을 확인할 수 있습니다. [외부 의존성 고지](https://github.com/GayoonKim/world-map/blob/main/THIRD_PARTY_NOTICES.md#npm-포장과-설치-시-받는-바이너리)

<details>
<summary>개발 중인 기능</summary>

연결 대응 정보 추가 CLI와 성능 설정은 설계 중입니다. 성능 설정은 항목마다 이번 실행의 CLI 옵션, 사용자 홈에 저장한 값, 제품 기본값 순으로 적용할 계획입니다. 실행 중 명시적으로 저장한 값은 다음 실행부터 적용하는 방식입니다. 시작할 때 설정을 검사하고 적용값과 출처를 표시할 계획입니다. 기본값과 명령 예제는 측정과 검증 뒤 안내할 예정입니다.

</details>

## 라이선스

World Map의 자체 코드와 공개용 문서는 **PolyForm Noncommercial 1.0.0**으로 공개합니다. 비상업 목적의 사용과 수정을 허용하며, 재배포할 때는 라이선스의 고지 조건을 따릅니다. [프로젝트 라이선스](LICENSE) [공식 원문](https://polyformproject.org/licenses/noncommercial/1.0.0)

Apache-2.0으로 이미 공개된 버전에는 당시 라이선스가 적용됩니다. [전환 전 라이선스](https://github.com/GayoonKim/world-map/blob/81136bd619f604d9f76cf210e82e3ca0c30413a4/LICENSE) [외부 의존성 고지](https://github.com/GayoonKim/world-map/blob/main/THIRD_PARTY_NOTICES.md)

## PR 검토 기록과 YWYP 게시

<details>
<summary>테스트 및 PR 검토 JSON, 게시 CLI</summary>

### 테스트 및 PR 검토 JSON

테스트 계획은 공통 계획의 `review.tests`에 기록합니다. 항목마다 이름 `name`, 실행 조건과 절차 `steps`, 통과 기준 `expected`를 넣고, 필요하면 운영 근거 `basis`를 덧붙입니다.

에이전트는 팀의 PR 검토 기준을 적용하고, 공통 계획 옆의 `worldmap-pr-review.json`에 결과를 저장합니다. World Map이 작업 계획과 PR의 현재 상태를 대조해 표시합니다.

- 검토 파일에는 `schemaVersion: 2`, 작업 상세 API에서 확인한 `planVersion`, `reviews` 배열을 지정합니다.
- 각 판정에는 `repository`, `number`, PR 커밋 `head`, 기준 브랜치 커밋 `base`, 기준 브랜치 이름 `baseRef`를 넣습니다.
- 통과는 `status: "pass"`로 기록합니다. 최신 승인 계획과 일치하는 통과는 조치할 상태를 숨깁니다. 사람 리뷰는 `"review"`, 검증 보류는 `"hold"`로 기록하고 `reason`과 `nextAction`을 넣습니다.
- 필요하면 담당 역할 `owner`, 코드 위치 `source: { "path": "...", "line": 1 }`, 같은 저장소의 GitHub Actions 실행 주소 `log`를 연결합니다.
- PR 자체 검사를 통과해도 선행 PR 때문에 병합을 기다리는 경우에는 영향받는 작업의 검토 기록에서 `"hold"`로 저장합니다. `reason`에 기다리는 PR과 보류 이유를, `nextAction`에 선행 PR을 처리한 뒤 다시 확인할 항목을 적습니다.
- 계획 버전이나 PR 커밋, 기준 브랜치 커밋이 바뀌면 **검증 보류**를 표시합니다.

### 기존 YWYP 판정과 게시 CLI

`schemaVersion: 1`은 YWYP 호환 형식입니다. `commonPolicy`에 YWYP 기준 파일의 SHA-256을, `projectPolicy`와 선택 항목 `projectPolicyPath`에 적용한 프로젝트 기준을 연결합니다. 통과에는 `risk: "low"`, `planMatched: true`와 `verification`의 `head`, 작성자 `author`, 비작성자 `reviewer`, 실행 근거 `evidence`, 통과한 `checks`가 필요합니다. 검사마다 `name`, `result: "pass"`, `evidence`를 적습니다.

검토 결과를 GitHub에 게시하도록 승인받은 경우, World Map이 실행 중인 프로젝트 폴더에서 다음 명령의 값을 바꿔 실행하세요.

```text
node "<World Map 설치 위치>/dist/pr-review-cli.js" "<작업 폴더명>" "<작업 ID>" "<owner/repo>" "<PR 번호>"
```

게시 CLI는 설치된 YWYP의 `references/pr-operations.md`와 대조합니다. 같은 원문을 다른 위치에서 읽으려면 `WORLDMAP_YWYP_PR_POLICY`를 지정하세요. GitHub App으로 게시할 때는 `WORLDMAP_REVIEW_PUBLISHER`에 실제 봇 로그인을 지정합니다. 결과에는 댓글이나 Check의 ID와 링크가 출력됩니다.

</details>
