import { createHash } from 'node:crypto';
import { z } from 'zod';

export const IdentifierSchema = z.string().min(1).max(512)
  .refine(value => value === value.trim() && !/[\x00-\x1f]/.test(value), '식별자는 공백을 보정하지 않는다.');
export const SourceHashSchema = z.string().regex(/^sha256:[a-f0-9]{16}$/);
export const DigestSchema = z.string().regex(/^[a-f0-9]{64}$/);
const sequence = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
const revision = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const commit = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);

export const UpstreamSchema = z.strictObject({
  missionId: IdentifierSchema, taskId: IdentifierSchema, attemptId: IdentifierSchema, planVersion: sequence,
});
export const SubjectSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('planning'), phase: z.enum(['requirements', 'design', 'plan']), sourceInputHash: SourceHashSchema, planHash: SourceHashSchema.nullable() }),
  z.strictObject({ kind: z.literal('plan-review'), sourceInputHash: SourceHashSchema, planHash: SourceHashSchema }),
  z.strictObject({
    kind: z.literal('implementation-review'), round: sequence, openedAt: IdentifierSchema,
    treeHash: SourceHashSchema, planHash: SourceHashSchema, manifestHash: SourceHashSchema, baseCommit: commit,
  }),
]);
export const BindingSchema = z.strictObject({
  owner: z.literal('code-agent'), workId: IdentifierSchema, target: IdentifierSchema,
  cycle: sequence, requirementRevision: sequence,
  taskId: IdentifierSchema, dispatchId: IdentifierSchema, attempt: sequence,
  upstream: UpstreamSchema.nullable(), subject: SubjectSchema,
});
export type Binding = z.infer<typeof BindingSchema>;
export type Subject = z.infer<typeof SubjectSchema>;
export type Upstream = z.infer<typeof UpstreamSchema>;

export const CONTRACT_ERRORS = [
  'unsupported-handoff-version', 'binding-mismatch', 'input-mismatch', 'stale-request',
  'inactive-dispatch', 'duplicate-result', 'conflicting-result', 'concurrent-update', 'revision-exhausted',
] as const;
export type ContractErrorCode = (typeof CONTRACT_ERRORS)[number];
export class ContractError extends Error {
  constructor(readonly code: ContractErrorCode, message: string) {
    super(message);
    this.name = 'ContractError';
  }
}

function sortedJson(value: unknown): unknown {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (Array.isArray(value)) return value.map(sortedJson);
  if (typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, sortedJson((value as Record<string, unknown>)[key])]));
  }
  throw new TypeError('유한한 JSON 값만 해시할 수 있습니다.');
}
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortedJson(value));
}
export function contentHash(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value)).digest('hex');
}
export function sameBinding(left: unknown, right: unknown): boolean {
  return canonicalJson(BindingSchema.parse(left)) === canonicalJson(BindingSchema.parse(right));
}
export function subjectHash(subject: unknown): string {
  return contentHash(SubjectSchema.parse(subject));
}

export const DeliveryIdentitySchema = z.strictObject({
  worker: z.enum(['agent-planning', 'agent-review']), requestVersion: z.literal(2),
  projectId: IdentifierSchema, requestId: IdentifierSchema, inputHash: DigestSchema, binding: BindingSchema,
});
export type DeliveryIdentity = z.infer<typeof DeliveryIdentitySchema>;
const ReceiptSchema = z.strictObject({ resultId: IdentifierSchema, resultHash: DigestSchema });
export const DeliveryStateSchema = z.strictObject({
  schema: z.literal('agent-worker.delivery'), schemaVersion: z.literal(1), revision,
  identity: DeliveryIdentitySchema,
  status: z.enum(['pending', 'accepted', 'cancelled', 'superseded']),
  receipt: ReceiptSchema.nullable(),
}).superRefine((state, context) => {
  if ((state.status === 'accepted') !== (state.receipt !== null)) {
    context.addIssue({ code: 'custom', message: 'accepted 상태에만 수신 영수증이 있어야 합니다.', path: ['receipt'] });
  }
});
export type DeliveryState = z.infer<typeof DeliveryStateSchema>;
export interface AcceptanceProposal {
  expectedRevision: number;
  expectedStateHash: string;
  nextState: DeliveryState;
}

