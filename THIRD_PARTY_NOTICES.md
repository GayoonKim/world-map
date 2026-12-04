# 외부 의존성 고지

World Map 코드의 라이선스는 [Apache-2.0](LICENSE)입니다. 아래 구성요소의 저작권과 라이선스는 각 프로젝트의 고지를 따릅니다.

## 실행 의존성

아래 버전과 라이선스는 소스 저장소의 `package-lock.json`과 설치된 패키지의 선언 및 고지 파일을 기준으로 확인했습니다. 고지 파일 경로는 각 패키지 내부를 기준으로 합니다.

| 구성요소 | 버전 | 라이선스 | 원본 고지 |
| --- | --- | --- | --- |
| `@ladybugdb/core` | 0.23.1 | MIT | [`LICENSE`](https://github.com/LadybugDB/ladybug/blob/v0.23.1/LICENSE) |
| `chokidar` | 4.0.3 | MIT | `LICENSE` |
| `ignore` | 7.0.5 | MIT | `LICENSE-MIT` |
| `koffi` | 3.3.8 | MIT | `LICENSE.txt` |
| `tree-sitter` | 0.22.4 | MIT | `LICENSE` |
| `tree-sitter-swift` | 0.7.1 | MIT | [`LICENSE`](https://github.com/alex-pinkus/tree-sitter-swift/blob/0.7.1/LICENSE) |
| `typescript` | 5.9.3 | Apache-2.0 | `LICENSE.txt`, [`ThirdPartyNoticeText.txt`](https://github.com/microsoft/TypeScript/blob/v5.9.3/ThirdPartyNoticeText.txt) |
| `web-tree-sitter` | 0.25.10 | MIT | `LICENSE` |
| `ws` | 8.23.1 | MIT | `LICENSE` |

LadybugDB가 의존하는 `apache-arrow` 21.2.0은 Apache-2.0이며 배포 패키지에 `LICENSE.txt`와 `NOTICE.txt`가 있습니다. Apache Arrow가 사용하는 `flatbuffers`에도 Apache-2.0 라이선스가 적용됩니다. [Apache Arrow JS 21.2.0 배포본](https://github.com/apache/arrow-js/releases/tag/v21.2.0)

전이 의존성에는 `tar`와 `minipass` 등 BlueOak-1.0.0 구성요소도 있습니다. 이를 재배포할 경우 라이선스 원문이나 아래 공식 링크를 함께 제공하세요. 그 밖의 전이 및 플랫폼별 선택 의존성은 소스 저장소의 `package-lock.json`에 기록되어 있고, 각 고지 원문은 해당 패키지의 배포본에서 확인할 수 있습니다. [Blue Oak Model License 1.0.0](https://blueoakcouncil.org/license/1.0.0)

## npm 포장과 설치 시 받는 바이너리

World Map의 npm 압축 파일에는 빌드한 JavaScript, 웹 화면, 실행 명령과 공개 문서를 포장합니다. 아래 파일은 npm 의존성 또는 World Map의 대체 파서가 원본 배포처에서 가져옵니다. 표의 파일은 macOS arm64에서 확인한 것입니다.

| 설치된 파일 | 배포 출처와 라이선스 |
| --- | --- |
| `lbugjs.node` | `@ladybugdb/core-darwin-arm64` 0.23.1의 MIT 배포본입니다. World Map은 이미 준비된 `@ladybugdb/core` 모듈이 있으면 사용하고, 새 설치에서는 플랫폼용 패키지의 바이너리를 직접 읽습니다. 두 패키지에 `LICENSE`가 있습니다. [LadybugDB 라이선스](https://github.com/LadybugDB/ladybug/blob/v0.23.1/LICENSE) |
| `koffi.node` | `@koromix/koffi-darwin-arm64` 3.3.8의 사전 빌드입니다. 함께 설치되는 `koffi` 3.3.8이 MIT 원문 `LICENSE.txt`를 제공합니다. [Koffi 라이선스](https://github.com/Koromix/koffi#license) |
| `tree-sitter.node`와 `tree-sitter-swift.node` | `tree-sitter` 0.22.4와 `tree-sitter-swift` 0.7.1의 MIT 사전 빌드입니다. 패키지의 `LICENSE`와 `tree-sitter`에 포함된 `vendor/tree-sitter/lib/src/unicode/LICENSE`에서 원래 고지를 확인할 수 있습니다. [Tree-sitter Node 릴리스](https://github.com/tree-sitter/node-tree-sitter/releases/tag/v0.22.4), [Swift 문법 라이선스 원문](licenses/tree-sitter-swift-0.7.1.txt) |
| `tree-sitter.wasm` | `web-tree-sitter` 0.25.10에 포함된 WASM입니다. 이 패키지에 MIT `LICENSE`가 있습니다. [Tree-sitter 라이선스](https://github.com/tree-sitter/tree-sitter/blob/v0.25.10/LICENSE) |
| `tree-sitter-swift-0.7.1.wasm` | 네이티브 파서를 쓸 수 없을 때 World Map이 `tree-sitter-swift` 0.7.1 릴리스에서 받고 SHA-256을 확인합니다. 해당 MIT 원문은 World Map의 npm 포장에도 실었습니다. [Swift 문법 릴리스](https://github.com/alex-pinkus/tree-sitter-swift/releases/tag/0.7.1), [Swift 문법 라이선스 원문](licenses/tree-sitter-swift-0.7.1.txt) |

Tree-sitter와 Swift 문법의 npm 패키지는 다른 플랫폼용 사전 빌드도 포함합니다. `web-tree-sitter`에는 기본 파일 외에 `lib/`와 `debug/`에 WASM 파일이 있으며, 해당 패키지의 원본 고지를 따릅니다.

Mac arm64의 LadybugDB 바이너리는 OpenSSL 3을 동적으로 참조하고, 원본 빌드에는 정적 의존성이 있습니다. 플랫폼별 바이너리를 직접 동봉하는 배포 방식에서는 해당 바이너리의 내장 또는 동봉 구성요소와 고지 원문을 다시 대조해야 합니다. [LadybugDB 빌드 정의](https://raw.githubusercontent.com/LadybugDB/ladybug/v0.23.1/CMakeLists.txt), [OpenSSL 라이선스](https://openssl-library.org/source/license/index.html)

## 개발과 테스트

| 구성요소 | 버전 | 라이선스 | 원본 고지 |
| --- | --- | --- | --- |
| `@types/node` | 22.20.7 | MIT | `LICENSE` |
| `@types/ws` | 8.18.1 | MIT | `LICENSE` |
| `playwright-core` | 1.56.1 | Apache-2.0 | `LICENSE`, `NOTICE`, `ThirdPartyNotices.txt` |

Node.js와 Git은 실행 및 개발 환경에서 별도로 준비합니다. Chrome은 브라우저 검사에, Codex CLI는 선택적인 대화 기능에 사용합니다. 이 도구는 각각 별도로 설치합니다. [실행 및 개발 환경](README.md#개발-검사)

## 재배포할 때

npm이 의존성 패키지를 내려받고, 실행 중 대체 파서가 필요하면 World Map이 Swift WASM 문법을 받습니다. 외부 구성요소를 배포물에 함께 넣는 경우 해당 버전의 라이선스 원문과 필요한 저작권 및 고지를 배포물에서도 제공하세요. 고지 범위는 실제 배포 파일 목록을 기준으로 판단합니다. [MIT 원문](https://opensource.org/license/mit), [Apache-2.0 재배포 조건](https://www.apache.org/licenses/LICENSE-2.0)
