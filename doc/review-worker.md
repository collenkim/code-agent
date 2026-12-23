# 외부 구현 리뷰 연결

code-agent가 현재 review 회차를 agent-review에 배정하고 결과를 기존 지적 표와 게이트에 연결한다. 계획 critic은 [외부 계획 워커](planning-worker.md)의 선택 경로를 사용하며 교차 리뷰는 기존 절차를 따른다. [실제 모델의 수정 전후 검토](reviews/2026-12-15-integration.md)는 합성 주문의 소유자 검사 사례에 한정한다.

## 설정과 실행

보충 자료를 제출한 재시도가 실패해도 `review worker status`의 최상위 배정 ID와 오류는 최신 시도를 가리킨다. `pendingContext`의 배정·프로젝트 ID, 질문과 기준은 같은 회차의 미해결 요청을 가리킨다. 사용자 설정에는 이 요청의 `supplementalFile`과 질문 ID를 사용한다. 후속 리뷰가 수신되면 해결된 요청은 사라진다.

공통 계약 → worker-runtime → agent-review 순서로 빌드한다. code-agent의 배포 패키지에 형제 저장소를 포함하지 않는다. 로컬에 설치한 agent-review CLI를 개인 설정으로 지정한다.

프로젝트 밖 `~/.code-agent/agent-review.json` 예시:

```json
{
  "schema": "code-agent.agent-review",
  "schemaVersion": 1,
  "cli": "C:/IdeaProjects/agent-review/dist/src/cli.js",
  "host": {
    "schema": "agent-worker.host",
    "schemaVersion": 1,
    "kind": "codex",
    "executable": "C:/absolute/path/codex.exe",
    "model": "explicit-model-id",
    "timeoutMs": 540000,
    "maxPromptBytes": 1048576,
    "maxOutputBytes": 1048576
  }
}
```

실제 설치 경로와 사용할 모델로 바꾼다. 교차 검증(both) 프로젝트는 메인 호스트 세션 안에서 같은 kind로 독립 리뷰를 실행하고 기존 교차 리뷰가 다른 호스트를 맡는다. Claude는 kind를 claude로 하고 해당 실행 파일·모델을 정한다. 설정·CLI·호스트 실행 파일은 프로젝트 밖 일반 파일이어야 한다. 설정을 읽는 CODE_AGENT_HOME은 기존 개인 저장소/시험 격리 규약을 따른다. 모델 명령으로 설정 경로·실행 파일·수신 파일을 지정할 수 없다.

```text
code-agent review
code-agent review worker
code-agent review worker status
code-agent review worker cancel <배정 ID>
code-agent review worker recover <배정 ID>
```

설정이 있으면 회차 출력과 ca-review가 외부 실행 경로를 안내한다. worker는 실제 모델을 호출할 수 있다. 직접 실행한 자식 프로세스의 응답만 받으며 임의 결과 파일을 import하는 명령은 없다. status는 질문·오류·배정 ID를 표시한다. 취소는 수신을 무효화하며 이미 실행 중인 자식은 설정된 기한 안에서 종료된다. 프로세스 중단 후 남은 running도 cancel로 끝내고 호출 한도 안에서 재배정한다. recover는 이미 저장한 수신 결과로 문서만 복원하며 실행·수신을 반복하지 않는다.

## 입력과 수신

