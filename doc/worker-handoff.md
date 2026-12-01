# 개발 워커 인계 계약

agent-planning·agent-review로 배정과 결과를 전달하는 v2 계약의 정본이다. 구현은 [worker-contracts](../packages/worker-contracts/README.md)에 있다. 인계 API는 메모리 값의 변환·계약 검사·수신 상태 제안을 제공하고, [파일 검증 API](artifact-verification.md)는 실제 참조를 별도로 검사한다. 구현 리뷰는 code-agent의 직접 실행·잠금 수신 경로에 연결했다. 기존 planning hook 연결은 별도 단계다.

## 버전과 해시

| 구분 | 규칙 |
|---|---|
| 요청·결과 v1 | 기존 검증과 해시를 유지. 배정 정보가 없어 수신 검사에는 사용 불가 |
| 요청·결과 v2 | 요청에 binding, 결과에 동일한 binding과 projectId·resultId 필수 |
| 수신 상태 v1 | 별개 저장 형식. revision·identity·status·receipt |
| 기존 sourceInputHash·planHash·treeHash·manifestHash | 기존 문자열 그대로, `sha256:<소문자 16자리 16진수>` |
| 새 inputHash·subjectHash·resultHash | 소문자 64자리 SHA-256. 해시 대상이 서로 다름 |

v1 inputHash는 기존 스키마로 파싱한 객체의 JSON.stringify 결과를 해시한다. v2 inputHash는 **검증된 요청 전체**의 키를 재귀적으로 정렬하고 배열 순서를 유지한 JSON을 UTF-8 SHA-256으로 해시한다. requestHash 함수를 사용한다. 원본 JSON의 공백·키 순서는 포함하지 않으며 sourceRequest 원문은 공백까지 보존한다.

subjectHash는 binding.subject 전체의 정규 JSON 해시다. review 요청·결과의 subjectHash는 이 값과 일치해야 한다. resultHash는 검증된 결과 전체의 정규 JSON 해시다. resultId는 호출자나 실행 어댑터가 한 번 발급해 보존한다. 재전송 시 결과 내용·ID를 바꾸지 않는다.

기존 해시를 잘라내거나 64자리로 채우거나 재계산하지 않는다. 기존 입력 해시는 binding.subject.sourceInputHash, 새 요청 해시는 결과의 inputHash에 각각 담는다.

## binding의 원본

| 필드 | 원본·규칙 |
|---|---|
| owner | code-agent로 고정 |
| workId·target | ActiveWork.id·target 그대로 |
| cycle | ActiveWork.cycle.number. 기존 첫 회차에 cycle이 없으면 1 |
| requirementRevision | 확정된 ActiveWork.request.revision, 1 이상. 없으면 호출자가 기존 이행 절차로 확정해야 하며 변환기는 추측하지 않음 |
| taskId | 계획은 PlanningTask.id. 구현 리뷰는 기존 hook과 같은 review:r{round} |
| dispatchId | 계획은 TaskAttempt.dispatchId 그대로. 구현 리뷰는 아래의 결정적 식별자 |
| attempt | 해당 task의 시도 번호, 1부터 시작. 배열 인덱스라면 호출자가 +1 |
| upstream | master 연결이 없으면 명시적인 null. 있으면 missionId·taskId·attemptId·planVersion 모두 필수 |
| subject | 아래의 역할별 입력·검토 대상 스냅샷 |

upstream의 taskId·attemptId는 master의 식별자이며 내부 taskId·dispatchId와 합치지 않는다. upstream.planVersion은 master의 계획 개정 번호다. ActiveWork.planningVersion의 1은 저장 형식 표지이므로 계획 개정 번호로 사용하지 않는다. 프로젝트 내부 계획의 동일성은 planHash로 확인한다.

bindingFromPlanning은 work·task·attempt의 메모리 투영과 attemptNumber·planHash·upstream을 받는다. 내부 파일을 읽지 않는다. analysis는 requirements, design은 design, plan은 plan 요청으로 매핑한다. critic은 agent-review의 plan 요청이며 planHash가 필수다. explore·impact·synthesis는 현재 외부 배정 대상이 아니다.

| subject.kind | 대상 필드 |
|---|---|
| planning | phase(requirements/design/plan), sourceInputHash, planHash(아직 없으면 null) |
| plan-review | sourceInputHash, planHash |
| implementation-review | round, openedAt, treeHash, planHash, manifestHash, baseCommit |

bindingFromReview는 ReviewRound의 round·at·treeHash·planHash·manifestHash·baseCommit과 실제 관찰한 ReviewerRun의 sessionId·agentId·startedAt을 받는다. openedAt은 ReviewRound.at이다. baseCommit은 40자리 또는 64자리 Git 커밋 해시다.

