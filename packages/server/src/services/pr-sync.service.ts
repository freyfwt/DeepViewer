import { getSettings } from '../db/repositories/settings.repo.js';
import { getRepo, touchRepoSynced } from '../db/repositories/repos.repo.js';
import {
  getPrByNumber,
  requirePrByNumber,
  setWorktreeHead,
  upsertPr,
  rowToDetailMeta,
} from '../db/repositories/prs.repo.js';
import { inheritUnchangedExplanations } from '../db/repositories/explanations.repo.js';
import { inheritUnchangedFileReviews } from '../db/repositories/file-reviews.repo.js';
import { reconcileCommentsOnNewCommit } from '../db/repositories/comments.repo.js';
import { resolveGithubTokenWithFallback } from '../host/github-auth.js';
import { githubProvider } from '../host/provider-instance.js';
import { ensurePrWorktree, type ProgressFn } from '../git/cache-manager.js';
import { parseGitDiff } from '../git/diff-parser.js';
import { runCommand } from '../git/exec.js';
import { notFoundError } from '../errors.js';

export interface SyncPrOptions {
  repoId: string;
  prNumber: number;
  force?: boolean;
  signal?: AbortSignal;
  onProgress?: ProgressFn;
}

export interface SyncPrResult {
  meta: ReturnType<typeof rowToDetailMeta>;
  explanationsInherited: number;
  commentsMigrated: number;
  commentsOutdated: number;
  headSha: string;
  mergeBaseSha: string;
}

/**
 * Bare Clone / Fetch / Worktree Checkout 编排：
 * 若 headSha 变更自动执行导读增量继承与旧意见过期检测。
 */
export async function syncPrWorktree(opts: SyncPrOptions): Promise<SyncPrResult> {
  const repo = getRepo(opts.repoId);
  if (!repo) throw notFoundError('Repository not found');
  const settings = getSettings();
  const token = (await resolveGithubTokenWithFallback(settings.githubAuthMode)).token;

  // 1. 拉取远端 PR 元信息（校验 PR 存在与权限），落库最新 head_sha
  const remotePr = await githubProvider.getPullRequest(repo.owner, repo.repo, opts.prNumber);
  const prRow =
    upsertPr(repo.id, {
      prNumber: remotePr.prNumber,
      title: remotePr.title,
      body: remotePr.body,
      state: remotePr.state,
      isDraft: remotePr.isDraft,
      author: remotePr.author,
      authorAvatarUrl: remotePr.authorAvatarUrl,
      headRef: remotePr.headRef,
      baseRef: remotePr.baseRef,
      headSha: remotePr.headSha,
      baseSha: remotePr.baseSha,
      url: remotePr.url,
      createdAt: remotePr.createdAt,
      updatedAt: remotePr.updatedAt,
      commitsCount: remotePr.commitsCount,
      changedFilesCount: remotePr.changedFilesCount,
      additions: remotePr.additions,
      deletions: remotePr.deletions,
    }) ?? null;
  if (!prRow) throw notFoundError('Failed to create pull request record');
  const oldHeadSha = prRow.worktreeHeadSha;

  // 2. Bare Repo + Worktree 同步
  const result = await ensurePrWorktree(
    {
      cacheDir: settings.cacheDir,
      host: repo.host,
      owner: repo.owner,
      repo: repo.repo,
      prNumber: opts.prNumber,
      headSha: remotePr.headSha,
      baseSha: remotePr.baseSha,
      baseRef: remotePr.baseRef,
      token,
      signal: opts.signal,
      uiLang: settings.uiLang,
    },
    opts.onProgress,
  );

  // 3. 解析结构化 Diff（忽略规则来自设置）
  const diffFiles = await parseGitDiff(
    result.bareDir,
    result.mergeBaseSha,
    result.headSha,
    {
      ignorePatterns: settings.ignorePatterns,
      nonBusinessPatterns: settings.nonBusinessPatterns,
    },
    token,
    opts.signal,
  );

  // 4. head 变更（或 force）时：导读增量继承 + 未发布意见过期检测
  const headChanged = oldHeadSha !== null && oldHeadSha !== result.headSha;
  let explanationsInherited = 0;
  let commentsMigrated = 0;
  let commentsOutdated = 0;
  if (headChanged || opts.force === true) {
    explanationsInherited = inheritUnchangedExplanations(prRow.id, result.headSha, diffFiles);
    inheritUnchangedFileReviews(prRow.id, result.headSha, diffFiles);
    const reconcile = reconcileCommentsOnNewCommit(prRow.id, oldHeadSha ?? '', result.headSha, diffFiles);
    commentsMigrated = reconcile.migrated;
    commentsOutdated = reconcile.outdated;
  }

  setWorktreeHead(prRow.id, result.headSha);
  touchRepoSynced(repo.id);

  const freshRow = requirePrByNumber(repo.id, opts.prNumber);
  return {
    meta: rowToDetailMeta(freshRow, repo.id),
    explanationsInherited,
    commentsMigrated,
    commentsOutdated,
    headSha: result.headSha,
    mergeBaseSha: result.mergeBaseSha,
  };
}

/** 计算 merge-base（要求 worktree 已就绪） */
export async function computeMergeBase(
  bareDir: string,
  baseSha: string,
  headSha: string,
): Promise<string> {
  try {
    const res = await runCommand('git', ['-C', bareDir, 'merge-base', baseSha, headSha], {
      timeoutMs: 30_000,
    });
    const out = res.stdout.trim();
    return out || baseSha;
  } catch {
    return baseSha;
  }
}

export { getPrByNumber };
