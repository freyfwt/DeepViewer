import path from 'node:path';
import fs from 'node:fs';
import type { GitHost, UiLang } from '@deepviewer/shared';
import { AppError } from '../errors.js';
import { runGit, withRepoLock, GitExecError } from './exec.js';

export interface EnsureWorktreeParams {
  cacheDir: string | null;
  host: GitHost;
  owner: string;
  repo: string;
  prNumber: number;
  headSha: string;
  baseSha: string;
  baseRef: string;
  token?: string | null;
  signal?: AbortSignal;
  uiLang?: UiLang;
}

export type SyncStage = 'clone' | 'fetch' | 'checkout';

export type ProgressFn = (info: {
  stage: SyncStage;
  current: number;
  total: number;
  message: string;
}) => void;

export interface EnsureWorktreeResult {
  bareDir: string;
  worktreeDir: string;
  headSha: string;
  mergeBaseSha: string;
}

export function requireCacheDir(cacheDir: string | null | undefined): string {
  if (!cacheDir || !cacheDir.trim()) {
    throw new AppError(
      400,
      'CACHE_DIR_NOT_CONFIGURED',
      'Please configure the managed Git cache directory in Settings first',
    );
  }
  return cacheDir.trim();
}

export function getBareRepoDir(cacheDir: string, host: string, owner: string, repo: string): string {
  return path.join(cacheDir, 'repos', host, owner, `${repo}.git`);
}

export function getWorktreeDir(
  cacheDir: string,
  host: string,
  owner: string,
  repo: string,
  prNumber: number,
): string {
  return path.join(cacheDir, 'worktrees', host, owner, repo, `pr-${prNumber}`);
}

/**
 * Bare Repo + Detached Worktree 全生命周期管理（严格按文档四步执行）。
 */
export async function ensurePrWorktree(
  params: EnsureWorktreeParams,
  onProgress?: ProgressFn,
): Promise<EnsureWorktreeResult> {
  const cacheDir = requireCacheDir(params.cacheDir);
  const { host, owner, repo, prNumber, headSha, baseSha, baseRef, token, signal, uiLang } = params;
  const isZh = uiLang === 'zh';

  const bareDir = getBareRepoDir(cacheDir, host, owner, repo);
  const worktreeDir = getWorktreeDir(cacheDir, host, owner, repo, prNumber);
  const repoUrl = `https://github.com/${owner}/${repo}.git`;
  const lockKey = `${host}/${owner}/${repo}`;

  return withRepoLock(lockKey, async () => {
    // 准备目录
    await fs.promises.mkdir(path.dirname(bareDir), { recursive: true });
    await fs.promises.mkdir(path.dirname(worktreeDir), { recursive: true });

    // Step 1 — 确保 Bare 仓库存在（blobless partial clone）
    if (!fs.existsSync(path.join(bareDir, 'HEAD'))) {
      onProgress?.({
        stage: 'clone',
        current: 1,
        total: 3,
        message: isZh
          ? `正在克隆仓库 ${owner}/${repo}（partial clone）...`
          : `Cloning repository ${owner}/${repo} (partial clone)...`,
      });
      await runGit(['clone', '--bare', '--filter=blob:none', repoUrl, bareDir], {
        token,
        signal,
        timeoutMs: 600_000,
      });
    }

    // Step 2 — 拉取 PR Head 与 Base
    onProgress?.({
      stage: 'fetch',
      current: 2,
      total: 3,
      message: isZh
        ? `正在拉取 PR #${prNumber} 分支与基线...`
        : `Fetching PR #${prNumber} head and base...`,
    });
    const headRefspec = `+refs/pull/${prNumber}/head:refs/deepviewer/pr/${prNumber}/head`;
    try {
      await runGit(
        ['-C', bareDir, 'fetch', '--no-tags', 'origin', headRefspec, baseSha],
        { token, signal, timeoutMs: 600_000 },
      );
    } catch (err) {
      // 兜底：部分仓库禁用按 SHA fetch，改用分支 refspec
      if (err instanceof GitExecError) {
        await runGit(
          [
            '-C',
            bareDir,
            'fetch',
            '--no-tags',
            'origin',
            headRefspec,
            `+refs/heads/${baseRef}:refs/deepviewer/pr/${prNumber}/base`,
          ],
          { token, signal, timeoutMs: 600_000 },
        );
      } else {
        throw err;
      }
    }

    // Step 3 — 创建或更新 Detached Worktree
    onProgress?.({
      stage: 'checkout',
      current: 3,
      total: 3,
      message: isZh
        ? `正在检出工作树到 ${headSha.slice(0, 8)}...`
        : `Checking out worktree at ${headSha.slice(0, 8)}...`,
    });
    await runGit(['-C', bareDir, 'worktree', 'prune'], { signal });

    const dotGitPath = path.join(worktreeDir, '.git');
    if (fs.existsSync(dotGitPath)) {
      // 已有 worktree：比较 HEAD，需要时强制切换
      let currentHead = '';
      try {
        const res = await runGit(['-C', worktreeDir, 'rev-parse', 'HEAD'], { signal });
        currentHead = res.stdout.trim();
      } catch {
        currentHead = '';
      }
      if (currentHead !== headSha) {
        await runGit(['-C', worktreeDir, 'checkout', '--detach', '--force', headSha], {
          token,
          signal,
        });
        await runGit(['-C', worktreeDir, 'clean', '-fd'], { signal, timeoutMs: 60_000 });
      }
    } else {
      // 不存在或损坏：清空残留后重建
      if (fs.existsSync(worktreeDir)) {
        await fs.promises.rm(worktreeDir, { recursive: true, force: true });
      }
      await runGit(
        ['-C', bareDir, 'worktree', 'add', '--detach', '--force', worktreeDir, headSha],
        { token, signal, timeoutMs: 300_000 },
      );
    }

    // Step 4 — 记录最近访问时间戳并计算 merge-base
    try {
      await fs.promises.writeFile(
        path.join(worktreeDir, '.deepviewer-atime'),
        new Date().toISOString(),
        'utf8',
      );
    } catch {
      // 时间戳失败不影响主流程
    }

    let mergeBaseSha = baseSha;
    try {
      const mb = await runGit(['-C', bareDir, 'merge-base', baseSha, headSha], { signal });
      const out = mb.stdout.trim();
      if (out) mergeBaseSha = out;
    } catch {
      // 失败回退 baseSha
    }

    return { bareDir, worktreeDir, headSha, mergeBaseSha };
  });
}

