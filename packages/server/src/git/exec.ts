import { spawn } from 'node:child_process';

export interface GitExecOptions {
  cwd?: string;
  token?: string | null;
  signal?: AbortSignal;
  /** 命令超时毫秒数，默认 120s（clone 大仓库可能更久，可覆盖） */
  timeoutMs?: number;
  /** 额外环境变量 */
  env?: Record<string, string>;
}

export interface GitExecResult {
  stdout: string;
  stderr: string;
  code: number;
}

export class GitExecError extends Error {
  readonly code: number;
  readonly stderr: string;
  readonly args: string[];

  constructor(message: string, code: number, stderr: string, args: string[]) {
    super(message);
    this.name = 'GitExecError';
    this.code = code;
    this.stderr = stderr;
    this.args = args;
  }
}

/** 记录日志/错误前脱敏 Authorization 头，严禁泄露 Token 明文 */
export function redactGitSecrets(text: string): string {
  return text
    .replace(/AUTHORIZATION:\s*basic\s+[A-Za-z0-9+/=]+/gi, 'AUTHORIZATION: basic [REDACTED]')
    .replace(/x-access-token:[^@\s]+/gi, 'x-access-token:[REDACTED]');
}

/**
 * 私有仓鉴权注入：仅作为运行时 CLI 参数传给 git，永不写入 .git/config。
 */
export function buildGitAuthArgs(token?: string | null): string[] {
  if (!token) return [];
  const basic = Buffer.from(`x-access-token:${token}`).toString('base64');
  return ['-c', `http.extraHeader=AUTHORIZATION: basic ${basic}`];
}

/**
 * 通用命令执行：spawn + 参数数组（禁止 exec 字符串拼接）。
 */
export function runCommand(
  cmd: string,
  args: string[],
  opts: CommandExecOptions = {},
): Promise<GitExecResult> {
  const { cwd, signal, timeoutMs = 120_000, env } = opts;
  return new Promise<GitExecResult>((resolve, reject) => {
    const child = spawn(cmd, args, {
      cwd,
      env: {
        ...process.env,
        LC_ALL: 'C',
        LANG: 'C',
        ...(cmd === 'git' ? { GIT_TERMINAL_PROMPT: '0' } : {}),
        ...env,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });

    let stdout = '';
    let stderr = '';
    let settled = false;
    let timer: NodeJS.Timeout | null = null;

    const cleanup = () => {
      if (timer) clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };

    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      child.kill('SIGKILL');
      const err = new Error('Command aborted');
      err.name = 'AbortError';
      reject(err);
    };

    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        child.kill('SIGKILL');
        reject(
          new GitExecError(
            `${cmd} timed out after ${timeoutMs}ms`,
            -1,
            '',
            args.map(redactGitSecrets),
          ),
        );
      }, timeoutMs);
    }

    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      const safeCode = code ?? -1;
      if (safeCode !== 0) {
        reject(
          new GitExecError(
            redactGitSecrets(
              `${cmd} ${args[0] ?? ''} failed (exit ${safeCode}): ${stderr.slice(0, 2000) || 'unknown error'}`,
            ),
            safeCode,
            redactGitSecrets(stderr),
            args.map(redactGitSecrets),
          ),
        );
        return;
      }
      resolve({ stdout, stderr: redactGitSecrets(stderr), code: safeCode });
    });
  });
}

export interface CommandExecOptions {
  cwd?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  env?: Record<string, string>;
}

/**
 * Git 安全子进程封装：固定 GIT_TERMINAL_PROMPT=0（防止卡死等待输入）与 LC_ALL=C（输出英文便于解析）。
 */
export function runGit(args: string[], opts: GitExecOptions = {}): Promise<GitExecResult> {
  const { token, ...rest } = opts;
  return runCommand('git', [...buildGitAuthArgs(token), ...args], rest);
}

// ---------- 按仓库粒度的互斥锁（防止同仓库并发 fetch / worktree add 造成 index.lock 冲突） ----------

const repoLocks = new Map<string, Promise<unknown>>();

export function withRepoLock<T>(lockKey: string, fn: () => Promise<T>): Promise<T> {
  const prev = repoLocks.get(lockKey) ?? Promise.resolve();
  const task = prev.then(
    () => fn(),
    () => fn(),
  );
  const chained = task.catch(() => {});
  repoLocks.set(lockKey, chained);
  void chained.then(() => {
    if (repoLocks.get(lockKey) === chained) repoLocks.delete(lockKey);
  });
  return task;
}
