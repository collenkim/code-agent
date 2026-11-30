# 외부 구현 리뷰 연결 검증

Windows / Node.js 24.19.0, master 브랜치에서 실행했다. 실제 agent-review CLI와 임시 Git 프로젝트를 사용하고 모델 호스트만 합성 프로토콜로 대체했다. 실제 모델 호출은 수행하지 않았다.

## 변경 범위

code-agent의 외부 리뷰 배정·입력 캡처·수신 잠금/CAS·기존 지적 변환·문서 복원과 agent-review의 전체 실행 봉투 수신 검증을 연결했다. 워커는 code-agent 상태를 직접 쓰지 않는다. STATE_SCHEMA는 27이다. 구현 리뷰가 대상이며 계획 critic·교차 리뷰의 기존 흐름은 유지한다.

## 실행 결과

| 명령·범위 | 이번 결과 |
|---|---|
| agent-review: npm.cmd test | 61개 통과, 실패·생략 0개 |
| code-agent: npm.cmd test | 2,094개 중 2,090개 통과, 실패 0개, 플랫폼 조건 생략 4개. 러너 1,403.7초 |
| code-agent: npm.cmd run build | 최종 소스 컴파일 통과 |
| 아래 최종 변경 검사 | 80개 통과, 실패·생략 0개. 러너 86.4초 |

전체 회귀 뒤 늦은 응답의 ignored/failure 가드, native hook의 외부 배정 보호, 증거 파일의 일반 파일 확인, 교차 검증 호스트 조건을 보완하고 시험을 분리했다. 이 최종 변경에는 다음 명령을 다시 실행했다.

```text
node --test --test-concurrency=4 dist/test/reviewWorker.test.js dist/test/reviewWorkerRecovery.test.js dist/test/review-gate.test.js dist/test/hookLoad.test.js dist/test/docSync.test.js dist/test/templateBudget.test.js
```

전체 회귀와 최종 검사는 파일 단위 최대 4개 병렬로 실행했다. 전체 실행 중에는 dist를 다시 빌드하지 않았다. 기존 dist 쓰기 권한 때문에 전체 빌드는 샌드박스 밖 명령으로 실행했다. 초기 단일 리뷰 시험 파일은 전체 회귀에서 약 91초여서 정상 게이트와 실패·복원 시험으로 분리했다. 최종 실행에서는 두 파일 모두 90초 미만이었고 기존 템플릿 예산 검사를 통과했다.

검사한 동작:

- 실제 worker CLI의 Codex·Claude 합성 호스트 응답, 현재 입력과 전체 봉투 영수증의 연결.
- no-findings의 기존 게이트 통과, blocking/advisory의 열린 지적, needs-context 질문과 같은 입력 재호출 거부.
- 코드·스냅샷 변경, 취소·무시된 실행의 늦은 응답, native hook으로 외부 배정을 완료하려는 시도 거부.
- 문서 변조 차단, 영수증 저장 뒤 문서 쓰기 실패 주입과 재실행 없는 복원.
- 통합 실행 추가는 보존하고 check/test 증거·master 인계 변경은 무효화하는 판정.
- 교차 검증 프로젝트의 메인/외부 독립 리뷰 호스트 일치와 별도 교차 게이트 유지.
- agent-review의 평가·파생 결과·prompt/output 해시·실행 기록 변조, 중복·충돌·취소·교체 수신 거부.

## 한계와 후속

- NOT_RUN: 실제 Codex/Claude 모델의 판단 품질·비용·실제 모델 도구 제한. 자동 시험은 외부 모델을 호출하지 않는다. 사용할 호스트·모델을 명시한 수동 평가에서 확인한다.
- NOT_RUN: 독립 프로세스를 강제 종료하는 전체 운영 재시작 시나리오. 수신 취소·늦은 응답·문서 저장 실패 복원을 검사하고, 운영 프로세스 종료/재시작은 실패·복구 종단 단계에서 확장한다.
- 다음 구현은 agent-planning의 요구/설계/계획 동작과 산출물 발행이며, 이후 계획 게이트·critic 연결을 진행한다.
