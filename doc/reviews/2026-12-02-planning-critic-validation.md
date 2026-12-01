# 외부 계획 critic 검증

2026-12-01~02 Windows에서 현재 계획의 선택 critic 배정·실행·수신, 지적·질문·복구와 교차 검토 경계를 검사했다. 실제 agent-review CLI와 합성 Codex·Claude 호스트를 사용했다. 모델 API·실제 사용자 작업·외부 서비스는 사용하지 않았다.

## 기준과 변경

기준은 code-agent `e2c1fb6`, agent-review `4fb1acc`, agent-planning `2f33cf5`다. 변경 전 파일은 이 커밋과 경로로 고정했다. 핵심 파일의 시작 SHA-256은 다음과 같다.

| 파일 | SHA-256 |
|---|---|
| code-agent/src/agent/planningWorker.ts | 3b9cdf016cff9d32a16a5f32b0d0dcbaa3ecf0cd9b9bb3d2af9d45d8dd3d29b4 |
| code-agent/src/agent/planningWorkerInput.ts | 298f9862c50f42ee9d76e38210076859c9f1bd4b63b8b06fb43887a93b4b14e6 |
| code-agent/src/agent/planningState.ts | 9652bdddcddeef67540106b398cea35ee9d6d5ba33c4b82aea2757fd54ad59bc |
| code-agent/src/agent/crossCheck.ts | 077e69b27320a00eda9f83f90fa607106b1e6ddf08633970a69981794591ceff |
| code-agent/src/agent/runtimeSelect.ts | 1a5bf324e74dc417ddbf1b1b38553e34fcd951d7682991a9e85b6bf5050a09a9 |
| agent-review/src/contracts.ts | be653b3dec054cf55211f94d91378cf130655e6f639458d21da51f844422c837 |
| agent-planning/src/contracts.ts | f7a94725b2cb276825ba96a43f77f7240a48fa07fa86dd971485d44444041ad3 |

planningWorker가 critic 역할을 agent-review로 분기하며 입력 스냅샷·배정 잠금·수신 CAS·질문 반영과 복구를 공유한다. planningWorkerCritic은 기존 ca-critic 의미 기준·각 AC·계획 해시를 요청에 묶고 검증된 평가서를 기존 지적·질문으로 변환한다. 상태 세대는 29이며 worker.review에 전체 평가·결과·봉투 해시를 저장한다. 계획 문서 쓰기와 기존 승인 조건은 추가하지 않았다. 두 워커 프로젝트는 연결 capabilities와 관련 문서를 맞췄다. master-agent·agent-knowledge는 변경하지 않았다.

## 실행 결과

| 검사 | 이번 결과 |
|---|---|
| 세 프로젝트 `npm.cmd run build` | PASS. code-agent는 기존 dist 갱신에 허용된 권한 상승 사용 |
| code-agent 기존 계획 워커·문서·소유 경계·교차 검토·hook 검사 | PASS 69개, 아래 1번 |
| 최종 critic·계획 워커 검사 | PASS 38개, 아래 2번. critic 20개와 기존 워커 18개이며 후자는 1번과 중복 |
| agent-review CLI·전체 봉투 수신 검사 | PASS 7개, 아래 3번 |
| agent-planning CLI·capabilities 검사 | PASS 3개, 아래 4번 |

```text
1. node --test dist/test/planningWorker.test.js dist/test/planningWorkerOwnership.test.js dist/test/planningWorkerDocuments.test.js dist/test/planningCross.test.js dist/test/hookLoad.test.js
2. node --test dist/test/planningWorkerCritic.test.js dist/test/planningWorker.test.js
3. node --test dist/tests/cli.test.js dist/tests/acceptance.test.js
4. node --test dist/tests/cli.test.js
```

1·2는 code-agent, 3은 agent-review, 4는 agent-planning에서 실행했다. 2번은 직전 지적 전달 보강 뒤의 최종 실행이다. 중복 제외 code-agent 89개·agent-review 7개·agent-planning 3개다. 과거 턴의 PASS는 재사용하지 않았다.

- 두 합성 호스트에서 실제 CLI의 prepare-dispatch → execute → prepare-execution-acceptance를 수신하고 전체 봉투 영수증을 확인했다. 원본 계획 문서는 그대로이며 중복 수신은 거부된다.
- blocking은 기존 계획 게이트를 막고 advisory는 권고로 남는다. 질문과 지적이 함께 온 needs-context도 둘 다 보존하며 질문 번호·Origin은 호출자가 부여한다.
- 필수 테스트 명세 부족은 모델 호출 없이 needs-input으로 수신한다. 원문과 다른 인용·생성 맥락을 지적 근거로 사용·질문 구조 삽입·기존 결과 개수 한도 초과는 거부한다.
- 원본·스냅샷 변경, 취소, CAS revision 불일치와 수신 후 계획 변경을 검사했다. 질문 파일 쓰기 뒤 실패해도 같은 영수증으로 복구하며 중복 질문을 만들지 않는다.
- critic 재배정에 직전 차단 지적을 전달하되 생성 맥락을 현재 원문 근거로 취급하지 않는다. 잘못된 워커 설정이나 critic의 문서 출력 권한을 거부한다.
- 두 호스트 모드에서 메인과 다른 critic 호스트를 거부한다. 교차 안내는 실제 critic 호스트를 기준으로 하며 같은 호스트로 교차 검토를 요청하면 실행·상태 변경 전에 거부한다. 기존 교차 질문·차단·사람 판단·승인 화면 검사가 통과했다.

## NOT_RUN

- 실제 모델 호출·검토 품질·실제 작업의 승인까지 전체 흐름. 원인: 합성 호스트와 임시 fixture로 변경 경계를 검사했다. 후속: 사용자가 선택한 모델·대상 작업에서 별도 검증한다.
- 기본 advance 담당의 자동 전환·master 직접 호출·역할별 지식 검색. 원인: 이번 범위는 명시적으로 선택하는 critic 어댑터다. 후속: 기본 동작 전환 정책과 각 연동 계약에 따라 별도 구현한다.
- 전체 저장소 시험·브라우저·성능·부하·대량 데이터 검사. 원인: 변경 영향 범위 밖이며 사용자 범위에서 제외됐다. 후속: 구체적인 영향 또는 별도 요청 범위만 검사한다.
- 운영 중 강제 종료·전원 장애·OS 격리 내구성. 원인: 작은 동기 실패 fixture로 이 조건을 증명할 수 없다. 후속: 별도 운영 환경에서 검증한다. 여러 파일 쓰기의 OS 원자성은 주장하지 않는다.
