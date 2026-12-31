# 합성 사진 업로드로 첫 지도 보기

Swift 파일 세 개가 있는 예제 저장소를 등록합니다. 사진 준비 함수가 어느 크기 검사 함수를 호출하는지 보고, 호출을 바꿔 저장했을 때 열린 지도의 연결이 바뀌는지 확인할 수 있습니다.
첫 지도 예제는 실제 사진 파일이나 계정 없이 실행할 수 있습니다.

## 예제 저장소 준비

World Map 저장소의 최상위 폴더에서 실행하세요. 같은 이름의 예제 폴더가 이미 있으면 명령이 중단됩니다. 처음 만들 때 다른 이름을 쓰려면 아래 경로와 등록 명령의 경로를 함께 바꾸세요.

```sh
(
  set -e
  mkdir ../photo-map-example
  cd ../photo-map-example
  git init --quiet
  mkdir -p PhotoSample/App/Upload PhotoSample/Domain/Policy PhotoSample/Checks

  cat > PhotoSample/App/Upload/PhotoUpload.swift <<'SWIFT'
enum PhotoUpload {
    static let maximumBytes = PhotoSizePolicy.maximumBytes

    static func prepare(bytes: Int) -> Bool {
        return PhotoSizePolicy.acceptsFile(bytes: bytes)
    }
}
SWIFT

  cat > PhotoSample/Domain/Policy/PhotoSizePolicy.swift <<'SWIFT'
enum PhotoSizePolicy {
    static let maximumBytes = 10_000_000

    static func acceptsFile(bytes: Int) -> Bool {
        return bytes > 0 && bytes <= maximumBytes
    }
}
SWIFT

  cat > PhotoSample/Checks/PreviewSizePolicy.swift <<'SWIFT'
enum PreviewSizePolicy {
    static func acceptsFile(bytes: Int) -> Bool {
        return bytes > 0 && bytes <= 20_000_000
    }
}
SWIFT
)
```

## 열린 지도에서 호출 바꾸기

