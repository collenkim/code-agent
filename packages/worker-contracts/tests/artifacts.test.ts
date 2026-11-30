import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, relative, isAbsolute, sep } from 'node:path';
import { createHash } from 'node:crypto';
import { captureVerifiedInputs, ArtifactError, ArtifactPolicySchema, verifyArtifactSets, type ArtifactPolicy, type FileArtifact } from '../src/artifacts.js';

const digest = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');
const code = (expected: string) => (error: unknown) => error instanceof ArtifactError && error.code === expected;
function fixture(t: TestContext) {
  const folder = fs.mkdtempSync(join(tmpdir(), 'worker-artifact-'));
  const root = join(folder, 'project');
  fs.mkdirSync(join(root, 'docs'), { recursive: true });
  const content = Buffer.from('private-fixture-content\r\n한글\n', 'utf8');
  const file = join(root, 'docs', 'source.md');
  fs.writeFileSync(file, content);
  const artifact: FileArtifact = { id: 'input:1', projectId: 'project:1', kind: 'request',
    path: 'docs/source.md', revision: 'snapshot:1', sha256: digest(content) };
  const requestHash = 'a'.repeat(64);
  const policy: ArtifactPolicy = {
    schema: 'agent-worker.artifact-policy', schemaVersion: 1, requestHash,
    limits: { maxFileBytes: 1024 * 1024, maxTotalBytes: 2 * 1024 * 1024 },
    projects: [{ projectId: artifact.projectId, root,
      inputs: [{ path: 'docs', type: 'directory', revision: artifact.revision }], outputs: [] }],
  };
  t.after(() => {
    const delta = relative(resolve(tmpdir()), resolve(folder));
    assert.ok(delta && !isAbsolute(delta) && delta !== '..' && !delta.startsWith('..' + sep));
    fs.rmSync(folder, { recursive: true, force: true });
  });
  return { folder, root, file, content, artifact, policy, sets: { requestHash, inputs: [artifact], outputs: [] as FileArtifact[] } };
}
test('actual bytes are hashed without newline normalization and no body or absolute path is returned', t => {
  const f = fixture(t);
  const before = structuredClone(f.policy);
  const report = verifyArtifactSets(f.sets, f.policy);
  assert.equal(report.inputs[0].bytes, f.content.length);
  assert.equal(report.inputs[0].sha256, digest(f.content));
  assert.equal(JSON.stringify(report).includes('private-fixture-content'), false);
  assert.equal(JSON.stringify(report).includes(f.root), false);
  assert.deepEqual(f.policy, before);
  assert.deepEqual(fs.readFileSync(f.file), f.content);
  f.artifact.sha256 = digest(f.content.toString('utf8').replaceAll('\r\n', '\n'));
  assert.throws(() => verifyArtifactSets(f.sets, f.policy), code('artifact-hash-mismatch'));
});
test('policy is bound to the request and unknown projects are denied before any file is opened', t => {
  const f = fixture(t);
  const open = t.mock.method(fs, 'openSync', () => { throw new Error('Must not read'); });
  assert.throws(() => verifyArtifactSets(f.sets, { ...f.policy, requestHash: 'b'.repeat(64) }), code('artifact-policy-mismatch'));
  f.sets.inputs.push({ ...f.artifact, id: 'input:2', projectId: 'other-project' });
  assert.throws(() => verifyArtifactSets(f.sets, f.policy), code('artifact-project-denied'));
  assert.equal(open.mock.callCount(), 0);
});
test('directory permissions use path components and exact file grants do not grant siblings', t => {
  const f = fixture(t);
  f.artifact.path = 'docs-other/source.md';
  assert.throws(() => verifyArtifactSets(f.sets, f.policy), code('artifact-scope-denied'));
  f.policy.projects[0].inputs = [{ path: 'docs/source.md', type: 'file', revision: 'snapshot:1' }];
  f.artifact.path = 'docs/other.md';
  assert.throws(() => verifyArtifactSets(f.sets, f.policy), code('artifact-scope-denied'));
  f.artifact.path = 'docs/SOURCE.md';
  assert.throws(() => verifyArtifactSets(f.sets, f.policy), code('artifact-scope-denied'));
  f.artifact.path = 'docs/source.md';
  assert.equal(verifyArtifactSets(f.sets, f.policy).inputs.length, 1);
});
test('output references need separate output grants and the same trusted revision', t => {
  const f = fixture(t);
  f.sets.outputs = [{ ...f.artifact, id: 'output:1', kind: 'plan' }];
  assert.throws(() => verifyArtifactSets(f.sets, f.policy), code('artifact-scope-denied'));
  f.policy.projects[0].outputs = [{ path: 'docs', type: 'directory', revision: 'snapshot:2' }];
  assert.throws(() => verifyArtifactSets(f.sets, f.policy), code('artifact-revision-denied'));
  f.policy.projects[0].outputs[0].revision = 'snapshot:1';
  assert.equal(verifyArtifactSets(f.sets, f.policy).outputs.length, 1);
});
test('portable traversal, drive, UNC, ADS, device and trailing-dot aliases are rejected', t => {
  const f = fixture(t);
  for (const path of ['../outside', '/etc/passwd', 'C:/outside', 'C:relative', '\\\\server\\share',
    'docs\\source.md', 'docs//source.md', 'docs/./source.md', 'docs/source.md:stream',
    'docs/source.md.', 'docs/source.md ', 'docs/CON', 'docs/NUL.txt', 'docs/COM¹.txt', 'docs/a\u0000b']) {
    assert.throws(() => verifyArtifactSets({ ...f.sets, inputs: [{ ...f.artifact, path }] }, f.policy),
      code('artifact-path-invalid'), path);
  }
});
test('missing files and directories cannot be treated as verified content', t => {
  const f = fixture(t);
  f.artifact.path = 'docs/missing.md';
  assert.throws(() => verifyArtifactSets(f.sets, f.policy), code('artifact-missing'));
  f.artifact.path = 'docs';
  assert.throws(() => verifyArtifactSets(f.sets, f.policy), code('artifact-not-file'));
});
test('valid allowlist cannot override OS read denial, and errors do not include OS paths', t => {
  const f = fixture(t);
  t.mock.method(fs, 'openSync', () => { throw Object.assign(new Error('private OS path: ' + f.file), { code: 'EACCES' }); });
  assert.throws(() => verifyArtifactSets(f.sets, f.policy), (error: unknown) =>
    code('artifact-unreadable')(error) && !(error as Error).message.includes(f.file));
});
test('file and aggregate byte limits fail before oversized content is opened', t => {
  const f = fixture(t);
  const open = t.mock.method(fs, 'openSync', () => { throw new Error('Must not read'); });
  f.policy.limits.maxFileBytes = 1;
  assert.throws(() => verifyArtifactSets(f.sets, f.policy), code('artifact-too-large'));
  f.policy.limits.maxFileBytes = 1000;
  f.policy.limits.maxTotalBytes = 1;
  assert.throws(() => verifyArtifactSets(f.sets, f.policy), code('artifact-budget-exceeded'));
  assert.equal(open.mock.callCount(), 0);
});
test('aggregate budget counts inputs and outputs together', t => {
  const f = fixture(t);
  f.policy.projects[0].outputs = f.policy.projects[0].inputs;
  f.sets.outputs = [{ ...f.artifact, id: 'output:1' }];
  f.policy.limits.maxTotalBytes = f.content.length;
  assert.throws(() => verifyArtifactSets(f.sets, f.policy), code('artifact-budget-exceeded'));
});
test('directory links are rejected even when they resolve inside the root', t => {
  const f = fixture(t);
  const outside = join(f.folder, 'outside');
  fs.mkdirSync(outside);
  fs.writeFileSync(join(outside, 'source.md'), f.content);
  for (const [name, destination] of [['inside', join(f.root, 'docs')], ['outside', outside]]) {
    const link = join(f.root, 'docs', name);
    fs.symlinkSync(destination, link, process.platform === 'win32' ? 'junction' : 'dir');
    f.artifact.path = 'docs/' + name + '/source.md';
    assert.throws(() => verifyArtifactSets(f.sets, f.policy), code('artifact-link-denied'));
    fs.unlinkSync(link);
  }
});
test('project root aliases and a replaced root are rejected', t => {
  const f = fixture(t);
  const alias = join(f.folder, 'alias');
  fs.symlinkSync(f.root, alias, process.platform === 'win32' ? 'junction' : 'dir');
  f.policy.projects[0].root = alias;
  assert.throws(() => verifyArtifactSets(f.sets, f.policy), code('artifact-root-invalid'));
  fs.unlinkSync(alias);
});
test('hard links cannot import bytes from an ungranted path', t => {
  const f = fixture(t);
  const outside = join(f.folder, 'outside.md');
  fs.writeFileSync(outside, f.content);
  fs.linkSync(outside, join(f.root, 'docs', 'linked.md'));
  f.artifact.path = 'docs/linked.md';
  assert.throws(() => verifyArtifactSets(f.sets, f.policy), code('artifact-hardlink-denied'));
});
test('file symlinks are rejected before reading their target', t => {
  const f = fixture(t);
  const link = join(f.root, 'docs', 'linked.md');
  try { fs.symlinkSync(f.file, link, 'file'); } catch (error) {
    if (process.platform === 'win32' && (error as NodeJS.ErrnoException).code === 'EPERM') {
      t.skip('NOT_RUN: Windows file symlink creation requires host privilege; directory junctions are tested separately.');
      return;
    }
    throw error;
  }
  f.artifact.path = 'docs/linked.md';
  assert.throws(() => verifyArtifactSets(f.sets, f.policy), code('artifact-link-denied'));
  fs.unlinkSync(link);
});
test('mutation during reading fails and the file descriptor is closed', t => {
  const f = fixture(t);
  const read = fs.readSync;
  const close = fs.closeSync;
  let changed = false;
  const closed: number[] = [];
  t.mock.method(fs, 'readSync', (...args: Parameters<typeof read>) => {
    const count = Reflect.apply(read, fs, args) as number;
    if (!changed) { changed = true; fs.writeFileSync(f.file, 'changed during verification'); }
    return count;
  });
  t.mock.method(fs, 'closeSync', (fd: number) => { closed.push(fd); return close(fd); });
  assert.throws(() => verifyArtifactSets(f.sets, f.policy), code('artifact-changed'));
  assert.ok(closed.length >= 1);
});
test('previous files are checked again after subsequent files are read', t => {
  const f = fixture(t);
  const second = join(f.root, 'docs', 'later.md');
  fs.writeFileSync(second, 'later');
  const inode = fs.statSync(second, { bigint: true }).ino;
  f.sets.inputs.push({ ...f.artifact, id: 'later', path: 'docs/later.md', sha256: digest('later') });
  const read = fs.readSync;
  let changed = false;
  t.mock.method(fs, 'readSync', (...args: Parameters<typeof read>) => {
    const count = Reflect.apply(read, fs, args) as number;
    if (!changed && fs.fstatSync(args[0], { bigint: true }).ino === inode) {
      changed = true; fs.writeFileSync(f.file, 'changed previous file');
    }
    return count;
  });
  assert.throws(() => verifyArtifactSets(f.sets, f.policy), code('artifact-changed'));
});
test('replacement between path inspection and open cannot inherit the previous hash proof', t => {
  const f = fixture(t);
  const open = fs.openSync;
  let replaced = false;
  t.mock.method(fs, 'openSync', (...args: Parameters<typeof open>) => {
    if (!replaced) {
      replaced = true;
      fs.renameSync(f.file, join(f.root, 'docs', 'old.md'));
      fs.copyFileSync(join(f.root, 'docs', 'old.md'), f.file);
    }
    return Reflect.apply(open, fs, args) as number;
  });
  assert.throws(() => verifyArtifactSets(f.sets, f.policy), code('artifact-changed'));
});
test('policy requires unique projects, absolute roots and explicit bounded limits', t => {
  const f = fixture(t);
  assert.throws(() => ArtifactPolicySchema.parse({ ...f.policy, projects: [f.policy.projects[0], f.policy.projects[0]] }));
  assert.throws(() => ArtifactPolicySchema.parse({ ...f.policy, projects: [{ ...f.policy.projects[0], root: '.' }] }));
  assert.throws(() => ArtifactPolicySchema.parse({ ...f.policy, limits: { maxFileBytes: Infinity, maxTotalBytes: 2 } }));
});

