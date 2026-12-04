# 합성 사진 업로드로 첫 지도 보기

Swift 파일 세 개가 있는 예제 저장소를 등록합니다. 사진 준비 함수가 어느 크기 검사 함수를 호출하는지 보고, 호출을 바꿔 저장했을 때 열린 지도의 연결이 바뀌는지 확인할 수 있습니다.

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

## 작업 대화에서 사진 업로드 계획 고치기

별도의 임시 Swift 저장소에서 구현 승인 전에 계획만 고쳐 봅니다. Node.js 22, Git, Chrome과 계정 연결이 완료된 Codex CLI를 준비하세요. World Map 소스 폴더에서 `npm ci`와 `npm run build`를 실행한 뒤 다음 명령을 이어서 실행하세요.

```sh
world_map_dir="$PWD"
sample="$(mktemp -d "${TMPDIR:-/tmp}/worldmap-photo-plan.XXXXXX")"
mkdir -p "$sample/.worldmap/tasks/photo-upload-limit"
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
- 구현 승인 전에는 .worldmap/tasks/photo-upload-limit의 계획 JSON만 작성하거나 수정한다.
- 한도를 바꿀 때는 상위 단계와 연결 조건, 검사 상세의 한도와 경계값을 함께 갱신한다.
- 검토한 Swift 함수, 등록 저장소, 기준 커밋과 flowBasis를 유지한다.
EOF

(
  set -e
  cd "$sample"
  git init --quiet
  git add .gitignore AGENTS.md PhotoUpload.swift
  git -c user.name='World Map 예제' -c user.email=worldmap@example.invalid \
    commit --quiet --no-gpg-sign -m '합성 사진 업로드 기준'
  node "$world_map_dir/dist/server.js" --codex-chat --register-current-repository
)
```

1. 출력된 주소를 Chrome에서 열고 등록 저장소의 지도가 표시되면 프로젝트 대화를 엽니다. `PhotoUpload.submit(sourceURL:)`의 기존 한도 10,000,000바이트를 20,000,000바이트로 높이는 계획을 요청합니다. 기존 동작 변경으로 표시하고, 등록 코드의 비교 기준과 현재 함수를 연결하도록 요청하세요. 예정 흐름의 한도 노드 및 이하와 초과 분기, 크기 검사 상세에 한도와 경계값, 기존 `UploadError.tooLarge` 오류 경로를 포함하도록 요청합니다. Codex가 저장 권한을 요청하면 펼친 명령이 예제의 계획 JSON만 쓰는지 확인한 뒤 응답하세요.
2. **진행 중 작업**에서 방금 생성한 작업을 선택합니다. 기본 **예정 흐름**에 20,000,000바이트 한도와 두 분기가 보이는지 확인합니다. 작업의 오른쪽 대화에서 “예정 업로드 한도를 20MB에서 25MB로 바꿔줘”를 보냅니다.
3. Codex가 저장하면 열린 탭에서 한도와 이하 및 초과 분기가 25,000,000바이트로 바뀝니다. 검사 상세를 펼치면 한도와 함께 정확히 25,000,000바이트인 파일은 허용하고 25,000,001바이트부터 기존 오류로 이어지는 흐름을 확인할 수 있습니다.
4. **현재 구현 보기**로 전환하고 한도 노드를 선택해 Swift 원문의 `10_000_000`과 검사 조건을 확인합니다. 코드 창을 닫고 **예정 흐름 보기**로 돌아오면 25MB 계획이 표시됩니다. 예제는 구현 승인 전 검토에서 끝납니다.
