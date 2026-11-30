# @code-agent/worker-contracts

agent-planning·agent-review가 사용하는 독립 TypeScript ESM 패키지다. code-agent 런타임이나 상태 파일을 import하지 않는다. [인계 계약](../../doc/worker-handoff.md)이 정본이다.

Node.js >=24.19.0 <25에서 이 디렉터리를 기준으로 실행한다.

```powershell
npm.cmd ci --ignore-scripts --no-audit --no-fund
npm.cmd test
```

두 워커는 file:../code-agent/packages/worker-contracts 의존성을 사용한다. 이 패키지를 먼저 설치·빌드한 뒤 워커를 설치·빌드한다. 별도 배포와 패키지 게시 정책은 후속 작업이다.

- bindingFromPlanning / bindingFromReview: 기존 배정·관찰 실행의 메모리 투영을 binding으로 변환.
- contentHash / subjectHash: v2 정규 JSON 해시. 기존 해시는 원형 보존.
- newDeliveryState / prepareDelivery: 호출자가 저장할 상태·영수증 제안.
- assertCurrentDelivery: 호출자의 잠금/트랜잭션 안에서 저장 직전 상태 대조.
- ContractError: 안정된 오류 코드.

일반 소비자는 각 워커의 createDeliveryState·prepareAcceptance를 사용한다. 해당 워커의 요청·결과 의미를 먼저 검사한다. 저수준 prepareDelivery만으로는 결과 내용까지 검사하지 않는다.

공통 테스트는 변환·해시·배정 변경·중복·취소·경합·revision 경계를 확인한다. 워커 테스트는 결과 의미 검사와 별도 CLI 프로세스 사이의 수신 영수증 처리를 추가로 확인한다.

## 실제 파일 검사

`@code-agent/worker-contracts/artifacts`는 ArtifactPolicySchema·ArtifactError·verifyArtifactSets를 제공한다. 요청에 묶인 프로젝트·입력/산출물 경로·개정 허용과 실제 바이트 SHA-256을 대조한다. 파일 본문·절대 경로는 반환하지 않는다. [파일 검증 계약](../../doc/artifact-verification.md)의 호출자 스냅샷 책임과 오류 규칙을 따른다.

보통은 두 워커의 verifyRequestArtifacts·verifyResultArtifacts·prepareVerifiedAcceptance를 사용한다. 기존 순수 인계 API와 v1 해시·스키마는 유지한다. 실제 파일 검사는 새로운 명령으로 명시적으로 호출한다.

captureVerifiedInputs는 같은 검사·읽기에서 확보한 바이트를 신뢰하는 실행 호스트에 제공한다. 별도 캡처 총량 제한이 있고 파일을 다시 열지 않는다. 공개 verify 응답은 계속 본문을 제외한다. [호스트 실행](../../doc/worker-execution.md)에서 UTF-8 변환과 프롬프트 한도를 추가로 적용한다.
