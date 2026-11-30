import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BindingSchema, DeliveryStateSchema, ContractError, contentHash, canonicalJson, subjectHash,
  newDeliveryState, prepareDelivery, assertCurrentDelivery, bindingFromPlanning, bindingFromReview,
  type DeliveryIdentity, type ContractErrorCode,
} from '../src/index.js';

const hash = (char: string) => char.repeat(64);
const sourceHash = (char: string) => 'sha256:' + char.repeat(16);
const work = () => ({ id: 'W1', target: 'doc/work/W1', request: { revision: 1 }, planningVersion: 1 });
const planningSource = () => ({
  work: work(), task: { id: 'plan:1', role: 'plan' }, attempt: { dispatchId: 'D1', inputHash: sourceHash('a') },
  attemptNumber: 1, planHash: sourceHash('b'), upstream: { missionId: 'M1', taskId: 'MT1', attemptId: 'MA1', planVersion: 1 },
});
const reviewSource = () => ({
  work: work(),
  round: { round: 1, at: '2026-11-29T01:00:00Z', treeHash: sourceHash('c'),
    planHash: sourceHash('b'), manifestHash: sourceHash('d'), baseCommit: 'e'.repeat(40) },
  run: { sessionId: 'S1', agentId: 'A1', startedAt: '2026-11-29T01:01:00Z' },
  attemptNumber: 1, upstream: null,
});
function identity(): DeliveryIdentity {
  return { worker: 'agent-planning', requestVersion: 2, projectId: 'P1', requestId: 'R1',
    inputHash: hash('f'), binding: bindingFromPlanning(planningSource()) };
}
const receipt = () => ({ resultId: 'result:1', resultHash: hash('a') });
function code(expected: ContractErrorCode) {
  return (error: unknown) => error instanceof ContractError && error.code === expected;
}