1. [World Map 실행 안내](../../README.md#로컬에서-첫-그래프-보기)에 따라 서버를 시작하고 출력한 주소를 브라우저에서 엽니다. World Map 폴더에서 아래 명령을 실행합니다. 예시의 `52100`은 서버가 출력한 포트로 바꾸세요.

   ```sh
   npm run repo:add -- http://127.0.0.1:52100 ../photo-map-example
   ```

2. 지도나 파일 탐색기에서 `PhotoUpload.swift`를 찾아 `prepare(bytes:)`를 확인합니다. 이 함수는 처음에 한도가 10MB인 `PhotoSizePolicy.acceptsFile(bytes:)`를 호출합니다.
3. 예제 저장소의 `PhotoSample/App/Upload/PhotoUpload.swift`에서 `return PhotoSizePolicy.acceptsFile(bytes: bytes)`를 `return PreviewSizePolicy.acceptsFile(bytes: bytes)`로 바꾸고 저장합니다. 같은 탭에서 `prepare(bytes:)`의 직접 호출이 한도 20MB인 함수로 바뀌는지 확인합니다. 위의 `maximumBytes` 참조는 그대로 있으므로 두 정책 파일이 지도에 남아 있어도 함수 사이의 호출로 바뀐 대상을 구별할 수 있습니다.

두 한도는 각각 10,000,000바이트와 20,000,000바이트입니다. 같은 호출 변경과 브라우저 갱신은 소스 저장소의 `test/first-graph.test.mjs`에서도 검사합니다.

## Codex에서 사진 업로드 계획 고치기

별도의 임시 Swift 저장소에서 구현 승인 전에 계획만 고쳐 봅니다. Node.js 22, Git과 내장 브라우저가 있는 Codex 앱을 준비하세요. [Codex에 World Map 등록](../../README.md#에이전트-앱에서-world-map-사용하기) World Map 소스 폴더에서 `npm ci`와 `npm run build`를 실행한 뒤 다음 명령을 이어서 실행하세요.

```sh
world_map_dir="$PWD"
sample="$(mktemp -d "${TMPDIR:-/tmp}/worldmap-photo-plan.XXXXXX")"
mkdir -p "$sample/.worldmap/tasks"
printf '.worldmap/\n' > "$sample/.gitignore"
cp "$world_map_dir/src/plan.ts" "$sample/.worldmap/plan-contract.ts"

cat > "$sample/PhotoUpload.swift" <<'SWIFT'
import Foundation

enum UploadError: Error {
    case tooLarge
}

enum PhotoUpload {
    static func submit(sourceURL: Foundation.URL) throws {
        guard let size = try? sourceURL.resourceValues(forKeys: [.fileSizeKey]).fileSize else { return }
        let maximumBytes = 10_000_000
        guard size <= maximumBytes else { throw UploadError.tooLarge }
        upload(sourceURL: sourceURL)
    }

    private static func upload(sourceURL: Foundation.URL) {}
}
SWIFT

cat > "$sample/AGENTS.md" <<'EOF'
# 합성 사진 업로드 계획

- 계획 입력 계약은 .worldmap/plan-contract.ts에서 확인한다.
- 구현 승인 전에는 World Map에 등록한 작업의 계획 JSON만 작성하거나 수정한다. 등록 결과의 taskFolder에서 파일을 찾는다.
- 한도를 바꿀 때는 달라지는 동작, 사용 예시와 완료 기준을 함께 갱신한다.
- 검토한 Swift 함수, 등록 저장소와 기준 커밋을 계획 근거로 삼는다.
EOF

(
  set -e
  cd "$sample"
  git init --quiet
  git add .gitignore AGENTS.md PhotoUpload.swift
  git -c user.name='World Map 예제' -c user.email=worldmap@example.invalid \
    commit --quiet --no-gpg-sign -m '합성 사진 업로드 기준'
)
```

1. Codex에서 `$sample`을 프로젝트로 열고, 왼쪽에서 “World Map 열어줘”라고 요청하세요. 지도를 오른쪽 내장 브라우저에 연결한 뒤 `PhotoUpload.submit(sourceURL:)`의 한도를 10,000,000바이트에서 20,000,000바이트로 높이는 계획을 요청합니다. 기준값과 기존 `UploadError.tooLarge` 오류를 사용 예시와 완료 기준에 적어 달라고 요청하세요. 검토한 계획을 World Map에 등록해 달라고 요청합니다. Codex가 저장 권한을 요청하면 예제의 계획 JSON만 쓰는지 확인한 뒤 응답하세요.
2. **진행 중 작업**에서 방금 생성한 작업을 선택하고 **작업 계획** 탭에서 20,000,000바이트 기준을 검토합니다. 왼쪽 Codex에서 “예정 업로드 한도를 20MB에서 25MB로 바꿔줘”를 보냅니다.
3. Codex가 저장하면 열린 탭의 변경 설명, 사용 예시와 완료 기준에 25,000,000바이트가 표시됩니다. 정확히 25,000,000바이트인 파일은 허용하고 25,000,001바이트부터 기존 오류가 발생하는 예시를 확인합니다.
4. 전체 지도로 돌아가 `PhotoUpload.submit(sourceURL:)`의 Swift 원문에서 `10_000_000`을 확인합니다. 이 예제의 마지막 단계는 구현 승인 전 검토입니다.

## 새 기기 로그인 후 사진 전송 확인

사진 앱과 서버가 등록된 지도에서 새 기기에 로그인할 때 이전 기기의 전송을 처리하는 계획을 작성합니다. 공통 계획의 `workspaces`에 앱과 서버를 각각 `app`, `server`로 등록하고 아래 두 단계를 참조합니다. [계획 입력과 표시 규칙](../architecture.md#작업-설명은-하나의-계획-버전으로-검토)

공통 파일에는 `schemaVersion: 3`을 지정합니다. `review.problem`에는 이전 기기의 사진이 뒤늦게 올라올 수 있는 문제를, `review.change`에는 전송 중단과 게시 거절을 적습니다. `review.insight`에는 알림보다 게시 요청이 먼저 도착할 수 있다는 조건을 씁니다. `review.acceptance`에는 첫 기기의 전송 중단과 새 기기의 앨범에 사진이 추가되지 않는 기준을 적습니다.

| 단계 ID | 담당 공간 | 변경 내용 | 개발자 관점 |
| --- | --- | --- | --- |
| `stop` | `app` | 이전 기기에서 전송을 중단하고 다시 로그인하도록 안내합니다. | 로그인 만료 알림을 받으면 전송을 취소하고 늦게 도착한 응답을 무시합니다. 취소한 사진이 화면에 다시 나타나는 일을 막습니다. |
| `reject` | `server` | 로그인이 먼저 확정되면 이전 기기의 사진 게시를 거절하고 게시되지 않은 파일을 정리합니다. | 게시 직전에 로그인 상태를 확인합니다. 앱에 알림이 늦게 도착해도 이전 기기의 사진이 앨범에 올라가지 않습니다. |

단계별 파일에는 상황을 설명하는 `summary`, 담당 `workspaces`, 변경 ID와 동작을 담은 `changes`, 개발자 관점 `insight`, 그 단계에서 확인할 `acceptance`를 적습니다. 각 단계의 `tests`에 앱의 전송 중단이나 서버의 게시 거절을 확인할 절차를 적습니다. 두 단계의 동작을 함께 확인하는 검사는 공통 계획에 아래처럼 추가합니다.

```json
{
  "jointChecks": [
    {
      "id": "switch",
      "title": "전송 중 새 기기에서 로그인",
      "phaseIds": ["stop", "reject"],
      "tests": [
        {
          "name": "전송과 게시 결과 대조",
          "steps": "첫 기기에서 사진을 전송하는 동안 새 기기에서 로그인한 뒤 앨범을 엽니다.",
          "expected": "첫 기기는 전송을 중단하고 새 기기의 앨범에는 해당 사진이 표시되지 않습니다."
        }
      ]
    }
  ]
}
```

왼쪽 목록에서 서버의 게시 거절 단계를 선택하고 **테스트 계획**을 여세요. **이 단계의 테스트**에서 게시 거절을 먼저 확인하고, 바로 아래 **공동 검증**에서 두 기기의 전송과 게시 결과를 함께 확인할 수 있습니다. 앱의 전송 중단 단계를 선택하면 앱 검사와 같은 공동 검증이 표시됩니다.
