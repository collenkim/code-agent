// 인접한 프로젝트의 로컬 빌드와 합성 호스트만 사용한다. 기본 단위 시험과 별도로 실행한다.
import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { knowledgeFixture } from '../../agent-knowledge/dist/tests/helpers.js';
import { searchV2, verifyReferences, getItemV2 } from '../../agent-knowledge/dist/src/index.js';
import { fixture as reviewFixture } from '../../agent-review/dist/tests/review-fixture.js';
import { verificationInputHash } from '../../agent-review/dist/src/review-policy.js';
import { execute } from '../../agent-review/dist/src/execution.js';
import { createDeliveryState } from '../../agent-review/dist/src/contracts.js';
import { prepareExecutionAcceptance } from '../../agent-review/dist/src/acceptance.js';
import { Store } from '../../master-agent/packages/storage/store.mjs';
import { runCheck } from '../../master-agent/packages/verification/command.mjs';
import { assertSealed } from '../../master-agent/packages/verification/seal.mjs';

const { subjectHash } = createRequire(new URL('../../agent-review/package.json', import.meta.url))('@code-agent/worker-contracts');
const build = join(import.meta.dirname, '..', process.env.CODE_AGENT_TEST_DIST ?? 'dist');
const require = createRequire(import.meta.url);
const { planFixture } = require(join(build, 'test/planningWorkerFixture.js'));
const planning = join(build, 'agent/planningWorker.js');
const cli = fileURLToPath(new URL('../../project-template-framework/cli.cjs', import.meta.url));
const read = file => readFileSync(file, 'utf8');
const digest = text => createHash('sha256').update(text).digest('hex');
const childEnv = { ...process.env };
delete childEnv.NODE_TEST_CONTEXT;
const run = (cwd, program, args) => execFileSync(program, args, { cwd, env: childEnv, windowsHide: true, encoding: 'utf8' }).trim();

function consumePolicy(root) {
  const cwd = join(root, 'design-docs');
  const docs = (...args) => JSON.parse(run(args[0] === 'init' ? root : cwd, process.execPath, [cli, ...args]));
  docs('init', 'design-docs', '--profile', 'basic');
  const config = join(cwd, 'docs.yaml');
  writeFileSync(config, JSON.stringify({ ...JSON.parse(read(config)), ruleFields: ['ownerOnly'] }));
  mkdirSync(join(cwd, 'src/policy'), { recursive: true });
  for (const ownerOnly of [false, true]) {
    writeFileSync(join(cwd, 'src/policy/Cancel.json'), JSON.stringify({ id: 'Cancel', kind: 'policy', domain: 'orders',
      title: '주문 취소', purpose: '주문 취소 권한', owner: 'fixture', status: 'approved', refs: [], rule: { ownerOnly } }));
    run(cwd, 'git', ['add', '.']);
    run(cwd, 'git', ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'ownership=' + ownerOnly]);
  }
  const artifact = docs('build').id;
  const verified = docs('verify', '--artifact', artifact);
  assert.equal(verified.status, 'PASS');
  const { value, record } = docs('consume', '--artifact', artifact, '--consumer', 'orders', '--doc', 'Cancel', '--field', 'rule.ownerOnly');
  assert.equal(record.sourceCommit, run(cwd, 'git', ['rev-parse', 'HEAD']));
  assert.equal(record.verification, verified.run);
  assert.equal(value, true);
  assert.ok(record.run);
  const source = value ? '본인만 주문을 취소한다. 거부 시 주문 상태 유지.' : '주문 취소에 소유자 제한이 없다.';
  const reload = () => {
    const { history } = docs('consumers', '--artifact', artifact, '--consumer', 'orders');
    assert.equal(history.length, 1);
    const [{ latest, state, ...entry }] = history;
    assert.equal(latest, true);
    assert.equal(state, 'SAME');
    return entry;
  };
  return { record, source, reload };
}

function evidence(t, { source, record }) {
  const policy = source + ' 근거 ' + record.run + ' / ' + record.sourceCommit;
  const k = knowledgeFixture(t, [{ id: 'orders', files: {
    'docs/source.md': '# 소비 기록\n\n' + JSON.stringify(record) + '\n',
    'docs/cancel.md': '### `CANCEL` 주문취소권한\n- 상태: 확정\n- 근거: docs/source.md\n\n' + policy + '\n',
  } }]);
  k.index();
  const scope = { projects: ['orders'] };
  const request = { profile: 'master', responseVersion: 2, scope };
  const { items } = searchV2(k.context, { ...request, query: '주문취소권한', filters: { statuses: ['confirmed_policy'] } });
  assert.deepEqual(items.map(item => item.key), ['CANCEL']);
  const { id, ref } = items[0];
  const retrieve = () => {
    const [check] = verifyReferences(k.context, { profile: 'master', scope, references: [ref] }).results;
    assert.equal(check.reference.verdict, 'intact');
    assert.equal(check.current.state, 'same');
    assert.equal(check.current.knowledge.confirmed, true);
    const { item } = getItemV2(k.context, { ...request, id, expect: { itemSha256: ref.itemSha256 } });
    const line = item.content.split(/\r?\n/).find(row => row.includes(record.run));
    assert.equal(line, policy);
    return line;
  };
  return { retrieve, ref };
}

