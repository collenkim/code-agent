# code-agent 개발 지침

이 저장소는 Claude Code·Codex 위에서 도는 개발 절차 `code-agent` **자체의 소스**다. 대상 프로젝트에 설치되는 지침은 `template/`(`CLAUDE.block.md`·`CODEX.block.md`·`claude/skills`·`claude/agents`·`codex/`)에 있다. 이 파일과 혼동하지 않는다.

## 먼저 읽는다

1. [`doc/process-flow.md`](doc/process-flow.md) — 접수부터 반영까지의 단계·게이트·동의·hook·호스트 차이·파일 지도·모듈 지도. **전문을 읽지 않는다**. §1.1 대응표와 §9 모듈 지도에서 바꾸려는 동작의 절을 찾아 그 절만 읽고 파일을 연다.
2. 해당 코드. 흐름도와 코드가 다르면 코드가 맞다. 이때는 흐름도를 고친다.
3. 필요할 때만 읽는다: [`doc/design.md`](doc/design.md)(설계 근거), [`doc/codex.md`](doc/codex.md)(Codex 차이), [`doc/planning.md`](doc/planning.md)(계획 작업), [`doc/reviews/README.md`](doc/reviews/README.md)(최신 검증 범위·결과).

흐름도에 없는 동작은 추측하지 말고 코드를 연다. 줄 번호를 인용할 때는 실제로 연 파일의 줄만 쓴다.

## 바꿀 때 지킨다

- 동작을 바꾸면 **같은 커밋에서** `doc/process-flow.md` §1.1 대응표에 따라 해당 절을 고치고 §10의 검증 근거를 갱신한다. 상세 시험 결과·실행 조건·한계는 `doc/reviews/`의 최신 기록에 둔다. 변경 경위는 Git 이력으로 확인하며 완료된 지시·중간 결과·중복 이력을 문서에 누적하지 않는다.
- **함께 맞출 중복 정의는 §1.1 셋째 칸이 정본이다** — 바꾸는 코드의 행을 찾아 그 칸을 모두 맞춘다. 다음 시험이 일부를 대조한다. 깨지면 사본(문서·템플릿·목록)을 코드에 맞춘다: `docSync`(흐름도 §3.2 단계·§4.1 동의·§5.1·§5.2 hook 등록표·§6.4 생성 블록·§7 모델 기본값), `consentJudgment`·`consentOutput`(동의 동작·준비 인자 목록), `retryPolicy`(안내 자리표시·`UNRENDERED_GUIDES`), `modelPolicy`(에이전트 머리말·`doc/codex.md` 모델 표), `hostText`(`SKILL_NAMES`·`ROLE_NAMES` ↔ 템플릿 폴더), `hostNotation`·`templateText`(Codex 사본 치환·공통 문단·계획 스킬의 공통 계약 참조), `planningChain`(`planningNextLine`), `hookLoad`(hook 경로의 import), `hookInstallation`(읽기 전용 담당 ↔ 정의 파일 `tools`), `planningRetry`(`planningRules.ts` `RULES` ↔ 검사 문구의 `ruled("…")` 식별자), `templateBudget`.
- 시험이 없거나 일부만 보는 것 — §1.1 해당 행에 상세가 있다:
  - hook 등록(`init.ts`) → `doctor.ts` 목록, `update.ts` hook 출력, `doc/codex.md` 이벤트 표, `README.md` 동작 구조 표, `doc/install.md`·`doc/usage.md`의 흐름도 정본 링크.
  - 서브에이전트 추가·삭제 → `modelPolicy.ts` `AGENTS`, 계획·리뷰 담당이면 `init.ts`·`doctor.ts`의 SubagentStart·Stop matcher.
  - `PHASES` → `PHASE_LABEL`·`PHASE_SKILL`·`ca-next` 표. `ca-next` '멈춘 자리별 재개' 표 ↔ `nextHint` 판정 순서 ↔ `stateView.ts` 재개 판정 순서(`RESUME_CODES`)·`doc/usage.md` 5절 재개 코드 표.
  - 계획 advance action·출력 키 → `doc/planning.md` action 표. 연쇄(`--chain`)는 program 게이트만 잇는다.
  - `ca-reviewer.md` 출력 표 ↔ `reviewResultProblems`·`normalizeReviewTable`·`parseFindings`.
  - TC 인식 규칙(`testResults.ts` `TC_ID`·`tcToken`, 보고서 이름 `reportSnapshot`) ↔ `ca-tester.md` TC 표기 문장·`ca-test/tc-names.md` 러너 표. 규칙 식별자의 검사 내용 ↔ 담당 지침(`criteria.md`·`ca-writer.md`)의 같은 규칙.
  - `grantTarget` ↔ `GRANT_STEP` 키. `MODEL_SUBCOMMANDS`에 더하면 `LEASE_FREE`에도 넣을지 정한다.
  - 버전 선택·위임 계약(`runtimeSelect.ts` 머리말 — `runtime.json`·`release.json`·`RUNTIME_KEY`·`CODE_AGENT_RUNTIME_SELF`)은 이미 설치된 진입점이 새 릴리스를 부르는 규약이라 바꾸지 않는다. 승인·증거·작업 기록의 형식을 바꾸면 `STATE_SCHEMA`를 올린다(낮은 세대의 릴리스는 그 프로젝트에 적용되지 않는다). 다음 작업을 여는 명령(`cliMain.ts` `opening`)을 바꾸면 hook 이 그 직전에 적용하는 `runtimeSelect.ts` `OPENING_COMMAND`도 맞춘다.
  - Codex exec 배너·`CODEX_TURN` → `crossFailureText`. 교차 자식이 여는 명령 → `CROSS_CHILD_READONLY`·§5.3 0단계. `ca-review`·`ca-plan` 4-1 교차 문장 → `codexText` 권한 상승 정규식.
  - 재시도 규약 → §6.4 생성 블록을 `renderRetryPolicyTable()` 출력으로 다시 붙인다. 시험은 표에 렌더되는 값만 보므로 §6.4 산문에 숫자를 쓰지 않는다.