// ---------- 缓存统计与清理 ----------

export interface WorktreeStat {
  path: string;
  bytes: number;
  lastAccess: string | null;
  prNumber: number | null;
}

export interface CacheStats {
  cacheDir: string;
  totalBytes: number;
  repoCount: number;
  worktrees: WorktreeStat[];
}

async function dirSize(dir: string): Promise<number> {
  let total = 0;
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      total += await dirSize(full);
    } else if (entry.isFile()) {
      try {
        const stat = await fs.promises.stat(full);
        total += stat.size;
      } catch {
        // ignore
      }
    }
  }
  return total;
}

export async function getCacheStats(cacheDir: string): Promise<CacheStats> {
  const root = requireCacheDir(cacheDir);
  const reposRoot = path.join(root, 'repos');
  const worktreesRoot = path.join(root, 'worktrees');

  const repoCount = await countRepos(reposRoot, 0);
  const worktrees = await collectWorktrees(worktreesRoot, 0);
  let totalBytes = await dirSize(root);
  // worktree 属于仓库外目录，无重复计算问题（dirSize 从根扫描已包含全部）
  return { cacheDir: root, totalBytes, repoCount, worktrees };
}

async function countRepos(dir: string, depth: number): Promise<number> {
  let count = 0;
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const full = path.join(dir, entry.name);
    if (entry.name.endsWith('.git')) {
      count += 1;
    } else if (depth < 6) {
      count += await countRepos(full, depth + 1);
    }
  }
  return count;
}

async function collectWorktrees(dir: string, depth: number): Promise<WorktreeStat[]> {
  const out: WorktreeStat[] = [];
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const full = path.join(dir, entry.name);
    if (entry.name.startsWith('pr-')) {
      let lastAccess: string | null = null;
      try {
        lastAccess = (
          await fs.promises.readFile(path.join(full, '.deepviewer-atime'), 'utf8')
        ).trim();
      } catch {
        lastAccess = null;
      }
      const prMatch = entry.name.match(/^pr-(\d+)$/);
      out.push({
        path: full,
        bytes: await dirSize(full),
        lastAccess,
        prNumber: prMatch ? Number(prMatch[1]) : null,
      });
    } else if (depth < 6) {
      out.push(...(await collectWorktrees(full, depth + 1)));
    }
  }
  return out;
}

export interface PruneOptions {
  olderThanDays?: number;
  targetWorktreePath?: string;
}

export interface PruneResult {
  removedCount: number;
  freedBytes: number;
}

/** 清理过期或指定 PR Worktree */
export async function pruneCache(cacheDir: string, opts: PruneOptions = {}): Promise<PruneResult> {
  const root = requireCacheDir(cacheDir);
  const worktrees = await collectWorktrees(path.join(root, 'worktrees'), 0);
  const cutoff =
    opts.olderThanDays !== undefined
      ? Date.now() - opts.olderThanDays * 24 * 60 * 60 * 1000
      : null;

  let removedCount = 0;
  let freedBytes = 0;

  for (const wt of worktrees) {
    if (opts.targetWorktreePath && wt.path !== opts.targetWorktreePath) continue;
    if (opts.targetWorktreePath === undefined && cutoff !== null && wt.lastAccess) {
      const t = Date.parse(wt.lastAccess);
      if (!Number.isNaN(t) && t >= cutoff) continue;
    }
    const bytes = wt.bytes;
    const ok = await removeWorktree(root, wt.path);
    if (ok) {
      removedCount += 1;
      freedBytes += bytes;
    }
  }
  return { removedCount, freedBytes };
}

async function removeWorktree(cacheRoot: string, worktreePath: string): Promise<boolean> {
  // 找到所属 bare 仓库：<root>/worktrees/<host>/<owner>/<repo>/pr-N → repos/<host>/<owner>/<repo>.git
  const rel = path.relative(path.join(cacheRoot, 'worktrees'), worktreePath);
  const parts = rel.split(path.sep);
  if (parts.length >= 4) {
    const [, owner, repo] = parts;
    const bareDir = path.join(cacheRoot, 'repos', String(parts[0]), String(owner), `${repo}.git`);
    if (fs.existsSync(path.join(bareDir, 'HEAD'))) {
      try {
        await runGit(['-C', bareDir, 'worktree', 'remove', '--force', worktreePath]);
        return true;
      } catch {
        // 落入直接删除
      }
    }
  }
  try {
    await fs.promises.rm(worktreePath, { recursive: true, force: true });
    return true;
  } catch {
    return false;
  }
}