// 호출자가 저장할 상태 값만 만든다. 저장소나 작업 상태를 직접 변경하지 않는다.
export function newDeliveryState(identity: unknown, stateRevision = 0): DeliveryState {
  return DeliveryStateSchema.parse({
    schema: 'agent-worker.delivery', schemaVersion: 1, revision: stateRevision,
    identity: DeliveryIdentitySchema.parse(identity), status: 'pending', receipt: null,
  });
}
export function prepareDelivery(identity: unknown, result: unknown, current: unknown): AcceptanceProposal {
  const expected = DeliveryIdentitySchema.parse(identity);
  const receipt = ReceiptSchema.parse(result);
  const state = DeliveryStateSchema.parse(current);
  if (canonicalJson(state.identity) !== canonicalJson(expected)) {
    throw new ContractError('stale-request', '현재 배정·입력·계획에 속한 결과가 아닙니다.');
  }
  if (state.status === 'cancelled' || state.status === 'superseded') {
    throw new ContractError('inactive-dispatch', '취소되거나 교체된 배정의 결과입니다.');
  }
  if (state.receipt) {
    if (canonicalJson(state.receipt) === canonicalJson(receipt)) {
      throw new ContractError('duplicate-result', '이미 수신한 결과입니다. 다시 적용하지 않습니다.');
    }
    throw new ContractError('conflicting-result', '같은 배정에서 이미 수신한 결과와 다릅니다.');
  }
  if (state.revision === Number.MAX_SAFE_INTEGER) {
    throw new ContractError('revision-exhausted', '수신 상태 revision을 더 늘릴 수 없습니다.');
  }
  return {
    expectedRevision: state.revision, expectedStateHash: contentHash(state),
    nextState: { ...state, revision: state.revision + 1, status: 'accepted', receipt },
  };
}

// 호출자는 자신의 잠금/트랜잭션 안에서 다시 읽은 상태를 대조하고 영수증과 결과를 함께 저장해야 한다.
export function assertCurrentDelivery(current: unknown, expectedRevision: number, expectedStateHash: string): void {
  const state = DeliveryStateSchema.parse(current);
  if (state.revision !== expectedRevision || contentHash(state) !== expectedStateHash) {
    throw new ContractError('concurrent-update', '수신 준비 뒤 호출자 상태가 변경됐습니다.');
  }
}

const SourceWorkSchema = z.object({
  id: IdentifierSchema, target: IdentifierSchema,
  cycle: z.object({ number: sequence }).optional(),
  request: z.object({ revision: sequence }),
});
function workIdentity(work: z.infer<typeof SourceWorkSchema>) {
  return { owner: 'code-agent' as const, workId: work.id, target: work.target,
    cycle: work.cycle?.number ?? 1, requirementRevision: work.request.revision };
}
const PlanningSourceSchema = z.strictObject({
  work: SourceWorkSchema,
  task: z.object({ id: IdentifierSchema, role: z.enum(['analysis', 'design', 'plan', 'critic']) }),
  attempt: z.object({ dispatchId: IdentifierSchema, inputHash: SourceHashSchema }),
  attemptNumber: sequence, planHash: SourceHashSchema.nullable(), upstream: UpstreamSchema.nullable(),
});
/** code-agent의 메모리 투영을 변환한다. 내부 JSON 파일은 읽지 않는다. */
export function bindingFromPlanning(source: unknown): Binding {
  const value = PlanningSourceSchema.parse(source);
  return BindingSchema.parse({
    ...workIdentity(value.work), taskId: value.task.id,
    dispatchId: value.attempt.dispatchId, attempt: value.attemptNumber, upstream: value.upstream,
    subject: { kind: value.task.role === 'critic' ? 'plan-review' : 'planning',
      ...(value.task.role === 'critic' ? {} : { phase: value.task.role === 'analysis' ? 'requirements' : value.task.role }),
      sourceInputHash: value.attempt.inputHash, planHash: value.planHash },
  });
}
const ReviewSourceSchema = z.strictObject({
  work: SourceWorkSchema,
  round: z.object({ round: sequence, at: IdentifierSchema, treeHash: SourceHashSchema,
    planHash: SourceHashSchema, manifestHash: SourceHashSchema, baseCommit: commit }),
  run: z.object({ sessionId: IdentifierSchema, agentId: IdentifierSchema, startedAt: IdentifierSchema }),
  attemptNumber: sequence, upstream: UpstreamSchema.nullable(),
});
export function bindingFromReview(source: unknown): Binding {
  const value = ReviewSourceSchema.parse(source);
  // 리뷰에는 기존 dispatchId가 없다. 같은 관찰 실행은 재전송에도 같은 식별자를 사용한다.
  const dispatchId = 'review:' + contentHash({
    work: workIdentity(value.work), round: value.round.round, openedAt: value.round.at,
    run: value.run, attempt: value.attemptNumber,
  });
  return BindingSchema.parse({
    ...workIdentity(value.work), taskId: 'review:r' + value.round.round,
    dispatchId, attempt: value.attemptNumber, upstream: value.upstream,
    subject: { kind: 'implementation-review', round: value.round.round, openedAt: value.round.at,
      treeHash: value.round.treeHash, planHash: value.round.planHash,
      manifestHash: value.round.manifestHash, baseCommit: value.round.baseCommit },
  });
}