- 코드 규칙:
  - CLI·hook 의 사용자 문구는 스킬·도구 이름을 리터럴로 쓰지 않고 `hostText.ts` 표기 함수를 부른다(파일·확인 화면에 기록되는 문자열만 예외).
  - hook 경로 모듈(`hook`·`codexHook`·`stopHook`·`sessionHook`과 그 import)은 명령 모듈을 정적으로 import 하지 않는다 — 쓰는 분기 안에서 `require`하고 그 `require`를 `try`로 감싸지 않는다. 새 hook 하위 명령은 `cli.ts` `HOOKS`와 `hookFailureExit` 표에 함께 더한다.
  - 동의 제목(`CONSENT_TITLES`)·카운터 이름표(`COUNTER_LABEL`)·안내 문구(`retryPolicy.ts`)는 한 모듈이 원천이다 — 따로 정의하지 않고 import 한다. 단가표(`prices.ts`)에는 번들 claude-api 스킬 표에 값이 있는 모델만 넣는다.
- `template/claude/**` 문장을 바꾸면 Codex 사본이 `src/agent/hosts.ts`의 `codexText()`로 변환된다. 문장째 치환(`CODEX_SENTENCES`)과 장시간 실행·교차 4-1 리터럴 치환의 원문이 템플릿과 글자 그대로 같아야 한다 — 다르면 오류 없이 치환되지 않는다. 17개 스킬의 질문·동의 공통 문단도 같은 글자여야 한다. 예외가 둘 있다. `ca-answer/SKILL.md`는 변환하지 않고 `template/codex/ca-answer.md`로 대체하며, 에이전트 머리말의 `description`은 변환 없이 옮긴다. 이 둘은 따로 맞춘다.
- 템플릿 문장을 늘려 `src/test/templateBudget.test.ts` 예산을 넘기면 필요할 때만 읽는 보조 문서로 옮기거나, 예산을 올리는 근거를 `doc/reviews/`에 남기고 `BUDGET`을 고친다(`node scripts/template-sizes.cjs --suggest`).
- 문서와 코드 주석에는 현재 동작·계약·설계 근거만 쓴다. 과거 지적 번호·완료된 작업 지시·변경 경위는 지운다. 호환 처리는 적용 조건과 현재 동작으로 설명하며, 실제 호스트에서 확인한 버전처럼 사실의 조건은 남긴다. 검증 기록은 최신 결과·생략·미확인 범위와 템플릿 예산 근거를 유지하고 `doc/reviews/README.md`에서 연결한다.
- 사용자에게 보이는 문서는 한국어로, 기존 문체를 따른다.

