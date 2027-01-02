# World Map

World Map은 Git 저장소의 호출 관계를 탐색하고 변경 계획을 검토하는 로컬 개발 도구입니다. 브라우저에서 코드 원문을 열고, 작업 계획과 테스트 기준을 읽고, 연결된 PR의 다음 조치를 확인할 수 있습니다.

[빠른 시작](#빠른-시작) | [할 수 있는 일](#할-수-있는-일) | [합성 사진 업로드 예제](https://github.com/GayoonKim/world-map/blob/main/docs/examples/photo-upload.md) | [문서](#문서)

## 빠른 시작

Node.js 22와 Git을 준비하고, 분석할 Git 저장소의 최상위 폴더에서 실행하세요. npm 패키지 게시 전에는 [소스에서 실행](#로컬에서-첫-그래프-보기)할 수 있습니다.

```sh
npx @gy4054/worldmap
```

npm이 설치 여부를 물으면 `y`를 입력하세요. 처음 실행하면 World Map이 실행 위치에 `.worldmap/`을 만들고 현재 저장소를 등록해 분석합니다. 일상 작업에서는 에이전트 앱의 내장 브라우저에 지도를 연결하세요. 개발하거나 연결을 복구할 때는 터미널에 나온 로컬 주소를 직접 열 수 있습니다. 종료하려면 터미널에서 `Ctrl+C`를 누르세요.

## 할 수 있는 일

| 궁금한 것 | World Map에서 할 일 |
| --- | --- |
| 이 기능은 어디에 구현되어 있나요? | 지도나 **파일 탐색기**에서 폴더를 열고 파일을 선택하거나 함수와 파일 이름을 검색해 코드 원문을 엽니다. |
| 이 함수는 무엇을 호출하나요? | 지도에서 직접 호출 연결을 따라갑니다. 소스를 저장하면 열린 탭의 지도와 검색 결과가 갱신됩니다. |
| 두 저장소는 어디서 연결되나요? | 에이전트에게 양쪽 원문을 확인하고 [저장소 사이의 직접 연결](docs/architecture.md#저장소-사이의-직접-연결)을 등록해 달라고 요청하세요. |
| 무엇을 바꾸고 어떻게 확인하나요? | 최상위의 **작업 계획**에서 문제와 완료 기준을 읽고, 세부 계획의 **테스트 계획**에서 해당 단계의 검사를 확인합니다. |
| 이 PR은 왜 멈췄나요? | **PR 검토**에서 쟁점의 질문과 관찰한 문제, 연결된 코드 및 검증 근거를 확인합니다. |

합성 사진 업로드 예제에서는 사진 크기 검사 함수를 찾아 호출 대상을 바꾸고, 열린 지도가 갱신되는 것을 확인할 수 있습니다. [예제 따라 하기](https://github.com/GayoonKim/world-map/blob/main/docs/examples/photo-upload.md)

## 에이전트 앱에서 World Map 사용하기

앱마다 아래 명령을 한 번 등록합니다. 데스크톱 앱에서 명령을 찾지 못하면 설치한 실행 파일의 절대 경로를 지정하세요.

```sh
world-map mcp
```

Codex 사용자 설정의 `config.toml`에 실행 명령과 작업 도구의 승인 설정을 함께 등록합니다.

```toml
[mcp_servers.world-map]
command = "world-map"
args = ["mcp", "--approval", "codex"]

[mcp_servers.world-map.tools.prepare_task]
approval_mode = "prompt"

[mcp_servers.world-map.tools.complete_local_task]
approval_mode = "prompt"

[mcp_servers.world-map.tools.cancel_local_task]
approval_mode = "prompt"

[mcp_servers.world-map.tools.finish_pr]
approval_mode = "prompt"

[mcp_servers.world-map.tools.resume_pr_cleanup]
approval_mode = "prompt"
```

Codex 대화의 권한에서 기본 승인이나 **나 대신 승인**을 선택하세요. 기존 등록의 승인 방식을 전환한 뒤에는 Codex 대화에서 World Map을 새 탭으로 연결하세요.

Cursor는 사용자 설정의 `~/.cursor/mcp.json`에 다음을 추가하고 MCP 설정에서 해당 서버를 켭니다.

```json
{
  "mcpServers": {
    "world-map": {
      "command": "world-map",
      "args": ["mcp"]
    }
  }
}
```

Claude Code는 사용자 범위에 등록합니다.

```sh
claude mcp add --transport stdio --scope user world-map -- world-map mcp
```

앱에서 프로젝트를 연 뒤 대화에 **World Map 열어줘**라고 하세요. 에이전트가 도구에 현재 프로젝트의 실제 폴더 경로를 `projectPath`로 전달합니다. World Map은 필요하면 서버를 시작합니다. 등록된 분석 대상이 없으면 현재 프로젝트의 로컬 소스로 첫 지도를 만듭니다. 이때 Git 초기화나 원격 주소는 필요하지 않습니다. 연결 주소는 앱의 내장 브라우저에서 열고 이미 연결한 탭은 다시 사용할 수 있습니다.

**이 Git 저장소도 지도에 추가해줘**라고 말하면서 HTTPS 또는 SSH 저장소 주소를 전달할 수 있습니다. World Map이 `.worldmap/repositories`에 복제하고 같은 지도에 추가합니다. 비공개 저장소에 접근하려면 해당 저장소를 읽을 수 있는 로컬 Git 인증을 사용하세요.

특정 폴더를 고정하려면 앱의 기존 인수 목록에 `--project`와 폴더의 절대 경로를 추가하세요. Codex에서는 위 승인 옵션과 두 도구의 설정도 함께 유지하세요. 전역과 프로젝트 설정에서 같은 서버를 등록할 경우 해당 앱의 설정 우선순위가 적용됩니다. Cursor와 Claude Code는 연결한 World Map 탭에서 작업 준비와 병합을 확인합니다. [도구와 실행 흐름](docs/architecture.md#공통-mcp와-웹-탭)

## Codex에서 지도와 작업 사용

왼쪽 Codex 대화에서 작업을 이름으로 요청하거나, 오른쪽 내장 브라우저에서 작업을 선택해 질문하세요. 코드 흐름을 같은 탭에 표시하고 새 계획도 저장할 수 있습니다. 승인과 실행 결과는 Codex에서 확인합니다. [계획 수정 예제](docs/examples/photo-upload.md#codex에서-사진-업로드-계획-고치기)

## 작업과 PR 사용 흐름

계획을 대화에서 검토한 뒤 **World Map에 등록해줘**라고 요청하면 **진행 중 작업**에 저장합니다. 새 계획에는 해결할 문제, 달라지는 동작, 결과에 영향을 주는 조건과 완료 기준을 적습니다. 단계를 나눌 때는 담당 저장소와 선행 작업을 지정합니다. [계획 형식과 예제](docs/examples/photo-upload.md#새-기기-로그인-후-사진-전송-확인)

1. 왼쪽에서 작업을 펼쳐 공통 계획이나 담당 저장소의 세부 계획을 선택하세요. **작업 계획**에서 문제와 달라지는 동작, 개발자 관점과 완료 기준을 읽습니다. 새 계획의 기준이 세 개를 넘으면 나머지를 펼쳐 볼 수 있습니다. 세부 계획의 **테스트 계획**에서 해당 단계의 확인 방법과 통과 기준을 확인합니다. 작업 폴더의 기본 위치는 `.worldmap/tasks`입니다.
2. 검토한 변경을 PR로 연결하려면 Codex에서 “이 작업을 커밋하고 푸시해서 PR 열어 줘”라고 요청하세요. **PR 검토**에서 상태를 확인하려면 해당 저장소에 접근할 수 있는 계정으로 GitHub CLI(`gh`)에 로그인하세요.
3. **리뷰 필요**나 **검증 보류**가 표시되면 상위 작업의 **PR 검토**에서 질문과 기록된 근거를 확인하세요. PR 카드를 선택한 뒤 Codex에서 해당 PR의 검토 기준과 쟁점을 물을 수 있습니다. 같은 카드를 다시 누르면 강조가 풀립니다.

PR 생성, 검토 결과 게시와 병합은 팀의 절차에 따라 에이전트가 요청받은 범위에서 처리합니다.

<details>
<summary>병합 후 지도 갱신, 완료와 취소</summary>

저장소 등록 명령에 `--sync-branch main`처럼 브랜치를 지정하면 GitHub `origin`의 기준 브랜치를 10분마다 확인합니다. 지정한 로컬 브랜치를 체크아웃했고 미커밋 변경이 없을 때, fast-forward가 가능하면 로컬 브랜치와 지도를 갱신합니다. [추가 저장소 등록](#추가-저장소-등록)

왼쪽 Codex에서 검토한 PR의 마무리를 승인하면 `world-map finish-pr`을 호출할 수 있습니다. `--project`에는 World Map 프로젝트 폴더를, `--task`, `--pr`, `--plan-version`, `--expected-head`, `--merge-method`에는 각각 작업 ID, 저장소와 PR 번호, 검토한 계획 버전, 승인한 PR 커밋, 승인한 병합 방식을 지정합니다. 단계별 제출이면 `--phase`로 단계도 지정합니다.

명령은 승인된 PR의 검사를 확인하고 병합합니다. 공유 worktree의 연결된 PR이 모두 병합되면 World Map에서 지도 공개가 확인된 뒤 작업 공간과 계획을 정리합니다. 서버가 꺼져 있거나 작업이 중단되면 World Map을 다시 실행하고 같은 명령으로 재개할 수 있습니다. 완료 결과가 화면에 반영되면 임시 기록을 정리합니다. [마무리 처리](docs/architecture.md#pr-마무리와-지도-갱신)

World Map 자체 PR을 Mac에서 검증하는 방법은 [World Map 로컬 Mac 검사](docs/architecture.md#world-map-로컬-mac-검사)를 참고하세요.

로컬 작업은 검증 결과를 확인한 뒤 왼쪽 Codex에서 완료할 수 있습니다. 미커밋 변경을 남기고 중단할 때는 작업 이름과 함께 취소를 요청하세요. 완료 또는 취소 결과와 보존된 위치는 Codex에서 확인합니다. 오른쪽 지도에서는 진행 중 목록이 갱신됩니다.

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
| [PR 검토 기록](https://github.com/GayoonKim/world-map/blob/main/docs/architecture.md#pr-검토-기록) | 테스트 및 PR 검토 입력 형식 |

## 보안과 데이터

지도 분석은 등록한 저장소의 소스 본문을 이 컴퓨터에서 읽습니다. 비밀 키, 토큰, 비밀번호와 개인 키는 소스에서 분리하고, 민감한 경로는 `.gitignore` 또는 저장소 최상위의 `.worldmapignore`로 제외하세요. 하위 `.gitignore`는 각 파일이 있는 폴더를 기준으로 적용합니다. `!` 규칙은 제외된 일반 소스를 다시 포함할 수 있으며, 부모 폴더가 제외되어 있으면 함께 풀어야 합니다. 민감파일 보호에는 `!`로 예외를 둘 수 없습니다. [OWASP 비밀정보 관리 지침](https://cheatsheetseries.owasp.org/cheatsheets/Secrets_Management_Cheat_Sheet.html)

GitHub PR 조회에는 접근 권한이 있는 GitHub CLI를 사용합니다. 이전 대화 원문은 Codex에 남고, 기존 작업 폴더의 대화 참조는 보존됩니다.

## 개발 검사

소스 저장소에서 Node.js 22, Git과 Chrome을 준비한 뒤 `npm ci`와 `npm test`를 실행하세요. 기본 경로 외의 Chrome은 `WORLDMAP_CHROME`으로 지정할 수 있습니다. 스테이징 검사만 실행하려면 `node scripts/check-staged.mjs`를, 커밋 훅으로 연결하려면 현재 훅 설정을 확인한 뒤 `git config --local core.hooksPath .githooks`를 사용하세요. [기여 안내](https://github.com/GayoonKim/world-map/blob/main/CONTRIBUTING.md)

### 로컬에서 첫 그래프 보기

World Map 소스 저장소에서 다음 명령을 실행한 뒤 개발 또는 연결 복구에 사용할 로컬 주소를 터미널에서 확인하세요. `npm start -- --tasks-dir ./진행작업`으로 작업 폴더를 지정할 수 있습니다.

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

지도 개요에 하위 폴더도 펼쳐 두려면 프로젝트의 `.worldmap/repository.json`에서 해당 저장소 항목에 `"mapExpandedPaths": ["App", "App/Features"]`처럼 저장소 기준 경로를 지정한 뒤 World Map을 다시 실행하세요. 각 경로의 직속 폴더와 파일이 지도에 표시됩니다. 현재 지도에 없는 경로는 건너뜁니다.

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
