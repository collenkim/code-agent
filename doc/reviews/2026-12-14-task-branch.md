# TASK 브랜치 검증

Node.js 24.19.0과 Git 2.55.0.windows.5에서 [제어 명령](../master-control.md#4-명령)의 변경 범위를 검사했다.

- `npm.cmd run build` 통과. 기존 dist에 쓸 수 있는 계정에서 TypeScript를 컴파일했다.
- `node --test dist/test/taskBranch.test.js` 3개 통과. 임시 Git 저장소에서 생성·fast-forward·동일 커밋·중단 뒤 읽기 전용 대조·후퇴·분기·체크아웃·심볼릭 참조·잘못된 이름과 객체를 확인했다.
- master-agent에서 `node --test tests/task-branch-integration.test.mjs` 3개 통과, 생략 0개. 실제 CLI와 임시 Git 저장소, 합성한 실행 기록과 영수증으로 생성·전진·동시 요청·응답 유실 복구와 잘못된 요청 거부를 확인했다.
- [master-agent 격리 실행](../../../master-agent/docs/verification.md#task-브랜치와-실행-호스트)에서 Claude가 개발하고 Codex가 위임 판단을 맡았다. 고정 계획의 세 작업이 반영됐고 두 저장소의 `task/FLOW-1`이 최종 커밋과 일치했다. invoice-app에서는 합계 커밋에서 결제 커밋으로 fast-forward했다.
