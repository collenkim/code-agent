# 외부 계획 워커

`planning worker <작업 ID>`는 준비된 analysis·design·plan 작업을 agent-planning으로, critic 작업을 agent-review로 배정한다. 실행·수신 검증을 거쳐 문서 또는 검토 결과를 저장하며 기존 배정 한도와 선행 조건을 사용한다. 기본 `planning advance`는 기존 담당을 호출하며, 외부 실행은 이 명령으로 명시적으로 선택한다.

## 설정과 사용

사용자 스토어의 `agent-planning.json`에 신뢰하는 CLI·호스트·모델을 지정한다. 기본 위치는 `~/.code-agent/agent-planning.json`이다. 설정과 실행 파일은 대상 프로젝트 밖의 일반 파일이어야 한다. 프로젝트 문서나 모델 결과가 실행 경로·모델을 바꿀 수 없다.

```json
{
  "schema": "code-agent.agent-planning",
  "schemaVersion": 1,
  "cli": "C:/tools/agent-planning/dist/src/cli.js",
  "host": {
    "schema": "agent-worker.host",
    "schemaVersion": 1,
    "kind": "codex",
    "executable": "C:/tools/codex/codex.exe",
    "model": "사용자가-선택한-모델",
    "timeoutMs": 300000,
    "maxPromptBytes": 1048576,
    "maxOutputBytes": 1048576
  }
}
```

경로와 모델은 설치 환경에 맞춘다. `kind`는 `codex` 또는 `claude`다. 호스트의 실행·버전 조건은 [공통 실행 계약](worker-execution.md)을 따른다.

critic은 같은 구조의 `~/.code-agent/agent-review.json`을 읽는다. `schema`는 `code-agent.agent-review`, `cli`는 agent-review의 CLI 경로다. [구현 리뷰](review-worker.md)와 이 설정을 공유하며 매 실행은 독립 세션이다. 두 호스트를 설치한 프로젝트에서는 critic 설정의 `host.kind`가 현재 메인 호스트와 같아야 한다. 교차 검토는 실제 critic 실행 호스트의 반대 호스트가 맡는다. 메인 호스트를 바꿨더라도 이 기준은 유지하며 교차 명령은 critic을 실행한 메인 호스트에서 진행한다.

```text
code-agent planning prepare
code-agent planning worker analysis
code-agent planning result analysis
code-agent planning cancel analysis
code-agent planning worker recover analysis
code-agent planning worker critic
```

ID는 prepare로 등록한 현재 단계의 작업 ID를 사용한다. 이미 현재 입력으로 완료된 작업은 재사용한다. 실행 중인 배정은 다시 호출하지 않는다. `cancel`은 수신을 취소해 늦은 결과를 거부하며 실행 중인 자식 프로세스를 즉시 종료하는 명령은 아니다. 호스트 시간 제한은 실행 감독기가 적용한다.

## 입력·수신·문서 반영

`다음`에 계획 문서 반영 대기가 표시되면 실행 종료와 문서 변경을 확인하고 안내된 `planning worker recover <ID>`로 복원한다. 외부 계획 실패는 수신 전 오류다. 입력·설정을 확인하고 `planning advance`에서 재배정 방법과 남은 횟수를 확인한다.

계획 발행 전 작업 배정 검사에서 오류가 발생하면 기존 코드에 작업 ID와 원인을 덧붙인다. 예를 들어 `planning-reference-invalid · T2 파일 소유 중복`이면 T2에 배정한 파일 중 다른 작업도 맡은 파일을 확인한다. `T2 선행 작업 순서 역전`이면 T2의 의존 대상을 먼저 배치한다. 서로 다른 파일을 맡는 두 작업은 한 테스트를 공유할 수 있다.

