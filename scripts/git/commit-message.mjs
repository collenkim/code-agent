import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export function git(args, { cwd = process.cwd(), input, optional = false } = {}) {
  const result = spawnSync('git', args, { cwd, input, encoding: 'utf8', windowsHide: true });
  if (result.error) throw result.error;
  if (result.status !== 0 && !optional) throw new Error(result.stderr.trim() || `git ${args[0]} failed`);
  return result;
}

export function branchIdentifier(branch) {
  const ids = [...new Set([...branch.matchAll(/(?<![A-Za-z0-9])([A-Z][A-Z0-9]*-[0-9]+)(?![A-Za-z0-9])/g)]
    .map(match => match[1]))];
  return ids.length === 1 ? ids[0] : branch;
}

export function currentBranch(cwd) {
  const branch = git(['symbolic-ref', '--quiet', '--short', 'HEAD'], { cwd, optional: true });
  return branch.status === 0 ? branch.stdout.trim() : null;
}

export function automaticOperation(cwd) {
  for (const [file, operation] of [
    ['MERGE_HEAD', 'merge'], ['REVERT_HEAD', 'revert'], ['CHERRY_PICK_HEAD', 'cherry-pick'],
    ['rebase-merge', 'rebase'], ['rebase-apply', 'rebase/am'], ['sequencer', 'sequencer'],
  ]) {
    const location = git(['rev-parse', '--git-path', file], { cwd }).stdout.trim();
    if (existsSync(path.resolve(cwd, location))) return operation;
  }
  return null;
}

export function cleanMessage(message, cwd) {
  // Git supplies commentChar/commentString to stripspace; never rewrite the authored file.
  const comment = git(['config', '--get', 'core.commentString'], { cwd, optional: true }).stdout.trim()
    || git(['config', '--get', 'core.commentChar'], { cwd, optional: true }).stdout.trim() || '#';
  const lines = message.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').split('\n');
  const scissors = lines.findIndex(line => line === `${comment} ------------------------ >8 ------------------------`);
  const text = (scissors < 0 ? lines : lines.slice(0, scissors)).join('\n');
  return git(['stripspace', '--strip-comments'], { cwd, input: text }).stdout.trimEnd();
}

export function validateMessage(message, branch) {
  const errors = [];
  if (!branch) return ['detached HEAD: 일반 신규 커밋은 브랜치에서 작성하세요. CI 검사는 --branch로 실제 원본 브랜치를 지정하세요.'];
  const lines = message.replace(/\r\n/g, '\n').split('\n');
  const expected = `[${branchIdentifier(branch)}]`;
  if (lines[0] !== expected) errors.push(`첫 줄은 현재 브랜치에서 계산한 ${expected}여야 합니다.`);
  if (!lines[1]?.trim() || !/[가-힣]/u.test(lines[1])) errors.push('둘째 줄에 실제 변경 결과를 요약한 한국어 제목이 필요합니다.');
  if (lines[2]?.trim() !== '') errors.push('제목 다음에는 빈 줄을 두세요.');
  if (/\{\{[^\n]*\}\}/.test(message)) errors.push('미치환 템플릿 {{...}}가 남아 있습니다.');
  const verification = lines.findIndex(line => /^검증\s*:/.test(line));
  const body = lines.slice(3, verification < 0 ? undefined : verification);
  if (body.filter(line => /^-\s+\S/.test(line)).length < 2 || body.some(line => /^-\s*$/.test(line))) {
    errors.push('변경 내용·목적과 관련 계약·테스트·문서를 설명하는 본문 항목이 최소 두 개 필요합니다.');
  }
  if (verification < 0 || !/^검증:\s*\S/.test(lines[verification])) {
    errors.push('검증: 뒤에 이번 변경에 실제 실행한 명령을 적으세요.');
  }
  const result = verification < 0 ? '' : lines.slice(verification + 1).join('\n').trim();
  if (!result) errors.push('검증 명령 다음에 실제 결과와 검증 범위가 필요합니다.');
  if (/\b(?:FAIL|NOT_RUN)\b/.test(result)
      && (!/원인:\s*\S/.test(result) || !/후속(?: 조건)?:\s*\S/.test(result))) {
    errors.push('FAIL/NOT_RUN에는 원인: 및 후속 조건:을 적으세요.');
  }
  return errors;
}

function autosquashTarget(message, cwd) {
  const first = message.split('\n')[0];
  const match = /^(fixup|squash|amend)! (.+)$/.exec(first);
  if (!match) return false;
  const subjects = git(['log', '--format=%s', 'HEAD'], { cwd, optional: true });
  return subjects.status === 0 && subjects.stdout.split(/\r?\n/).includes(match[2]);
}

export function prepare(file, source, cwd = process.cwd()) {
  const existing = readFileSync(file, 'utf8');
  if (automaticOperation(cwd) || ![undefined, 'template'].includes(source)) return;
  const branch = currentBranch(cwd);
  if (!branch) return; // commit-msg rejects ordinary detached commits, without inventing a ticket.
  // Never prepend to or reformat an already authored message, including -m/-F/amend.
  if (source === 'template' && /^(?:\uFEFF)?\[\{\{BRANCH_ID\}\}\](?:\r?\n|$)/.test(existing)) {
    writeFileSync(file, existing.replace('[{{BRANCH_ID}}]', `[${branchIdentifier(branch)}]`));
  } else if (!cleanMessage(existing, cwd)) {
    const template = readFileSync(path.resolve(cwd, '.gitmessage'), 'utf8');
    writeFileSync(file, template.replace('[{{BRANCH_ID}}]', `[${branchIdentifier(branch)}]`) + existing);
  }
}

export function check(file, { cwd = process.cwd(), branch, hook = false } = {}) {
  const message = cleanMessage(readFileSync(file, 'utf8'), cwd);
  const operation = hook && automaticOperation(cwd);
  if (operation || (hook && autosquashTarget(message, cwd))) {
    return { skipped: operation || 'autosquash target found in HEAD history', errors: [] };
  }
  return { errors: validateMessage(message, branch ?? currentBranch(cwd)) };
}

function main(args) {
  const [command, ...options] = args;
  if (command === 'hook') {
    const [event, file, source] = options;
    if (event === 'prepare-commit-msg') return prepare(file, source);
    if (event !== 'commit-msg') throw new Error(`Unsupported message event: ${event}`);
    const result = check(file, { hook: true });
    if (result.skipped) console.error(`commit-convention: SKIP (${result.skipped}); 기존 메시지 보존`);
    if (result.errors.length) throw new Error(result.errors.join('\n'));
    return;
  }
  if (command !== 'check') throw new Error('Usage: node scripts/git/commit-message.mjs check --file <message> [--branch <CI source branch>]');
  const parsed = {};
  for (let i = 0; i < options.length; i += 2) {
    if (!['--file', '--branch'].includes(options[i]) || !options[i + 1] || parsed[options[i]]) throw new Error('Invalid check options');
    parsed[options[i]] = options[i + 1];
  }
  if (!parsed['--file']) throw new Error('--file is required');
  if (parsed['--branch']) git(['check-ref-format', '--branch', parsed['--branch']]);
  const result = check(parsed['--file'], { branch: parsed['--branch'] });
  if (result.errors.length) throw new Error(result.errors.join('\n'));
  console.log('commit-convention: message format OK (내용·실행 사실은 별도 검토)');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main(process.argv.slice(2)); }
  catch (error) { console.error(`commit-convention: ${error.message}`); process.exitCode = 1; }
}
