# 외부 계획 실행·수신 검증

2026-12-01 Windows 환경에서 분석·설계·계획의 선택 실행, 수신 저장, 질문, 문서 반영·복구와 native hook 소유 경계를 검사했다. 실제 agent-planning CLI와 합성 Codex·Claude 호스트를 사용했다. 실제 모델·외부 서비스·사용자 작업 상태는 사용하지 않았다.

## 기준과 범위

기준 커밋은 code-agent `2ac3de8`, agent-planning `31c5bf1`이다. 변경 전 원본은 해당 커밋의 파일 경로로 고정했으며 핵심 파일의 작업 시작 SHA-256은 다음과 같다.

| 파일 | SHA-256 |
|---|---|
| code-agent/src/agent/planning.ts | 682c1e4058ea80132deed8f319bc7418f23fc8530b2230510e5f916548555e49 |
| code-agent/src/agent/planningState.ts | d9043d2c024487a72127d3727f2888e3d86cb93b126b74a31eddd1618a6972b3 |
| code-agent/src/agent/planningHook.ts | 49f147c035758ab43b3317c673e34510f74646049de0720800229cdc1431a46f |
| code-agent/src/agent/planningWorkerDocuments.ts | 8c8c90f8d024fdc14f70b261ea8a344922af16e0ea25ac14232288c7f24cce19 |
| agent-planning/src/contracts.ts | 26a37916fa7b34223bfb2ca002cb5e92d7a5a40d8a8e36a6129984b58649797e |

구현은 planningWorker·planningWorkerInput, 기존 배정의 잠금 등록 지점, hook 소유 분리·취소, CLI·상태 세대 28에 한정했다. 기존 문서 게이트·승인 기준은 수정하지 않았다. agent-planning은 capabilities와 관련 안내만 변경했다. plan 검사에 필요한 기준 커밋은 작은 임시 Git fixture에서 만들었다.

## 실행 결과

| 검사 | 이번 결과 |
|---|---|
| code-agent `npm.cmd run build` | PASS. 기본 샌드박스에서는 기존 dist 파일의 쓰기가 거부됐고, 허용된 권한 상승으로 같은 빌드 성공 |
| agent-planning `npm.cmd run build` | PASS |
| code-agent 계획·고아·늦은 결과·hook 로드 및 워커 검사 | PASS 105개. 아래 1번 명령. 워커 검사 일부와 다음 행은 겹친다 |
| 최종 워커·소유 경계·문서 검사 | PASS 25개. 저장 직후 입력·출력 재검사 보강 후 아래 2번 명령으로 영향 범위 재실행 |
| agent-planning CLI·발행 수신·문서 계약 | PASS 20개. 아래 3번 명령 |

```text
1. node --test --test-concurrency=4 dist/test/planningWorker.test.js dist/test/planningWorkerDocuments.test.js dist/test/planning.test.js dist/test/planningOrphan.test.js dist/test/planningLateResult.test.js dist/test/hookLoad.test.js
2. node --test --test-concurrency=3 dist/test/planningWorker.test.js dist/test/planningWorkerOwnership.test.js dist/test/planningWorkerDocuments.test.js
3. node --test dist/tests/cli.test.js dist/tests/publication-acceptance.test.js dist/tests/work-documents.test.js
```

1·2는 code-agent, 3은 agent-planning에서 실행했다. 과거 실행의 PASS는 재사용하지 않았다.

- 실제 CLI의 prepare-dispatch → execute → publish → prepare-publication-acceptance 결과를 잠금 안에서 수신한다. 두 합성 호스트의 영수증·출처 ID·문서 저장과 중복 수신 거부를 확인했다.
- 입력·스냅샷·출력 변경, 설정·요청 파일 변경, 취소, CAS revision 불일치, 문서 게이트 오류, 질문 구조 삽입을 거부한다. 교체된 작업의 상태 파일을 만들지 않는다.
- 요구→설계→계획의 선행 초안을 보존하며 안정적인 참조 ID와 실제 원문 인용을 이어받는다. 출력 지문은 기존 fileHash와 같은 전체 SHA-256이므로 후속 작업이 완료 결과를 재사용한다.
- 첫 쓰기 전 실패, 첫 설계 문서 저장 후 실패, 문서 저장 후 완료 기록 전 실패를 주입했다. running/applying을 유지하고 같은 영수증으로 나머지를 복구한다. 다른 문서 편집을 덮어쓰지 않으며 반영 중 원본 변경도 완료를 막는다.
- 미결 질문의 번호·Origin·needs-input을 저장하며 질문 파일 저장 뒤 실패한 복구에서도 중복 질문을 만들지 않는다.
- native 시작·정상 보고·잘못된 형식 보고는 외부 배정을 처리하지 않는다. 배정 등록 실패는 시도를 남기지 않고 기존 cancel은 수신을 취소한다. 반영 대기 취소는 복구를 먼저 요구한다.

## NOT_RUN

- 실제 모델 호출·품질, 실제 사용자 작업에서의 승인까지 전체 흐름: 원인: 합성 호스트·임시 fixture로 변경 경계를 검사했다. 후속: 사용자가 선택한 실제 호스트·모델과 대상 작업에서 별도 검증한다.
- 외부 critic 자동 배정·지적 반영, master 직접 연결·지식 검색: 원인: 이번 단계는 계획 세 역할의 선택 어댑터다. 후속: 독립 검토 어댑터와 해당 계약을 구현한다.
- 전체 저장소 테스트·브라우저·성능·부하·대량 데이터 검사: 원인: 변경 영향 범위를 벗어나며 사용자 범위에서 제외됐다. 후속: 구체적인 영향 또는 별도 요청이 있는 범위만 검사한다.
- 운영 프로세스 강제 종료·전원 장애·적대적인 파일 교체의 OS 격리: 원인: 작은 동기 실패 주입은 이 조건을 증명하지 않는다. 후속: 별도 운영 환경에서 복구·내구성을 검증한다. 다중 파일의 OS 원자성은 주장하지 않는다.
