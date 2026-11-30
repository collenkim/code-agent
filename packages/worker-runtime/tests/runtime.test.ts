import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, isAbsolute, sep } from 'node:path';
import { executeJson, preflight, RuntimeError, hostConfig, type HostConfig } from '../src/index.js';

const fake = new URL('../../tests/fixtures/host.mjs', import.meta.url).href;
const job = { instructions: '고정 역할 지침', input: { documents: [] }, outputSchema: { type: 'object' } };
const code = (expected: string) => (error: unknown) => error instanceof RuntimeError && error.code === expected;
function fixture(t: TestContext, kind: HostConfig['kind'], scenario = 'success', extra: Record<string, unknown> = {}) {
  const root = fs.mkdtempSync(join(tmpdir(), 'worker-host-test-'));
  t.after(() => {
    const delta = relative(tmpdir(), root);
    assert.ok(delta && !isAbsolute(delta) && delta !== '..' && !delta.startsWith('..' + sep));
    fs.rmSync(root, { recursive: true, force: true });
  });
  const executable = join(root, 'host.mjs'), audit = join(root, 'audit.json');
  fs.writeFileSync(executable, 'import { run } from ' + JSON.stringify(fake) + ';\nrun(' + JSON.stringify({ kind, scenario, audit, ...extra }) + ');\n');
  const config: HostConfig = { schema: 'agent-worker.host', schemaVersion: 1, kind, executable, model: 'test-model',
    timeoutMs: 5000, maxPromptBytes: 65536, maxOutputBytes: 65536 };
  return { root, audit, config };
}
for (const kind of ['codex', 'claude'] as const) {
  test(kind + ': actual subprocess handshake, structured output and observed session', async t => {
    const f = fixture(t, kind);
    const result = await executeJson(f.config, job);
    assert.deepEqual(result.output, { answer: '한글 fixture' });
    assert.equal(result.execution.host, kind);
    assert.match(result.execution.sessionId, /^[a-f0-9-]{36}$/i);
    assert.equal(result.execution.turnId === null, kind === 'claude');
    assert.equal(result.execution.usage.inputTokens, 11);
    assert.equal(result.execution.usage.outputTokens, 7);
    assert.match(result.execution.promptHash, /^[a-f0-9]{64}$/);
    assert.match(result.execution.outputHash, /^[a-f0-9]{64}$/);
    assert.ok(result.execution.finishedAt >= result.execution.startedAt);
    const audit = JSON.parse(fs.readFileSync(f.audit, 'utf8'));
    assert.equal(fs.existsSync(audit.cwd), false, 'owned temporary directory is removed');
    assert.equal(audit.args.includes('--dangerously-skip-permissions'), false);
  });
  test(kind + ': preflight only checks version and does not start a model session', async t => {
    const f = fixture(t, kind);
    const result = await preflight(f.config);
    assert.equal(result.modelCalled, false);
    assert.equal(result.authenticationChecked, false);
    assert.equal(fs.existsSync(f.audit), false);
  });
  for (const [scenario, expected] of [
    ['exit', 'host-failed'], ['overflow', 'host-output-limit'], ['bad-json', 'host-protocol-invalid'],
    ['foreign-session', 'host-protocol-invalid'], ['permission', 'host-permission-request'],
    ...(kind === 'codex' ? [['tool', 'host-tool-use'], ['foreign-turn', 'host-protocol-invalid'],
      ['no-terminal', 'host-protocol-invalid'], ['invalid-result', 'host-result-invalid'], ['failed-turn', 'host-failed']]
      : [['missing-output', 'host-result-invalid'], ['bad-permissions', 'host-protocol-invalid']]),
  ]) {
    test(kind + ': rejects ' + scenario + ' without leaking stderr', async t => {
      const f = fixture(t, kind, scenario);
      await assert.rejects(executeJson(f.config, job), error => {
        assert.equal((error as Error).message.includes('private-token-secret'), false);
        return code(expected)(error);
      });
    });
  }
  test(kind + ': timeout stops the owned host', async t => {
    const f = fixture(t, kind, 'hang');
    f.config.timeoutMs = 700;
    await assert.rejects(executeJson(f.config, job), code('host-timeout'));
    const audit = JSON.parse(fs.readFileSync(f.audit, 'utf8'));
    assert.throws(() => process.kill(audit.pid, 0));
    assert.equal(fs.existsSync(audit.cwd), false);
  });
  test(kind + ': cancellation stops the running host and removes its directory', async t => {
    const f = fixture(t, kind, 'hang');
    const controller = new AbortController();
    const running = executeJson(f.config, job, controller.signal);
    const rejected = assert.rejects(running, code('host-cancelled'));
    const started = Date.now();
    while (!fs.existsSync(f.audit)) {
      assert.ok(Date.now() - started < 5000);
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    controller.abort();
    await rejected;
    const audit = JSON.parse(fs.readFileSync(f.audit, 'utf8'));
    assert.throws(() => process.kill(audit.pid, 0));
    assert.equal(fs.existsSync(audit.cwd), false);
  });
}
test('invalid configuration, unsupported version and missing executable fail closed', async t => {
  const f = fixture(t, 'codex', 'success', { version: 'codex-cli 0.171.0\n' });
  for (const changes of [{ executable: 'codex' }, { executable: join(f.root, 'shim.cmd') }, { model: '--anything' }, { extra: true }]) {
    assert.throws(() => hostConfig({ ...f.config, ...changes }), code('host-config-invalid'));
  }
  await assert.rejects(preflight(f.config), code('host-version-unsupported'));
  await assert.rejects(preflight({ ...f.config, executable: join(f.root, 'missing.exe') }), code('host-unavailable'));
});
test('cancelled jobs and oversized prompts do not spawn hosts', async t => {
  const f = fixture(t, 'codex');
  await assert.rejects(executeJson(f.config, job, AbortSignal.abort()), code('host-cancelled'));
  await assert.rejects(executeJson({ ...f.config, maxPromptBytes: 1024 }, { ...job, input: 'x'.repeat(2000) }), code('prompt-limit'));
  assert.equal(fs.existsSync(f.audit), false);
});
