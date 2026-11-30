# 워커 참조 파일 검증

[인계 계약](worker-handoff.md)의 v2 요청·결과에 실제 파일 검증을 추가한다. 공통 구현은 packages/worker-contracts/src/artifacts.ts이며, 두 워커는 같은 검증기를 사용한다. 기존 validate 명령과 prepare-acceptance는 계속 계약만 검사한다.

## 호출자가 제공하는 정책

정책은 요청·결과와 별도로 전달하는 신뢰 입력이다. code-agent 또는 실행 호스트가 사용자에게 허용받은 범위에서 발급한다. 모델이 반환한 루트·허용 목록을 정책으로 채택하지 않는다. 정책 JSON을 저장한다면 워커가 수정할 수 없는 위치에서 관리한다. CLI는 명시적으로 전달한 정책을 신뢰하며 자체 인증·정책 발급은 하지 않는다.

```json
{
  "schema": "agent-worker.artifact-policy",
  "schemaVersion": 1,
  "requestHash": "<v2 요청 전체의 64자리 SHA-256>",
  "limits": { "maxFileBytes": 8388608, "maxTotalBytes": 33554432 },
  "projects": [{
    "projectId": "sample-project",
    "root": "<이 프로젝트의 실제 절대 경로>",
    "inputs": [
      { "path": "docs/requirements.md", "type": "file", "revision": "snapshot-1" }
    ],
    "outputs": [
      { "path": "staging/plan", "type": "directory", "revision": "draft-1" }
    ]
  }]
}
```

이 JSON은 필드 설명용이다. 자리표시자를 포함한 정책은 사용할 수 없다. 실제 파일로 실행하는 예제는 두 워커의 examples/artifacts/verify.mjs에 있다.

- requestHash는 requestHash(request)와 같아야 한다. 요청 내용·배정이 바뀌면 정책도 다시 발급한다.
- projects는 프로젝트 ID별 루트와 허용 경로다. 등록되지 않은 프로젝트는 거부한다. 입력은 명시적으로 허용한 다른 프로젝트의 문서도 참조할 수 있다.
- inputs는 읽을 입력, outputs는 수신할 산출물의 별도 허용 목록이다. 입력을 읽을 권한으로 산출물을 제출할 수 없다. outputs도 검사 중에는 읽기만 하며 파일 작성 권한을 부여하지 않는다.
- type: file은 그 파일만, directory는 해당 경로와 하위 경로를 허용한다. 허용 경로는 대소문자까지 일치해야 하며, 디렉터리 범위는 슬래시 경계로 비교한다. Windows에서도 허용 목록의 대소문자를 자동 확장하지 않는다. 디렉터리의 "."은 프로젝트 전체를 명시적으로 허용할 때만 쓴다.
- revision은 호출자가 허용한 스냅샷·개정 식별자와 정확히 대조한다. Git 커밋 존재나 해당 커밋의 blob을 조회하는 기능은 아니다. 호출자가 개정과 스냅샷을 연결해야 한다.
- 파일당 한도는 최대 64 MiB, 합계는 최대 256 MiB다. 입력과 산출물 모두 합계에 포함한다. 각 목록은 최대 1,000개다. 허용 목록·한도·스냅샷은 현재 요청에 필요한 만큼 발급한다.

## 검사 순서

1. v2 요청·결과의 형식과 연결을 확인한다. 수신 준비 명령은 현재 배정·중복·취소도 파일 접근 전에 확인한다.
2. 정책의 요청 해시와 모든 참조의 프로젝트·방향·경로·개정 허용 여부를 먼저 검사한다.
3. 프로젝트 루트가 별칭 없는 실제 절대 디렉터리인지 확인한다. 파일시스템 최상위 루트는 프로젝트 루트로 받지 않는다.
4. 각 경로 조각을 lstat으로 확인한다. 심볼릭 링크·junction은 내부를 가리켜도 거부한다. 일반 파일만 허용하고 하드 링크도 거부한다. realpath로 실제 경로와 루트 포함 관계를 대조한다.
5. 읽기 전용으로 파일을 열어 실제 바이트를 스트리밍 SHA-256으로 계산한다. BOM·줄바꿈·인코딩을 변환하지 않는다. OS 읽기 오류와 크기 한도 초과를 거부한다.
6. 열린 파일의 식별자·크기·수정 시각·변경 시각, 경로 구성 디렉터리의 식별자를 전후에 비교한다. 전체 검사가 끝날 때 먼저 읽은 파일들도 다시 확인한다.

경로에는 절대 경로·상위 이동·역슬래시·빈 조각·콜론/ADS·제어 문자·Windows 장치 이름·후행 점/공백을 허용하지 않는다. 기존 v1/v2 형식 검사가 허용했던 경로라도 실제 파일 검사에서 더 엄격하게 거부할 수 있다.

## API와 CLI

공통 모듈은 @code-agent/worker-contracts/artifacts에서 가져온다. verifyArtifactSets는 낮은 수준의 파일 검사이며 일반 소비자는 각 워커의 API를 사용한다.

