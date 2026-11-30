# 커밋 메시지 규칙과 로컬 설치

authorization-api·service-api의 공통 메시지 형식을 사용한다. 검사기와 설치 동작은 Node.js 기반 service-api의 `scripts/git/`를 기준으로 한다. 이 문서와 [.gitmessage](../.gitmessage), [검사기](../scripts/git/commit-message.mjs)를 함께 유지한다.

## 메시지 형식

```text
[<현재 브랜치 식별자>]
<실제 변경 결과를 요약한 한국어 제목>

- <실제 변경 내용과 목적>
- <관련 계약·테스트·문서 변경>
- <호환성·권한·데이터 영향이 있으면 기재>

검증: <이번 변경에 실제 실행한 명령>
<실제 결과와 검증 범위>
```

첫 줄과 한국어 제목은 별도 줄이다. 제목 뒤 빈 줄, 본문 항목 최소 두 개, 검증 명령과 실제 결과를 작성한다. FAIL/NOT_RUN에는 `원인:`과 `후속:` 또는 `후속 조건:`을 함께 적는다.

훅은 템플릿의 `{{BRANCH_ID}}`만 채운다. 미치환 `{{...}}`는 거부한다. 테스트 수·성공 문구·검증 명령은 자동 생성하지 않는다. 과거 결과를 이번 검증으로 복사하지 않으며 비밀값을 넣지 않는다. 형식 검사는 실행 사실이나 내용의 진실성을 보증하지 않는다.

## 브랜치 식별자

현재 Git 브랜치에서 대문자로 시작하는 대문자·숫자 키와 숫자 번호의 KEY-123을 찾는다. 앞뒤 영숫자에 붙은 부분 문자열은 제외한다. 서로 다른 후보가 하나면 그 식별자, 없거나 여러 개면 전체 브랜치명을 사용한다. 같은 후보의 반복은 하나로 센다.

| 브랜치 | 첫 줄 |
|---|---|
| master | [master] |
| feature/ABC-123 | [ABC-123] |
| fix/CRM-42-agent | [CRM-42] |
| feature/ABC-1-OPS-2 | [feature/ABC-1-OPS-2] |
| feature/문서정리 | [feature/문서정리] |

특정 프로젝트 키·번호를 고정하지 않는다. 새 두 프로젝트의 기본 브랜치는 master다.

## 설치와 검사

Node.js 24와 Git for Windows 또는 Git의 sh 실행 환경을 사용한다. 전체 회귀 검사는 Git 2.55 이상의 설정 기반 훅도 포함한다.

```powershell
node scripts/git/install-commit-hooks.mjs
node --test scripts/git/commit-message.test.mjs
node scripts/git/commit-message.mjs check --file <메시지파일>
```

설치기는 저장소 로컬 commit.template=.gitmessage와 core.hooksPath만 설정한다. Git 공통 디렉터리의 commit-convention/hooks에 dispatcher를 만들고 state.json에 이전 로컬 설정과 훅 위치를 보존한다. 기존 훅을 먼저 실행하며 실패·인자·표준 입력을 유지한다. 전역 설정·인덱스·기존 훅 파일을 바꾸지 않는다.

새 clone에서는 설치 명령을 다시 실행한다. 반복 설치는 중복 연결하지 않는다. 기존 설정·관리 dispatcher가 변경돼 있거나 worktree별 설정과 충돌하면 임의로 덮어쓰지 않는다. 원래 훅의 동작은 원래 훅의 책임이다.

해제 시 state.json의 previousLocalHooks·previousLocalTemplate 값으로 로컬 설정을 복원한다. null인 값은 해당 로컬 키만 unset한다. 관리 디렉터리를 먼저 지우지 않는다.

## Git 작업별 처리

- prepare-commit-msg는 빈 메시지나 기본 템플릿의 식별자만 채운다. -m/-F·amend·작성된 메시지를 덮어쓰지 않는다.
- commit-msg는 기존 훅이 끝난 최종 메시지를 검사한다. 일반 신규 커밋과 일반 amend/-c/-C는 현재 브랜치 형식을 따른다.
- detached HEAD의 일반 신규 커밋은 식별자를 추측하지 않고 거절한다.
- merge·revert·cherry-pick·sequencer·rebase·am의 실제 Git 진행 표지가 있으면 원문을 유지하고 형식 검사를 SKIP한다.
- fixup!/squash!/amend!는 대상 제목이 현재 HEAD 이력에 있을 때만 임시 예외다.
- merge --squash 이후 커밋은 일반 신규 커밋 형식을 따른다.
- SKIP은 검사 통과나 기능 검증 성공을 뜻하지 않는다.

이 예외 동작은 service-api 검사기 기준이며 authorization-api의 Python 구현과 세부 예외까지 같다는 뜻은 아니다. 실제 작성 형식은 두 프로젝트의 공통 규칙을 따른다.

## 검증·기존 변경 보존

훅은 모델·빌드·전체 테스트·커밋·푸시를 실행하지 않는다. code-agent CLI나 승인 원장이 필요하지 않다. 설치 권한은 커밋·푸시 권한을 뜻하지 않는다. 기존 사용자 변경과 인덱스를 보존하고 요청 범위 밖 파일을 add/reset/restore하지 않는다.

회귀 검사는 build/commit-convention-tests 아래 생성한 독립 저장소에서만 시험 커밋·브랜치·병합을 수행하고 생성한 저장소를 정리한다. 실제 프로젝트에는 시험 커밋을 만들지 않는다.

CI에서는 이벤트의 원본 브랜치를 `check --file <메시지파일> --branch <원본브랜치>`로 명시한다. check는 로컬 Git 자동 작업 예외를 적용하지 않는다. 로컬 훅은 --no-verify나 설정 변경으로 생략될 수 있으므로 필수 검사는 조직 CI 정책과 함께 관리한다.
