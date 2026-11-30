# @code-agent/worker-runtime

계획·리뷰 워커의 독립 TypeScript ESM 호스트 어댑터다. 기존 code-agent 상태·hook·게이트를 import하거나 변경하지 않는다. [실행 계약](../../doc/worker-execution.md)이 정본이다.

Node.js >=24.19.0 <25에서 worker-contracts를 먼저 설치·빌드한 뒤 실행한다.

```powershell
npm.cmd ci --ignore-scripts --no-audit --no-fund
npm.cmd test
```

- hostConfig: 호출자가 선택한 호스트·절대 실행 경로·모델·한도 검증.
- preflight: 설치된 CLI의 버전만 확인. 인증·모델 접근 가능 여부는 확인하지 않는다.
- captureContext: 파일 검증과 같은 읽기에서 확보한 바이트를 UTF-8 입력으로 변환.
- executeJson: 새 호스트 세션, 구조화 응답, 세션·턴·해시·사용량 관찰 기록.
- RuntimeError: 본문·stderr·절대 경로를 제외한 오류 코드.

자동 시험은 실제 자식 프로세스로 모의 Codex/Claude 프로토콜을 검사한다. 실제 모델은 호출하지 않는다. 실행 어댑터 구현과 실제 모델 검증 여부는 capabilities에서 구분한다.

Codex의 모델 호출 전 연결 확인은 `node scripts/probe-codex.mjs <설치된 Codex의 절대 실행 경로>`로 수행한다. 초기화·설정 조회·ephemeral thread 생성 뒤 종료하고 turn/start를 보내지 않는다. 사용자 설정을 저장하지 않는다. 호스트의 관리 정책이 거부하면 오류로 종료한다.
