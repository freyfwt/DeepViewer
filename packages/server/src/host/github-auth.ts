import { execFile } from 'node:child_process';
import type { GithubAuthMode } from '@deepviewer/shared';
import { getGithubPat } from '../db/repositories/settings.repo.js';

export interface ResolvedGithubAuth {
  token: string | null;
  mode: 'pat' | 'gh_cli' | 'none';
}

/** 本机是否安装了 gh CLI 且已登录（仅探测，不返回 token） */
export function detectGhCliToken(timeoutMs = 5000): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(
      'gh',
      ['auth', 'token'],
      { timeout: timeoutMs, encoding: 'utf8', windowsHide: true },
      (err, stdout) => {
        if (err) {
          resolve(null);
          return;
        }
        const token = stdout.trim();
        resolve(token ? token : null);
      },
    );
  });
}

/**
 * Token 解析规则：
 * 1. githubAuthMode === 'pat'：从 DB 解密读取 PAT。
 * 2. githubAuthMode === 'gh_cli'（或 'none' 时由调用方显式要求）：执行 gh auth token。
 * 3. 严禁在任何日志、错误信息或 API 响应中打印 token 明文。
 */
export async function resolveGithubToken(mode: GithubAuthMode): Promise<ResolvedGithubAuth> {
  if (mode === 'pat') {
    const token = getGithubPat();
    if (token) return { token, mode: 'pat' };
    return { token: null, mode: 'pat' };
  }
  if (mode === 'gh_cli') {
    const token = await detectGhCliToken();
    if (token) return { token, mode: 'gh_cli' };
    return { token: null, mode: 'gh_cli' };
  }
  return { token: null, mode: 'none' };
}

/** 模式为 none 时按 PAT → gh CLI 顺序兜底探测 */
export async function resolveGithubTokenWithFallback(
  mode: GithubAuthMode,
): Promise<ResolvedGithubAuth> {
  const primary = await resolveGithubToken(mode);
  if (primary.token) return primary;
  if (mode === 'none') {
    const pat = getGithubPat();
    if (pat) return { token: pat, mode: 'pat' };
    const cli = await detectGhCliToken();
    if (cli) return { token: cli, mode: 'gh_cli' };
  }
  return primary;
}
