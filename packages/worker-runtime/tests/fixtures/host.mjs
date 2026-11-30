import assert from 'node:assert/strict';
import { createInterface } from 'node:readline';
import { writeFileSync } from 'node:fs';
export function run(settings) {
  const args = process.argv.slice(2);
  if (args.includes('--version')) {
    process.stdout.write(settings.version ?? (settings.kind === 'codex' ? 'codex-cli 0.172.0\n' : '2.1.332 (Claude Code)\n'));
    return;
  }
  const value = flag => args[args.indexOf(flag) + 1];
  const emit = row => process.stdout.write(JSON.stringify(row) + '\n');
  const scenario = settings.scenario ?? 'success';
  if (settings.audit) writeFileSync(settings.audit, JSON.stringify({ pid: process.pid, cwd: process.cwd(), args }));
  const disrupt = () => {
    if (scenario === 'hang') { setInterval(() => {}, 1000); return true; }
    if (scenario === 'exit') { process.stderr.write('private-token-secret'); process.exit(9); }
    if (scenario === 'overflow') { process.stdout.write('x'.repeat(100000)); return true; }
    if (scenario === 'bad-json') { process.stdout.write('{broken\n'); return true; }
    return false;
  };
  const output = settings.output ?? { answer: '한글 fixture' };
  const checkInput = prompt => {
    const input = JSON.parse(prompt);
    if (settings.expectedText) assert.equal(input.documents[0].text, settings.expectedText);
    if (settings.forbidden) assert.equal(prompt.includes(settings.forbidden), false);
  };
  if (settings.kind === 'claude') {
    assert.equal(value('--tools'), '');
    assert.equal(value('--setting-sources'), '');
    assert.equal(value('--permission-mode'), 'dontAsk');
    assert.equal(value('--permission-prompts'), 'none');
    assert.equal(value('--output-format'), 'json');
    for (const flag of ['--safe-mode', '--strict-mcp-config', '--disable-slash-commands', '--no-session-persistence']) assert.ok(args.includes(flag));
    assert.deepEqual(JSON.parse(value('--mcp-config')), { mcpServers: {} });
    assert.ok(JSON.parse(value('--json-schema')));
    let prompt = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', data => { prompt += data; });
    process.stdin.on('end', () => {
      checkInput(prompt);
      if (disrupt()) return;
      const row = { type: 'result', subtype: 'success', is_error: false,
        session_id: scenario === 'foreign-session' ? 'foreign' : value('--session-id'),
        structured_output: output, usage: { input_tokens: 11, output_tokens: 7 },
        permission_denials: scenario === 'permission' ? [{}] : [] };
      if (scenario === 'missing-output') delete row.structured_output;
      if (scenario === 'bad-permissions') row.permission_denials = 'invalid';
      process.stdout.write(JSON.stringify(row, null, 2) + '\n');
    });
    return;
  }
  assert.equal(args[0], 'app-server');
  assert.equal(value('--listen'), 'stdio://');
  assert.ok(args.includes('shell_tool'));
  assert.ok(args.includes('web_search="disabled"'));
  const sessionId = '12345678-1234-1234-1234-123456789abc', turnId = 'turn-1';
  const lines = createInterface({ input: process.stdin });
  lines.on('line', line => {
    const row = JSON.parse(line);
    const reply = result => emit({ id: row.id, result });
    if (row.method === 'initialize') { reply({}); return; }
    if (row.method === 'initialized') return;
    if (row.method === 'config/read') { reply({ config: { mcp_servers: { 'fake.server': { command: 'node', args: ['fixture.mjs'], tool_timeout_sec: null, env: { FIXTURE_ONLY: 'yes' } } } } }); return; }
    if (row.method === 'thread/start') {
      assert.equal(row.params.ephemeral, true);
      assert.equal(row.params.sandbox, 'read-only');
      assert.equal(row.params.approvalPolicy, 'never');
      for (const key of ['environments', 'runtimeWorkspaceRoots', 'dynamicTools']) assert.deepEqual(row.params[key], []);
      assert.deepEqual(row.params.config.mcp_servers['fake.server'], { command: 'node', args: ['fixture.mjs'], env: { FIXTURE_ONLY: 'yes' }, enabled: false });
      reply({ thread: { id: sessionId } }); return;
    }
    if (row.method === 'turn/start') {
      checkInput(row.params.input[0].text);
      assert.equal(row.params.threadId, sessionId);
      assert.equal(row.params.approvalPolicy, 'never');
      assert.deepEqual(row.params.environments, []);
      assert.ok(row.params.outputSchema);
      if (disrupt()) return;
      reply({ turn: { id: turnId } });
      const notify = (method, params) => emit({ method, params: { threadId: sessionId, turnId, ...params } });
      notify('turn/started', { turn: { id: turnId } });
      if (scenario === 'permission') { emit({ id: 'permission-1', method: 'item/commandExecution/requestApproval', params: { threadId: sessionId } }); return; }
      if (scenario === 'tool') { notify('item/started', { item: { type: 'commandExecution' } }); return; }
      notify('item/completed', {
        threadId: scenario === 'foreign-session' ? 'foreign' : sessionId,
        turnId: scenario === 'foreign-turn' ? 'other-turn' : turnId,
        item: { type: 'agentMessage', phase: 'final_answer', text: scenario === 'invalid-result' ? 'not JSON' : JSON.stringify(output) },
      });
      notify('thread/tokenUsage/updated', { tokenUsage: { total: { inputTokens: 11, outputTokens: 7 } } });
      if (scenario === 'no-terminal') { process.exit(0); }
      notify('turn/completed', { turn: { id: turnId, status: scenario === 'failed-turn' ? 'failed' : 'completed', error: null } });
    }
  });
}