test('canonical JSON sorts nested object keys, preserves array order and rejects non-JSON values', () => {
  assert.equal(contentHash({ b: [{ z: 2, a: 1 }], a: '가' }), contentHash({ a: '가', b: [{ a: 1, z: 2 }] }));
  assert.notEqual(contentHash([1, 2]), contentHash([2, 1]));
  assert.equal(canonicalJson({ z: null, a: false }), '{"a":false,"z":null}');
  for (const invalid of [undefined, NaN, Infinity, new Date(), { missing: undefined }]) {
    assert.throws(() => contentHash(invalid));
  }
});
test('planning projection preserves dispatch and source hash and maps legacy role to phase', () => {
  for (const [role, phase] of [['analysis', 'requirements'], ['design', 'design'], ['plan', 'plan']]) {
    const source = planningSource(); source.task.role = role;
    const binding = bindingFromPlanning(source);
    assert.equal(binding.dispatchId, source.attempt.dispatchId);
    assert.equal(binding.cycle, 1);
    assert.equal(binding.requirementRevision, 1);
    assert.deepEqual(binding.subject, { kind: 'planning', phase, sourceInputHash: sourceHash('a'), planHash: sourceHash('b') });
  }
  assert.throws(() => bindingFromPlanning({ ...planningSource(), work: { id: 'W1', target: 'target', request: {} } }));
  assert.throws(() => bindingFromPlanning({ ...planningSource(), task: { id: 'explore:1', role: 'explore' } }));
});
test('critic binds exact plan; planningVersion is not substituted for content or upstream version', () => {
  const source = planningSource(); source.task.role = 'critic'; source.upstream.planVersion = 8;
  const binding = bindingFromPlanning(source);
  assert.equal(binding.subject.kind, 'plan-review');
  assert.equal(binding.subject.planHash, sourceHash('b'));
  assert.equal(binding.upstream?.planVersion, 8);
  assert.throws(() => bindingFromPlanning({ ...source, planHash: null }));
  assert.throws(() => BindingSchema.parse({ ...binding, attempt: 0 }));
});
test('review projection uses observed run; redelivery is stable and restarted round or run is distinct', () => {
  const source = reviewSource();
  const first = bindingFromReview(source);
  assert.deepEqual(first, bindingFromReview(JSON.parse(JSON.stringify(source))));
  assert.equal(first.taskId, 'review:r1');
  const restart = structuredClone(source); restart.round.at = '2026-11-29T02:00:00Z';
  assert.notEqual(first.dispatchId, bindingFromReview(restart).dispatchId);
  const resumed = structuredClone(source); resumed.run.startedAt = '2026-11-29T01:02:00Z';
  assert.notEqual(first.dispatchId, bindingFromReview(resumed).dispatchId);
  assert.notEqual(first.dispatchId, bindingFromReview({ ...source, attemptNumber: 2 }).dispatchId);
  assert.notEqual(subjectHash(first.subject), subjectHash({ ...first.subject, treeHash: sourceHash('a') }));
});
test('preparation leaves authoritative state untouched and proposes a receipt with a revision', () => {
  const state = newDeliveryState(identity(), 4);
  const before = structuredClone(state);
  const proposal = prepareDelivery(identity(), receipt(), state);
  assert.deepEqual(state, before);
  assert.equal(proposal.expectedRevision, 4);
  assert.equal(proposal.expectedStateHash, contentHash(state));
  assert.equal(proposal.nextState.revision, 5);
  assert.equal(proposal.nextState.status, 'accepted');
  assert.deepEqual(proposal.nextState.receipt, receipt());
});
test('persisted receipt rejects exact duplicates and conflicting results', () => {
  const proposal = prepareDelivery(identity(), receipt(), newDeliveryState(identity()));
  const saved = JSON.parse(JSON.stringify(proposal.nextState));
  assert.throws(() => prepareDelivery(identity(), receipt(), saved), code('duplicate-result'));
  assert.throws(() => prepareDelivery(identity(), { ...receipt(), resultId: 'result:2' }, saved), code('conflicting-result'));
  assert.throws(() => prepareDelivery(identity(), { ...receipt(), resultHash: hash('c') }, saved), code('conflicting-result'));
});
test('cancelled and superseded dispatches cannot receive results', () => {
  for (const status of ['cancelled', 'superseded']) {
    assert.throws(() => prepareDelivery(identity(), receipt(), { ...newDeliveryState(identity()), status }), code('inactive-dispatch'));
  }
});
test('old identity is rejected against every authoritative binding or input change', () => {
  const edits: ((item: DeliveryIdentity) => void)[] = [
    item => { item.projectId = 'P2'; }, item => { item.requestId = 'R2'; },
    item => { item.inputHash = hash('b'); }, item => { item.worker = 'agent-review'; },
    item => { item.binding.workId = 'W2'; }, item => { item.binding.target = 'other/target'; },
    item => { item.binding.cycle++; }, item => { item.binding.requirementRevision++; },
    item => { item.binding.taskId = 'plan:2'; }, item => { item.binding.dispatchId = 'D2'; },
    item => { item.binding.attempt++; }, item => { item.binding.upstream!.planVersion++; },
    item => { item.binding.upstream!.attemptId = 'MA2'; }, item => { item.binding.upstream = null; },
    item => { item.binding.subject.planHash = sourceHash('e'); },
  ];
  for (const edit of edits) {
    const current = identity(); edit(current);
    assert.throws(() => prepareDelivery(identity(), receipt(), newDeliveryState(current)), code('stale-request'));
  }
});
test('review tree, plan, manifest, base commit and round changes reject an old result', () => {
  const original = { ...identity(), worker: 'agent-review' as const, binding: bindingFromReview(reviewSource()) };
  for (const [key, value] of Object.entries({
    treeHash: sourceHash('a'), planHash: sourceHash('a'), manifestHash: sourceHash('a'),
    baseCommit: 'a'.repeat(40), round: 2, at: '2026-11-29T03:00:00Z',
  })) {
    const source = reviewSource();
    Object.assign(source.round, { [key]: value });
    const current = { ...original, binding: bindingFromReview(source) };
    assert.throws(() => prepareDelivery(original, receipt(), newDeliveryState(current)), code('stale-request'));
  }
});
test('CAS detects both concurrent receipt and a same-revision state change', () => {
  const state = newDeliveryState(identity());
  const first = prepareDelivery(identity(), receipt(), state);
  const second = prepareDelivery(identity(), receipt(), state);
  assert.doesNotThrow(() => assertCurrentDelivery(state, first.expectedRevision, first.expectedStateHash));
  assert.throws(() => assertCurrentDelivery(first.nextState, second.expectedRevision, second.expectedStateHash), code('concurrent-update'));
  assert.throws(() => assertCurrentDelivery({ ...state, status: 'cancelled' }, first.expectedRevision, first.expectedStateHash), code('concurrent-update'));
});
test('receipt/status inconsistency, missing authority and revision overflow fail closed', () => {
  const state = newDeliveryState(identity());
  assert.throws(() => DeliveryStateSchema.parse({ ...state, status: 'accepted' }));
  assert.throws(() => DeliveryStateSchema.parse({ ...state, receipt: receipt() }));
  assert.throws(() => prepareDelivery(identity(), receipt(), undefined));
  assert.throws(() => prepareDelivery(identity(), receipt(), { ...state, revision: Number.MAX_SAFE_INTEGER }), code('revision-exhausted'));
});