- 확정 지시서, 01~04·07, 승인 계획 JSON, POLICY 네 종류, 계획 파일 전체와 현재 check/test 증거를 캡처한다. 삭제 파일은 기준 커밋의 내용을 diff 자료로 전달한다.
- 수락 기준 ID별 TC를 실제 testCases·현재 검증 회차의 명령/결과에 연결한다. 실행 내역은 `review-context`에 한 번만 담는다. 각 TC의 summary는 `runIds`로 공통 내역을 가리킨다. 미실행·미확인은 PASS로 바꾸지 않는다.
- 파일당·전체 1 MiB 상한, 일반 파일만 허용, 링크·junction·hardlink 거부, 캡처 전후 및 수신 직전 원본 대조를 적용한다. 워커는 같은 스냅샷 바이트와 해시를 다시 검사한다.
- 배정·입력·정책·실행 봉투는 `.code-agent/work/<ID>/review-worker/<UUID>/`에 보관한다. 회차의 reviewers[].worker가 현재 수신 슬롯이다. STATE_SCHEMA는 31이다. 기준·TC·자료는 각각 256개, command와 summary는 각각 8192자까지다. 워커가 `promptBytes`를 반환하면 지침과 출력 스키마를 포함한 입력 크기가 호스트 한도를 넘는 경우 배정 전에 중단한다.
- 요청에는 작업 ID·대상·요구 개정·실행 회차·리뷰 회차·시각·트리/계획/매니페스트/기준 커밋을 묶는다. master 연결이 있으면 mission/task/attempt와 숫자 planVersion을 보존하고 불완전한 연결은 거부한다.
- sessionId의 dispatch: 접두사는 호출자가 발급한 배정이다. 실제 호스트의 sessionId·turnId는 worker.execution에 별도로 저장한다. native 완료 hook으로 외부 배정을 완료할 수 없다.
- prepare-execution-acceptance는 봉투 v2, 평가서, 원문 인용, 검증 자료, 파생 result와 현재 역할 지침·입력의 promptHash/outputHash를 재검사한다. 영수증 resultHash는 result만이 아닌 실행 봉투 전체의 해시다.
- code-agent는 같은 review 잠금 안에서 현재 작업·회차·입력·설정·delivery revision/hash를 다시 대조한 뒤 영수증과 결과를 review.json에 함께 원자 저장한다. 중복·충돌·취소·교체·늦은 응답은 적용하지 않는다.

## 게이트와 복원

no-findings와 changes-requested만 기존 완료 리뷰로 연결한다. 지적 ID는 F1부터 순서대로 부여하고 파일 경로는 입력 자료 매핑에서 가져온다. blocking과 advisory 모두 기존 규칙의 열린 지적으로 보존한다. 계획 밖 지적·사람 판단·교차 리뷰·호출/회차 한도는 그대로 적용한다.

needs-context는 수신 완료와 별개로 단계 이동을 막으며 질문과 확인된 지적을 보존한다. 동일 입력 재호출은 거부한다. 입력을 보완한 후 현재 승인·검증 조건을 다시 충족해야 한다. 다른 리뷰가 실행 실패했다는 이유로 기존 추가 근거 요청이 사라지지 않는다.

받은 리뷰 뒤 원본이나 check/test 증거가 바뀌면 게이트가 닫힌다. 같은 코드여도 입력이 바뀌면 기존 한도 안에서 새 리뷰 회차를 열 수 있다. 통합 검증 실행만 추가한 경우에는 리뷰를 무효화하지 않는다. review.json 저장 뒤 문서 쓰기가 실패하면 기존 문서 대조 게이트가 막고 recover로 기록을 다시 렌더한다.

## 질문에 호출자 파일을 보충하는 방법

`review worker status`의 `references`에는 질문·지적별 수락 기준과 지적 근거의 파일·줄 범위 또는 check ID가 있다. 같은 회차의 최근 needs-context 질문에 답할 파일은 사용자가 `~/.code-agent/` 아래 상태 출력의 `supplementalFile` 이름으로 지정한다. 아래 예시에서 프로젝트와 질문 ID를 실제 출력에 맞춘다.

```json
{
  "projectId": "example",
  "files": [
    { "questionId": "Q0", "path": "src/Caller.java", "reason": "호출 전에 권한을 확인하는 분기" }
  ]
}
```

개인 설정은 프로젝트 밖의 일반 파일로 64 KiB까지 허용한다. 추가 파일은 Git이 추적하는 저장소 상대 경로를 최대 32개까지 지정한다. 숨김 경로·중복·링크는 허용하지 않는다. 배정과 수신 직전에 설정과 원본을 다시 확인한다. 외부 호스트에 전달해도 되는 자료만 선택한다. 보충 파일로 계획·편집 권한이 확대되지 않는다.

자동으로 호출자나 공유 모듈을 검색하지 않는다. OS의 동시 악의적 파일 교체를 방어하는 격리 증명, 모델의 업무적 정확성, 실제 모델 비용·품질은 이 연결의 자동 시험 범위 밖이다.
