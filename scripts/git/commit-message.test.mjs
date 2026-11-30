import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { branchIdentifier, validateMessage } from './commit-message.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const tempParent = path.join(root, 'build', 'commit-convention-tests');
mkdirSync(tempParent, { recursive: true });
const emptyGlobalConfig = path.join(tempParent, 'isolated.gitconfig');
writeFileSync(emptyGlobalConfig, '');
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
Object.assign(env, { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: emptyGlobalConfig, GIT_TERMINAL_PROMPT: '0',
  GIT_EDITOR: ':', GIT_SEQUENCE_EDITOR: ':' });
const files = ['.gitmessage', 'scripts/git/commit-message.mjs', 'scripts/git/install-commit-hooks.mjs'];
const valid = (id = 'ABC-123', title = '커밋 메시지 규칙을 적용한다') => `[${id}]\n${title}\n\n- 변경 내용과 목적을 기록한다\n- 관련 문서와 검사기를 함께 검증한다\n\n검증: node --test scripts/git/commit-message.test.mjs\n임시 저장소에서 메시지 형식과 기존 훅 연결을 확인했다.\n`;

test('공통 후속 표기와 기존 후속 조건 표기를 모두 받되 누락은 거절한다', () => {
  const value = valid() + 'NOT_RUN: 외부 확인; 원인: 연결 없음; 후속: 연결 후 재실행\n';
  assert.deepEqual(validateMessage(value, 'feature/ABC-123'), []);
  assert.deepEqual(validateMessage(value.replace('후속:', '후속 조건:'), 'feature/ABC-123'), []);
  assert.notDeepEqual(validateMessage(value.replace('; 후속: 연결 후 재실행', ''), 'feature/ABC-123'), []);
});

function run(repo, command, args, expected = 0, extraEnv = {}) {
  const result = spawnSync(command, args, { cwd: repo, env: { ...env, ...extraEnv }, encoding: 'utf8', windowsHide: true });
  if (result.error) throw result.error;
  if (expected !== null) assert.equal(result.status, expected, `${command} ${args.join(' ')}\n${result.stdout}\n${result.stderr}`);
  return result;
}
const git = (repo, args, expected = 0, extraEnv) => run(repo, 'git', args, expected, extraEnv);
const node = (repo, args, expected = 0) => run(repo, process.execPath, args, expected);
const install = (repo, expected = 0) => node(repo, ['scripts/git/install-commit-hooks.mjs'], expected);
const hash = bytes => createHash('sha256').update(bytes).digest('hex');

function fixture(t, branch = 'feature/ABC-123') {
  const repo = mkdtempSync(path.join(tempParent, 'repo-'));
  t.after(() => {
    // Recursive deletion is restricted to this verified, generated temporary repository.
    assert.equal(path.dirname(path.resolve(repo)), path.resolve(tempParent));
    assert.ok(path.basename(repo).startsWith('repo-'));
    rmSync(repo, { recursive: true, force: true });
  });
  git(repo, ['init', '--quiet', '-b', branch]);
  git(repo, ['config', 'user.name', 'Commit Convention Test']);
  git(repo, ['config', 'user.email', 'commit-test@example.invalid']);
  git(repo, ['config', 'commit.gpgsign', 'false']);
  git(repo, ['config', 'core.autocrlf', 'false']);
  for (const file of files) {
    mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
    copyFileSync(path.join(root, file), path.join(repo, file));
  }
  writeFileSync(path.join(repo, '.gitignore'), 'message.txt\nhook.log\neditor.cjs\n');
  git(repo, ['add', '--', ...files, '.gitignore']);
  git(repo, ['commit', '--quiet', '-m', 'fixture baseline']);
  return repo;
}

