# TASK 브랜치 검증

Node.js 24.19.0과 Git 2.55.0.windows.5에서 [제어 명령](../master-control.md#4-명령)의 변경 범위를 검사했다.

- `npm.cmd run build` 통과. 기존 dist에 쓸 수 있는 계정에서 TypeScript를 컴파일했다.
- `node --test dist/test/taskBranch.test.js` 3개 통과. 임시 Git 저장소에서 생성·fast-forward·동일 커밋·중단 뒤 읽기 전용 대조·후퇴·분기·체크아웃·심볼릭 참조·잘못된 이름과 객체를 확인했다.
- NOT_RUN — 실제 CLI 송수신·제어자 인증·작업 영수증·동시 요청·응답 유실 통합 검사와 실제 모델 흐름. 작업 공간의 code-agent 호출 제한이 적용된다. 격리 실행 허용 시 [master-agent 검증 절차](../../../master-agent/docs/verification.md)를 따른다.
