# 리뷰 근거·판정 검증

2026-11-30, Windows, Node.js 24.19.0. agent-review의 근거 정책 v1, 실행 평가서 v1, 구현 실행 기록 v1, 실행 봉투 v2를 검사했다. 요청·정식 결과 v1/v2와 기존 배정 수신 계약은 유지한다.

## 이번 실행

| 위치 | 명령 | 결과 |
|---|---|---|
| agent-review | npm.cmd test | 빌드 및 PASS 57/57, FAIL 0, SKIP 0 |
| code-agent | node --test dist/test/docSync.test.js | PASS 6/6 |
| agent-review | node examples/review/verify.mjs plan | 실제 예제 파일·평가서 대조 PASS, no-findings |
| agent-review | node examples/review/verify.mjs implementation | 실제 예제 파일·평가서 대조 PASS, changes-requested와 blocking 지적 보존 |

리뷰 전체 시험 러너는 파일 단위 최대 4개 병렬이며 마지막 실행에서 시험 자체 소요는 약 2.9초였다. 문서 정합성 검사는 별도 프로세스로 실행했다. 실제 모델은 호출하지 않았다. 예제의 실행 보고·평가서는 합성이며 결함 발견 능력의 실측 결과가 아니다.

## 확인한 범위

- 계획·구현의 필수 입력 종류, 현재 대상 subjectHash와 검증 기록을 제외한 전체 요청 inputHash를 대조한다. 기준 내용·요구 개정·실제 입력 바이트 해시가 바뀌면 이전 기록으로 검토를 완료하지 않는다.
- 모든 기준의 고유한 판정, 지적·질문의 양방향 연결, 부분 검토 상태의 checkedCriteria 제외와 확인된 지적 보존을 검사했다.
- 원문 줄 전체의 정확한 인용, CRLF/LF 변환·BOM·공백 보존, 줄 범위와 자료/check 참조, 중복 인용을 검사했다.
- no-issue에는 단계별 자료 인용이 필요하고 구현에는 해당 기준의 PASS check도 필요하다. FAIL은 다른 PASS로 상쇄하거나 advisory로 낮출 수 없다.
- NOT_RUN·SKIP·누락·낡은 기록·잘못된 JSON·중복 또는 알 수 없는 check/기준은 준비 부족으로 처리한다. 모델 호출과 버전 조회를 시작하지 않는 것을 실제 자식 프로세스 진입 표식으로 확인했다.
- 준비 부족 결과에도 유효한 FAIL 기록은 blocking 지적으로 남긴다. 모델 결과와 입력 검사만 수행한 결과는 origin/modelCalled/execution으로 구분한다.
- Codex·Claude 모의 호스트를 실제 자식 프로세스로 실행해 정확한 줄 배열 전달, 평가서·해시·요청 binding·resultId 연결과 수신 대기를 확인했다.
- 위조한 전체 판정·배정 필드, 원문과 다른 인용, 오류 본문 유출, 정책/파일 해시 오류, NUL/잘못된 UTF-8, v1 실행 요청과 취소를 검사했다.
- CLI의 execute/verify-assessment 준비·검토·재검증·오류 응답, 실제 파일 예제와 수동 모델 호출 가드를 검사했다. 기존 v1/v2 계약·수신·파일·CLI 회귀도 같은 npm test에 포함했다.

## 신뢰 경계와 남은 검증

근거 정책 정본은 [agent-review 리뷰 정책](../../../agent-review/docs/review-policy.md)이다. 줄과 해시의 일치는 의미적 추론의 정확성이나 실제 테스트 수행을 인증하지 않는다. 실행 기록은 호출자가 제공하는 보고이며 command는 실행하지 않는다.

기존 validate-result/prepare-acceptance/prepare-verified-acceptance는 새 평가서를 검사하지 않는다. 기존 게이트 연결 시 최신 요청·평가서·파생 결과·실행 봉투를 대조하고, 현재 배정과 CAS 저장을 적용해야 한다. 내부 검증 기록을 새 형식으로 변환하는 어댑터도 그 단계에서 구현한다.

- NOT_RUN: 실제 Codex·Claude 모델의 결함 발견·오탐·누락·응답 호환성 평가. 원인: 자동 시험은 외부 모델 없이 합성 응답을 사용하며 수동 opt-in을 유지한다. 후속 조건: 선택한 호스트·모델로 CODE_AGENT_LIVE_EVAL=1 수동 예제를 실행하고 알려진 결함·정상·자료 부족 사례의 결과를 검토한다.
- NOT_RUN: 기존 code-agent 전체 런타임 및 master-agent·agent-planning·agent-knowledge 통합. 원인: 이번 작업은 독립 리뷰 정책과 설명 문서이며 기존 런타임·다른 워커 소스를 바꾸지 않았다. 후속 조건: 다음 리뷰 게이트 연결 작업에서 상태 저장·재배정·실패/재시작과 전체 회귀를 검사한다.
- 실제 호스트 초기화·권한·프로세스 종료의 새로운 실측은 수행하지 않았다. 이번 검증은 기존 호스트 어댑터 위의 리뷰 정책 범위이며 이전 호스트 결과를 이번 PASS로 재사용하지 않는다.
