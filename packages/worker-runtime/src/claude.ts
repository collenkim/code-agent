import { randomUUID } from 'node:crypto';
import { runProcess } from './process.js';
import { object, RuntimeError, tokenCount, type HostConfig } from './types.js';

export async function runClaude(config: HostConfig, cwd: string, prompt: string, instructions: string,
  outputSchema: Record<string, unknown>, signal?: AbortSignal) {
  const sessionId = randomUUID();
  const lines: string[] = [];
  await runProcess({
    executable: config.executable,
    args: ['--print', '--output-format', 'json', '--safe-mode', '--tools', '', '--disable-slash-commands',
      '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}', '--setting-sources', '',
      '--permission-mode', 'dontAsk', '--permission-prompts', 'none', '--no-session-persistence',
      '--session-id', sessionId, '--model', config.model,
      '--system-prompt', instructions, '--json-schema', JSON.stringify(outputSchema)],
    cwd, timeoutMs: config.timeoutMs, maxBytes: config.maxOutputBytes, signal,
    onStart(control) { control.send(prompt); control.end(); },
    onLine(line) { lines.push(line); },
  });
  let result: Record<string, any>;
  try { result = object(JSON.parse(lines.join('\n'))); } catch { throw new RuntimeError('host-protocol-invalid'); }
  if (!result || result.type !== 'result' || result.session_id !== sessionId) throw new RuntimeError('host-protocol-invalid');
  if (result.is_error || result.subtype !== 'success') throw new RuntimeError('host-failed');
  if (result.permission_denials !== undefined && !Array.isArray(result.permission_denials)) throw new RuntimeError('host-protocol-invalid');
  if (Array.isArray(result.permission_denials) && result.permission_denials.length) throw new RuntimeError('host-permission-request');
  if (!result.structured_output || typeof result.structured_output !== 'object' || Array.isArray(result.structured_output)) throw new RuntimeError('host-result-invalid');
  const usage = object(result.usage ?? {});
  return { output: result.structured_output, sessionId, turnId: null,
    usage: { inputTokens: tokenCount(usage.input_tokens), outputTokens: tokenCount(usage.output_tokens) } };
}
