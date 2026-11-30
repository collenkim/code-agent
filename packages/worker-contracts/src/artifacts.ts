import fs, { type BigIntStats } from 'node:fs';
import { createHash } from 'node:crypto';
import { isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import { z } from 'zod';
import { contentHash, DigestSchema, IdentifierSchema } from './index.js';

const kinds = ['request', 'policy', 'contract', 'code', 'requirements', 'design', 'plan', 'test-spec', 'verification', 'diff'] as const;
// 같은 계약을 Windows와 POSIX에서 해석한다. 장치 이름·ADS·후행 점/공백도 허용하지 않는다.
export function safeArtifactPath(value: string): boolean {
  return value.length > 0 && value === value.trim() && !/[\\:<>"|?*\x00-\x1f\x7f]/.test(value) &&
    value.split('/').every(part => part !== '' && part !== '.' && part !== '..' && !/[. ]$/.test(part) &&
      !/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]|conin\$|conout\$)(?:\.|$)/i.test(part));
}
const scopePath = z.string().refine(value => value === '.' || safeArtifactPath(value));
export const FileArtifactSchema = z.strictObject({
  id: IdentifierSchema, projectId: IdentifierSchema, kind: z.enum(kinds),
  path: z.string(), revision: IdentifierSchema, sha256: DigestSchema,
});
export type FileArtifact = z.infer<typeof FileArtifactSchema>;
const GrantSchema = z.strictObject({
  path: scopePath, type: z.enum(['file', 'directory']), revision: IdentifierSchema,
}).refine(grant => grant.type === 'directory' || grant.path !== '.');
export const ArtifactPolicySchema = z.strictObject({
  schema: z.literal('agent-worker.artifact-policy'), schemaVersion: z.literal(1),
  requestHash: DigestSchema,
  limits: z.strictObject({
    maxFileBytes: z.number().int().min(1).max(64 * 1024 * 1024),
    maxTotalBytes: z.number().int().min(1).max(256 * 1024 * 1024),
  }),
  projects: z.array(z.strictObject({
    projectId: IdentifierSchema, root: z.string().min(1).refine(isAbsolute),
    inputs: z.array(GrantSchema), outputs: z.array(GrantSchema),
  })).min(1).max(100),
}).refine(policy => new Set(policy.projects.map(project => project.projectId)).size === policy.projects.length,
  '프로젝트 ID는 중복될 수 없습니다.');
