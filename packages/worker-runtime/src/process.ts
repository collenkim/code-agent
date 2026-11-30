import { spawn, spawnSync } from 'node:child_process';
import { isAbsolute, join, delimiter } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { RuntimeError, type RuntimeCode } from './types.js';

export interface ProcessControl {
  send(value: string): void;
  end(): void;
  fail(code: RuntimeCode): void;
}
export interface ProcessOptions {
  executable: string; args: string[]; cwd: string; timeoutMs: number; maxBytes: number;
  signal?: AbortSignal;
  onStart?: (control: ProcessControl) => void;
  onLine: (line: string, control: ProcessControl) => void;
}
function environment(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  // 상위 에이전트의 세션·IPC 표지는 새 호스트 실행에 전달하지 않는다. 인증 값은 복사하거나 출력하지 않는다.
  for (const key of Object.keys(env)) {
    if (/^(?:CLAUDECODE|CLAUDE_CODE_ENTRYPOINT|CODEX_THREAD_ID|CODEX_TURN_ID|CODE_AGENT_MASTER_RUN|CODE_AGENT_HOST)$/.test(key)) delete env[key];
    if (/^CLAUDE_CODE_(?:SDK|SESSION|IPC|PARENT)/.test(key)) delete env[key];
  }
  const pathKey = Object.keys(env).find(key => key.toUpperCase() === 'PATH');
  if (pathKey) env[pathKey] = (env[pathKey] ?? '').split(delimiter).filter(path => isAbsolute(path)).join(delimiter);
  env.NoDefaultCurrentDirectoryInExePath = '1';
  return env;
}
/** shell을 통하지 않는다. Windows의 npm shim 대신 명시적인 JS 진입점도 받을 수 있다. */
export function runProcess(options: ProcessOptions): Promise<{ exitCode: number }> {
  if (options.signal?.aborted) return Promise.reject(new RuntimeError('host-cancelled'));
  return new Promise((resolve, reject) => {
    const scripted = /\.(?:mjs|cjs|js)$/i.test(options.executable);
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(scripted ? process.execPath : options.executable,
        scripted ? [options.executable, ...options.args] : options.args, {
          cwd: options.cwd, env: environment(), shell: false, windowsHide: true,
          detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe'],
        });
    } catch { reject(new RuntimeError('host-unavailable')); return; }
    const decoder = new StringDecoder('utf8');
    let text = '', total = 0, failure: RuntimeError | undefined, settled = false;
    let grace: NodeJS.Timeout | undefined;
    const finish = (exitCode: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer); if (grace) clearTimeout(grace);
      options.signal?.removeEventListener('abort', abort);
      if (failure) reject(failure);
      else if (exitCode !== 0) reject(new RuntimeError('host-failed'));
      else resolve({ exitCode });
    };
    const stop = () => {
      if (!child.pid) return;
      if (process.platform === 'win32') {
        // 이 호출이 시작하고 아직 종료를 관찰하지 않은 프로세스 트리만 정리한다.
        if (child.exitCode === null && child.signalCode === null) {
          const systemRoot = process.env.SystemRoot ?? 'C:\\Windows';
          spawnSync(join(systemRoot, 'System32', 'taskkill.exe'), ['/PID', String(child.pid), '/T', '/F'],
            { windowsHide: true, shell: false, stdio: 'ignore', timeout: 5000 });
        }
      } else {
        try { process.kill(-child.pid, 'SIGKILL'); } catch { /* 이미 종료된 그룹 */ }
      }
      if (child.exitCode === null) child.kill('SIGKILL');
    };
    const fail = (code: RuntimeCode) => {
      if (settled || failure) return;
      failure = new RuntimeError(code);
      stop();
      // 손상된 호스트가 파이프를 남겨도 호출자의 대기를 끝낸다.
      grace = setTimeout(() => { child.stdout?.destroy(); child.stderr?.destroy(); child.stdin?.destroy(); finish(null); }, 1000);
    };
    const control: ProcessControl = {
      send: value => {
        if (!failure && !settled && child.stdin?.writable) child.stdin.write(value);
      },
      end: () => child.stdin?.end(),
      fail,
    };
    const abort = () => fail('host-cancelled');
    const timer = setTimeout(() => fail('host-timeout'), options.timeoutMs);
    options.signal?.addEventListener('abort', abort, { once: true });
    if (options.signal?.aborted) abort();
    const consume = () => {
      let index: number;
      while (!failure && (index = text.indexOf('\n')) >= 0) {
        const line = text.slice(0, index); text = text.slice(index + 1);
        if (!line.trim()) continue;
        try { options.onLine(line, control); } catch (error) {
          fail(error instanceof RuntimeError ? error.code : 'host-protocol-invalid');
        }
      }
    };
    child.stdout?.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > options.maxBytes) { fail('host-output-limit'); return; }
      text += decoder.write(chunk); consume();
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > options.maxBytes) fail('host-output-limit');
      // 호스트 stderr에는 자격 증명·본문이 포함될 수 있어 외부 오류에 붙이지 않는다.
    });
    child.stdin?.on('error', () => fail('host-failed'));
    child.once('error', () => { failure ??= new RuntimeError('host-unavailable'); finish(null); });
    child.once('close', code => {
      text += decoder.end();
      if (text.trim() && !failure) {
        try { options.onLine(text, control); } catch (error) {
          failure = error instanceof RuntimeError ? error : new RuntimeError('host-protocol-invalid');
        }
      }
      finish(code);
    });
    child.once('spawn', () => {
      if (failure) { stop(); return; }
      try { options.onStart?.(control); } catch { fail('host-protocol-invalid'); }
    });
  });
}
