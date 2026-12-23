# master 연동 — 통신 계약과 실행 제어

여러 프로젝트를 나눠 맡기는 상위 조정자(master-agent)가 이 프로젝트의 code-agent 절차를 시작·관찰·정지·재개·인계하는 창구다. 개발 절차(접수·분석·계획·구현·검증·리뷰·반영)와 완료 조건은 바꾸지 않는다. master 는 같은 절차를 비대화형 호스트 세션으로 돌리고, 사람이 따로 준 권한 범위에서만 동의·질문에 판단을 낸다.

코드는 `src/agent/master/`에 있다. 계약 상수(명령·오류 코드·이벤트·실행 상태·위임 동작·정책 기본값)는 `protocol.ts` 하나가 원천이다.

선행 작업의 계약 자료는 [외부 의존 계약 인계](dependency-contracts.md)의 JSON과 `planning contracts`로 담당에게 전달한다. `planning reuse-answer`의 `contract` 출처는 사람 답과 master 위임·전달 출처를 대신하지 않으며, v1의 위임 권한 검사는 그대로 적용한다.

## 1. 적용 조건과 역할

master 관리 작업은 반영 때 회차 커밋을 합치지 않는다. 검증 시점 HEAD 바로 다음의 반영 커밋 하나를 유지한다.