export type ArtifactPolicy = z.infer<typeof ArtifactPolicySchema>;
type Project = ArtifactPolicy['projects'][number];
type Direction = 'inputs' | 'outputs';
const ArtifactSetsSchema = z.strictObject({
  requestHash: DigestSchema, inputs: z.array(FileArtifactSchema).max(1000), outputs: z.array(FileArtifactSchema).max(1000),
});
export const ARTIFACT_ERRORS = [
  'artifact-policy-mismatch', 'artifact-project-denied', 'artifact-scope-denied', 'artifact-revision-denied',
  'artifact-path-invalid', 'artifact-root-invalid', 'artifact-missing', 'artifact-unreadable',
  'artifact-not-file', 'artifact-link-denied', 'artifact-hardlink-denied', 'artifact-changed',
  'artifact-too-large', 'artifact-budget-exceeded', 'artifact-hash-mismatch',
] as const;
export type ArtifactErrorCode = (typeof ARTIFACT_ERRORS)[number];
const messages: Record<ArtifactErrorCode, string> = {
  'artifact-policy-mismatch': '현재 요청에 발급된 파일 접근 정책이 아닙니다.',
  'artifact-project-denied': '파일의 프로젝트가 허용 목록에 없습니다.',
  'artifact-scope-denied': '파일이 허용된 입력 또는 산출물 범위 밖입니다.',
  'artifact-revision-denied': '파일 개정이 호출자가 허용한 개정과 다릅니다.',
  'artifact-path-invalid': '정규 저장소 상대 경로가 아닙니다.',
  'artifact-root-invalid': '프로젝트 루트는 별칭이 없는 실제 절대 디렉터리여야 합니다.',
  'artifact-missing': '참조 파일 또는 상위 디렉터리가 없습니다.',
  'artifact-unreadable': '현재 프로세스가 참조 파일을 읽을 수 없습니다.',
  'artifact-not-file': '참조 대상이 일반 파일이 아닙니다.',
  'artifact-link-denied': '심볼릭 링크 또는 junction을 통과하는 참조는 허용하지 않습니다.',
  'artifact-hardlink-denied': '여러 경로가 공유하는 하드 링크 파일은 허용하지 않습니다.',
  'artifact-changed': '파일 또는 경로가 검사 중 변경되었습니다.',
  'artifact-too-large': '파일이 허용된 크기를 넘습니다.',
  'artifact-budget-exceeded': '전체 파일 검증 크기 한도를 넘습니다.',
  'artifact-hash-mismatch': '실제 파일 바이트가 참조 SHA-256과 다릅니다.',
};
export class ArtifactError extends Error {
  constructor(readonly code: ArtifactErrorCode) { super(messages[code]); this.name = 'ArtifactError'; }
}
function fail(code: ArtifactErrorCode): never { throw new ArtifactError(code); }
function io<T>(operation: () => T): T {
  try { return operation(); } catch (error) {
    if (error instanceof ArtifactError) throw error;
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') fail('artifact-missing');
    if (code === 'ELOOP') fail('artifact-link-denied');
    fail('artifact-unreadable');
  }
}
function equalPath(left: string, right: string): boolean { return relative(left, right) === ''; }
function within(root: string, target: string): boolean {
  const delta = relative(root, target);
  return delta === '' || (!isAbsolute(delta) && delta !== '..' && !delta.startsWith('..' + sep));
}
function sameFile(left: BigIntStats, right: BigIntStats): boolean {
  return left.dev === right.dev && left.ino === right.ino && left.mode === right.mode &&
    left.nlink === right.nlink && left.size === right.size &&
    left.mtimeNs === right.mtimeNs && left.ctimeNs === right.ctimeNs;
}
interface PathSnapshot { path: string; stat: BigIntStats; }
interface Inspection { file: string; chain: PathSnapshot[]; stat: BigIntStats; }
function inspect(root: string, path: string): Inspection {
  const rootStat = io(() => fs.lstatSync(root, { bigint: true }));
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink() ||
      equalPath(root, parse(root).root) || !equalPath(root, io(() => fs.realpathSync.native(root)))) {
    fail('artifact-root-invalid');
  }
  const chain: PathSnapshot[] = [{ path: root, stat: rootStat }];
  const parts = path.split('/');
  let cursor = root;
  for (let index = 0; index < parts.length; index++) {
    cursor = join(cursor, parts[index]);
    const stat = io(() => fs.lstatSync(cursor, { bigint: true }));
    if (stat.isSymbolicLink()) fail('artifact-link-denied');
    if (index < parts.length - 1 && !stat.isDirectory()) fail('artifact-not-file');
    chain.push({ path: cursor, stat });
  }
  const stat = chain[chain.length - 1].stat;
  if (!stat.isFile()) fail('artifact-not-file');
  if (stat.nlink !== 1n) fail('artifact-hardlink-denied');
  const actual = io(() => fs.realpathSync.native(cursor));
  if (!within(root, actual) || !equalPath(cursor, actual)) fail('artifact-link-denied');
  return { file: cursor, chain, stat };
}
function unchanged(before: Inspection, after: Inspection): boolean {
  return sameFile(before.stat, after.stat) && before.chain.length === after.chain.length &&
    before.chain.every((part, index) => part.stat.dev === after.chain[index].stat.dev &&
      part.stat.ino === after.chain[index].stat.ino && part.stat.mode === after.chain[index].stat.mode);
}
interface Planned { artifact: FileArtifact; direction: Direction; root: string; }
function authorize(artifact: FileArtifact, direction: Direction, projects: Project[]): Planned {
  if (!safeArtifactPath(artifact.path)) fail('artifact-path-invalid');
  const project = projects.find(project => project.projectId === artifact.projectId);
  if (!project) fail('artifact-project-denied');
  const root = resolve(project.root);
  const file = resolve(root, artifact.path);
  if (!within(root, file)) fail('artifact-path-invalid');
  const matching = project[direction].filter(grant => grant.type === 'file'
    ? grant.path === artifact.path
    : grant.path === '.' || artifact.path === grant.path || artifact.path.startsWith(grant.path + '/'));
  if (!matching.length) fail('artifact-scope-denied');
  if (!matching.some(grant => grant.revision === artifact.revision)) fail('artifact-revision-denied');
  return { artifact, direction, root };
}
export interface VerifiedArtifact extends FileArtifact { bytes: number; }
export interface ArtifactVerification {
  schema: 'agent-worker.artifact-verification';
  schemaVersion: 1;
  requestHash: string;
  policyHash: string;
  inputs: VerifiedArtifact[];
  outputs: VerifiedArtifact[];
}
/** 호출자가 관리하는 고정 스냅샷을 검사한다. 공개 검증 응답은 본문을 제외하고, 캡처 호출만 검증한 바이트를 함께 반환한다. */
function inspectArtifactSets(input: unknown, policyValue: unknown, captureLimit?: number): { verification: ArtifactVerification; documents: CapturedArtifact[] } {
  const sets = ArtifactSetsSchema.parse(input);
  const policy = ArtifactPolicySchema.parse(policyValue);
  if (sets.requestHash !== policy.requestHash) fail('artifact-policy-mismatch');
  // 모든 접근 허용을 먼저 확인한다. 뒤쪽 참조가 허용되지 않아도 본문을 읽기 전에 거부한다.
  const plans = (['inputs', 'outputs'] as const).flatMap(direction =>
    sets[direction].map(artifact => authorize(artifact, direction, policy.projects)));
  const report: ArtifactVerification = {
    schema: 'agent-worker.artifact-verification', schemaVersion: 1, requestHash: sets.requestHash,
    policyHash: contentHash(policy), inputs: [], outputs: [],
  };
  const checked: { plan: Planned; inspection: Inspection }[] = [];
  let total = 0;
  const documents: CapturedArtifact[] = [];
  for (const plan of plans) {
    const before = inspect(plan.root, plan.artifact.path);
    if (before.stat.size > BigInt(policy.limits.maxFileBytes)) fail('artifact-too-large');
    if (before.stat.size > BigInt(policy.limits.maxTotalBytes - total) ||
        (captureLimit !== undefined && before.stat.size > BigInt(captureLimit - total))) fail('artifact-budget-exceeded');
    const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
    const descriptor = io(() => fs.openSync(before.file, flags));
    try {
      const opened = io(() => fs.fstatSync(descriptor, { bigint: true }));
      if (!opened.isFile() || !sameFile(before.stat, opened)) fail('artifact-changed');
      if (!unchanged(before, inspect(plan.root, plan.artifact.path))) fail('artifact-changed');
      const hash = createHash('sha256');
      const chunks: Buffer[] = [];
      const buffer = Buffer.alloc(64 * 1024);
      let bytes = 0;
      for (;;) {
        const read = io(() => fs.readSync(descriptor, buffer, 0, buffer.length, bytes));
        if (read === 0) break;
        bytes += read;
        if (bytes > policy.limits.maxFileBytes) fail('artifact-too-large');
        if (total + bytes > policy.limits.maxTotalBytes ||
            (captureLimit !== undefined && total + bytes > captureLimit)) fail('artifact-budget-exceeded');
        hash.update(buffer.subarray(0, read));
        if (captureLimit !== undefined) chunks.push(Buffer.from(buffer.subarray(0, read)));
      }
      if (BigInt(bytes) !== opened.size || !sameFile(opened, io(() => fs.fstatSync(descriptor, { bigint: true }))) ||
          !unchanged(before, inspect(plan.root, plan.artifact.path))) fail('artifact-changed');
      if (hash.digest('hex') !== plan.artifact.sha256) fail('artifact-hash-mismatch');
      total += bytes;
      report[plan.direction].push({ ...plan.artifact, bytes });
      if (captureLimit !== undefined) documents.push({ artifact: { ...plan.artifact, bytes }, content: Buffer.concat(chunks, bytes) });
      checked.push({ plan, inspection: before });
    } finally { io(() => fs.closeSync(descriptor)); }
  }
  // 뒤쪽 파일을 읽는 동안 먼저 검사한 파일이 변경되지 않았는지 다시 확인한다.
  for (const { plan, inspection } of checked) {
    if (!unchanged(inspection, inspect(plan.root, plan.artifact.path))) fail('artifact-changed');
  }
  return { verification: report, documents };
}
export const artifactCapabilities = {
  policyVersion: 1, requestVersions: [2], filesystemRead: true, filesystemWrite: false,
  contentHash: 'sha256', symlinks: 'deny', hardlinks: 'deny',
  snapshotIsolation: 'caller-owned', executionIdentityVerified: false,
} as const;

export interface CapturedArtifact { artifact: VerifiedArtifact; content: Buffer; }
export function verifyArtifactSets(input: unknown, policyValue: unknown): ArtifactVerification {
  return inspectArtifactSets(input, policyValue).verification;
}
/** 검증한 바이트를 신뢰하는 호스트에 전달한다. 프롬프트 생성 시 경로를 다시 열지 않는다. */
export function captureVerifiedInputs(input: { requestHash: string; inputs: unknown[] }, policyValue: unknown, maxBytes: number) {
  const limit = z.number().int().min(1).max(16 * 1024 * 1024).parse(maxBytes);
  return inspectArtifactSets({ ...input, outputs: [] }, policyValue, limit);
}
