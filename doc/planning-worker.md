# 외부 계획 워커

`planning worker <작업 ID>`는 준비된 analysis·design·plan 작업을 agent-planning으로 배정하고, 실행·발행·문서 검사를 거친 결과를 저장한다. 기존 배정 한도와 선행 조건을 사용한다. 기본 `planning advance`는 기존 담당을 호출하며, 외부 실행은 이 명령으로 명시적으로 선택한다.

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

```text
code-agent planning prepare
code-agent planning worker analysis
code-agent planning result analysis
code-agent planning cancel analysis
code-agent planning worker recover analysis
```

ID는 prepare로 등록한 현재 단계의 작업 ID를 사용한다. 이미 현재 입력으로 완료된 작업은 재사용한다. 실행 중인 배정은 다시 호출하지 않는다. `cancel`은 수신을 취소해 늦은 결과를 거부하며 실행 중인 자식 프로세스를 즉시 종료하는 명령은 아니다. 호스트 시간 제한은 실행 감독기가 적용한다.

## 입력·수신·문서 반영

배정 잠금 안에서 기존 입력 목록, 지시서, 정책, 답변, 호스트 지침과 선행 결과를 고정한다. 요청의 sourceRequest는 확정 지시서의 REQ/DONE/CON 원문을 순서대로 연결한 문자열이다. 지시서 파일 전체도 입력에 보존한다. 원본 경로에서 유도한 안정적인 참조 ID를 사용해 다음 단계에서도 선행 초안의 인용을 유지한다. 검증된 선행 워커 초안은 구조화 입력으로 이어받는다.

스냅샷과 발행 묶음은 `.code-agent/work/<ID>/planning-worker/<dispatchId>/` 아래에 둔다. 모델은 고정 입력만 받고 프로젝트 파일을 직접 수정하지 않는다. 입력 한도는 합계 1 MiB이며 초과 시 실패한다.

실행과 발행 검증 뒤 계획 잠금 안에서 작업·개정·회차·master 연결·선행 결과·설정·원본 바이트·수신 revision/hash를 다시 대조한다. 현재 배정만 영수증을 받을 수 있다. native 담당의 시작·완료 hook은 외부 배정을 완료하거나 고아로 바꾸지 않는다.

완료 문서는 `preparePlanningWorkerDocuments`로 출처 ID를 연결하고 기존 문서 게이트를 통과해야 한다. analysis는 01, design은 03·04, plan은 plan.json·07만 쓴다. 미결 결과는 질문에 코드가 Q 번호와 Origin을 부여하고 needs-input으로 저장한다. 질문의 구조 필드 삽입은 거부한다.

영수증·변환 해시·반영할 내용을 planning 상태에 먼저 저장한 뒤 문서를 쓴다. 모든 문서와 입력을 다시 확인한 후에만 완료 결과·출력 해시를 기록한다. 여러 파일의 OS 쓰기가 한 번에 원자적인 것은 아니다. 중간 실패 시 상태는 running/applying으로 남아 후속 게이트를 막는다.

`worker recover <ID>`는 모델을 다시 호출하지 않고 같은 영수증의 남은 문서를 반영한다. 파일이 반영 전 바이트 또는 수신한 내용과 같을 때만 진행하므로 중복 질문을 만들거나 다른 편집을 덮어쓰지 않는다. 원본·맥락·대상 문서가 달라졌으면 복구를 거부한다. 이때 운영자가 변경 내용을 확인해 충돌을 해소해야 한다. 반영 대기 중 취소·재배정은 먼저 복구하도록 막는다.

02 영향 분석·critic·교차 검토·계획 제출·사람 승인·단계 이동은 기존 절차를 따른다. 외부 critic 자동 연결은 후속 작업이다. 실제 모델 품질과 운영 중 강제 종료·전원 장애는 [검증 기록](reviews/2026-12-01-planning-worker-validation.md)의 NOT_RUN 범위다.
