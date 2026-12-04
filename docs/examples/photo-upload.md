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
