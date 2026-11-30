import { runProcess, type ProcessControl } from './process.js';
import { object, RuntimeError, tokenCount, type HostConfig } from './types.js';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
export const codexDisabledFeatures = [
  'apps', 'plugins', 'browser_use', 'computer_use', 'image_generation', 'view_image',
  'shell_tool', 'multi_agent', 'multi_agent_v2', 'memories', 'skill_search', 'code_mode',
];
export function codexThreadConfig(servers: unknown): Record<string, unknown> {
  const overrides: Record<string, unknown> = {
    web_search: 'disabled', approval_policy: 'never', sandbox_mode: 'read-only',
    ...Object.fromEntries(codexDisabledFeatures.map(feature => ['features.' + feature, false])),
  };
  // config/read의 null 기본값은 TOML 덮어쓰기에서 빈 문자열로 변환되므로 생략한다.
  const compact = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(compact);
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== null).map(([key, item]) => [key, compact(item)]));
    return value;
  };
  overrides.mcp_servers = Object.fromEntries(Object.entries(object(servers)).map(([name, settings]) => [name, { ...object(compact(object(settings))), enabled: false }]));
  return overrides;
}
/** 새 ephemeral thread 하나에서만 실행한다. 재개·외부 도구·추가 권한 승인을 하지 않는다. */
export async function runCodex(config: HostConfig, cwd: string, prompt: string, instructions: string,
  outputSchema: Record<string, unknown>, signal?: AbortSignal) {
  const pending = new Map<number, (value: Record<string, any>, control: ProcessControl) => void>();
  let sequence = 0, sessionId = '', turnId = '', answer: string | undefined, completed = false;
  let usage: { inputTokens: number | null; outputTokens: number | null } = { inputTokens: null, outputTokens: null };
  const ask = (control: ProcessControl, method: string, params: unknown, next: (value: Record<string, any>, control: ProcessControl) => void) => {
    const id = ++sequence; pending.set(id, next); control.send(JSON.stringify({ id, method, params }) + '\n');
  };
  await runProcess({
    executable: config.executable,
    args: ['app-server', '--listen', 'stdio://', '-c', 'approval_policy="never"', '-c', 'sandbox_mode="read-only"',
      ...codexDisabledFeatures.flatMap(feature => ['--disable', feature]), '-c', 'web_search="disabled"'],
    cwd, timeoutMs: config.timeoutMs, maxBytes: config.maxOutputBytes, signal,
    onStart(control) {
      ask(control, 'initialize', { clientInfo: { name: 'agent_worker', title: 'Agent worker', version: '0.1.0' },
        capabilities: { experimentalApi: true } }, (_server, control) => {
        control.send(JSON.stringify({ method: 'initialized', params: {} }) + '\n');
        ask(control, 'config/read', { includeLayers: false, cwd }, (read, control) => {
          const settings = object(read.config);
          // 런타임이 합성한 인자에만 서버 이름을 쓰며 원래 설정·자격 증명은 출력하지 않는다.
          const servers = settings.mcp_servers ?? settings.mcpServers ?? {};
          const overrides = codexThreadConfig(servers);
          ask(control, 'thread/start', {
            cwd, model: config.model, approvalPolicy: 'never', sandbox: 'read-only', ephemeral: true,
            environments: [], runtimeWorkspaceRoots: [], dynamicTools: [],
            developerInstructions: instructions, config: overrides,
          }, (started, control) => {
            const id = object(started.thread).id;
            if (typeof id !== 'string' || !uuid.test(id)) throw new RuntimeError('host-protocol-invalid');
            sessionId = id;
            ask(control, 'turn/start', {
              threadId: sessionId, input: [{ type: 'text', text: prompt }], approvalPolicy: 'never',
              environments: [], outputSchema,
            }, (startedTurn) => {
              const id = object(startedTurn.turn).id;
              if (typeof id !== 'string' || !id || (turnId && turnId !== id)) throw new RuntimeError('host-protocol-invalid');
              turnId = id;
            });
          });
        });
      });
    },
    onLine(line, control) {
      const row = object(JSON.parse(line));
      if (row.id !== undefined && row.method === undefined) {
        const next = pending.get(row.id);
        if (!next) throw new RuntimeError('host-protocol-invalid');
        pending.delete(row.id);
        if (row.error) throw new RuntimeError('host-failed');
        next(object(row.result), control); return;
      }
      if (row.id !== undefined) {
        control.send(JSON.stringify({ id: row.id, error: { code: -32601, message: 'Worker does not authorize tool or permission requests' } }) + '\n');
        throw new RuntimeError('host-permission-request');
      }
      const params = object(row.params ?? {});
      if (params.threadId && sessionId && params.threadId !== sessionId) throw new RuntimeError('host-protocol-invalid');
      if (row.method === 'turn/started') {
        const id = object(params.turn).id;
        if (typeof id !== 'string' || !id || (turnId && turnId !== id)) throw new RuntimeError('host-protocol-invalid');
        turnId = id;
      }
      if (row.method === 'item/started' || row.method === 'item/completed') {
        if (!sessionId || !turnId || params.threadId !== sessionId || params.turnId !== turnId) throw new RuntimeError('host-protocol-invalid');
        if (!['agentMessage', 'reasoning', 'contextCompaction', 'userMessage'].includes(object(params.item).type)) {
          throw new RuntimeError('host-tool-use');
        }
      }
      if (row.method === 'item/completed' && params.item?.type === 'agentMessage' && params.item.phase !== 'commentary') {
        if (completed || typeof params.item.text !== 'string') throw new RuntimeError('host-protocol-invalid');
        answer = params.item.text;
      }
      if (row.method === 'thread/tokenUsage/updated') {
        const total = object(object(params.tokenUsage).total);
        usage = { inputTokens: tokenCount(total.inputTokens), outputTokens: tokenCount(total.outputTokens) };
      }
      if (row.method === 'turn/completed') {
        if (completed || !sessionId || !turnId || params.threadId !== sessionId ||
            object(params.turn).id !== turnId) throw new RuntimeError('host-protocol-invalid');
        if (params.turn.status !== 'completed' || params.turn.error) throw new RuntimeError('host-failed');
        completed = true; control.end();
      }
      if (row.method === 'error') throw new RuntimeError('host-failed');
    },
  });
  if (!completed || !answer || !sessionId || !turnId || pending.size) throw new RuntimeError('host-protocol-invalid');
  let output: unknown;
  try { output = JSON.parse(answer); } catch { throw new RuntimeError('host-result-invalid'); }
  return { output, sessionId, turnId, usage };
}
