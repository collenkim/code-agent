# 검색·워커·호스트 인계 검증

2026-12-15 Windows와 Node.js 24에서 격리된 Git 저장소로 확인했다. [검색 설정](../plugins.md#103-설정등록제거)과 [워커 실행 계약](../worker-execution.md)을 따른다.

| 검사 | 이번 결과 |
|---|---|
| `npm.cmd run build`, `node --test dist/test/agentKnowledgeRealCli.test.js dist/test/agentKnowledgeV2.test.js` | 검색 24건 통과. 실제 agent-knowledge CLI에서 BM25·문자 코사인·혼합 순위와 조각 참조 왕복, 변조 거부를 확인했다. 생산자 기능 대역 갱신 뒤에는 별도 출력 디렉터리 `dist-bin/p12`에서 같은 24건을 다시 확인했다. |
| `node --test dist/test/executionHandoff.test.js` | 임시 저장소 7건 통과. 인계 시 작업과 계획 유지, 미소비 답·열린 동의·경합 차단, 주 호스트 선택을 확인했다. |
| `node --test --test-concurrency=1 dist/test/planningWorker.test.js dist/test/reviewWorker.test.js` | 25건 통과. 실제 워커 CLI와 모의 모델로 배정·수신 경로를 검사했다. |

형식 2 검색은 생산자의 기능 공지 범위 안에서만 선택한다. 기본 순위와 등록·승인 절차는 유지한다. 미커밋 미리보기에는 고정 참조가 없으므로 사용하지 않는다.

별도 Claude Sonnet 실행에서 [계획 예제](../../../agent-planning/examples/execution/README.md)의 요구·설계·계획이 모두 ready였고, [리뷰 예제](../../../agent-review/examples/execution/README.md)는 소유자 검사 누락을 지적하고 수정 뒤 no-findings를 반환했다. master-agent의 임시 할인 작업에서도 커밋·검증 기록·지식 참조를 대조한 사후 검사가 통과했다. 실제 사용자 작업의 수신·승인이나 기본 워커 변경은 수행하지 않았다.

실제 사용자의 호스트 간 실행권 이전과 운영 프로젝트 검증은 NOT_RUN이다. 별도 승인과 전환 대상이 필요하다. 실행 중인 세션을 임의로 중단하지 않는다.
