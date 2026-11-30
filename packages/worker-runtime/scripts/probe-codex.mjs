import { codexDisabledFeatures, codexThreadConfig } from '../dist/src/codex.js';
import { runProcess } from '../dist/src/process.js';
import { mkdtempSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, isAbsolute } from 'node:path';
const executable = process.argv[2];
if (process.argv.length !== 3 || !isAbsolute(executable) || /\.(?:cmd|bat|ps1|sh)$/i.test(executable)) {
  console.log(JSON.stringify({ status: 'FAIL', code: 'usage', modelCalled: false }));
  process.exit(2);
}
const parent = realpathSync(tmpdir()), cwd = mkdtempSync(join(parent, 'agent-worker-probe-'));
let seq = 0, session = false;
const pending = new Map();
const features = codexDisabledFeatures;
function ask(control, method, params, next) { const id = ++seq; pending.set(id, next); control.send(JSON.stringify({ id, method, params }) + '\n'); }
try {
  await runProcess({ executable, cwd, args: ['app-server', '--listen', 'stdio://',
    '-c', 'approval_policy="never"', '-c', 'sandbox_mode="read-only"',
    ...features.flatMap(feature => ['--disable', feature]), '-c', 'web_search="disabled"'],
    timeoutMs: 30000, maxBytes: 1024 * 1024,
    onStart(control) {
      ask(control, 'initialize', { clientInfo: { name: 'worker_probe', version: '0.1.0' }, capabilities: { experimentalApi: true } }, () => {
        control.send(JSON.stringify({ method: 'initialized', params: {} }) + '\n');
        ask(control, 'config/read', { includeLayers: false, cwd }, response => {
          const overrides = codexThreadConfig(response.config.mcp_servers ?? {});
          ask(control, 'thread/start', { cwd, model: response.config.model, approvalPolicy: 'never',
            sandbox: 'read-only', ephemeral: true, environments: [], runtimeWorkspaceRoots: [], dynamicTools: [],
            developerInstructions: 'Do not execute a turn. Connection probe only.', config: overrides }, started => {
            session = typeof started.thread?.id === 'string'; control.end();
          });
        });
      });
    },
    onLine(line, control) {
      const row = JSON.parse(line);
      if (row.error) { control.fail('host-failed'); return; }
      if (row.id !== undefined && !row.method && pending.has(row.id)) { const next = pending.get(row.id); pending.delete(row.id); next(row.result); }
      if (row.id !== undefined && row.method) control.fail('host-permission-request');
    },
  });
  if (!session || pending.size) throw new Error('Incomplete connection');
  console.log(JSON.stringify({ status: 'PASS', scope: 'initialize-config-thread-only', modelCalled: false }));
} catch (error) {
  console.log(JSON.stringify({ status: 'FAIL', code: error.code ?? 'probe-failed', modelCalled: false }));
  process.exitCode = 1;
} finally {
  const delta = relative(parent, cwd); if (!delta || isAbsolute(delta) || delta.startsWith('..')) throw new Error('Invalid owned temporary path');
  rmSync(cwd, { recursive: true, force: true });
}