test('explicit grants can read another project without falling back to the request project root', t => {
  const f = fixture(t);
  const otherRoot = join(f.folder, 'dependency');
  fs.mkdirSync(otherRoot);
  fs.writeFileSync(join(otherRoot, 'policy.md'), 'dependency policy');
  f.policy.projects.push({
    projectId: 'dependency', root: otherRoot,
    inputs: [{ path: 'policy.md', type: 'file', revision: 'policy:2' }], outputs: [],
  });
  f.sets.inputs.push({
    id: 'external-policy', projectId: 'dependency', kind: 'policy',
    path: 'policy.md', revision: 'policy:2', sha256: digest('dependency policy'),
  });
  const report = verifyArtifactSets(f.sets, f.policy);
  assert.equal(report.inputs.length, 2);
  assert.equal(report.inputs[1].projectId, 'dependency');
  f.policy.projects.pop();
  assert.throws(() => verifyArtifactSets(f.sets, f.policy), code('artifact-project-denied'));
});

test('capture returns exactly the bytes hashed, opening each input only once', t => {
  const f = fixture(t);
  const open = t.mock.method(fs, 'openSync', fs.openSync);
  const result = captureVerifiedInputs(f.sets, f.policy, 1000);
  assert.deepEqual(result.documents[0].content, f.content);
  assert.equal(open.mock.callCount(), 1);
  assert.equal(digest(result.documents[0].content), result.verification.inputs[0].sha256);
  fs.writeFileSync(f.file, 'later mutation');
  assert.deepEqual(result.documents[0].content, f.content);
  assert.equal(JSON.stringify(result.verification).includes('private-fixture-content'), false);
});

test('capture has a separate aggregate limit and never returns mismatched bytes', t => {
  const f = fixture(t);
  assert.throws(() => captureVerifiedInputs(f.sets, f.policy, f.content.length - 1), code('artifact-budget-exceeded'));
  f.artifact.sha256 = 'f'.repeat(64);
  assert.throws(() => captureVerifiedInputs(f.sets, f.policy, 1000), code('artifact-hash-mismatch'));
});
