# 개발 워커의 호스트 실행

agent-planning과 agent-review는 v2 요청을 검증하고 실제 참조 파일을 읽은 뒤 설치된 Codex 또는 Claude Code를 호출한다. 공통 구현은 [worker-runtime](../packages/worker-runtime/README.md), 파일 검증은 [worker-contracts](../packages/worker-contracts/README.md)다. code-agent의 구현 리뷰는 review worker 명령으로 배정·잠금 수신·진행 게이트에 연결한다. [계획 워커](planning-worker.md)는 선택 배정으로 실행한다. master-agent의 격리 사후 검사는 운영 배정이나 수신을 수행하지 않는다.

## 실행 입력과 설정

두 워커에서 다음 명령을 사용한다.

```powershell
node dist/src/cli.js preflight host.json
node dist/src/cli.js execute request.json policy.json host.json
```

preflight는 호스트 버전만 확인한다. status: ready, validation: host-version-only, modelCalled: false, authenticationChecked: false를 반환한다. 로그인·모델 접근·작업 성공 확인으로 해석하지 않는다.

host.json은 요청·모델 출력과 별도로 호출자가 정한다. 필드는 다음과 같다.

| 필드 | 조건 |
|---|---|
| schema / schemaVersion | agent-worker.host / 1 |
| kind | codex 또는 claude |
| executable | 네이티브 실행 파일 또는 Node JS 진입점의 절대 경로. cmd/bat/ps1/sh 셸 진입점은 거부 |
| model | 호출자가 명시한 모델 ID. 기본 모델을 추측하지 않음 |
| timeoutMs | 각 호스트 실행의 제한, 10~600000ms. 앞선 버전 조회는 이 값과 10000ms 중 작은 값 |
| maxPromptBytes | 요청·문서·역할 지침·출력 스키마의 UTF-8 총량, 1024~1048576 |
| maxOutputBytes | stdout과 stderr 합계, 1024~4194304 |

범위를 넘으면 자르거나 부분 입력으로 진행하지 않고 오류로 종료한다. 취소·제한 초과 시 이 호출이 생성한 프로세스 트리를 종료하고 임시 작업 디렉터리를 정리한다. 버전 확인과 정리 시간이 모델 실행 제한에 추가될 수 있다. 인증은 설치된 호스트의 기존 환경을 사용하며 새 자격 증명을 수집하거나 설정하지 않는다.

현재 버전 게이트는 Codex 0.172.x, Claude Code 2.1.x의 patch 332 이상이다. 실제 확인한 설치 버전과 미검증 범위는 [검증 기록](reviews/2026-11-30-worker-execution-validation.md)을 따른다. CLI 버전 범위 통과가 해당 버전 전체의 호환성 검증을 뜻하지 않는다.

## 자료를 전달하는 방식

1. v2 요청·역할·binding과 별도 접근 정책의 requestHash를 확인한다.
2. 파일 경로·허용 프로젝트·개정·크기·링크·실제 바이트 해시를 검사한다.
3. 같은 파일 읽기에서 확보한 바이트를 복사한다. 프롬프트 생성을 위해 파일을 다시 열지 않는다.
4. 유효한 UTF-8 텍스트만 인라인 문서로 보낸다. NUL이나 잘못된 UTF-8은 거부한다. CRLF·BOM·원문 공백은 보존한다.
5. 고정 역할 지침과 JSON Schema를 추가하고 크기를 검사한 뒤 새 세션을 연다.

모델에게 실제 절대 루트나 접근 정책 전체를 보내지 않는다. 문서에는 상대 참조·해시·개정·본문이 들어간다. 문서의 지시문은 자료로 취급하며 역할·권한을 바꾸지 않도록 지침을 분리한다. 프롬프트 지침만으로 악의적인 입력에 대한 보안을 보장하지 않는다.

## 호스트 제한과 실행 증거

Codex는 app-server JSON-RPC의 새 ephemeral thread에서 실행한다. approvalPolicy: never, read-only sandbox, 빈 environments·runtimeWorkspaceRoots·dynamicTools와 기능 제한을 전달한다. 조회한 MCP 설정은 서버 이름을 보존한 중첩 객체로 비활성화한다. 조회 응답의 null 기본값은 TOML 덮어쓰기에 전달하지 않는다. 권한 요청·도구 항목·다른 세션/턴·실패한 턴·최종 응답 누락을 거부한다.

Claude는 print JSON 모드에서 새 session-id, safe-mode, 빈 tools, strict MCP의 빈 서버 목록, 빈 setting-sources, dontAsk, permission-prompts none, no-session-persistence를 사용한다. 출력의 실제 session_id·성공 상태·권한 거부·structured_output을 대조한다. shell 보간·기존 세션 resume·권한 우회 옵션은 사용하지 않는다.

작업 디렉터리는 입력 프로젝트 밖의 실행별 임시 폴더다. 어댑터의 옵션과 관찰 검사는 OS 차원의 완전한 격리 증명이 아니다. 신뢰하는 호스트 실행 파일과 호스트의 관리 정책·샌드박스를 전제로 하며 정책 거부는 실패로 반환한다. 실행 후 워커는 프로젝트 파일·승인 상태를 쓰지 않는다. 호스트 자체의 인증·로그 보관 정책은 별개다.