| 항목 | 동작 |
|---|---|
| 적용 대상 | 사람이 터미널에서 `code-agent master enable` 로 켜거나, PC 신뢰를 한 번 등록한 뒤 대시보드에서 사람이 확인해 [페어링](#pc-신뢰와-대시보드-페어링)으로 켠 프로젝트(`.code-agent/master/binding.json`)와, 그 안에서 master 실행이 열거나 사람이 `master recover`로 명시적으로 연결한 작업(`works/<작업 ID>.json`)이다. 켜지 않은 프로젝트에서는 `master call` 이 `not-enabled` 를 돌려줄 뿐 아무것도 쓰지 않고, 기존 CLI·hook·동의는 그대로다 |
| 연동하지 않은 작업 | 켠 프로젝트라도 연결하지 않은 독립 작업은 master가 임무로 이어 실행하지 않고(`not-enabled`) AI 위임 판단도 받지 않는다. 종료 세션 복원은 원래 질문·대화를 확인한 사람의 명시적 연결이며 AI grant를 주지 않는다. 대시보드 사람 채널은 독립 작업의 질문·동의도 조회·응답할 수 있다([계약](dashboard-interactions.md)) |
| 연결과 권한 | 토큰은 요청자를 확인할 뿐 승인 권한이 아니다. 승인·답 위임은 사람이 `code-agent master grant` 로 준 권한 범위 안에서만 받는다 |
| 역할 | master — 요구 분석·프로젝트별 배분·의존성·재계획·전체 완료와 독립 검증. code-agent — 프로젝트 안의 실행과 로컬 검증·승인 조건. 실행 감독(`master supervise`) — 호스트 세션과 프로세스의 실행·정지·생존 확인 |

master 실행도 같은 스킬·hook·CLI 를 거친다. 동의는 `consent.ts`의 같은 적용 함수로, 상태는 `status --json`과 같은 `stateView`로 본다. master 전용 실행 경로나 게이트 생략은 없다.

## 2. 전송과 요청·응답

같은 PC 의 CLI 호출이다. `code-agent master call` 이 stdin 의 JSON 요청 한 건을 읽어 stdout 에 JSON 응답 한 건을 쓴다(성공 0, `ok:false` 는 1). 서버·포트·밀어넣기 연결은 없다.

```jsonc
// 요청
{ "protocol": "code-agent.master", "version": 1, "type": "submit",
  "controller": "master-a", "generation": 3, "token": "<enable·pair 때 받은 토큰>",
  "commandId": "inv-7f2c…",                 // 상태를 바꾸는 요청에 필수
  "expect": { "stateVersion": "sha256:…", "work": null, "attempt": null },
  "payload": { … } }
// 응답
{ "protocol": "code-agent.master", "version": 1, "ok": true, "type": "submit", "commandId": "inv-7f2c…",
  "replayed": false, "result": { … },       // 실패면 "error": { "code", "message", "detail" }
  "events": { "logId": "…", "latestSeq": 42 },
  "ownership": { "controller": "master-a", "generation": 3, "handover": "ho-…:stopping" },
  "at": "2026-10-15T…" }
```

모르는 필드·프로토콜·버전·명령은 처리 전에 거부한다(`invalid-request`·`unsupported-protocol`·`unsupported`).

## 3. 기능 협상 — `hello`

`execution`은 LangGraph 프레임워크·그래프 형식 버전·SQLite 체크포인트·재개 명령·권한 원천을 알린다. 무인 호스트도 `code-agent flow advance --json`의 [인계 계약](langgraph.md#호스트의-실행-계약)을 따른다.

인증 없이 받는다. 돌려주는 것: 지원 버전, code-agent 버전과 상태 형식 세대(`stateSchema`), 프로젝트 ID 와 연동 여부, 등록 제어자, 지금 소유, 명령 목록(open·read·mutating), 호스트(`claude`·`codex`의 start·continue 지원), 승인 방식(사람 응답 채널과 위임 채널 `master-delegation`·위임 가능 동작·사람만 하는 동작·판단 분류, `requireVerifiedApproval` 이면 `delegationAvailable: false`), 이벤트 종류, 실행 상태, 오류 코드, 정책, 지원하지 않는 기능(`unsupported` — `transport:network`, `delegate:human-only-actions`, `events:push`)과 이유, 페어링(`pairing`), 관리 실행 호스트(`managedHost`), 지식 검색 연결(`knowledge`).

```jsonc
"pairing": { "supported": true, "version": 1, "signature": "Ed25519", "domain": "code-agent.master-pair.v1", "trustedControllers": ["dashboard"] },
"managedHost": { "selected": "claude", "source": "default", "installedHosts": ["claude", "codex"], "execution": null, "ready": true, "state": "ready",
                 "problems": [],   // 문제마다 { "code", "message" }
                 "runSelection": { "supported": true, "modes": ["claude", "codex", "both"] },
                 "runReadiness": {   // 실행 방식마다 { "ready", "state", "blocking": [{ "host", "code", "message" }] }
                   "claude": { "ready": true, "state": "ready", "blocking": [] },
                   "codex": { "ready": false, "state": "project-untrusted", "blocking": [{ "host": "codex", "code": "codex-project-untrusted", "message": "…" }] },
                   "both": { "claude": { "ready": true, "state": "ready", "blocking": [] }, "codex": { "ready": false, "state": "project-untrusted", "blocking": [ … ] } } },
                 "hosts": { "claude": { "ready": true, "state": "ready", "problems": [] },
                            "codex": { "ready": false, "state": "project-untrusted", "problems": [ … ], "checkedAt": "…", "target": { "executable": "…", "codexHome": "…", "version": "0.163.0" } } } },
"knowledge": { "schemaVersion": 1, "mode": "enabled",
               "refs": { "supported": true, "accepted": true, "max": 20, "versions": [1, 2], "supportedVersions": [1, 2], "maxBytes": 32768,
                         "requiredGate": true, "requiredDefault": true, "scope": "registered-docs" },
               "gate": { "resume": "knowledge-blocked", "actions": ["knowledge-reverify", "knowledge-replan"],
                         "causes": ["unverified", "hash-mismatch", "identity-mismatch", "expired", "source-changed", "source-deleted", "scope", "adapter"],
                         "ttlSeconds": 86400, "command": { "type": "knowledge", "actions": ["verify", "replace"] } } }
```

`knowledge`는 이 프로젝트의 지식 검색 연결(`context.docs` 자리 — [agent-knowledge 연결](plugins.md#10-agent-knowledge-연결))이다. `mode`는 `code-agent.json`의 선언이다 — 선언 없음 `off`, 비교만 하는 `shadow`(`plugins.<이름>.shadow`), 결과를 쓰는 `enabled`(`plugins.<이름>.slots`). 설정을 읽지 못하면 `off`다. `refs.accepted`는 `enabled`이고, 이 PC 에 그 플러그인이 `context.docs`로 등록돼 있고, 어댑터가 describe 의 `accepts`에 `context.docs.refs`를 적었을 때만 `true`다. 플러그인 이름·명령·설정 경로는 알리지 않는다. `refs.versions`는 **지금** 받는 인계 형식이다 — 형식 2(색인 식별·원본 범위·분할)는 어댑터가 `context.docs.refs.indexed`까지 협의한 등록일 때만 들고, 아니면 `[1]`이다. `supportedVersions`는 이 빌드가 읽는 형식, `maxBytes`는 인계 정본 JSON 의 바이트 상한, `requiredGate: true`는 실패한 `required` 참조가 그 작업의 진행을 실제로 막는다는 표시, `requiredDefault`는 `required` 생략값, `scope: "registered-docs"`는 이 저장소의 등록 문서(어댑터 설정이 대응시킨 프로젝트·원본) 밖 참조를 받지 않는다는 뜻이다. `gate`는 진행 게이트의 재개 코드·회복 동작·원인 갈래·검증 기록의 유효 시간과 회복 명령이다(§4 `knowledge`, [플러그인 §10.9](plugins.md#109-진행-게이트--required-인계-참조)). master 는 `refs.accepted`가 `true`이고 `refs.versions`에 든 형식으로만 `submit`에 `knowledge`를 싣는다(§11 [지식 항목 참조 인계](#지식-항목-참조-인계)). 이 형식 번호는 생산자 응답 형식(agent-knowledge `responseVersion`)과 다른 번호다. `knowledge`를 알리지 않는 code-agent 는 `submit`의 `knowledge`를 읽지 않고 버리므로 보내지 않는다. `refs.versions`가 없는 code-agent 는 형식 1만 받는다.

`trustedControllers`는 이 PC 에서 신뢰한 제어자 ID 뿐이다. 키·토큰·키 경로는 넣지 않는다. `managedHost.selected`는 켠 연동이면 지금 선택될 호스트(`source`: `execution`·`execution-main`·`binding`), 켜기 전이면 켜면 선택될 호스트(`execution`·`execution-main`·`installed`·`default`, §11)다. `state`는 실행 준비 상태다 — 설치 누락 `not-installed`·프로젝트 미신뢰 `project-untrusted`·hook 검토 필요 `hooks-review`·조회 실패 `query-failed`·확인 중 `checking`·준비 완료 `ready`. 앞 단계가 막히면 뒤 단계는 판정하지도 알리지도 않는다(설치가 막히면 Codex 신뢰를 묻지 않고, 프로젝트를 신뢰하지 않았으면 hook 검토를 알리지 않는다). `problems`의 `code`는 설치 단계의 `host-not-installed`(설치 기록에 없음)·`hooks-missing`·`settings-unreadable`·`hosts-unreadable`·`execution-unreadable`과, Codex 는 `codex-not-found`(실행 파일 없음)·`codex-hooks-invalid`·`codex-hooks-not-loaded`·`codex-hooks-disabled`(`[features] hooks = false`)·`codex-unsupported`(이 판정을 지원하지 않는 Codex)·`codex-project-untrusted`·`codex-project-disabled`·`codex-hooks-untrusted`·`codex-query-failed`·`codex-sandboxed`·`codex-checking`·`codex-unchecked`다. `ready`가 `true`일 때만 관리 실행 접수가 받는다 — 조회 실패·확인 중도 `invalid-state`로 거부된다. `selected`·`ready`·`state`·`problems`는 실행 방식을 고르지 않은 실행에 쓰는 호스트의 판정이다. `runSelection.modes`는 `submit`의 `execution`으로 고를 수 있는 실행 방식이다(설치 기록의 호스트, 둘 다 있으면 `both`도 — §11). 고를 수 있다고 실행 준비가 된 것은 아니다 — `runReadiness`가 실행 방식마다의 준비와 차단 이유(`blocking`, 호스트 표시)이고, `both`는 주 호스트마다 그 호스트의 관리 실행 준비와 다른 호스트의 교차 검증 준비(설치와 실행 파일 — 교차 검증의 Codex 는 읽기 전용 `exec`라 신뢰가 필요 없다. 코드 `cross-host-config`·`cross-host-not-found`)를 합친다. `hosts`는 설치된 호스트마다의 관리 실행 준비(`ready`·`state`·`problems`, Codex 는 판정 시각 `checkedAt`과 물은 대상 `target`)다. master 는 `runSelection`이 없는 code-agent 에는 `execution`을 보내지 않는다.

Codex 준비는 관리 실행과 같은 실행 파일(연동의 Codex 호스트 설정 `command`)·`CODEX_HOME`·작업 경로로 Codex app-server 에 `config/read`·`hooks/list`를 물어 판정한다(설정 파일을 읽어 추정하지 않는다 — [Codex 연동](codex.md)). 판정은 사용자 키 자리(`CODE_AGENT_HOME` 또는 `~/.code-agent`)의 `cache/codex-readiness/`에 저장소·`CODEX_HOME`·실행 파일·code-agent 버전마다 남고, 실행 파일·Codex 사용자 설정·프로젝트 hook·설정 파일의 지문이 같을 때만 다시 쓴다. `hello`는 묻지 않고 이 판정만 읽는다 — 없거나 기한(10분, 조회 실패는 30초)이 지났으면 연동한 프로젝트에서만 분리 프로세스(`code-agent master codex-check`)가 다시 묻고, 그동안은 `checking`이다. 인증 없는 `hello`가 실행을 일으키므로 실행 파일이 절대 경로일 때만 띄운다(상대 경로 설정이면 `codex-unchecked`로 남고 사람이 `doctor`로 묻는다). 사람이 Codex 에서 신뢰·검토하면 사용자 설정의 지문이 바뀌어 다음 `hello`가 다시 묻게 한다. 접수·재개·복원은 기한 안의 판정을 다시 쓰고 없으면 8초 안에서 묻는다. 감독은 실행할 app-server 에 같은 판정을 다시 해 준비일 때만 턴을 시작한다. 거부의 `detail`은 `{ host, state, missing, problems(코드 목록), hooks? }`이고, `both`의 교차 검증 호스트 때문이면 `role: "cross"`가 붙는다.

## 4. 명령

| 종류 | 명령 | payload | 비고 |
|---|---|---|---|
| open | `hello` | — | 인증 없음 |
| open | `pair.challenge` | `controller` | 토큰 없음. PC 에서 신뢰한 제어자에게 일회성 챌린지([페어링](#pc-신뢰와-대시보드-페어링)) |
| open | `pair` | `challengeId`, `controller`, `approval{actor, approvedAt, shownHash}`, `signature` | 토큰 없음, PC 신뢰 키 서명. `commandId` 필수(같은 ID 재전송은 기록된 응답). 연동 켜기·토큰 교체와 사람 채널 등록([페어링](#pc-신뢰와-대시보드-페어링)) |
| read | `snapshot` | — | 소유·정책·실행(활성은 프로세스 확인 포함)·`stateView`·이벤트 위치·작업 연결. 재조정 후 낸다 |
| read | `events` | `after`, `logId`, `limit` | §6 |
| read | `heartbeat` | — | 소유·활성 실행·이벤트 위치·`stateVersion` |
| read | `command` | `commandId` | 그 명령의 처리 상태·기록된 응답·연결된 실행. 낸 제어자만 본다 |
| read | `result` | `runId` | 실행 요약과 결과 근거(§9), `final` |
| read | `questions` | `workId?` | 질문 문서와 `questionsHash`·답 출처 |
| read | `consents` | `ids?` | 열린 동의와 `shownHash`·`humanOnly`·`preparedByMasterRun` |
| read | `grants` | — | 이 제어자의 권한과 사용 수 |
| read | `interactions` | `after?`, `limit?` | 영속 요청 변경 커서·상세 목록 |
| read | `interaction` | `requestId` | 질문·추천·동의 전문·응답 가능 여부·임대 충돌 |
| read | `interaction.result` | `requestId` | 수신·소비·적용·재개 결과 |
| mutating | `interaction.respond` | `requestId`, `expectedRevision`, `contentHash`, `challenge`, `channelId`, `signature`, `submission` | 별도 사람 채널. [계약·예제](dashboard-interactions.md) |
| mutating | `submit` | `mode`(start·continue), `prompt`(≤20000자), `sessionId`(continue), `execution`(start — §11), `knowledge`(start — [§11](#지식-항목-참조-인계)), `links`, `timeoutMs` | §5 |
| mutating | `resume` | `runId`, `prompt?`, `links?` | 끝난 실행(`paused`·`blocked`·`completed`·`failed`·`unknown`·`cancelled`)의 세션을 잇는다 |
| mutating | `knowledge` | `action`(verify·replace), `workId?`, `reason`(replace), `knowledge`(replace — 새 인계 또는 `null`) | 작업에 고정된 인계 근거의 회복([§11](#지식-항목-참조-인계)). 그 작업의 실행이 진행 중이면 `busy` |
| mutating | `pause`·`cancel` | `runId`, `reason?`, `graceMs?`, `force?`, `waitMs?` | §7 |
| mutating | `decide` | `consentId`, `verdict`, `decisionId`, `grantId`, `category`, `reason`, `evidence[]`, `shownHash`, `choices?` | §8 |
| mutating | `answer` | `actor`(ai·human), `decisionId`, `grantId`, `category`, `reason`, `evidence[]`, `questionsHash`, `answers[{q, answer}]`, `workId?` | §8 |
| mutating | `handover` | `action`(request·advance·accept·abort·status), `to`, `handoverId` | §10 |
| mutating | `reconcile` | — | 실행·인계를 프로세스 확인과 함께 대조한다 |
| mutating | `policy` | `patch` | §12 정책 일부를 바꾼다(범위 검사) |
| mutating | `revoke` | `grantId`, `reason?` | 자기 권한만 회수한다. 권한을 주는 명령은 없다 |
| mutating | `task-branch` | `taskNumber`, `workId`, `commit` | 인계된 작업의 로컬 `task/<번호>`를 생성하거나 fast-forward한다 |

`task-branch`는 제어 잠금 안에서 토큰·소유자·세대를 재확인한다. TASK 번호와 작업 ID는 영숫자로 시작하는 영숫자·점·하이픈·밑줄 64자 이내이며 브랜치 이름은 Git 규칙도 충족해야 한다. 전체 커밋 해시(소문자 40자 또는 64자), 단일 부모, 해당 작업의 반영 영수증 변경, 사람 선택 또는 승인된 위임, 연결된 제어자와 실행 호스트·세션을 대조한다. master는 별도로 인계 순서와 검증 증거를 확인한다.

같은 커밋이면 그대로 성공한다. 다른 작업 트리에서 사용 중이거나 현재 체크아웃한 브랜치, 심볼릭 참조, 이름 충돌, 갈라진 이력은 변경하지 않는다. 변경할 때는 예상 이전 해시를 지정한 `git update-ref --no-deref`를 사용한다. 체크아웃·reset·push는 수행하지 않는다. 성공 응답에는 `branch`·`workId`·`commit`이 들어간다.

`links`(`missionId`·`taskId`·`attemptId`·`planVersion`·`invocationId`)는 실행 기록과 작업 연결에 남아 master 의 임무·작업·시도·계획과 code-agent 의 작업·시도·세션을 잇는다.

`hello.interactions`는 스키마·단계·지원 동의·소비자·독립 세션·재개 범위를 공개한다. 사람 채널은 `master human enable|disable --controller <ID>`로 TTY에서 등록·폐기하거나 [페어링](#pc-신뢰와-대시보드-페어링)이 연동과 함께 등록한다. `interaction.*`는 master 목표·작업 연결이나 AI grant 없이도 설정·운영·독립 호스트의 요청에 사용할 수 있다. 호스트의 `interaction publish`는 유효한 대시보드 사람 채널을 먼저 확인한다. 연결이 없는 단독 대화는 호스트 선택 UI를 사용하며, 질문 저장을 UI 표시로 취급하지 않는다. 일반 `answer`·`decide`의 위임 범위는 그대로다. `interaction.changed` 이벤트의 `cursor`로 요청 목록을 다시 조회한다. 영속 질문은 다음 버전 적용을 막는 진행 상태다.

### 오류 코드

| 코드 | 뜻 |
|---|---|
| `invalid-request` | 꼴·값 오류. 지식 인계는 `detail.reason` 으로 가른다 — `knowledge-format`·`knowledge-version`(모르는 형식이거나 지금 받지 않는 형식)·`knowledge-limit`·`knowledge-too-large`·`knowledge-duplicate`·`knowledge-scope`(등록 문서·대응 프로젝트 밖 — `detail.refs[]` 에 참조마다 `not-in-docs`·`out-of-scope`) |
| `unsupported-protocol`·`unsupported` | 모르는 프로토콜·버전·명령·호스트 |
| `not-enabled` | 연동을 켜지 않은 프로젝트, master 실행이 열지 않은 작업 |
| `unauthorized` | 등록되지 않은 제어자·토큰 불일치·다른 제어자의 명령 조회, 페어링의 PC 신뢰 없음·서명 없음·서명 불일치 |
| `fenced` | 지금 소유자가 아니거나 세대가 다르다(이전 소유의 늦은 요청), 다른 제어자가 소유한 프로젝트의 페어링 |
| `handover-in-progress`·`handover-unaccepted` | 인계 중에 받지 않는 명령, 이전된 뒤 새 제어자가 아직 인수하지 않음 |
| `conflict` | 같은 `commandId`의 다른 내용, 다른 임무·작업에 묶인 작업, 작업에 고정된 것과 다른 지식 참조, 이미 답한 질문, 인계 중인 프로젝트의 페어링 |
| `stale-state` | 기대한 `stateVersion`·동의 내용 해시·질문 문서 해시가 지금과 다르다, 페어링 챌린지 없음·만료·재사용·다른 제어자·다른 프로젝트 경로 |
| `busy` | 실행 중인 실행이 있다·지금 작업을 다른 세션이 쥔 신선한 작업 임대(작업이 없을 때 남은 임대, 다른 작업의 임대, 푼 임대, 30분 무활동 임대는 해당하지 않는다)·동의를 준비한 실행이 끝나지 않았다 |
| `not-found`·`invalid-state` | 대상이 없다·지금 재개 판정이나 상태에서는 그 동작을 하지 않는다(만료된 요청, 처리기가 거절한 판단·응답, 지식 참조를 받지 않는 프로젝트의 `knowledge` 포함) |
| `human-required` | 사람만 하는 동작·critical 판단·master 실행이 준비하지 않은 동의 |
| `grant-missing`·`grant-expired`·`grant-revoked`·`grant-exhausted`·`scope-exceeded` | 권한 없음·만료·회수·한도 소진·동작·작업·경로 범위 밖 |
| `duplicate-decision` | 같은 `decisionId`를 다시 썼다 |
| `policy-forbids` | `requireVerifiedApproval` 프로젝트의 위임, ambiguous 승인, 위험한 호스트 설정, 페어링 요청의 정책·호스트·위임 권한 필드, 링크인 키·토큰 자리 |
| `host-unavailable`·`internal` | 호스트를 띄우지 못함·처리 도중 끊긴 명령 등 |

## 5. 원자적 수락과 중복 방지

상태를 바꾸는 요청은 제어 잠금(`.code-agent/master/control.lock`) 안에서 한 번에 처리한다.

읽기 요청의 `owner.lastSeenAt` 갱신도 같은 잠금을 짧게 기다려 얻은 뒤 현재 소유자·세대를 다시 확인한다. 잠금이 바쁘면 갱신을 생략하고 조회는 계속하므로 인계가 기록한 세대·상태를 낡은 owner로 덮지 않는다. 실행 잠금은 PID 생존뿐 아니라 OS 시작 식별값과 `supervisor.marker` 명령줄 표지를 대조해 PID 재사용을 구분한다. 시작 식별값을 알 수 없는 경우는 살아 있는 주인을 회수하지 않으며, 빈 잠금 파일은 주인 기록 유예를 지난 뒤 판단한다.

1. `commandId` 기록(`commands/<ID>.json`)을 본다. 같은 내용(요청 해시 — `type`·`controller`·`expect`·`payload`)이면 기록된 응답을 `replayed: true`로 그대로 돌려주고 다시 실행하지 않는다. 다른 내용이면 `conflict`.
2. 처리 전에 `received`를 먼저 쓴다. 처리 도중 끊겨 `received`로 남은 명령의 재전송은 다시 실행하지 않는다 — 그 명령으로 접수된 실행이 있으면 그 실행을 `recovered: true`로 돌려주고, 없으면 `internal`(결과를 확인할 수 없음)로 답한다. master 는 `snapshot`으로 대조한 뒤 새 `commandId`를 쓴다.
3. 소유·세대 대조(§10) → 실행·인계 재조정 → 처리 → `accepted`(응답 포함) 또는 `rejected`로 기록하고 `command.accepted`·`command.rejected` 이벤트를 남긴다.

`submit`은 같은 잠금 안에서 다음을 함께 확인한 뒤에만 실행을 접수한다: 실행 중인 실행 없음(`busy`), 지식 참조의 꼴·수락 여부(§11), `expect`(`stateVersion`·`work`·`attempt` — 다르면 `stale-state`), 작업 임대(다른 세션이면 `busy` — 끝난 master 실행의 세션이 쥔 임대만 푼다), 작업 연결(사람이 연 작업이면 `not-enabled`, 다른 임무·작업이면 `conflict`), 재개 판정(`no-work`·`ready`·`replan-required`만 시작 — `knowledge-blocked`는 `invalid-state`로 거부하고 `knowledge` 명령으로 회복한다, continue 는 자기 시도 실행 중 대기도 받는다. master 위임 판단이 수정 요청으로 닫은 확인 요청을 다시 준비할 자리 — `needs-human`·`reapproval-required`의 요구 확정·계획·반영 확인이고 같은 동작의 마지막 동의가 위임 수정 요청이다 — 는 그 동의를 준비한 세션의 continue 만 받는다. 사람이 낸 수정 요청은 사람 경로로 남는다. 그 밖의 사람 판단 대기·한도·관측 불가는 `invalid-state`). 접수하면 프롬프트·실행 기록을 `accepted`로 쓰고 감독 프로세스를 띄운다. 감독이 시작하지 못하고 끝나도 기록은 남아 재조정이 `abandoned`로 닫는다.

`task-branch`는 재전송도 소유·세대를 먼저 확인한다. 기록이 `received`에 머물면 작업 근거와 현재 ref가 일치할 때만 성공 응답을 복원한다. 다르면 쓰지 않고 거부한다. master는 응답 후 실제 ref를 다시 확인한다.

응답을 잃은 master 는 같은 `commandId`로 다시 보내거나 `command`로 처리 상태를 묻는다. 둘 다 실행을 두 번 만들지 않는다. 명령 기록 파일은 commandId의 SHA-256 이름을 쓰고 읽을 때 원래 ID를 재대조한다.

사람이 확인한 호스트 전환 인계 기록이 있으면 `needs-human`의 질문·요구 확정·계획·반영 확인 준비 자리에서 같은 작업의 새 호스트 실행을 한 번 받을 수 있다. 기존 작업 연결·브랜치·HEAD·소유 세대·대상 호스트를 대조하며 인계 ID를 실행에 묶는다. 이는 답·승인의 대체가 아니고 미응답 질문 재발행과 동의 준비를 위한 예외다([호스트 전환 인계](#호스트-전환-인계)).

## 6. 이벤트·heartbeat·재동기화

`snapshot.state.graph`와 실행 결과의 `state.graph`는 최신 실행 ID·thread·그래프·노드·상태·이벤트 순번을 제공한다. 관찰 시 달라진 값은 `graph.changed` 이벤트에 남는다. 그래프 관찰만 바뀌면 업무 `stateVersion`은 바뀌지 않는다.

`events.jsonl`은 순번(`seq`, 1씩 증가) 기록이고 `events-meta.json`의 `logId`가 기록 하나를 가린다. 모든 응답에 `events: {logId, latestSeq}`가 붙는다. 메타와 마지막 이벤트의 큰 순번을 이어 중단 뒤에도 순번을 재사용하지 않는다. 최근 이벤트를 최대 10,000건 보관하며 1,000건 단위로 정리한다. 조회는 필요한 꼬리만 읽는다.

- `events {after, logId}` → `after` 다음부터 `limit`개와 `latestSeq`·`hasMore`. 기록 ID 가 다르거나(기록이 새로 만들어짐) `after`가 최신보다 크거나 이미 지난 구간이면 `gap: true` — master 는 `snapshot`으로 다시 맞추고 그 위치부터 읽는다.
- 종류: 연동·권한·정책(`binding.*`·`controller.added`·`human-channel.changed`·`grant.*`·`policy.changed` — 연동·제어자·사람 채널 이벤트의 `data.channel`은 연결 방식 `tty`·`dashboard-pairing`), 명령(`command.*`), 실행(`run.accepted`·`starting`·`started`·`stop-requested`·`finished`·`abandoned`·`orphaned`·`unknown`), 연결(`master.disconnected`·`reconnected`), 진척(`work.bound`·`phase.changed`·`attempt.changed`·`resume.changed`·`question.*`·`consent.*`·`verification.recorded`), 판단(`decision.recorded`·`applied`·`rejected`·`answer.recorded`), 지식 인계 근거(`knowledge.verified`·`knowledge.blocked`·`knowledge.replaced` — `knowledge` 명령이 남긴다), 인계(`handover.*`). 진척 이벤트는 감독이 `progressMs`마다 `stateView`를 직전 관찰(`observed.json`)과 비교해 남긴다.

세 가지를 따로 낸다:

| 구분 | 근거 | 어디에 |
|---|---|---|
| 연결 | 지금 제어자의 마지막 요청 시각(`owner.lastSeenAt`) | 감독이 `masterTimeoutMs`를 넘기면 `master.disconnected`, 다시 오면 `reconnected` |
| 프로세스 생존 | 감독 heartbeat(`supervisor.heartbeatAt`)와 OS 프로세스 확인(pid + 명령줄 표지 — `alive`·`dead`·`reused`·`unknown`) | `snapshot`·`result`의 `liveness` |
| 업무 진척 | code-agent 상태의 단계·시도·재개 판정·질문·동의·검증 | 진척 이벤트, `stateVersion` |

연결 끊김은 실패·재배정 근거가 아니다. 정책 `onMasterDisconnect`가 `continue`(기본)면 실행을 그대로 두고, `pause`면 협력 정지를 건다. heartbeat 가 늦은 것만으로 실행을 끝난 것으로 보거나 다시 배정하지 않는다 — 실행 중인 실행이 있는 동안 새 `submit`은 `busy`다.

## 7. 실행 상태와 정지·취소·재개

그래프 진입과 실행 노드 시작에서 제어자·소유 세대·정지 요청을 확인한다. `pause`·`cancel`·인계 뒤 이전 실행은 다음 노드를 진행하지 못한다. 이미 실행 중인 자식 프로세스의 정지는 아래 감독 규약을 따른다.

```text
accepted → starting → running → stopping → completed | blocked | failed | cancelled | paused
accepted ─(startTimeoutMs 안에 감독 없음)→ abandoned
starting|running|stopping ─(감독 사라짐, 호스트 살아 있음·확인 불가)→ orphaned ─(강제 취소·호스트 종료 확인)→ cancelled | unknown
starting|running|stopping ─(감독·호스트 모두 사라짐)→ cancelled | paused(정지 요청이 있었으면) | unknown
```

활성 상태는 `accepted`·`starting`·`running`·`stopping`·`orphaned`이고 나머지는 끝 상태다. 끝 상태에서 다시 실행하려면 `resume`(같은 세션 `--resume`)이나 새 `submit`을 낸다. 재조정은 어떤 경우에도 실행을 다시 시작하거나 성공으로 바꾸지 않는다.

- 끝 상태 판정(감독): 시간 상한 초과 → `failed`, 정지 요청 → `cancelled`·`paused`, 호스트 실패(종료 코드·`is_error`) → `failed`, code-agent 재개 판정이 사람 판단·한도·관측 불가·소유 충돌·오래된 요청 → `blocked`, 그 밖 → `completed`. `completed`는 호스트 턴이 정상으로 끝났다는 뜻이고 작업 성공이 아니다(§9).
- `pause`·`cancel`: 접수만 된 실행은 바로 끝 상태가 된다. 실행 중이면 기록에 정지 요청을 남기고(요청 접수) hook 이 그 실행 세션의 모든 도구를 막아 모델이 턴을 끝내게 한다(협력 정지). `graceMs`(상한 `stopGraceMs`)가 지나거나 `force: true`면 감독이 확인된 호스트 프로세스 트리를 끝낸다(강제 종료). 결과의 `outcome`이 `cooperative`·`forced`를 가른다. 실제 정지 완료는 `run.finished` 이벤트나 `snapshot`의 끝 상태로 확인한다(`waitMs`로 응답 안에서 기다릴 수도 있다). `cancel`은 진행 중인 `pause`를 덮는다.
- 대상: 요청한 `runId`의 호스트만 끝낸다. 프로세스는 pid 와 명령줄 표지(`master supervise <runId>`·Claude 실행 세션 ID·Codex 실행 runId)가 맞을 때만 끝내고, 확인할 수 없으면 끝내지 않는다(`unknown`).
- 보존: 정지·취소는 작업 트리·작업 문서·검증 기록을 되돌리지 않는다. 결과에 변경 파일·검증·재개 지점이 남는다.
- `orphaned`(감독이 사라졌는데 호스트가 살아 있음)는 활성으로 남아 새 실행을 막는다. `cancel {force: true}`가 확인된 호스트를 끝내고 닫는다. Windows 에서는 감독이 끝나면 Node 가 호스트를 같은 작업 개체로 함께 끝내므로 보통 `unknown`(호스트 종료 확인, 결과 복구)으로 닫힌다.

## 8. 위임 판단과 질문 답

### 판단 분류와 위임 범위

| 분류 | 동의(`decide`) | 업무 질문(`answer`, actor ai) |
|---|---|---|
| `routine` | 권한 범위 안에서 `approve`·`request-changes`·`defer` | 권한 범위 안에서 답한다 |
| `ambiguous` | `request-changes`·`defer`만(재검토·추가 정보) — `approve`는 `policy-forbids` | 받지 않는다(`policy-forbids`) — 재검토 뒤 다시 분류한다 |
| `critical` | 받지 않는다(`human-required`) — 사람에게 넘긴다 | 받지 않는다(`human-required`) — 사람의 답을 actor human 으로 전달한다 |

위임할 수 있는 동작은 `request`(요구 확정)·`plan`(계획 승인)·`deliver`(반영)·`answer`(업무 질문)뿐이다. `setup`·`docs`·`baseline`·`model`·`plugin-add`·`plugin-remove`·`update`·`knowledge-prune`·`abort`·`repro-log`·`judgment`는 사람만 정한다 — 권한 문서에 넣을 수 없고 요청하면 `human-required`다. 프로젝트가 `workOrder.requireVerifiedApproval`이면 위임을 받지 않는다(`policy-forbids`).

### 위임 권한(grant)

사람이 TTY 에서 `code-agent master grant <권한.json>`으로 준다.

```json
{ "id": "grant-ord", "controller": "master-a", "works": ["ORD-1"], "missions": ["m-42"],
  "actions": ["request", "plan", "answer"], "paths": ["src/orders/**", "test/orders/**"],
  "ttlHours": 24, "maxUses": 10, "note": "주문 기능 임무" }
```

넓은 권한은 받지 않는다: 작업 또는 임무 ID 하나 이상(와일드카드 없음), 위임 가능한 동작만, `plan`·`deliver`는 `paths` 필수이고 glob은 와일드카드 없는 디렉토리 접두어가 필수이며(`src/**`), 저장소 전체(`**`·`*.*`·`**/*.ts`)·절대 경로·상위 경로는 거부, 만료 최대 7일, 사용 한도 1~100. 회수는 사람(`master revoke`)이나 그 제어자(`revoke`)가 한다. 사용 수는 적용됐거나 결과가 남지 않은 판단으로 센다.

### 공통 검증 조건

위임 판단도 사람 응답과 같은 적용 함수(`consent.ts` `applyLocked`)를 지난다 — 동의 스냅샷 대조, 확인 화면 내용, 도메인 함수의 전제(요구 확정 해시, 계획 해시와 승인 원장, 검증 게이트, 반영 범위)가 그대로 돈다. 위임 쪽에서 더 보는 것:

1. 권한: 이 제어자의 것, 회수·만료·소진 아님, 동작 포함, 작업이 master 실행이 연 작업이고 권한의 작업·임무 범위 안.
2. 대상: master 실행 세션이 준비한 동의이고 그 실행이 끝났을 때(사람 세션의 동의는 `human-required`, 실행 중이면 `busy`). 사람의 응답이 이미 시작된 동의는 받지 않는다.
3. 최신성: master 가 본 동의 내용 해시(`shownHash` — 요약·선택지)와 `expect.stateVersion`이 지금과 같다. 질문 답은 `questionsHash`가 같다.
4. 범위: `plan`·`deliver` 승인은 계획 파일이 권한 `paths` 안이어야 하고, `deliver`는 계획 밖 변경이 없어야 하며 적용할 문서 변경도 `paths` 안이어야 한다. 문서 변경 후보(`choices`)는 `{번호: 적용|유지}`로 고르고, 빠진 번호는 유지(적용 안 함)다.
5. 중복: `decisionId`는 한 번만 쓴다.

### 기록 — 사람 응답과 구분

- 판단은 적용 **전에** `decisions.jsonl`에 남긴다(판단 ID·제어자·세대·명령 ID·권한·동작·분류·판단·이유·근거·대상과 본 해시). 적용 결과(`applied`·`rejected`·`failed`)는 다음 줄로 따로 남는다.
- 동의 기록의 응답 채널은 `master-delegation`이고 `verified: false`, `delegation` 필드에 판단 ID·권한·제어자·세대·분류가 있다. 원장 presence 문구에 "사람 응답 아님"이 들어간다. 반영 영수증(`consents.jsonl`)에도 `delegation`이 남는다. 수정 요청·보류 판단은 동의를 `changes-requested`·`deferred`로 닫고 그 실패 기록에 판단 이유 전문(2000자 이하)을 남긴다 — 이어 가는 세션이 무엇을 고칠지 읽는 자리다. 사람의 선택 기록(`observed`)·TTY 확인·승인 파일을 만들지 않는다.
- 질문 답은 `questions.md`의 `[Answer]:` 뒤에 `[Source]: master 위임 <판단 ID>` 또는 `master 전달 <판단 ID>`를 붙이고, `answers.jsonl`에 `delegated` 행(actor ai·human)을 남긴다. 답 출처는 `delegated`(master 위임 판단 — 사람 응답 아님)·`relayed`(master 경유 사람 답 — 관찰 안 됨)로 표시되고, 호스트가 관찰한 사람 답(`observed`)과 섞이지 않는다. 이미 답한 질문은 고치지 않는다(`conflict`).

위임하지 않은 동의·질문은 기존 절차대로 사람이 응답한다. master 실행 세션은 질문 도구를 쓰지 않으므로(§11) 그 세션이 준비한 동의는 master 의 `decide`나 사람의 TTY 응답(`consent apply <id>`)으로만 닫힌다.

## 9. 결과와 검증 근거

`result` 조회에서 현재 실행에 연결된 개발 교차 리뷰가 있으면 `run.developmentReview`를 제공한다. 실행 중에는 마지막 리뷰 회차의 교차 시도를 읽고 종료 후에는 저장한 `result.developmentReview`를 사용한다. 관리 실행 ID와 실행 시작 시각이 맞아야 하며, 연결 기록이 없는 이전 실행의 판정은 생략한다.

형식 1은 `version`, `workId`, `round`, `attempt`, `host`, `state`와 필요한 경우 `reason`을 담는다. 상태는 running(실행 중), passed(지적 없음), findings(지적 있음), stopped(중지), failed(실행 실패), interrupted(종료 기록 누락)다. 중지·실패는 교차 지점의 기존 사유 코드로 설명한다. 지적 표·오류 원문·사람 판단 사유 원문은 이 항목에 포함하지 않는다.

수신자는 `run.runId`와 `run.links`의 목표·작업·시도·호출 ID 및 계획 버전을 현재 배정과 대조한다. 교차 리뷰 지적이 없더라도 독립 검증과 반영은 별도로 확인한다.

호스트가 끝나면 감독이 `runs/<runId>.json`의 `result`에 남긴다: 호스트 종료 코드·결과 종류·권한 거부 목록·최종 메시지와 해시·출력 해시, 실행 전후 `stateVersion`, 작업·시도·요구·승인·질문·열린 동의·재개 판정·발견, 검증 기록(회차·트리 묶임·단계별 통과)과 증거 파일 해시, 기준 HEAD 이후 커밋과 변경 파일(제품·작업 기록·code-agent 구분, 계획 파일 표시). 모델의 완료 발언은 성공 근거가 아니다. code-agent 의 완료 조건(검증·리뷰·반영 게이트)은 그대로이고, master 는 이 근거로 독립 검증과 전체 완료를 판정한다.

## 10. 제어권 인계와 세대

`owner.json`이 지금 제어자와 세대(`generation`)를 가진다. 상태를 바꾸는 요청은 제어자와 세대가 모두 맞아야 받는다 — 다르면 `fenced`. 세대는 연동을 끄고 다시 켜도 이어서 올라간다.

```text
request → stopping(실행 중인 실행에 협력 정지) → stopped(대상 실행이 모두 끝 상태로 확인) → transferred(세대+1, 제어자 변경) → accepted(새 제어자 인수)
request·stopping·stopped 에서만 abort(지금 제어자) — 멈춘 실행은 paused 로 남는다
```

- 정지 확인은 끝 상태로만 한다 — heartbeat 가 끊기거나 임대가 오래된 것만으로 넘기지 않는다. 각 단계는 `owner.json`에 남아 어느 단계에서 끊겨도 `advance`(또는 다음 요청의 재조정)가 같은 단계부터 잇는다.
- 이전 때 그 실행들의 세션이 쥔 작업 임대를 푼다. 이전 뒤 이전 제어자의 요청은 `fenced`, 새 제어자는 새 세대로 `accept`해야 상태를 바꾸는 명령을 받는다(그 전에는 `handover-unaccepted`).
- 인계 중에는 `pause`·`cancel`·`reconcile`·`revoke`·`handover advance·abort·status`만 받는다(`handover-in-progress`).
- 사람의 강제 인계: `code-agent master handover --to <ID> [--force-stop]`. `--force-stop`은 실행 중인 실행을 취소하고 확인된 호스트 프로세스를 끝낸 뒤 넘긴다. 남은 실행이 있으면 넘기지 않는다.

## 11. master 실행 세션의 규칙

관리 실행의 호스트는 `execution claude|codex` 선택을 따른다. `execution both --main claude|codex`는 관리 실행의 주 호스트를 정하고 상대 호스트의 계획·코드 리뷰를 유지한다. `both`에서 main을 생략하면 기존 단독 선택·main을 유지하며, 정한 값이 없으면 연동의 기본 호스트를 쓴다. `auto`도 연동의 기본 호스트를 사용한다. 각 실행은 호스트·권한 설정을 `hostProfile`에 고정한다. 재개할 때 실행 방식이나 등록된 설정이 달라졌으면 이전 권한으로 자동 재개하지 않는다.

master 는 새 실행(`submit mode:start`)의 `execution: { mode, main? }`으로 그 실행의 실행 방식을 고를 수 있다. `claude`·`codex`는 그 호스트 단독(교차 검증 없음), `both`는 `main`(필수)이 실행하고 상대 호스트가 계획·코드 리뷰를 맡는다. 프로젝트의 `execution.json`은 바꾸지 않는다. 고르는 것은 실행 방식뿐이다. 실행 파일·모델·권한은 사람이 enable 에 등록한 그 호스트의 설정(없으면 제한된 기본값)을 쓴다. 필요한 호스트가 설치 기록에 없으면 `invalid-state`(`detail.problems: ["host-not-installed"]`), 꼴이 틀리면(모르는 키, 단독에 다른 `main`, `main` 없는 `both`) `invalid-request`다. 접수 결과의 `hostKind`·`execution`과 실행 요약의 `execution`이 실제로 쓴 선택을 보여 준다(고르지 않은 실행은 `null`).

선택은 작업 단위로 고정한다. 실행이 작업을 열면 `works/<작업 ID>.json`에 그 선택을 남긴다. 그 작업이 지금 작업인 동안에는 이 기록이 교차 검증 여부와 hook 의 단독 호스트 판정을 정한다. 실행 표지가 없는 사람 세션과 감독 밖 명령도 같은 판정을 본다. 작업을 열기 전에는 그 세션의 실행 기록(`CODE_AGENT_MASTER_RUN`)을 본다. 이미 연 작업에 새 실행을 시작하면 요청의 `execution` 대신 그 작업에 고정된 선택(없으면 프로젝트 실행 방식)을 쓴다. 실행 준비(hook·신뢰) 검사도 실제로 쓸 그 호스트로 한다. 진행 중인 작업의 호스트를 요청이 바꾸지 않는다. `continue`와 사람 응답으로 잇는 실행은 이전 실행의 선택을 이어 쓰며, `continue`에 `execution`을 함께 보내면 `invalid-request`다. 작업의 선택을 바꾸는 것은 사람의 `execution <방식> --handoff`뿐이다(§12).

연동의 기본 호스트는 처음 켤 때(터미널 enable·페어링 같다) 정한다 — `--host` 파일이 있으면 그 설정, 없으면 `execution claude|codex`의 호스트, `both --main`의 main, 설치 기록(`hosts.json`)의 호스트가 하나면 그 호스트, 그 밖에는 `claude` 순이다. 호스트 설정은 그 호스트의 제한된 기본값이다. 이미 켠 연동의 기본 호스트는 이 규칙으로 바뀌지 않는다.

관리 실행 접수·재개·감독 시작 전에 선택된 호스트의 준비를 확인한다. `hosts.json`이 있으면 그 호스트가 기록에 있어야 하고, 프로젝트 hook(Claude 는 init 이 등록하는 hook 전부, Codex 는 code-agent hook 6개)이 설치돼 있어야 한다. Codex 는 이어서 그 프로젝트의 신뢰와 code-agent hook 검토를 app-server 에 물어 준비 완료여야 한다(§3 `managedHost`). `both`면 상대 호스트도 교차 검증을 실행할 수 있어야 한다(설치와 실행 파일). 아니면 `invalid-state`로 거부하고 `detail.missing`(빠진 항목)·`detail.problems`(문제 코드)·`detail.state`(준비 상태)를 담는다. 조회 실패·확인 중도 실행 가능으로 보지 않고 거부한다 — 다만 사람 응답 뒤의 재개는 막힘으로 굳히지 않고 대기(`queued`)로 남겨 다음 적용([대시보드 질문 응답](dashboard-interactions.md)의 조회·적용)이 다시 판정한다. hello `managedHost`가 같은 판정을 미리 보여 준다. 사람의 대화형 세션도 설치 기록에 없는 호스트에서는 `start`·`request begin`·`docs begin`이 시작하지 않는다(`hosts.json`이 없으면 이 판정은 하지 않는다).

Codex 감독은 `codex app-server --listen stdio://`를 띄운다. `initialize` 뒤 그 app-server 에 `config/read`·`hooks/list`를 물어 사전 진단(`hello`의 `managedHost`)과 같은 판정이 준비 완료일 때만(프로젝트를 신뢰했고 code-agent hook 6개가 이 저장소에서 활성·동기 실행·신뢰 상태로 로드됐을 때) 이어 가고, start 는 `thread/start`, continue 는 확인된 thread ID 의 `thread/resume`으로 연 다음 `turn/start`로 한 턴을 실행한다. 받은 thread ID 를 실행 기록에 남긴 뒤에 턴을 시작한다. 접수 때 반환한 `sessionId`는 최초 실행 동안의 별칭(`sessionAlias`)이고, snapshot·결과에는 확정된 thread ID와 `sessionConfirmed`가 나온다. continue는 별칭 또는 확정 ID를 받아 같은 thread 만 잇고 새 세션으로 대체하지 않는다. thread·turn ID 누락·불일치와 `completed`가 아닌 턴 종료는 성공으로 처리하지 않으며, 하위 에이전트의 알림은 주 세션의 완료로 보지 않는다. `completed`는 작업 완료가 아니라 호스트 턴 종료다.

Codex는 로컬 `app-server` 표준 입출력으로 실행하며 `approval_policy=on-request`, `approvals_reviewer=user`, `sandbox_mode=workspace-write`(설정으로 read-only 선택 가능), 샌드박스 네트워크 차단을 적용한다. start·verify·repro·integrate의 단건 명령 권한 요청은 대시보드 사람 채널의 서명 응답으로만 원래 호출에 전달한다. 업무 동의·위임·일반 답으로 대신하지 않고, 세션 전체 허용이나 영구 실행 규칙을 만들지 않는다. 요청·거절·만료·결과 계약은 [Git 실행 권한](dashboard-interactions.md#codex-git-실행-권한)을 따른다. 프로젝트 code-agent hook 6개 설치와 사용자 설정의 프로젝트·hook 신뢰 기록이 없으면 접수·감독 시작을 막는다. hook 신뢰를 자동 우회하지 않는다. 부모 Claude·Codex 세션 표지는 제거하고 실행별 표지를 넣는다. 모든 플랫폼에서 PATH의 상대·저장소 안 항목을 지우고, Windows에서는 app-server 환경과 `shell_environment_policy.set`에 `NoDefaultCurrentDirectoryInExePath=1`을 넣는다 — 승인받아 샌드박스 밖에서 도는 명령이 저장소 루트에 둔 같은 이름 파일(`code-agent`·`node`·`git`·`bash`·`sh` 등)로 바뀌지 않게 한다. Codex 세션 지침(`developer_instructions`)에는 이 절의 공통 규칙에 더해 PowerShell 에서 `code-agent.cmd`로 부르라는 안내와 단건 권한 요청의 꼴(`code-agent.cmd start|verify|repro|integrate …` 한 줄)을 넣는다. 제어 잠금 경합 시 권한 전달은 다음 조회로 미루며 호스트 실행을 실패 처리하지 않는다. 질문 원장은 내용이 달라질 때만 쓴다. Codex의 기본 질문·MCP ask·confirm은 관리 실행에서는 열지 않고 영속 질문 또는 동의 prepare 후 대기한다.

Claude 감독은 사람이 enable 때 정한 호스트 설정으로 `claude -p --output-format stream-json --permission-mode <모드> --permission-prompts none --session-id|--resume <ID> --append-system-prompt <규칙> --allowedTools … --disallowedTools …`를 띄운다. 기본 허용 도구는 읽기·편집 도구와 `code-agent`·읽기용 git 셸 명령이고, 질문 도구(`AskUserQuestion`)는 늘 금지에 들어간다. `bypassPermissions`·`plan` 모드와 셸 전체 허용(`Bash`·`Bash(*)`)은 받지 않는다. 호스트 환경에서는 부른 쪽 Claude·Codex 세션의 표지를 지우고 `CODE_AGENT_MASTER_RUN=<runId>`를 넣는다.

hook 은 이 표지가 있는 세션에서 기존 판정보다 먼저 본다(`masterRunGuard`): 정지 요청이 있거나 끝난 실행이면 모든 도구를 막고 멈춘 자리를 보고하게 하며, 질문 도구는 동의 준비까지만 하고 끝내라고 돌려보내고, `code-agent master`·`code-agent takeover`를 막는다. 표지가 없는 세션(사람의 대화형 세션)은 이 판정을 지나지 않는다. 세션 밖 셸에서도 `code-agent master`(`trust`·`untrust`·`call` 포함)는 막힌다(`decideOutside`) — 연동 설정과 PC 신뢰는 사람이 터미널에서 직접 한다. 키 저장소(`CODE_AGENT_HOME` 또는 `~/.code-agent` — PC 신뢰 키·연결 토큰·사람 채널 키가 있다)는 모든 세션에서 읽기·쓰기·셸 언급이 막힌다. SessionStart 는 실행 세션에 같은 규칙을 덧붙인다.

표지가 있는 세션에서 `--session` 없이 부른 `status --json`은 실행 기록의 세션으로 임대를 본다 — 실행 자신의 임대가 `self: true`로 나와 `ownership-conflict`로 읽히지 않는다. 기대 상태 대조는 접수할 때 한 번 한다(5절). 실행이 시작되면 세션 임대·hook 기록으로 상태 버전이 바뀌므로, master 는 실행 프롬프트에서 세션에 기대 상태를 다시 대조시키지 않는다.

hook 은 사고 방지 장치다. 토큰 파일은 저장소 밖에 두고(`--token-out`이 저장소 안이면 거부), 실행 세션의 허용 도구로 셸을 좁힌다.

### 지식 항목 참조 인계

master 는 새 실행(`submit mode:start`)의 `knowledge`로 그 작업이 기대는 agent-knowledge 항목의 참조를 넘길 수 있다. hello 의 `knowledge.refs.accepted`가 `true`일 때만, `refs.versions`에 든 형식으로 보낸다(§3). 본문·발췌는 싣지 않는다 — 받는 쪽이 같은 세대에서 항목을 다시 꺼내 대조한다. 형식·정규화·해시·사례는 공통 계약(agent-knowledge `docs/integration.md` 「인계 형식」·`docs/contract/handoff-cases.json`)이 정본이고, 이 빌드는 그 사례를 그대로 시험한다(`knowledgeHandoffContract.test.ts`).

```jsonc
// 형식 1 — 항목 단위
"knowledge": { "version": 1, "refs": [
  { "itemId": "orders:doc/policy/order.md#cancel-rule", "generation": 12,
    "commit": "<40자리 소문자 16진>", "itemSha256": "<64자리 소문자 16진>", "required": true } ] }
// 형식 2 — 생산자 형식 2 검색이 낸 항목 참조(ItemRef) 그대로 + required
"knowledge": { "version": 2, "refs": [
  { "indexId": "<32자리 소문자 16진>", "indexGeneration": 12, "projectId": "orders", "sourceId": "orders",
    "itemId": "orders:doc/policy/order.md#cancel-rule", "path": "doc/policy/order.md", "commit": "<40·64자리 소문자 16진>",
    "itemSha256": "<64자리>", "documentSha256": "<64자리>", "blobSha": "<40·64자리>", "startLine": 10, "endLine": 24,
    "segmentId": null, "segmentSha256": null, "segmentStartLine": null, "segmentEndLine": null, "handle": "<생산자 핸들>",
    "required": true } ] }
```

| 필드 | 조건 |
|---|---|
| `version` | `1` · `2`. 지금 받지 않는 형식(`refs.versions` 밖)은 `invalid-request`(`knowledge-version`) |
| `refs` | 1~20개 배열. 겹침 키는 형식 1 이 `itemId`, 형식 2 가 (`itemId`, `segmentId`). 정본 JSON 이 32768 바이트 이하 |
| `itemId` | agent-knowledge 항목 ID(`<원본>:<경로>#<위치>`). `:`·`#`를 담은 512자 이하 문자열, 제어 문자·공백뿐인 값 없음 |
| `generation` (형식 1) · `indexGeneration` (형식 2) | 그 항목을 꺼낸 색인 세대(1 이상의 정수) |
| `commit` | 항목 원본의 커밋(형식 1 은 40자리, 형식 2 는 40·64자리 소문자 16진) |
| `itemSha256` | 항목 내용(UTF-8)의 SHA-256(64자리 소문자 16진) |
| 형식 2 의 나머지 | 필수 — `indexId`(32자리 소문자 16진 DB 식별 — 다른 DB 의 같은 세대 번호를 가른다)·`sourceId`·`path`(저장소 기준 상대 경로, `itemId` 가 `<sourceId>:<path>#` 로 시작한다)·`startLine`·`endLine`. 선택 — 분할이면 `segmentId`(`<itemId>#` 로 시작)·`segmentSha256`·`segmentStartLine`·`segmentEndLine`(원본 범위 안, 아니면 넷 다 `null`이거나 없다)·`projectId`·`documentSha256`·`blobSha`·`handle`. 필수 키가 빠지거나 모르는 키는 `knowledge-format` |
| `required` | 생략하면 `true`. `true` 인 참조가 확인되기 전·실패한 뒤에는 이 작업이 진행하지 않는다(아래 진행 게이트) |

정본 해시: 받은 인계는 `required`를 채우고 참조를 겹침 키로 정렬한 `{version, refs}` 의 정본 JSON 을 SHA-256 한 `sha256:<64자리>`(`knowledgeDigest`)로 가린다. 같은 참조의 순서만 다른 재전송은 같은 해시다.

검사와 거부(받기 전에 — 실행을 쓰지 않는다):

- 최상위·참조의 모르는 키와 꼴 오류는 `invalid-request`(`detail.reason` — §4 오류 코드)다. 꼴 검사가 수락 여부보다 먼저다.
- 참조를 받지 않는 프로젝트(`refs.accepted: false` — `off`·`shadow`, 등록 없음, `context.docs.refs`를 협의하지 않은 어댑터)에 보내면 `invalid-state`(`detail: { reason: "knowledge-refs-not-accepted", mode }`)로 거부한다. 조용히 버리지 않는다 — 버리면 master 는 근거가 전달된 줄 알고 code-agent 는 그 근거를 대조하지 않는다.
- 받는 형식이면 수신 범위를 본다 — 참조의 원본 경로가 이 저장소의 등록 문서가 아니면 `not-in-docs`, 어댑터 설정이 이 저장소를 생산자 프로젝트에 대응시키면 그 `sources` 밖 원본이나(형식 2) 다른 `projectId` 는 `out-of-scope` 로, 모두 `invalid-request`(`knowledge-scope`, `detail.refs[]`)다. 범위를 넓히지 않는다. 설정을 읽지 못하거나 대응이 없으면 대응 검사는 하지 않고, 그 대조는 어댑터 실패로 끝나 게이트가 원인 `adapter` 로 그 작업만 보류한다.
- `continue`와 `resume`에 보내면 `invalid-request`다(`execution`과 같은 규칙). 이어 실행과 사람 응답으로 잇는 실행은 **작업 연결의 지금 인계**를 쓴다(교체됐으면 교체된 인계 — 이전 실행 기록의 사본이 아니다). 종료 세션 복원(`master recover`)은 인계를 만들지 않는다 — 독립 세션에는 master 인계가 없고, 작업 연결에 고정된 인계가 있으면 그대로 쓰인다.
- `knowledge`도 요청 해시의 `payload`에 들어 같은 `commandId` 재전송(`replayed`)과 `conflict` 판정에 함께 쓰인다.

접수 영수증: 인계가 있는 실행의 접수 결과에는 `knowledge: { refs, version, digest, receipt: "stored", verification }`가 붙는다. `receipt: "stored"`는 받아 고정했다는 뜻이고 검증이 아니다. `verification`은 그 작업의 게이트 상태(`pending`·`verified`·`blocked`)이며 작업을 열기 전이면 `pending`이다.

저장: 받은 인계는 실행 기록(`runs/<runId>.json`의 `knowledge`)에 남고, 그 실행이 작업(또는 접수)을 열면 `works/<작업 ID>.json`에 고정된다(`execution`과 같은 자리). 이미 연 작업에 새 실행을 시작하면 작업에 고정된 인계를 쓴다. 같은 인계(같은 정본 해시)의 재전송은 받고, 다른 인계는 `conflict`(`detail.workId`)다 — 이전 승인을 다른 인계에 다시 쓰지 않는다. 참조 없이 시작해도 작업의 인계를 잇는다. 참조는 실행 프롬프트에 싣지 않는다. 이 필드를 담은 기록은 상태 형식 세대(`stateSchema`) 25부터, 형식 2·교체 이력·검증 기록은 26부터다 — 낮은 세대의 릴리스는 이 프로젝트에 적용되지 않는다. 25 세대 기록의 형식 1 인계는 그대로 읽고, 검증 기록이 없으니 첫 판정은 `unverified`(재검증)다. 계획 승인 해시가 작업 연결의 인계 해시를 담으므로, 인계가 고정된 채 진행 중이던 작업은 이 세대로 올리면 계획을 다시 승인받는다(인계 없는 작업의 승인 해시는 그대로다).

검증: 참조는 근거의 주장이지 답·승인이 아니다. 받을 때는 꼴·형식·범위만 보고, 단계 문맥(`code-agent context` — analysis·impact·design·plan)이나 재검증 명령이 enabled 어댑터로 대조한다. 지금 작업의 연결(작업을 열기 전이면 이 세션의 실행 기록 — `CODE_AGENT_MASTER_RUN`)에서 인계를 읽어(`workKnowledge.ts` `managedKnowledge`) `context.docs` 어댑터에 넘긴다. 어댑터는 그 세대(형식 2 는 그 DB 식별까지)로 항목을 다시 꺼내 세대·항목 ID·커밋·해시·대응 프로젝트·등록 문서 경로를 대조하고, code-agent 는 그 범위를 현재 작업 트리 파일에서 읽어 내용 해시를 다시 맞춘다. 확인된 항목만 `## 인계받은 지식 근거` 블록으로 문맥에 들어가고, 실패한 `required` 참조는 그 작업의 문맥에 `## 근거 재확인 필요` 블록으로 붙는다. 대조 결과는 검증 기록(`knowledge/<작업 ID>.json`)에 남는다. off·shadow·미등록이면 생산자를 부르지 않고 각각 `adapter-off`·`adapter-unregistered` 로 실패한다 — 연결을 끊어 필수 근거를 조용히 지우지 않는다.

진행 게이트: `required` 참조가 검증 기록으로 확인되기 전이거나 실패했으면 그 작업만 `next`·계획 배정·검증 실행·코드 쓰기·선언된 명령·`submit`(start·continue)·사람 응답 뒤 재개를 하지 않고, 재개 판정이 `knowledge-blocked`(이유 `knowledge-<원인>`)다. 판정은 검증 기록과 현재 파일만 읽는다 — 진단 로그를 지우거나 context 를 부르지 않아도 같다. 기록은 인계 해시가 같고 24시간 안이고 확인한 범위의 지금 해시가 같을 때만 인정한다. 다른 작업·인계 없는 작업·선택 참조(`required: false`) 실패·일반 검색 장애는 막지 않는다. 원인·사유·회복 표는 [플러그인 §10.9](plugins.md#109-진행-게이트--required-인계-참조)다.

회복(`knowledge` 명령 — 그 작업의 실행이 진행 중이면 `busy`):

```jsonc
// 같은 참조만 다시 검증한다(지금 작업만, 새 검색 없음, required 를 바꾸지 않는다)
{ "type": "knowledge", "payload": { "action": "verify" } }
→ { "workId": "ORD-1", "knowledge": { "state": "blocked", "digest": "sha256:…", "blocked": [
      { "itemId": "orders:doc/policy/order.md#cancel-rule", "required": true, "reason": "hash-mismatch", "cause": "hash-mismatch", "recovery": "replan" } ], … },
    "resume": { "code": "knowledge-blocked", "next": { "action": "knowledge-replan", "by": "human" }, … }, "stateVersion": "sha256:…" }
// 명시적 재계획 — 인계를 바꾸거나(null 이면 뗀다) 사유를 남긴다
{ "type": "knowledge", "payload": { "action": "replace", "reason": "정책 문서 개정 반영", "knowledge": { "version": 2, "refs": [ … ] } } }
→ { "workId": "ORD-1", "replaced": true, "knowledge": { "refs": 1, "version": 2, "digest": "sha256:…", "receipt": "stored", "verification": "pending" },
    "approval": { … }, "resume": { … }, "stateVersion": "sha256:… " }
```

- `verify` — 지금 작업에 인계가 있을 때만(다른 작업 ID 는 `invalid-state`). 결과로 `knowledge.verified`·`knowledge.blocked` 이벤트를 남긴다.
- `replace` — `reason` 이 필수이고 새 인계는 `submit` 과 같은 꼴·형식·범위 검사를 받는다. 같은 해시면 바꾸지 않는다(`replaced: false`). 바꾸면 작업 연결의 `knowledgeHistory`(최근 20개 — 시각·이전·새 해시·사유·제어자·명령 ID)에 남기고 검증 기록을 지우고 `knowledge.replaced` 이벤트를 남긴다. 계획 승인 해시가 인계 해시를 담으므로 교체 뒤 이전 승인은 무효다(다시 승인받는다).
- 회복은 이 둘뿐이다 — `required` 를 자동으로 낮추거나 활성 세대의 같은 ID 로 갈아 끼우거나 범위를 넓혀 다시 찾지 않는다.

권한: 모델에게 agent-knowledge 를 열지 않는다. 관리 실행의 기본 허용 도구(`DEFAULT_ALLOWED_TOOLS`)에 agent-knowledge CLI 를 넣지 않으며, 어댑터 하위 명령(`code-agent plugin agent-knowledge`)은 hook 의 모델 명령 허용 목록에 없고, 작업·세션 밖의 셸에서도 hook 이 거부한다. 어댑터는 code-agent 가 문맥을 만들거나 재검증할 때 플러그인으로만 부른다. 모델이 부르는 재검증(`code-agent knowledge verify`)도 고정된 참조만 다시 대조한다.

이 계약은 agent-knowledge 공통 계약(「인계 형식」·「hello 공지」·「송신 결정」·「수신 확인」)의 수신 쪽 구현이다. 실제 master-agent 와의 통합 시험은 하지 않았다(§14).

## 12. 사람의 설정과 정책

모두 TTY 에서 확인 단어를 입력받는다(stdin 이 TTY 가 아니면 거부).

| 명령 | 동작 |
|---|---|
| `code-agent master enable --controller <ID> [--label <설명>] [--token-out <파일>] [--policy <정책.json>] [--host <호스트설정.json>]` | 처음이면 연동을 켜고 프로젝트 ID 를 만들며 그 제어자가 소유한다(`--host`가 없으면 처음 켤 때의 기본 호스트 규칙, §11). 이미 켰으면 제어자를 더하거나 토큰을 바꾼다. 토큰은 한 번만 보이고 해시만 남는다 |
| `code-agent master disable` | 실행 중인 실행이 없을 때만 끈다. 기록은 남고 `binding.json`은 `binding.disabled-<시각>.json`이 된다 |
| `code-agent master trust --controller <ID> [--preview \| --shown-hash <해시>]` · `untrust --controller <ID>` · `trust --list` | 이 PC 의 대시보드 제어자 신뢰 등록·해제·목록(저장소 밖에서도 된다, [페어링](#pc-신뢰와-대시보드-페어링)). 등록은 터미널 확인 단어 `trust` 또는 대시보드 확인 화면(`--preview` 문구의 해시를 `--shown-hash`로 돌려받는다), 해제는 확인 단어 `untrust`, 목록은 읽기 전용 |
| `code-agent master grant <권한.json>` · `revoke <권한 ID> [--reason]` | §8 |
| `code-agent master handover --to <ID> [--force-stop]` | §10 |
| `code-agent master status [--json]` | 연동·제어자·소유·권한·최근 실행(읽기 전용) |
| `code-agent master recover <요청ID> [--transcript <원본.jsonl>] [--json]` | 관리 기록 없는 종료 세션의 원본·질문 대조와 TTY 복원. `--json`은 읽기 전용이며 상세 조건은 [복원 절차](dashboard-interactions.md#관리-기록-없는-종료-세션-복원)를 따른다 |

master 가 쓰는 명령은 `code-agent master call`이고, 감독은 `code-agent master supervise <runId>`(제어 명령이 띄운다)다.

정책(`--policy` 파일이나 `policy` 명령, 범위 밖 값·모르는 키는 거부):

| 키 | 기본 | 범위 | 뜻 |
|---|---|---|---|
| `heartbeatMs` | 10000 | 200~600000 | 감독 heartbeat 주기 |
| `progressMs` | 15000 | 200~3600000 | 진척 관찰 주기 |
| `masterTimeoutMs` | 120000 | 1000~86400000 | 연결 끊김으로 보는 시간 |
| `onMasterDisconnect` | `continue` | `continue`·`pause` | 끊겼을 때 실행 처리 |
| `stopGraceMs` | 120000 | 0~3600000 | 협력 정지 뒤 강제 종료까지 |
| `runTimeoutMs` | 3600000 | 1000~86400000 | 실행 한 건의 상한(`submit timeoutMs`는 이 안) |
| `startTimeoutMs` | 60000 | 1000~3600000 | 접수 뒤 감독 시작 상한 |
| `eventPageLimit` | 200 | 1~5000 | `events` 한 번의 최대 수 |

호스트 설정(`--host` 파일)은 Claude와 Codex를 구분한다. Claude는 `kind: claude`(생략 가능)·`command`·`permissionMode`(`acceptEdits`·`dontAsk`·`manual`·`auto`)·`allowedTools`·`disallowedTools`·`model`이다. Codex는 `kind: codex`·`command`(기본 `["codex"]`)·`sandbox`(`workspace-write`·`read-only`)·`model`이다. Codex command에는 실행 파일과 진입점만 지정하고 옵션은 감독이 구성한다. 예시는 `{"kind":"codex","sandbox":"workspace-write"}`다. 권한 설정은 사람이 `master enable --host <파일>`에서 확인하며, 같은 제어자를 다시 등록하면 토큰도 교체되므로 master의 연결 토큰을 갱신한다. 등록한 각 호스트 설정은 보존한다. 해당 호스트 설정이 없으면 제한된 기본값을 사용한다.

### 호스트 전환 인계

사용 한도가 소진되었거나 실행 호스트를 바꾸려면 이전 실행을 중지하고 호스트 밖 터미널에서 다음 순서로 진행한다.

```powershell
code-agent execution --json
code-agent execution codex --handoff
# 교차 검증을 유지하고 Codex를 관리 실행의 주 호스트로 쓰는 경우:
# code-agent execution both --main codex --handoff
```

조회에는 브랜치·작업 ID·종류·단계·임대·질문·열린 동의·차단 사유가 나온다. 변경 화면에서 이전 실행 중지와 인계 내용을 함께 확인한다. 관리 실행·제어권 인계가 진행 중이거나 미소비/미적용 응답·열린 동의가 있으면 인계하지 않는다. 받은 답은 원래 세션에서 처리하고 동의는 원래 채널에서 마치거나 취소한다. 인계 확인 중 문맥이 바뀌면 다시 조회해야 한다.

인계는 현재 브랜치의 미응답 일반 질문에 취소 이력을 남기고 임대를 해제하며, 기존 작업 ID·종류·계획·승인 기록은 보존한다. 새 호스트는 미응답을 재발행하고 승인 필요 시 새 동의를 준비한다. 독립 대화는 같은 브랜치에서 `/ca-next`·`$ca-next`로 재개한다. 관리 실행은 같은 작업·links를 유지한 `submit mode:start`를 사용하며 다른 호스트의 sessionId를 resume하지 않는다. 명시적 인계 기록이 현재 브랜치·HEAD·작업·소유 세대·대상 호스트와 맞으면 사람 대기 중에도 질문·동의 준비를 위한 새 세션을 한 번 시작할 수 있다. 질문에 답하거나 승인 게이트를 통과한 것으로 간주하지 않는다. 실행 기록에 인계 ID를 묶어 재사용을 막고, 관리 연동하지 않은 작업을 자동 편입하지 않는다. master 가 실행 방식을 고른 작업(§11)에서는 인계한 실행 방식이 그 작업의 선택도 된다. 다음 관리 실행은 인계한 호스트로 잇는다. `code-agent execution` 조회는 지금 작업이 따르는 선택을 함께 보여 준다.

### PC 신뢰와 대시보드 페어링

사람이 PC 마다 한 번 대시보드 제어자를 신뢰하면, 그 뒤 프로젝트마다의 연결은 대시보드에서 사람이 확인하는 것으로 한다. 신뢰는 터미널(확인 단어 `trust`) 또는 대시보드 확인 화면으로 등록한다. PC 신뢰가 최종 기준이고, 연결은 승인 권한이 아니다 — 위임 권한은 `grant`로 따로 준다.

```powershell
code-agent master trust --controller dashboard     # PC당 1회, 확인 단어 trust
code-agent master trust --controller dashboard --preview                    # 대시보드 확인 화면의 문구·해시(읽기 전용, JSON)
code-agent master trust --controller dashboard --shown-hash sha256:<hex 64>  # 대시보드 확인으로 등록(TTY 없음, JSON)
code-agent master trust --list                     # 지문·등록 시각·개인 키 자리(읽기 전용)
code-agent master untrust --controller dashboard   # 확인 단어 untrust
```

- `trust`는 새 Ed25519 키를 만든다. 개인 키는 `<storeDir>/master-trust/<ID>.pem`(pkcs8, 0600, 폴더 0700)에 두고 대시보드 서버만 읽는다. 공개 키·지문(`sha256:`+SPKI DER 해시)·등록 시각·등록한 사람은 `<storeDir>/master-trust.json`에 남는다. `storeDir`는 `CODE_AGENT_HOME` 또는 `~/.code-agent`다. 이미 신뢰하거나 키 파일이 있으면 덮어쓰지 않고, 키 폴더가 링크(접합점 포함)면 거부한다. 키 교체는 `untrust` 뒤 다시 `trust`한다.
- 대시보드 확인 등록: `--preview`는 아무것도 쓰지 않고 `{ controller, trusted, fingerprint, canTrust, reason, keyPath, lines, shownHash, word: "trust" }`를 낸다. `lines`는 터미널 확인과 같은 문구에 화면 등록의 한계 한 줄을 더한 것이고, `shownHash`는 `sha256(JSON{ domain: "code-agent.master-trust.v1", controller, keyPath, lines })`다. 대시보드가 이 문구를 그대로 보이고 사람이 확인 단어를 입력하면 `--shown-hash <shownHash>`로 등록한다. 지금 문구의 해시와 다르면 `stale-state`, 이미 신뢰하거나 키 파일이 있으면 `conflict`, 호스트 표지(`CLAUDECODE`·Codex 표지)가 있는 셸이면 `policy-forbids`로 거부하고 아무것도 쓰지 않는다. 오류는 stderr 의 `코드: 사유`와 종료 코드 1이다. 결과는 `{ controller, fingerprint, keyPath, createdAt, channel: "dashboard" }`다. 기록의 `createdBy`에 `channel: "dashboard"`와 `shownHash`를 남겨 터미널 등록(`tty`)과 구분하고, `trust --list`는 `(대시보드 확인)`으로 보인다.
- 화면 등록의 한계: code-agent 는 화면 앞에 사람이 있었는지 확인하지 못한다. 같은 OS 계정에서 대시보드를 부를 수 있는 프로세스도 등록을 요청할 수 있다. 호스트 셸 거부와 hook 의 `master trust` 차단은 모델의 직접 호출만 막는다. 이 한계를 받아들이지 않으면 터미널로만 등록한다.
- `untrust`는 기록을 해제 목록으로 옮긴 뒤 개인 키를 지운다. 이후 그 제어자의 `pair.challenge`·`pair`를 받지 않는다. 이미 켠 연동·발급한 토큰·사람 채널은 그대로이고 `master status`에 '신뢰 해제된 제어자'로 나온다. 프로젝트별로 끊으려면 `master disable`을 쓴다.

프로젝트마다의 연결:

```text
대시보드  hello → pairing.trustedControllers·managedHost 확인
          pair.challenge { controller } → { challengeId, nonce, projectRoot, controller, expiresAt, project{ enabled, owner, handover } }
          사람에게 확인 화면(프로젝트·제어자·소유·호스트 준비) → 사람이 확인
          pair { challengeId, controller, approval{ actor, approvedAt, shownHash }, signature }   (commandId 필수)
code-agent 확인을 모두 통과하면 연동 켜기(또는 같은 제어자의 토큰 교체)·사람 채널 등록·토큰 파일 기록을 한 번에 한다
```

- 챌린지는 5분 동안 한 번 쓴다. 프로젝트 경로·제어자에 묶이며 `.code-agent/master/pairing/`에 남는다. 받기만 해서는 연동을 바꾸지 않는다(연동 전이면 master 폴더만 만든다). 열린 챌린지는 프로젝트마다 32개까지다(넘으면 `busy`).
- 서명: `signature` = base64(Ed25519(개인 키, UTF-8 `canonicalJson({ domain: "code-agent.master-pair.v1", challengeId, nonce, projectRoot, controller, commandId, approval })`)). `canonicalJson`은 객체 키를 정렬하고 공백 없이 쓴 JSON 이다. `nonce`·`projectRoot`는 챌린지 결과 그대로, `commandId`는 요청 envelope 의 값이다.
- `approval.actor`는 확인한 사람(1~200자), `approvedAt`은 ISO 시각(챌린지를 만든 시각 2분 전부터 지금 2분 뒤까지), `shownHash`는 사람에게 보인 확인 화면의 `sha256:<hex 64>`다. 화면 내용은 대시보드가 정하고, code-agent 는 형식을 보고 approval 의 해시를 기록에 남긴다.
- 처음 켜면 정책은 기본값, 호스트는 처음 켤 때의 기본 호스트 규칙(§11)을 따른다. 같은 제어자가 이미 소유한 프로젝트를 다시 페어링하면 토큰을 바꾸고(이전 토큰은 더 받지 않는다) 사람 채널을 새로 등록한다. 사람 채널이 만료되면(30일) 다시 페어링한다.

결과:

```jsonc
{ "outcome": "enabled",   // 같은 제어자가 이미 소유하면 "rotated"
  "projectId": "…", "controller": "dashboard", "generation": 1, "owner": true,
  "tokenFile": "<storeDir>/master-tokens/<projectId>-dashboard.token",
  "humanChannel": { "channelId": "…", "expiresAt": "…", "keyPath": "<storeDir>/dashboard-channels/<…>.pem", "generation": 1, "algorithm": "Ed25519" } }
```

토큰 값은 응답·명령 기록·이벤트에 넣지 않는다. 대시보드는 `tokenFile`(0600, 폴더 0700, 같은 제어자의 교체는 원자적으로 바꾼다)을 읽어 이후 요청의 `token`으로 쓴다. 같은 `commandId` 재전송은 기록된 응답(`replayed: true`)이다.

거부하면 아무것도 쓰지 않는다:

| 조건 | 코드 |
|---|---|
| 신뢰하지 않은(해제한) 제어자, 서명 없음·불일치 | `unauthorized` |
| 챌린지 없음·만료·사용함·다른 제어자의 챌린지·다른 프로젝트 경로 | `stale-state` — `pair.challenge`부터 다시 |
| 다른 제어자가 소유한 프로젝트 | `fenced`(`detail.controller`·`generation`) — 정식 인계(§10)를 쓴다 |
| 인계 진행 중, 소유 기록 없음, 같은 `commandId`의 다른 내용 | `conflict` |
| payload 의 정책·호스트·위임 필드(`policy`·`host`·`hostProfile`·`execution`·`permissionMode`·`allowedTools`·`disallowedTools`·`sandbox`·`model`·`command`·`grant`·`actions` 등), 링크인 키·토큰 자리 | `policy-forbids` |
| 모르는 필드, `token`·`generation`·`expect`, envelope `controller`가 payload 와 다름, `approval` 꼴·`approvedAt` 범위 밖, `commandId` 없음 | `invalid-request` |

페어링으로 바꿀 수 없는 것: 정책, 호스트 설정(권한 모드·허용 도구·sandbox·모델·명령), 위임 권한. 이것들은 사람이 터미널에서 `enable --policy·--host`·`policy`·`grant`로 정한다.

기록: `binding.json`의 `enabledBy`(`channel: "dashboard-pairing"`·`actor`·`trustFingerprint`·`approvalHash`)와 제어자 항목의 `pairing`(시각·확인한 사람·신뢰 키 지문·approval 해시·`commandId`), `owner.json` 이력의 `how: "pair"`, 이벤트 `binding.enabled`·`controller.added`·`human-channel.changed`의 `data.channel`. `master status`는 연결 방식과 제어자별 연결 경로(페어링·터미널)를 보인다.

감수하는 위험: 같은 OS 계정을 탈취한 프로세스는 신뢰 키를 읽어 페어링할 수 있다. 대시보드 사람 채널 키·토큰 파일과 같은 수준이다. hook 의 키 저장소 차단은 AI 호스트 세션이 키를 읽거나 연동을 켜지 못하게 하는 장치이고, OS 계정 안의 다른 프로세스는 막지 못한다. 개인 키는 대시보드 서버 설정에만 두고 저장소·모델 프롬프트·브라우저·로그에 넣지 않는다.

## 13. 기록 파일 — `.code-agent/master/`

폴더 안 `.gitignore`(`*`)가 전부를 무시한다. 반영 커밋·작업 트리 대조에 들지 않고 동의 스냅샷에서 뺀다(`SNAPSHOT_EXCLUDED`). 모델의 도구 쓰기는 `.code-agent/` 쓰기 거부로 막힌다.

| 경로 | 내용 |
|---|---|
| `binding.json` | 프로젝트 ID·켠 사람·제어자 토큰 해시·정책·호스트 설정 |
| `host-handoff.json` | 사람이 확인한 호스트 인계의 대상·브랜치·HEAD·작업·소유 세대·재발행할 미응답. 실행 기록의 handoffId로 한 번만 사용 |
| `owner.json` | 제어자·세대·마지막 연락·인계 진행·이력 |
| `grants.jsonl` · `decisions.jsonl` | 권한·회수, 판단과 적용 결과(append 만) |
| `commands/<commandId>.json` | 처리 상태(`received`·`accepted`·`rejected`)와 기록된 응답 |
| `pairing/<challengeId>.json` | 페어링 챌린지(제어자·프로젝트 경로·nonce·만료·사용 시각). 만료한 것은 다음 챌린지 때 지운다 |
| `runs/<runId>.json` (+`.prompt.md`·`.out.jsonl`·`.err.log`·`.lock`·`.rec.lock`) | 실행 상태·이력·감독·호스트 프로세스·정지 요청·진척·결과, master 가 고른 실행 방식(`execution`)·인계한 지식 참조(`knowledge`) |
| `works/<작업 ID>.json` | master 실행이 연 작업과 임무·작업·시도·계획 연결, 실행 목록, 그 작업에 고정한 실행 방식(`execution`)·지식 참조(`knowledge`)와 교체 이력(`knowledgeHistory`) |
| `knowledge/<작업 ID>.json` | 인계 근거 검증 기록(`code-agent.knowledge-verification` v1 — 인계 해시·시각·검증한 곳·모드·참조마다 결과와 확인한 범위의 해시). 진행 게이트의 근거다. 교체하면 지운다 |
| `events.jsonl` · `events-meta.json` · `observed.json` | 이벤트와 기록 ID, 마지막 진척 관찰 |
| `control.lock` · `observe.lock` | 제어·관찰 잠금 |

저장소 밖 키 저장소(`<storeDir>`, hook 이 모든 세션의 읽기·쓰기·셸 언급을 막는다):

| 경로 | 내용 |
|---|---|
| `master-trust.json` · `master-trust/<ID>.pem` | PC 신뢰 기록(공개 키·지문·해제 목록)과 개인 키 |
| `master-tokens/<projectId>-<ID>.token` | 페어링이 발급한 연결 토큰 |
| `dashboard-channels/<…>.pem` | 대시보드 사람 채널 개인 키(터미널 `human enable`·페어링) |

## 14. 한계

- Claude·Codex 관리 실행의 기록된 세션을 재개한다. 관리 기록 없는 종료 세션은 원본 대화·영속 질문을 대조하고 사람이 종료를 확인한 경우만 같은 세션으로 연결한다. 대화 기록까지 없는 세션 복원·토큰 소진 시 자동 호스트 전환은 지원하지 않는다.
- 통신은 같은 PC 의 CLI 호출이다. 원격 연결·밀어넣기 이벤트는 없다.
- PC 신뢰 키·연결 토큰·사람 채널 키는 같은 OS 계정의 다른 프로세스가 읽을 수 있다. 그 계정을 탈취한 프로세스는 페어링·사람 응답을 할 수 있다([페어링](#pc-신뢰와-대시보드-페어링)).
- 한 프로젝트에 실행은 한 번에 하나다. 여러 프로젝트는 master 가 프로젝트마다 따로 부른다.
- 지식 항목 참조 인계(§11)는 수신·게이트를 모의 제어 시험(`masterKnowledge.test.ts`)·공통 계약 사례·실제 agent-knowledge CLI 로 확인했고, 실제 master-agent 의 송신과는 맞춰 보지 않았다. 이미 연 작업의 인계는 `knowledge replace` 로만 바꾼다 — 공통 계약은 고정된 인계를 바꾸지 않고 새 작업으로 재계획하는 것을 기본으로 두며, 이 빌드는 그와 함께 이력·승인 무효를 남기는 명시적 교체를 연다(교체를 쓸지는 master·사람의 정책이다). 검증 기록의 유효 시간(24시간)은 고정값이다.
- 다른 저장소의 산출물을 가져다 쓰는 작업은 통합 검증(`code-agent integrate`)이 기준 커밋을 뜬 깨끗한 worktree 에서 돌므로, 형제 저장소의 상대 경로가 풀리지 않는다. 프로젝트 사이 의존은 사람이 도입 설정에서 `code-agent.json`의 `prepare`로 깨끗한 트리에 잇는다. master 연동은 이 설정을 만들거나 바꾸지 않는다 — 매니페스트는 계획 승인이 묶는다.
- 프로세스 확인은 Windows 에서 PowerShell `Get-CimInstance`, 그 밖에서 `/proc`·`ps`로 명령줄을 본다. 확인하지 못하면 `unknown`으로 두고 끝내지 않는다.
