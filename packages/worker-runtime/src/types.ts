import { z } from 'zod';
import { isAbsolute } from 'node:path';

export const HostConfigSchema = z.strictObject({
  schema: z.literal('agent-worker.host'), schemaVersion: z.literal(1),
  kind: z.enum(['codex', 'claude']),
  executable: z.string().refine(isAbsolute).refine(value => !/\.(?:cmd|bat|ps1|sh)$/i.test(value)),
  model: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/),
  timeoutMs: z.number().int().min(10).max(600000),
  maxPromptBytes: z.number().int().min(1024).max(1024 * 1024),
  maxOutputBytes: z.number().int().min(1024).max(4 * 1024 * 1024),
});
export type HostConfig = z.infer<typeof HostConfigSchema>;
export type RuntimeCode = 'host-config-invalid' | 'host-unavailable' | 'host-version-unsupported' |
  'host-failed' | 'host-timeout' | 'host-cancelled' | 'host-output-limit' |
  'host-protocol-invalid' | 'host-permission-request' | 'host-tool-use' | 'host-result-invalid' |
  'prompt-limit' | 'input-encoding-invalid';
const messages: Record<RuntimeCode, string> = {
  'host-config-invalid': '호스트 실행 설정을 확인하세요.',
  'host-unavailable': '지정한 호스트 실행 파일을 시작할 수 없습니다.',
  'host-version-unsupported': '현재 실행 어댑터가 지원하는 호스트 버전이 아닙니다.',
  'host-failed': '호스트가 실패로 종료되었습니다.',
  'host-timeout': '호스트 실행 시간이 상한을 넘었습니다.',
  'host-cancelled': '호스트 실행이 취소되었습니다.',
  'host-output-limit': '호스트 응답 크기가 상한을 넘었습니다.',
  'host-protocol-invalid': '호스트 실행 기록 또는 응답 형식이 올바르지 않습니다.',
  'host-permission-request': '이 워커 실행에서는 추가 권한을 승인하지 않습니다.',
  'host-tool-use': '구조화 응답 실행에서 허용되지 않은 도구 사용을 관찰했습니다.',
  'host-result-invalid': '모델 응답이 워커 출력 계약을 충족하지 않습니다.',
  'prompt-limit': '검증된 입력과 지침의 크기가 실행 한도를 넘습니다.',
  'input-encoding-invalid': '모델 입력으로 전달할 수 있는 UTF-8 텍스트가 아닙니다.',
};
export class RuntimeError extends Error {
  constructor(readonly code: RuntimeCode) { super(messages[code]); this.name = 'RuntimeError'; }
}
export interface JsonJob {
  instructions: string;
  input: unknown;
  outputSchema: Record<string, unknown>;
}
export interface HostResult {
  output: unknown;
  execution: {
    runId: string; host: HostConfig['kind']; requestedModel: string; hostVersion: string;
    sessionId: string; turnId: string | null; startedAt: string; finishedAt: string;
    promptHash: string; outputHash: string; exitCode: 0;
    usage: { inputTokens: number | null; outputTokens: number | null };
  };
}
export function hostConfig(value: unknown): HostConfig {
  const parsed = HostConfigSchema.safeParse(value);
  if (!parsed.success) throw new RuntimeError('host-config-invalid');
  return parsed.data;
}
export function object(value: unknown): Record<string, any> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new RuntimeError('host-protocol-invalid');
  return value as Record<string, any>;
}
export function tokenCount(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}
