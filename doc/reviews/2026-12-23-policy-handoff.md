# 2026-12-23 계획·구현 리뷰와 정책 인계 검증

Node.js 24.19.0에서 임시 Git 저장소와 합성 호스트를 사용했다. 외부 워커의 로컬 CLI와 계약 검사는 실제로 실행했다. 모델 답변과 구현 코드는 고정된 예제다.

| 대상 | 결과 | 확인 내용 |
|---|---|---|
| 계획 수신 | 22건 통과 | 중복 소유와 선행 순서 역전은 T2의 서로 다른 오류로 수신 전 차단했다. 공백 문서에는 근거를 요청했다. 각자 다른 파일을 맡은 T1·T2의 공유 TC와 권한 관련 검토 질문을 저장했다. |
| 구현 리뷰·복구와 관리 실행별 판정 | 21건과 추가 경계 1건 통과 | 보충 파일의 쓰기 범위 제외, 수신 전 변경 거부, 질문별 기준, 공통 실행 ID, 두 코드 위치와 TC의 복원, 다른 실행의 교차 판정 제외를 확인했다. 요약은 8,192자를 보존하고 8,193자는 TC와 길이를 표시하며 거부했다. |
| 정책 인계와 Orca 모의 회차 | 통합 1건과 브라우저 하위 검사 1건 통과 | 주문 취소 정책의 소비 이력, 검색 근거, 작업과 두 수락 기준, 테스트, 리뷰 영수증, 별도 실행 기록을 연결했다. |

## 재현 조건

같은 상위 폴더에 일곱 저장소가 있고 공통 패키지와 agent-planning·agent-knowledge·agent-review의 테스트 포함 빌드가 필요하다. 아래 명령은 code-agent 루트에서 실행한다. 빌드 경로는 기존 산출물과 겹치지 않는 하위 폴더를 사용한다. `CHECK_ORCA=1`일 때만 설치된 AgentBrowserRuntime으로 orca-orchestration-template의 모의 화면을 확인한다.

```powershell
$env:CODE_AGENT_TEST_DIST = 'phase2-fixture-' + [Guid]::NewGuid().ToString('N')
node node_modules/typescript/bin/tsc --outDir $env:CODE_AGENT_TEST_DIST
if ($LASTEXITCODE) { throw '빌드 실패' }
$tests = Join-Path $env:CODE_AGENT_TEST_DIST 'test'
node --test --test-concurrency=1 "$tests/planningWorker.test.js" "$tests/reviewWorker.test.js" "$tests/reviewWorkerRecovery.test.js" "$tests/masterDevelopmentReview.test.js"
if ($LASTEXITCODE) { throw '워커 검증 실패' }
$env:CHECK_ORCA = '1'
node --test scripts/smoke-policy-handoff.mjs
```

## 중단 지점과 범위

[통합 검사](../../scripts/smoke-policy-handoff.mjs)는 임시 문서의 `Cancel#rule.ownerOnly`를 거짓에서 참으로 변경한 뒤 검증된 값과 소비 ID를 읽는다. 계획 수신 영수증을 저장하고 문서를 쓰기 전에 자식 프로세스를 종료한다. 재개 시 소비 이력 한 건의 현재 상태와 검색 항목의 해시를 대조하고 같은 영수증으로 문서를 쓴다.

본인 취소와 타인 거부·상태 보존 테스트를 실행한 뒤 agent-review의 검증과 수신 계약을 통과한 결과를 master-agent의 독립 명령 실행 기록과 연결한다. [Orca 화면 검사](../../../orca-orchestration-template/tests/policy-handoff.cjs)는 같은 원문·수락 기준·실행 ID로 진행 파일을 저장하고 다시 불러온다. 반려 사유와 근거를 확인하고, 근거 수정 뒤 새 판정을 요구하는지 확인한다.

실제 모델의 판단 품질, 실사용자 승인, 운영 환경의 전체 관리 실행, 외부 Orca, 게시·배포는 NOT_RUN이다. 임시 데이터는 검사 후 정리된다.
