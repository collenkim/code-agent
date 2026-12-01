# 외부 계획 문서 변환 검증

2026-12-01 Windows 로컬 환경. code-agent 기준 커밋은 9001f24, agent-planning은 58d2951이다. 기존 완료 hook·제출 게이트를 수정하지 않고 읽기 전용 preparePlanningWorkerDocuments를 추가했다.

## 고정 기준

| 파일 | 변경 전 SHA-256 |
|---|---|
| src/agent/stagedChecks.ts | `413FBEB93332C43EBA2B46553FB575823358118C1D5E0CBD660A307F4E0866EF` |
| src/agent/schemas.ts | `57F14C9F5CDE01200D80482793AD11EDF430B9067657FF474487DA89AD255E11` |
| src/agent/sourceTrace.ts | `9CB9BB0557B628F06A9DEAF7372FAB898E58251FF5E56DCE7BF3C8EE8F8DD19C` |
| src/agent/planningValidation.ts | `1A8A2BFAA57EADCF69866F22CE2B9AF64C74B26A7BC56471DA15051B74FD5F20` |

## 결과

- `npm.cmd run build`: PASS. 최초 실행은 기존 dist 파일의 쓰기 권한 오류로 실패했고 승인된 권한으로 다시 빌드했다.
- `node --test dist/test/planningWorkerDocuments.test.js`: **4건 PASS, 실패·생략 0건**.
- 확정 지시서의 REQ-7·DONE-4·CON-12처럼 연속되지 않는 번호를 그대로 연결한다.
- 원문 인용 누락·위조·잘못된 출처, 대기 상태·단계 불일치·출력 누락·중복·경로 이탈을 거부한다. TODO는 기존 문서 게이트가 계속 차단한다.
- 입력·지시서·작업 객체·파일 목록을 보존하며 변환 전후 해시를 구분한다. 보호된 상태 파일이나 승인 기록은 생성하지 않는다.

실제 발행·수신 결과를 이 함수와 stagedDocumentProblems에 연결한 요구·설계·feature/refactor/fix 검사 및 워커 회귀는 [agent-planning 검증 기록](../../../agent-planning/docs/publication-validation.md)에 있다. 임시 파일과 작은 Git fixture만 사용했으며 code-agent 설치·CLI·실제 작업 상태·승인·원장·대시보드는 사용하지 않았다.

## NOT_RUN

- 자동 워커/critic 배정·수신 잠금 저장·질문/지적 반영·승인 흐름: 원인: 현재 함수는 문서 변환과 검사만 제공한다. 후속: 신뢰하는 직접 실행 경로와 현재 배정/CAS·원자적 저장을 연결한 뒤 검사한다.
- 실제 모델 품질·운영 복구: 원인: 합성 봉투와 문서 fixture를 사용했다. 후속: 호스트·모델과 운영 시나리오를 정해 별도 검사한다.
- 전체 런타임·브라우저·성능 검사는 실행하지 않았다. 원인: 이번 변경의 영향 범위 밖이다. 후속: 필요한 변경 근거가 있을 때 해당 범위를 검사한다.