[계획 오류 응답](../../agent-planning/docs/contracts.md#연동-계획-오류)에서 코드와 일치하는 네 사유와 32자 이내의 작업 ID만 읽는다. 설명 원문과 파일 경로는 가져오지 않는다. 추가 필드가 없거나 형식이 맞지 않으면 기존 오류 코드만 남긴다.

외부 계획 워커가 제공하는 `reviewQuestions`와 `reviewQuestionsTruncated`는 형식을 확인해 계획 시도에 보관한다. 수신 완료와 복구 출력에서 요구 ID·인용 위치·관련 기준과 누락 가능성이 있는 조건을 확인한다. 이 목록은 검토 보조용이며 업무 질문, 승인, 단계 이동을 자동 생성하지 않는다. 두 필드를 제공하지 않는 이전 버전의 응답도 수신할 수 있다.

배정 잠금 안에서 기존 입력 목록, 지시서, 정책, 답변, 호스트 지침과 선행 결과를 고정한다. 작성 워커 요청의 sourceRequest는 확정 지시서의 REQ/DONE/CON 원문을 순서대로 연결한 문자열이다. 지시서 파일 전체도 입력에 보존한다. 원본 경로에서 유도한 안정적인 참조 ID를 사용해 다음 단계에서도 선행 초안의 인용을 유지한다. 검증된 선행 워커 초안은 구조화 입력으로 이어받는다.

스냅샷과 발행 묶음은 `.code-agent/work/<ID>/planning-worker/<dispatchId>/` 아래에 둔다. 모델은 고정 입력만 받고 프로젝트 파일을 직접 수정하지 않는다. 입력 한도는 합계 1 MiB이며 초과 시 실패한다.

실행과 발행 검증 뒤 계획 잠금 안에서 작업·개정·회차·master 연결·선행 결과·설정·원본 바이트·수신 revision/hash를 다시 대조한다. 현재 배정만 영수증을 받을 수 있다. native 담당의 시작·완료 hook은 외부 배정을 완료하거나 고아로 바꾸지 않는다.

완료 문서는 `preparePlanningWorkerDocuments`로 출처 ID를 연결하고 기존 문서 게이트를 통과해야 한다. analysis는 01, design은 03·04, plan은 plan.json·07만 쓴다. 미결 결과는 질문에 코드가 Q 번호와 Origin을 부여하고 needs-input으로 저장한다. 질문의 구조 필드 삽입은 거부한다.

영수증·변환 해시·반영할 내용을 planning 상태에 먼저 저장한 뒤 문서를 쓴다. 모든 문서와 입력을 다시 확인한 후에만 완료 결과·출력 해시를 기록한다. 여러 파일의 OS 쓰기가 한 번에 원자적인 것은 아니다. 중간 실패 시 상태는 running/applying으로 남아 후속 게이트를 막는다.

`worker recover <ID>`는 모델을 다시 호출하지 않고 같은 영수증의 남은 문서를 반영한다. 파일이 반영 전 바이트 또는 수신한 내용과 같을 때만 진행하므로 중복 질문을 만들거나 다른 편집을 덮어쓰지 않는다. 원본·맥락·대상 문서가 달라졌으면 복구를 거부한다. 이때 운영자가 변경 내용을 확인해 충돌을 해소해야 한다. 반영 대기 중 취소·재배정은 먼저 복구하도록 막는다.

## 독립 critic 수신

critic은 현재 계획의 승인 해시와 배정 입력 해시를 `plan-review` 대상에 묶는다. 검토 기준은 기존 ca-critic의 요구 원문·영향 경로·설계 일치·테스트 실행 가능성·미결 정책과 각 AC다. 재검토에는 직전 지적을 맥락으로 전달하되 현재 파일의 원문 인용으로 다시 확인한다.

agent-review의 `prepare-dispatch` → `execute` → `prepare-execution-acceptance`를 호출하며 발행·계획 문서 쓰기는 하지 않는다. 전체 실행 봉투 해시를 수신 영수증에 묶고 평가서·파생 결과를 `worker.review`에 보존한다. 기준별 근거와 지적은 원래 파일·줄로 연결한다. 생성 맥락을 지적의 원문 근거로 쓰거나 원문 인용이 일치하지 않으면 수신을 거부한다.

blocking 지적은 기존 계획 게이트를 막고 advisory는 권고로 남긴다. needs-context는 코드가 질문 번호·Origin을 부여해 needs-input으로 저장하며 함께 온 지적도 보존한다. 필수 자료 부족은 모델 호출 없이 질문으로 받는다. 질문 반영 중 실패하면 같은 영수증으로 복구한다. no-findings는 검토 완료일 뿐 승인 권한이 아니다.

02 영향 분석·교차 검토·계획 제출·사람 승인·단계 이동은 기존 절차를 따른다. [작성 워커의 합성 사례](reviews/2026-12-15-integration.md)는 실제 모델로 확인했다. 독립 critic의 실제 모델 품질과 운영 중 강제 종료·전원 장애는 [critic 검증 기록](reviews/2026-12-02-planning-critic-validation.md)의 NOT_RUN 범위다.