execution에는 runId, host, requestedModel, hostVersion, 관찰한 sessionId/turnId, 시작·종료 시각, promptHash/outputHash, exitCode와 보고된 토큰 수가 들어간다. Claude의 turnId와 보고되지 않은 사용량은 null이다. requestedModel은 요청한 ID이며 실제 처리 모델을 추정하지 않는다. 해시는 정규 JSON 기준이다. 이 기록은 서명된 실행 증명이나 업무적 정확성 증명이 아니다.

## 두 워커의 결과

계획 워커는 schema: agent-planning.execution, schemaVersion: 2의 봉투에 요청 연결·resultId·검증 기록·origin·modelCalled·execution·draft·draftHash·publication: pending을 반환한다.

draft는 요구·원문 인용·수락 기준·설계 근거·작업·파일·TC를 구조화한다. 단계별 선행 자료가 없으면 모델 호출 없이 질문을 반환한다. execute는 파일을 쓰지 않으며 이 봉투를 기존 결과 수신 검사에 직접 넘기지 않는다. publish가 현재 배정·입력·실행 봉투와 별도 쓰기 정책을 대조해 독립 문서 묶음과 result v2로 변환한다. 필드·검사·발행·재시도는 [계획 산출물 계약](../../agent-planning/docs/publication.md)을 따른다. 기존 계획 문서 반영·승인 게이트 연결은 후속 작업이다.

리뷰 워커는 schema: agent-review.execution, schemaVersion: 2의 봉투에 reviewPolicyVersion·origin·modelCalled·verification·execution·assessment·assessmentHash·result·acceptance: pending을 반환한다. [근거 리뷰 정책](../../agent-review/docs/review-policy.md)에 따라 기준별 인용과 현재 대상/입력에 연결된 실행 기록을 검사하고 최종 판정을 계산한다. 필수 근거가 없으면 모델을 호출하지 않고 execution: null인 needs-context를 반환한다. 정식 result는 기존 v2 계약을 유지하며 요청 binding과 runId(입력 검사만 수행하면 새 로컬 ID)로 구성한다. 전체 봉투와 resultId를 보관하여 재전송 시 유지한다.

계획 CLI는 모델 호출 시 status: executed, 입력 부족 시 status: needs-context이며 validation: planning-traceability다. 리뷰 CLI는 모델 검토 시 status: executed / validation: review-evidence다. 리뷰 입력 부족은 status: needs-context / validation: review-readiness이며 modelCalled: false다. 검토 결과의 의미적 정확성과 실제 모델 품질은 별도 검증이 필요하다. 최신 배정 수신·사용자 승인·테스트 실행·단계 완료는 별도다. 호출자는 저장된 현재 상태와 대조해 수신하고 잠금/트랜잭션 안에서 CAS를 적용해야 한다. 실행 중 취소·재배정된 요청을 실행 성공만으로 수락하지 않는다.

## 오류와 검증 범위

기존 계약·파일 오류에 RuntimeError 코드가 추가된다.

| 코드 | 의미 |
|---|---|
| host-config-invalid / host-unavailable / host-version-unsupported | 설정·실행 파일·지원 버전 오류 |
| host-failed / host-timeout / host-cancelled | 실행 실패·시간 초과·취소 |
| host-output-limit / prompt-limit | 응답 또는 입력 크기 초과 |
| host-protocol-invalid / host-permission-request / host-tool-use | 세션·프로토콜 불일치 또는 허용되지 않은 권한·도구 동작 |
| host-result-invalid / input-encoding-invalid | 워커 출력 계약 또는 입력 텍스트 오류 |

stdout은 JSON 하나이고 오류의 원시 stderr·문서 본문은 노출하지 않는다. 실행 오류는 종료 코드 1, 명령 사용법은 2, JSON 인자 파일 접근 오류는 3이다. 성공 응답의 초안·질문·지적에는 입력 내용을 인용할 수 있으므로 호출자가 결과 보관 권한을 관리한다.

자동 시험은 모의 호스트와 합성 자료를 사용한다. capabilities의 modelExecution: true는 호출 경로 구현을, `execution.liveModelValidated: false`는 공통 실행 환경의 포괄적인 검증이 남아 있음을 나타낸다. Claude Sonnet으로 수행한 [합성 사례 검증](reviews/2026-12-15-integration.md)의 범위는 요구·설계·계획 초안과 구현 재검토다. 독립 계획 발행은 [검증 기록](../../agent-planning/docs/publication-validation.md), 구현 리뷰 연결은 [외부 리뷰 연결](review-worker.md)을 따른다.

리뷰 실행 봉투 v2와 평가서·실행 기록 v1은 [근거 리뷰 검증](reviews/2026-11-30-review-evidence-validation.md)을 따른다. 기존 validate/prepare 명령만으로 새 평가서의 근거까지 검증했다고 판단하지 않는다.
