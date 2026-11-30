# 워커 호스트 실행 검증

2026-11-30, Windows, Node.js 24.19.0. 독립 패키지와 두 워커의 실행 경로를 검사했다. 기존 프로젝트 작업 상태·승인·hook에 자동 연결하지 않았다.

## 자동 검사

| 위치 | 명령 | 이번 결과 |
|---|---|---|
| code-agent/packages/worker-contracts | npm.cmd test | 31개 중 PASS 30, SKIP 1 |
| code-agent/packages/worker-runtime | npm.cmd test | PASS 27/27 |
| agent-planning | npm.cmd test | PASS 38/38 |
| agent-review | npm.cmd test | PASS 36/36 |
| code-agent | npm.cmd run build | PASS |
| code-agent | node --test dist/test/docSync.test.js | PASS 6/6 |

총 PASS 137, SKIP 1. 공통 계약 → 실행 패키지 → 두 워커 순서로 빌드했다. 두 워커 검사는 서로 병렬 실행했으며 의존 패키지의 dist를 동시에 다시 빌드하지 않았다. code-agent 루트 빌드는 샌드박스의 기존 dist 쓰기 거부 후 정상 권한에서 다시 실행하여 통과했다.

- 파일 검사와 같은 읽기에서 정확한 바이트를 확보하며 원문 CRLF를 보존한다. 파일 재열기 없이 프롬프트를 만들고 캡처 총량·해시 오류를 거부한다.
- 모의 호스트를 실제 Node 자식 프로세스로 실행했다. Codex 초기화·MCP 이름/설정 보존·null 기본값 제외·새 thread/turn·최종 응답, Claude 제한 인자·새 session-id·pretty JSON 결과를 검사했다.
- 비정상 종료·잘못된 JSON·다른 세션/턴·권한 요청·도구 사용·종료 이벤트 누락·출력 초과·시간 초과·취소를 검사했다. timeout/cancel 후 자식 PID 종료와 임시 디렉터리 제거를 확인했다.
- stdout·stderr 합산 크기 제한, stderr 비밀 표식 비노출, 실행 파일·버전 설정 검사, 취소/입력 크기 초과 시 호스트를 시작하지 않는 동작을 확인했다.
- 계획의 requirements/design/plan과 리뷰의 plan/implementation, 검증된 UTF-8 전달, v1 실행 거부, 자료 변경·정책 불일치·잘못된 UTF-8/NUL 차단을 확인했다.
- 계획은 인라인 문서의 종류·내용·중복·대기 질문을 검사하고 파일을 발행하지 않는다. 리뷰는 기준·자료 참조를 검사하고 요청 binding과 호스트 runId로 결과를 구성한다.
- 두 CLI의 preflight/execute JSON, 오류 종료 코드, 호출자 파일 보존을 검사했다. 기존 계약·수신·실제 파일 예제도 함께 회귀 검사했다.

## 설치된 호스트 확인

| 대상 | 확인 범위 | 이번 결과 |
|---|---|---|
| Codex CLI 0.172.0 | runtime preflight의 --version | PASS, modelCalled: false |
| Claude Code 2.1.332 | runtime preflight의 --version | PASS, modelCalled: false |
| Codex CLI 0.172.0 | worker-runtime에서 node scripts/probe-codex.mjs <설치된 실행 파일의 절대 경로> | PASS, initialize → config/read → ephemeral thread/start → 종료 |
| 두 워커의 수동 예제 | CODE_AGENT_LIVE_EVAL을 비운 환경에서 node examples/execution/run.mjs | 수동 실행 가드 PASS, 실제 모델 NOT_RUN |

Codex 프로토콜은 설치된 CLI가 생성한 JSON Schema와 대조했다. 모델 호출 전 프로브는 turn/start를 보내지 않는다. 실제 서버의 설정 직렬화 제약을 반영한 뒤 저장소에 포함된 프로브로 재확인했다. 사용자 설정 파일·인증 정보는 수정하지 않았고 실제 세션 식별자·설정 본문·개인 절대 경로는 이 문서에 싣지 않는다.

## 생략과 한계

- NOT_RUN: Windows 파일 symlink 생성 검사는 호스트 권한 EPERM으로 생략했다. directory junction·hard link 거부는 이번 자동 시험에서 통과했다. 후속 조건: 파일 symlink 생성 권한이 있는 환경에서 같은 시험을 실행한다.
- NOT_RUN: 실제 Codex/Claude 모델 응답·도구 제한의 실제 모델 동작·업무 품질·비용. 원인: 이 검증은 모델 호출을 수동 opt-in으로 남긴 자동/연결 검사다. 후속 조건: 사람이 호스트·모델을 선택하고 CODE_AGENT_LIVE_EVAL=1로 수동 예제를 실행하여 결과와 사용량을 검토한다. 실제 모델 성공을 capabilities에 기록하지 않았다.
- NOT_RUN: 기존 code-agent 전체 런타임 회귀. 원인: 이번 변경은 별도 packages와 워커 CLI이며 기존 런타임 소스를 바꾸지 않았다. 관련 루트 빌드·문서 정합성만 실행했다. 후속 조건: 배정·저장·리뷰/계획 게이트에 연결할 때 전체 회귀와 실패/재시작 종단 검증을 실행한다.
- Linux/macOS 프로세스 그룹 종료와 악의적인 동시 파일 교체에 대한 OS 격리는 이 Windows 실행으로 증명하지 않는다. 호출자가 신뢰하는 호스트·고정 스냅샷과 관리 정책을 전제로 한다.

실행 결과는 계획 문서 발행이나 리뷰 수신·승인 상태를 적용하지 않는다. 다음 구현 범위는 리뷰의 근거·판정 동작이며, 기존 게이트 연결과 계획 발행은 각각 별도 단계다.