## 빌드와 테스트

```sh
npm ci
npm run build
npm test
```

Node 24.19.0 이상 24.x (`>=24.19.0 <25`)가 필요하다. 전체 테스트는 파일 단위 최대 4개 병렬로 실행한다(벽시계는 가장 긴 파일과 동시에 도는 파일들의 CPU·프로세스 경합이 함께 정하며, 실측 시간과 실행 조건은 검증 기록에 남긴다. 한 파일이 약 90초를 넘거나 그 파일 하나가 벽시계를 정하면 주제별로 나눈다). 플랫폼 조건으로 4개가 생략된다. agent-knowledge 빌드(`AGENT_KNOWLEDGE_DIST`, 기본 `C:/IdeaProjects/agent-knowledge/dist`)·공통 계약 사례(`AGENT_KNOWLEDGE_ROOT`)가 없는 PC 에서는 실제 CLI 시험(`agentKnowledgeRealCli`·`knowledgeGateRealCli`)과 인계 수신 계약 시험(`knowledgeHandoffContract`)도 생략된다 — 생산자 저장소는 읽기만 한다. `npm test`는 `tsc` 뒤 `scripts/prune-dist-tests.cjs`로 지운·옮긴 시험과 도우미의 옛 `dist/test` JS 산출물을 지운다.

## 실험할 때

- 대상 프로젝트 동작은 임시 git 저장소에서 `node <이 저장소>/dist/agent/cli.js <명령>`으로 확인한다. 이 저장소 루트에 `init`을 실행하지 않는다.
- 실험 중 `code-agent update`(소스 업데이트)를 실행하지 않는다. 이 명령은 터미널에서 미리보기를 확인하면(`update` 입력) 이 저장소의 upstream 을 fetch 하고 사용자 홈의 릴리스 저장소(`~/.code-agent/releases`)에 `npm ci`·build 해 등록한 뒤 그 프로젝트에 적용한다. 버전 적용 실험은 임시 폴더의 릴리스 저장소(`CODE_AGENT_RELEASE_HOME`)와 `update --apply-release`로 하고(`runtimeRelease.test.ts`의 방식), 템플릿 적용 확인은 `update --templates-only`로 한다.
- 다른 작업이 테스트를 돌리는 동안 `npm run build`를 다시 실행하면 `dist`가 경합한다.
- Windows 에서 `codex exec -c projects={…}`로 임시 프로젝트를 신뢰할 때 키는 Windows 경로(`C:\…`)로 쓴다. 슬래시 경로는 신뢰로 인정되지 않아 프로젝트 hook 이 알림 없이 돌지 않는다.

## 커밋 메시지와 기존 변경 보존

커밋 메시지는 [doc/commit-convention.md](doc/commit-convention.md)와 .gitmessage를 따른다. 첫 줄은 현재 Git 브랜치에서 계산한 식별자, 둘째 줄은 한국어 제목이다. 빈 줄 뒤 실제 변경 항목을 두 개 이상 적고, 검증 명령과 이번 실행 결과·범위를 기록한다. FAIL/NOT_RUN에는 원인과 후속 조건을 적으며 이전 티켓·테스트 수·PASS를 복사하지 않는다.

설치는 node scripts/git/install-commit-hooks.mjs, 검사는 node --test scripts/git/commit-message.test.mjs로 수행한다. 기존 훅·전역 설정·사용자 변경과 인덱스를 보존하며 요청 밖 파일을 add/reset/restore하지 않는다. 훅 설치는 커밋·푸시 권한을 뜻하지 않는다. 이 규칙은 자동 생성 영역 밖에서 유지한다.