function receivePlan(t, origin, knowledge) {
  const source = knowledge.retrieve();
  const { f, start } = planFixture(t, source);
  const current = start();
  const dir = join(f.root, 'doc/work/WRK-1');
  // 영수증 저장 직후, 문서 쓰기 전에 중단한다. 부모는 저장된 수신 기록으로만 이어간다.
  const child = spawnSync(process.execPath, ['-e', [
    "const { work, config, modulePath } = JSON.parse(require('node:fs').readFileSync(0,'utf8'));",
    "require(modulePath).executePlanningWorker(work, 'plan', config, () => work, () => config, () => process.exit(73));",
  ].join('\n')], { cwd: f.root, input: JSON.stringify({ work: f.work, config: f.config, modulePath: planning }),
    encoding: 'utf8', windowsHide: true, timeout: 60000 });
  assert.equal(child.status, 73, child.stderr || String(child.error));
  const pending = current();
  assert.equal(pending.worker.status, 'applying');
  assert.ok(pending.worker.delivery.receipt);
  assert.equal(existsSync(join(dir, 'plan.json')), false);
  assert.deepEqual(origin.reload(), origin.record);
  assert.equal(knowledge.retrieve(), source);
  require(planning).finishPlanningWorker(f.work, 'plan', pending.dispatchId);
  const accepted = current();
  assert.equal(accepted.status, 'completed');
  assert.deepEqual(accepted.worker.delivery.receipt, pending.worker.delivery.receipt);
  const { requirements, testCases } = accepted.worker.draft;
  assert.deepEqual(requirements[0].sourceQuotes, [source]);
  const criteria = requirements[0].acceptance.map(({ id, given, when, then }) => ({ id, description: [given, when, then].join(' / ') }));
  assert.deepEqual(criteria.map(c => c.id), ['AC-R1-1', 'AC-R1-2']);
  const plan = read(join(dir, 'plan.json')), spec = read(join(dir, '07-test-spec.md'));
  assert.deepEqual(JSON.parse(plan).tasks[0].acceptance, criteria.map(c => c.id));
  assert.deepEqual(testCases.map(tc => [tc.id, tc.acceptance, tc.tasks]), [['TC-1', ['AC-R1-1'], ['T1']], ['TC-2', ['AC-R1-2'], ['T1']]]);
  for (const tc of testCases) assert.ok(spec.includes(tc.id));
  return { root: f.root, source, plan, spec, criteria, testCases, work: f.work,
    projectId: accepted.worker.request.projectId, receipt: accepted.worker.delivery.receipt };
}