function messageFile(repo, message) {
  const file = path.join(repo, 'message.txt');
  writeFileSync(file, message);
  return file;
}
const hook = (repo, event, args, expected = 0) => git(repo, ['hook', 'run', event, '--', ...args], expected);
const writeHook = (directory, event, body) => {
  mkdirSync(directory, { recursive: true });
  const target = path.join(directory, event);
  writeFileSync(target, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return target;
};

for (const [branch, id] of [
  ['feature/ABC-123', 'ABC-123'], ['feature/CRM-42-service', 'CRM-42'],
  ['fix/Z9-8', 'Z9-8'], ['feature/ABC-123/ABC-123', 'ABC-123'],
  ['feature/ABC-123-CRM-42', 'feature/ABC-123-CRM-42'], ['main', 'main'], ['master', 'master'],
  ['feature/한글-정리', 'feature/한글-정리'], ['feature/abc-123', 'feature/abc-123'],
  ['feature/ABC-123x', 'feature/ABC-123x'],
]) {
  test(`branch identifier: ${branch}`, () => assert.equal(branchIdentifier(branch), id));
}

for (const [name, message] of [
  ['empty title', valid().replace('커밋 메시지 규칙을 적용한다', '')],
  ['non-Korean title', valid().replace('커밋 메시지 규칙을 적용한다', 'Update hooks')],
  ['wrong ticket', valid('XYZ-9')],
  ['missing body', valid().replace(/- 변경[^]*?검증:/, '검증:')],
  ['empty bullet', valid().replace('- 변경 내용과 목적을 기록한다', '- ')],
  ['missing command', valid().replace(/검증:.*\n/, '검증:\n')],
  ['missing verification', valid().split('검증:')[0]],
  ['missing results', valid().split('임시 저장소')[0]],
  ['template placeholder', valid().replace('변경 내용과 목적', '{{실제 변경 내용과 목적}}')],
  ['NOT_RUN without conditions', valid().replace('임시 저장소에서 메시지 형식과 기존 훅 연결을 확인했다.', 'NOT_RUN')],
]) {
  test(`reject ${name}`, () => assert.ok(validateMessage(message, 'feature/ABC-123').length));
}
test('accept factual failure with follow-up conditions', () => {
  assert.deepEqual(validateMessage(valid().replace('임시 저장소에서 메시지 형식과 기존 훅 연결을 확인했다.',
    'NOT_RUN 원인: 연동 환경 없음; 후속 조건: 환경 준비 후 실제 API 검사'), 'feature/ABC-123'), []);
});

test('install and repeat preserve index, existing files and registration count', t => {
  const repo = fixture(t);
  mkdirSync(path.join(repo, '.idea'));
  writeFileSync(path.join(repo, '.idea/user.xml'), 'staged');
  git(repo, ['add', '.idea/user.xml']);
  writeFileSync(path.join(repo, '.idea/user.xml'), 'unstaged');
  const index = readFileSync(path.join(repo, '.git/index'));
  install(repo);
  const state = readFileSync(path.join(repo, '.git/commit-convention/state.json'));
  const count = readdirSync(path.join(repo, '.git/commit-convention/hooks')).length;
  install(repo);
  assert.deepEqual(readFileSync(path.join(repo, '.git/index')), index);
  assert.equal(readFileSync(path.join(repo, '.idea/user.xml'), 'utf8'), 'unstaged');
  assert.deepEqual(readFileSync(path.join(repo, '.git/commit-convention/state.json')), state);
  assert.equal(readdirSync(path.join(repo, '.git/commit-convention/hooks')).length, count);
  assert.equal(git(repo, ['config', '--local', '--get-all', 'core.hooksPath']).stdout.trim().split('\n').length, 1);
  assert.equal(git(repo, ['config', '--local', '--get-all', 'commit.template']).stdout.trim(), '.gitmessage');
});

for (const [branch, id] of [['feature/CRM-42-service', 'CRM-42'], ['release/no-ticket', 'release/no-ticket'],
  ['feature/ABC-1-XYZ-2', 'feature/ABC-1-XYZ-2']]) {
  test(`real template and commit use current branch: ${branch}`, t => {
    const repo = fixture(t);
    install(repo);
    git(repo, ['switch', '-c', branch]);
    const file = messageFile(repo, readFileSync(path.join(repo, '.gitmessage'), 'utf8'));
    hook(repo, 'prepare-commit-msg', [file, 'template']);
    assert.equal(readFileSync(file, 'utf8'), readFileSync(path.join(repo, '.gitmessage'), 'utf8').replace('{{BRANCH_ID}}', id));
    hook(repo, 'commit-msg', [file], 1);
    git(repo, ['commit', '--allow-empty', '-m', valid(id)]);
  });
}

test('editor template expands only identifier; authored messages remain byte-for-byte unchanged', t => {
  const repo = fixture(t);
  install(repo);
  for (const source of ['message', 'commit', 'template', undefined]) {
    const bytes = '\uFEFF' + valid().replaceAll('\n', '\r\n');
    const file = messageFile(repo, bytes);
    hook(repo, 'prepare-commit-msg', source ? [file, source] : [file]);
    hook(repo, 'commit-msg', [file]);
    assert.equal(readFileSync(file, 'utf8'), bytes);
  }
  const blank = messageFile(repo, '# Git status comments\n');
  hook(repo, 'prepare-commit-msg', [blank]);
  assert.ok(readFileSync(blank, 'utf8').startsWith('[ABC-123]\n{{한국어 제목}}'));
  assert.ok(readFileSync(blank, 'utf8').endsWith('# Git status comments\n'));
});

test('actual -m and -F commits are checked, without repairing invalid authored messages', t => {
  const repo = fixture(t);
  install(repo);
  git(repo, ['commit', '--allow-empty', '-m', valid()]);
  const file = messageFile(repo, valid('ABC-123', '파일로 전달한 메시지를 검증한다'));
  git(repo, ['commit', '--allow-empty', '-F', file]);
  const head = git(repo, ['rev-parse', 'HEAD']).stdout;
  git(repo, ['commit', '--allow-empty', '-m', valid('WRONG-1')], 1);
  messageFile(repo, 'wrong message\n');
  git(repo, ['commit', '--allow-empty', '-F', file], 1);
  assert.equal(readFileSync(file, 'utf8'), 'wrong message\n');
  assert.equal(git(repo, ['rev-parse', 'HEAD']).stdout, head);
});

test('actual editor sees a branch-filled template with no generated success claims', t => {
  const repo = fixture(t);
  install(repo);
  const editor = path.join(repo, 'editor.cjs');
  writeFileSync(editor, `const fs=require('node:fs'); const p=process.argv[2]; const s=fs.readFileSync(p,'utf8');
    if(!s.startsWith('[ABC-123]\\n{{한국어 제목}}') || /\\b(?:PASS|SUCCESS)\\b|\\d+\\s*(?:개|tests?)/i.test(s)) process.exit(9);
    fs.writeFileSync(p,${JSON.stringify(valid())});`);
  git(repo, ['commit', '--allow-empty'], 0, { GIT_EDITOR: `"${process.execPath.replaceAll('\\', '/')}" "${editor.replaceAll('\\', '/')}"` });
});

test('committing from a subdirectory resolves the installed template', t => {
  const repo = fixture(t);
  install(repo);
  const nested = path.join(repo, 'nested');
  mkdirSync(nested);
  const editor = path.join(repo, 'editor.cjs');
  writeFileSync(editor, `const fs=require('node:fs'); const p=process.argv[2]; const s=fs.readFileSync(p,'utf8');
    if(!s.startsWith('[ABC-123]\\n{{한국어 제목}}')) process.exit(9);
    fs.writeFileSync(p,${JSON.stringify(valid())});`);
  git(nested, ['commit', '--allow-empty'], 0, { GIT_EDITOR: `"${process.execPath.replaceAll('\\', '/')}" "${editor.replaceAll('\\', '/')}"` });
});

for (const custom of [false, true]) {
  test(`existing ${custom ? 'custom hooksPath' : 'default hooks'} chain once and keep bytes`, t => {
    const repo = fixture(t);
    const directory = custom ? path.join(repo, "old hooks' directory") : path.join(repo, '.git/hooks');
    if (custom) git(repo, ['config', 'core.hooksPath', "old hooks' directory"]);
    const old = writeHook(directory, 'commit-msg', "printf 'commit-msg\\n' >> hook.log");
    writeHook(directory, 'prepare-commit-msg', "printf 'prepare\\n' >> hook.log");
    writeHook(directory, 'pre-commit', "printf 'pre-commit\\n' >> hook.log");
    writeHook(directory, 'post-commit', "printf 'post-commit\\n' >> hook.log");
    writeHook(directory, 'pre-push', "printf '%s %s\\n' \"$1\" \"$2\" >> hook.log\ncat >> hook.log");
    const before = hash(readFileSync(old));
    install(repo);
    install(repo);
    git(repo, ['commit', '--allow-empty', '-m', valid()]);
    assert.equal(readFileSync(path.join(repo, 'hook.log'), 'utf8'), 'pre-commit\nprepare\ncommit-msg\npost-commit\n');
    assert.equal(hash(readFileSync(old)), before);
    const input = path.join(repo, 'push-input.txt');
    writeFileSync(input, 'ref data\n');
    git(repo, ['hook', 'run', '--to-stdin', input, 'pre-push', '--', 'origin', 'test-url']);
    assert.ok(readFileSync(path.join(repo, 'hook.log'), 'utf8').endsWith('origin test-url\nref data\n'));
  });
}

test('existing hook failure and final message mutation remain effective', t => {
  const repo = fixture(t);
  const old = path.join(repo, '.git/hooks');
  writeHook(old, 'commit-msg', 'exit 7');
  install(repo);
  const file = messageFile(repo, valid());
  hook(repo, 'commit-msg', [file], 7);
  writeHook(old, 'commit-msg', "printf 'broken\\n' > \"$1\"");
  hook(repo, 'commit-msg', [file], 1);
  assert.equal(readFileSync(file, 'utf8'), 'broken\n');
});

test('repeat installation refuses modified dispatchers or changed local settings', t => {
  const repo = fixture(t);
  install(repo);
  const file = path.join(repo, '.git/commit-convention/hooks/commit-msg');
  const original = readFileSync(file);
  writeFileSync(file, 'user customization\n');
  install(repo, 1);
  assert.equal(readFileSync(file, 'utf8'), 'user customization\n');
  writeFileSync(file, original);
  git(repo, ['config', 'commit.template', 'user-template']);
  install(repo, 1);
  assert.equal(git(repo, ['config', 'commit.template']).stdout.trim(), 'user-template');
});

test('previous template is retained for manual restoration', t => {
  const repo = fixture(t);
  writeFileSync(path.join(repo, 'old-template.txt'), 'user template');
  git(repo, ['config', 'commit.template', 'old-template.txt']);
  install(repo);
  const state = JSON.parse(readFileSync(path.join(repo, '.git/commit-convention/state.json')));
  assert.equal(state.previousLocalTemplate, 'old-template.txt');
  assert.equal(readFileSync(path.join(repo, 'old-template.txt'), 'utf8'), 'user template');
});

test('global hooksPath is chained while global settings stay unchanged', t => {
  const repo = fixture(t);
  const directory = path.join(repo, 'shared hooks');
  writeHook(directory, 'commit-msg', "printf 'global\\n' >> hook.log");
  const globalFile = path.join(repo, 'global.gitconfig');
  git(repo, ['config', '--file', globalFile, 'core.hooksPath', directory.replaceAll('\\', '/')]);
  const before = readFileSync(globalFile);
  const extraEnv = { GIT_CONFIG_GLOBAL: globalFile };
  run(repo, process.execPath, ['scripts/git/install-commit-hooks.mjs'], 0, extraEnv);
  git(repo, ['hook', 'run', 'commit-msg', '--', messageFile(repo, valid())], 0, extraEnv);
  assert.equal(readFileSync(path.join(repo, 'hook.log'), 'utf8'), 'global\n');
  assert.deepEqual(readFileSync(globalFile), before);
  const state = JSON.parse(readFileSync(path.join(repo, '.git/commit-convention/state.json')));
  assert.equal(state.previousLocalHooks, null);
});

test('duplicate local configuration fails before creating dispatchers', t => {
  const repo = fixture(t);
  git(repo, ['config', '--add', 'core.hooksPath', 'first']);
  git(repo, ['config', '--add', 'core.hooksPath', 'second']);
  const config = readFileSync(path.join(repo, '.git/config'));
  install(repo, 1);
  assert.deepEqual(readFileSync(path.join(repo, '.git/config')), config);
  assert.throws(() => readFileSync(path.join(repo, '.git/commit-convention/state.json')), { code: 'ENOENT' });
});

test('new clone installs without inherited local hook settings', t => {
  const repo = fixture(t);
  install(repo);
  const clone = mkdtempSync(path.join(tempParent, 'repo-'));
  t.after(() => {
    assert.equal(path.dirname(path.resolve(clone)), path.resolve(tempParent));
    assert.ok(path.basename(clone).startsWith('repo-'));
    rmSync(clone, { recursive: true, force: true });
  });
  git(repo, ['clone', '--no-local', repo, clone]);
  git(clone, ['config', '--local', '--get', 'core.hooksPath'], 1);
  const index = readFileSync(path.join(clone, '.git/index'));
  install(clone);
  hook(clone, 'commit-msg', [messageFile(clone, valid())]);
  assert.deepEqual(readFileSync(path.join(clone, '.git/index')), index);
});

test('Git configured hooks are not double-invoked by the dispatcher', t => {
  const repo = fixture(t);
  git(repo, ['config', 'hook.existing.command', "printf 'configured\\n' >> hook.log"]);
  git(repo, ['config', 'hook.existing.event', 'commit-msg']);
  install(repo);
  hook(repo, 'commit-msg', [messageFile(repo, valid())]);
  assert.equal(readFileSync(path.join(repo, 'hook.log'), 'utf8'), 'configured\n');
});

test('detached normal commits fail; explicit CI source branch works without changing refs', t => {
  const repo = fixture(t);
  install(repo);
  git(repo, ['checkout', '--detach']);
  const head = git(repo, ['rev-parse', 'HEAD']).stdout;
  git(repo, ['commit', '--allow-empty', '-m', valid()], 1);
  const file = messageFile(repo, valid());
  node(repo, ['scripts/git/commit-message.mjs', 'check', '--file', file], 1);
  node(repo, ['scripts/git/commit-message.mjs', 'check', '--file', file, '--branch', 'feature/ABC-123']);
  node(repo, ['scripts/git/commit-message.mjs', 'check', '--file', file, '--branch', 'feature/XYZ-9'], 1);
  assert.equal(git(repo, ['rev-parse', 'HEAD']).stdout, head);
});

test('amend preserves existing text but still checks current branch', t => {
  const repo = fixture(t);
  install(repo);
  git(repo, ['commit', '--allow-empty', '-m', valid()]);
  git(repo, ['commit', '--allow-empty', '--amend', '--no-edit']);
  git(repo, ['switch', '-c', 'feature/XYZ-9']);
  git(repo, ['commit', '--allow-empty', '--amend', '--no-edit'], 1);
  git(repo, ['commit', '--allow-empty', '--amend', '-m', valid('XYZ-9')]);
});

test('fixup, squash and amend fixups preserve target-generated messages; fake prefixes fail', t => {
  const repo = fixture(t);
  install(repo);
  git(repo, ['commit', '--allow-empty', '-m', valid()]);
  const target = git(repo, ['rev-parse', 'HEAD']).stdout.trim();
  for (const option of [`--fixup=${target}`, `--squash=${target}`, `--fixup=amend:${target}`, `--fixup=reword:${target}`]) {
    git(repo, ['commit', '--allow-empty', option]);
  }
  git(repo, ['commit', '--allow-empty', '-m', 'fixup! nonexistent subject'], 1);
  const file = messageFile(repo, git(repo, ['log', '-1', '--format=%B']).stdout);
  node(repo, ['scripts/git/commit-message.mjs', 'check', '--file', file], 1); // CI is deliberately strict.
});

test('real merge, revert, cherry-pick and interactive rebase preserve Git replay messages', t => {
  const repo = fixture(t);
  install(repo);
  git(repo, ['switch', '-c', 'feature/XYZ-9']);
  writeFileSync(path.join(repo, 'side.txt'), 'side\n');
  git(repo, ['add', 'side.txt']);
  git(repo, ['commit', '-m', valid('XYZ-9', '별도 브랜치 변경을 기록한다')]);
  const side = git(repo, ['rev-parse', 'HEAD']).stdout.trim();
  git(repo, ['switch', 'feature/ABC-123']);
  git(repo, ['merge', '--no-ff', '--no-edit', 'feature/XYZ-9']);
  assert.ok(git(repo, ['log', '-1', '--format=%s']).stdout.startsWith('Merge '));
  git(repo, ['revert', '--no-edit', side]);
  assert.ok(git(repo, ['log', '-1', '--format=%s']).stdout.startsWith('Revert '));
  git(repo, ['cherry-pick', side]);
  assert.ok(git(repo, ['log', '-1', '--format=%B']).stdout.startsWith('[XYZ-9]\n'));
  git(repo, ['switch', '-c', 'feature/REBASE-7']);
  git(repo, ['rebase', '-i', '--force-rebase', 'HEAD~2']);
  assert.ok(git(repo, ['log', '-1', '--format=%B']).stdout.startsWith('[XYZ-9]\n'));
});

test('real autosquash rebase combines fixup changes and retains the final message', t => {
  const repo = fixture(t);
  install(repo);
  const base = git(repo, ['rev-parse', 'HEAD']).stdout.trim();
  writeFileSync(path.join(repo, 'value.txt'), 'initial\n');
  git(repo, ['add', 'value.txt']);
  git(repo, ['commit', '-m', valid()]);
  const target = git(repo, ['rev-parse', 'HEAD']).stdout.trim();
  writeFileSync(path.join(repo, 'value.txt'), 'fixed\n');
  git(repo, ['add', 'value.txt']);
  git(repo, ['commit', `--fixup=${target}`]);
  git(repo, ['rebase', '-i', '--autosquash', base]);
  assert.equal(git(repo, ['rev-list', '--count', `${base}..HEAD`]).stdout.trim(), '1');
  assert.equal(readFileSync(path.join(repo, 'value.txt'), 'utf8'), 'fixed\n');
  const file = messageFile(repo, git(repo, ['log', '-1', '--format=%B']).stdout);
  node(repo, ['scripts/git/commit-message.mjs', 'check', '--file', file]);
});

test('merge --squash requires a newly authored conforming message', t => {
  const repo = fixture(t);
  install(repo);
  git(repo, ['switch', '-c', 'feature/XYZ-9']);
  writeFileSync(path.join(repo, 'side.txt'), 'side\n');
  git(repo, ['add', 'side.txt']);
  git(repo, ['commit', '-m', valid('XYZ-9')]);
  git(repo, ['switch', 'feature/ABC-123']);
  git(repo, ['merge', '--squash', 'feature/XYZ-9']);
  git(repo, ['commit', '--no-edit'], 1);
  git(repo, ['commit', '-m', valid()]);
});

test('custom comment character and verbose scissors are handled without file mutation', t => {
  const repo = fixture(t);
  install(repo);
  git(repo, ['config', 'core.commentChar', ';']);
  const original = `${valid()}; editor note\n; ------------------------ >8 ------------------------\ndiff --git arbitrary text\n`;
  const file = messageFile(repo, original);
  hook(repo, 'commit-msg', [file]);
  assert.equal(readFileSync(file, 'utf8'), original);
});

test('state-file-only replay detection also handles conflict continuation markers', t => {
  const repo = fixture(t);
  install(repo);
  for (const marker of ['MERGE_HEAD', 'REVERT_HEAD', 'CHERRY_PICK_HEAD']) {
    const markerPath = path.join(repo, '.git', marker);
    writeFileSync(markerPath, git(repo, ['rev-parse', 'HEAD']).stdout);
    const file = messageFile(repo, 'Git replay text\n');
    hook(repo, 'commit-msg', [file]);
    assert.equal(readFileSync(file, 'utf8'), 'Git replay text\n');
    rmSync(markerPath);
  }
});