| API | 검사 대상 |
|---|---|
| verifyRequestArtifacts(request, policy) | 요청의 모든 입력 참조 |
| verifyResultArtifacts(request, result, policy) | 요청 입력과 결과 연결. planning은 결과 산출물도 검사, review는 지적이 참조하는 입력 목록 전체 검사 |
| prepareVerifiedAcceptance(request, result, currentState, policy) | 현재 배정·결과 연결·입력·산출물을 함께 검사한 수신 제안 |

```text
verify-request <request.json> <policy.json>
verify-result <request.json> <result.json> <policy.json>
prepare-verified-acceptance <request.json> <result.json> <delivery-state.json> <policy.json>
```

verify 명령은 status: verified, validation: artifact-content를 반환한다. 수신 제안은 status: eligible, validation: delivery-and-artifact-content다. 파일과 상태를 쓰지 않는다. 오류 종료 코드는 참조 검증 실패 1, 사용법 2, 명령 인자로 지정한 JSON 파일 접근 실패 3이다.

verification에는 요청·정책 해시, 입력·산출물별 참조와 확인한 바이트 수가 포함된다. 파일 본문·프로젝트 절대 경로는 반환하지 않는다. 이 객체는 서명된 영수증이 아니므로 워커가 제출한 verification을 믿고 파일 재검사를 생략하지 않는다.

## 오류 코드

| 코드 | 의미 |
|---|---|
| artifact-policy-mismatch | 다른 요청에 발급된 정책 |
| artifact-project-denied | 등록되지 않은 프로젝트 |
| artifact-scope-denied | 입력/산출물 허용 경로 밖 |
| artifact-revision-denied | 허용되지 않은 개정 |
| artifact-path-invalid | 비정규 상대 경로·경로 별칭 |
| artifact-root-invalid | 루트가 디렉터리가 아니거나 별칭·파일시스템 최상위 루트 |
| artifact-missing | 파일 또는 상위 디렉터리 없음 |
| artifact-unreadable | OS 읽기 실패 |
| artifact-not-file | 일반 파일이 아님 |
| artifact-link-denied | 심볼릭 링크·junction·실제 경로 별칭 |
| artifact-hardlink-denied | 하드 링크 파일 |
| artifact-changed | 검사 중 파일·경로 변경 감지 |
| artifact-too-large | 파일 크기 한도 초과 |
| artifact-budget-exceeded | 전체 읽기 크기 한도 초과 |
| artifact-hash-mismatch | 실제 바이트 해시 불일치 |

구조가 잘못된 정책은 CLI에서 invalid-contract다. 접근 실패의 원시 OS 오류·절대 경로·파일 본문은 오류 응답에 복사하지 않는다.

## 적용 범위와 실행 호스트의 책임

이 검사는 호출 시점의 참조와 파일을 대조한다. 문서의 업무적 정확성, 요구 충족, 실제 테스트 실행 여부, 리뷰어 신원을 입증하지 않는다. 접근 정책과 OS 읽기 권한도 별개다.

호출자는 워커가 임의로 바꿀 수 없는 고정 스냅샷에서 검증하고 그 스냅샷을 실행·수신까지 유지해야 한다. Node의 이식 가능한 파일 API는 전체 디렉터리 탐색과 읽기를 하나의 원자적 작업으로 묶지 않는다. 전후 검사로 변경을 감지하지만 적대적인 동시 경로 교체를 차단하는 OS 샌드박스는 아니다. 읽은 뒤 경로를 다시 열거나 검증 뒤 파일을 바꾸면 이전 결과를 재사용하지 말고 재검사한다.

소비·수신 시점에는 보호된 현재 정책을 스키마로 파싱한 정규 해시(contentHash)와 verification.policyHash도 대조한다. 정책을 바꾸거나 회수했다면 이전 검증 결과를 적용하지 않는다.

실제 호스트가 같은 스냅샷을 소비하는 연결, 쓰기 격리, 정책 발급·보관, 실행 신원 확인은 후속 실행 어댑터 작업이다. 수신 상태 저장은 기존 인계 계약의 잠금·CAS·원자적 저장 책임을 그대로 따른다. agent-knowledge ItemRef의 출처 변환도 아직 포함하지 않는다.

## 실행 입력 캡처

captureVerifiedInputs는 검증 중 해시한 바이트를 함께 반환하는 호스트 전용 API다. 파일을 다시 열지 않고 같은 읽기의 내용을 복사하며 별도 총량 제한(최대 16MiB)을 적용한다. 일반 verify API와 CLI는 계속 본문·절대 루트를 반환하지 않는다. [호스트 실행 계약](worker-execution.md)의 UTF-8 검사·프롬프트 한도가 추가된다. 캡처 이후 파일 변경은 보관된 바이트를 바꾸지 않지만 수신 시 최신 배정·대상 검증은 여전히 필요하다.
