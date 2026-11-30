import { mkdtempSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, isAbsolute, resolve, sep } from 'node:path';
import { randomUUID } from 'node:crypto';
import { contentHash } from '@code-agent/worker-contracts';
import { captureVerifiedInputs } from '@code-agent/worker-contracts/artifacts';
import { hostConfig, RuntimeError, type HostResult, type JsonJob } from './types.js';
import { runProcess } from './process.js';
import { runCodex } from './codex.js';
import { runClaude } from './claude.js';
export * from './types.js';

export async function preflight(value: unknown, signal?: AbortSignal) {
  const config = hostConfig(value);
  const lines: string[] = [];
  await runProcess({
    executable: config.executable, args: ['--version'], cwd: tmpdir(), timeoutMs: Math.min(10000, config.timeoutMs),
    maxBytes: 65536, signal, onStart: control => control.end(), onLine: line => lines.push(line),
  });
  const text = lines.join('\n');
  const match = config.kind === 'codex' ? /^codex-cli (0\.172\.\d+)$/m.exec(text) : /^(2\.1\.(\d+)) \(Claude Code\)$/m.exec(text);
  if (!match || (config.kind === 'claude' && Number(match[2]) < 332)) throw new RuntimeError('host-version-unsupported');
  return { host: config.kind, version: match[1], modelCalled: false, authenticationChecked: false };
}
export function captureContext(requestHash: string, artifacts: unknown[], policy: unknown, maxBytes: number) {
  const captured = captureVerifiedInputs({ requestHash, inputs: artifacts }, policy, maxBytes);
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  const documents = captured.documents.map(document => {
    let text: string;
    try { text = decoder.decode(document.content); } catch { throw new RuntimeError('input-encoding-invalid'); }
    if (text.includes('\0')) throw new RuntimeError('input-encoding-invalid');
    return { ...document.artifact, text };
  });
  return { verification: captured.verification, documents };
}
/** 모델 출력의 의미 검증은 각 워커가 수행한다. 성공 종료만으로 단계 완료를 만들지 않는다. */
export async function executeJson(value: unknown, job: JsonJob, signal?: AbortSignal): Promise<HostResult> {
  const config = hostConfig(value);
  if (signal?.aborted) throw new RuntimeError('host-cancelled');
  const prompt = JSON.stringify(job.input);
  if (Buffer.byteLength(prompt) + Buffer.byteLength(job.instructions) + Buffer.byteLength(JSON.stringify(job.outputSchema)) > config.maxPromptBytes) {
    throw new RuntimeError('prompt-limit');
  }
  const host = await preflight(config, signal);
  const parent = realpathSync(tmpdir());
  const cwd = mkdtempSync(join(parent, 'agent-worker-run-'));
  const runId = randomUUID(), startedAt = new Date().toISOString();
  try {
    const result = await (config.kind === 'codex' ? runCodex : runClaude)(
      config, cwd, prompt, job.instructions, job.outputSchema, signal);
    return {
      output: result.output,
      execution: { runId, host: config.kind, requestedModel: config.model, hostVersion: host.version,
        sessionId: result.sessionId, turnId: result.turnId, startedAt, finishedAt: new Date().toISOString(),
        promptHash: contentHash({ instructions: job.instructions, input: job.input, outputSchema: job.outputSchema }),
        outputHash: contentHash(result.output), exitCode: 0, usage: result.usage },
    };
  } finally {
    const path = resolve(cwd), delta = relative(parent, path);
    if (!delta || isAbsolute(delta) || delta === '..' || delta.startsWith('..' + sep) || !delta.startsWith('agent-worker-run-')) {
      throw new RuntimeError('host-config-invalid');
    }
    rmSync(path, { recursive: true, force: true });
  }
}
export const executionCapabilities = {
  hosts: ['codex', 'claude'], inputMode: 'verified-utf8-inline', outputMode: 'structured-draft',
  requestVersions: [2], stateWrites: false, artifactPublication: false,
  deadlines: true, cancellation: true, liveModelValidated: false,
} as const;