async function review(t, p, record) {
  const f = reviewFixture(t);
  const path = join(p.root, 'src/order.ts');
  writeFileSync(path, f.bodies.code);
  mkdirSync(join(p.root, 'tests'));
  writeFileSync(join(p.root, 'tests/order.test.mjs'), [
    "import test from 'node:test';",
    "import assert from 'node:assert/strict';",
    "import { cancel } from '../src/order.ts';",
    "test('TC-1', () => { const order = { owner: 1, status: 'open' };",
    "  assert.equal(cancel(order, 1), true); assert.equal(order.status, 'cancelled'); });",
    "test('TC-2', () => { const order = { owner: 1, status: 'open' };",
    "  assert.equal(cancel(order, 2), false); assert.deepEqual(order, { owner: 1, status: 'open' }); });",
  ].join('\n'));
  const args = ['--test', 'tests/order.test.mjs'];
  const command = 'node ' + args.join(' ');
  assert.ok(p.testCases.every(tc => tc.command === command));
  const output = run(p.root, process.execPath, args);
  f.request.criteria = p.criteria;
  f.request.projectId = f.policy.projects[0].projectId = p.projectId;
  for (const artifact of f.request.artifacts) artifact.projectId = p.projectId;
  f.request.requestId = f.request.binding.dispatchId = 'review:' + p.receipt.resultId;
  f.request.binding.upstream = null;
  f.request.binding.workId = p.work.active.id;
  f.request.binding.target = p.work.active.target;
  const subject = f.request.binding.subject;
  const shortHash = text => 'sha256:' + digest(text).slice(0, 16);
  Object.assign(subject, { baseCommit: p.work.active.baseCommit, treeHash: shortHash(read(path)),
    planHash: shortHash(p.plan), manifestHash: shortHash(read(join(p.root, 'code-agent.json'))) });
  f.request.subjectHash = f.record.subjectHash = subjectHash(subject);
  Object.assign(f.bodies, { requirements: p.source, plan: p.plan, 'test-spec': p.spec, code: read(path) });
  f.sync();
  f.record.inputHash = verificationInputHash(f.request);
  f.record.checks = p.testCases.map(tc => {
    const line = output.split(/\r?\n/).find(row => row.includes(tc.id));
    assert.match(line, /^(?:ok \d+ - |✔ )TC-[12]\b/);
    return { id: tc.id, criterionIds: tc.acceptance, status: 'PASS', command, summary: line + ' / ' + record.run };
  });
  f.saveRecord();
  f.assessment.criteria = p.criteria.map((criterion, index) => ({
    criterionId: criterion.id, outcome: 'no-issue', explanation: criterion.description,
    evidence: [f.cite('requirements'), f.cite('plan', 1, p.plan.trimEnd().split('\n').length), f.cite('code', 1, 4),
      { type: 'verification', artifactId: 'verification', checkId: f.record.checks[index].id }],
  }));
  const execution = await execute(f.request, f.policy, f.config());
  const proposal = prepareExecutionAcceptance(f.request, execution, createDeliveryState(f.request), f.policy);
  assert.equal(proposal.result.status, 'no-findings');
  assert.equal(proposal.nextState.status, 'accepted');
  return { receipt: proposal.nextState.receipt, codeHash: digest(f.bodies.code) };
}

async function verify(root, p, knowledge, record, reviewed) {
  const db = new Store(join(root, 'verification.db'));
  try {
    assert.equal(knowledge.retrieve(), p.source);
    assert.equal(digest(read(join(p.root, 'src/order.ts'))), reviewed.codeHash);
    // 구현 테스트와 다른 입력으로 소유자 판정과 거부 시 상태 보존을 직접 확인한다.
    const independent = [
      "import assert from 'node:assert/strict'; import { cancel } from './src/order.ts';",
      "const order = { id: 'O-7', owner: '17', status: 'open' };",
      "assert.equal(cancel(order, '23'), false);",
      "assert.deepEqual(order, { id: 'O-7', owner: '17', status: 'open' });",
      "assert.equal(cancel(order, '17'), true);",
      "assert.deepEqual(order, { id: 'O-7', owner: '17', status: 'cancelled' });",
      "console.log('owner and refusal verified');",
    ].join('\n');
    const binding = { consumption: record.run, evidence: knowledge.ref.itemSha256, planResult: p.receipt.resultId,
      reviewResult: reviewed.receipt.resultId, codeHash: reviewed.codeHash };
    const result = await runCheck(db, binding, { id: 'owner-only', executable: process.execPath,
      args: ['--input-type=module', '-e', independent], criterionIds: p.criteria.map(c => c.id), timeoutMs: 10000 }, p.root);
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(result.stdout.trim(), 'owner and refusal verified');
    const [saved] = db.list('command-run');
    assertSealed(saved);
    assert.equal(saved.state, 'returned');
    assert.equal(saved.consumption, record.run);
    assert.equal(saved.reviewResult, reviewed.receipt.resultId);
    return { ...binding, independentCheck: saved.id };
  } finally {
    db.close();
  }
}

test('주문 취소 정책 변경을 같은 근거로 재개하고 구현 검증 결과까지 추적한다', async t => {
  const root = mkdtempSync(join(tmpdir(), 'owner-policy-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const origin = consumePolicy(root);
  const knowledge = evidence(t, origin);
  const p = receivePlan(t, origin, knowledge);
  const reviewed = await review(t, p, origin.record);
  const trace = await verify(root, p, knowledge, origin.record, reviewed);
  t.diagnostic(JSON.stringify(trace));
  if (process.env.CHECK_ORCA === '1') {
    await t.test('Orca 모의 인계에서 같은 정책과 반려 기록을 복원한다', async () => {
      const check = require('../../orca-orchestration-template/tests/policy-handoff.cjs');
      await check({ source: p.source, criteria: p.criteria, consumption: trace.consumption, independentCheck: trace.independentCheck });
    });
  }
});