구현 리뷰에는 기존 dispatch UUID가 없어 work 식별 필드·round·openedAt·관찰 실행 세 필드·attempt의 정규 JSON 해시에 review: 접두사를 붙인다. 같은 실행의 재전송은 같은 값이고, 새 실행·재시도·다시 연 회차는 다른 값이다. 모델이 주장한 실행 ID를 관찰 기록 대신 사용하면 안 된다.

v2의 projectId·requestId와 binding 식별자는 앞뒤 공백을 보정하지 않는다. 결과는 요청의 projectId·requestId·binding을 그대로 반환한다. 과거 결과의 binding을 새 배정으로 바꿔 재사용하면 안 된다.

## 수신 절차

1. code-agent가 현재 배정을 확정하고 v2 요청을 만든다. createDeliveryState(request, revision)으로 최초 pending 상태를 생성해 요청과 함께 보존한다.
2. 현재 배정을 소유한 슬롯에서 상태를 읽는다. 결과의 과거 dispatchId로 옛 상태를 찾아 현재 상태 대신 넘기면 안 된다.
3. prepareAcceptance(request, result, currentState)는 요청·결과 일치, 현재 identity, 취소·교체 상태, 영수증 중복을 확인한다. expectedRevision·expectedStateHash·nextState를 반환하며 입력 상태는 수정하지 않는다.
4. 호출자가 잠금/트랜잭션 안에서 최신 상태를 다시 읽고 assertCurrentDelivery(latest, expectedRevision, expectedStateHash)를 호출한다.
5. 같은 잠금/트랜잭션 안에서 영수증(nextState)과 업무 결과를 원자적으로 저장한다. 대조와 저장 사이에 다른 쓰기가 끼어들면 안 된다.

수신 때마다 요청에서 pending 상태를 만들면 검사가 무력화된다. 상태와 영수증은 재시작 후에도 유지해야 한다. 취소·교체·재배정 시 슬롯의 revision을 증가시키고 이전 영수증은 이력으로 보존한다. 쓰던 슬롯의 revision을 0으로 되돌리지 않는다. 동일 결과를 두 번 준비해도 저장은 한 제안만 통과해야 한다.

accepted는 **결과를 한 번 수신했다**는 뜻이다. needs-context·needs-decision·changes-requested도 수신할 수 있다. 계획 승인·작업 성공·단계 진행은 기존 게이트가 별도로 판정한다. 후속 결과가 필요하면 새 배정 시도를 만든다.

패키지는 잠금·DB·파일 저장을 구현하지 않는다. 호출자의 원자적 저장이 연결되기 전에는 런타임 중복 실행 방지나 장애 복구를 보장하지 않는다.

## 오류

| 코드 | 의미 |
|---|---|
| unsupported-handoff-version | v1 수신 시도 또는 요청·결과 버전 혼용 |
| binding-mismatch | 프로젝트·배정·역할·대상 연결 불일치 |
| input-mismatch | inputHash가 요청 전체와 불일치 |
| stale-request | 요청·결과가 서로 맞더라도 현재 identity와 불일치 |
| inactive-dispatch | cancelled 또는 superseded 배정 |
| duplicate-result | 같은 resultId·결과 해시를 이미 수신 |
| conflicting-result | 수신한 결과와 ID 또는 내용이 다름 |
| concurrent-update | 준비 이후 저장 직전 상태 변경 |
| revision-exhausted | 안전한 정수 범위를 넘는 revision |

구조 오류·미지원 스키마 버전은 CLI에서 invalid-contract다. 중복은 재적용하지 않고, 충돌 결과는 이미 저장된 결과를 덮어쓰지 않는다. 오래된 결과를 최신 배정으로 다시 라벨링하지 않는다.

## 제공 범위

공통 인계 API는 계약 값을 검사한다. 별도 [파일 검증 API](artifact-verification.md)는 호출자의 정책에 따른 실제 파일·경로·개정·바이트 해시를 대조한다. 독립 [호스트 실행 API](worker-execution.md)는 검증한 바이트를 모델에 전달하고 세션·턴을 관찰한다. 계획 결과의 문서 변환·독립 묶음 발행은 [계획 산출물 계약](../../agent-planning/docs/publication.md)을 따른다. 실행 주체의 암호학적 인증과 planning 저장·게이트 연결은 후속 작업이다. 구현 리뷰는 [외부 리뷰 연결](review-worker.md)의 직접 실행·잠금 수신 경로로 기존 지적·게이트에 연결한다. 해시는 서명이나 권한 증명이 아니다. agent-knowledge ItemRef의 출처 매핑도 별도로 다룬다.
