import { Hono } from 'hono';
import path from 'node:path';
import { getSettings } from '../db/repositories/settings.repo.js';
import { getRepo } from '../db/repositories/repos.repo.js';
import {
  getPrByNumber,
  requirePrByNumber,
  rowToDetailMeta,
  listSummaries,
  listAnalyzedPrs,
  upsertPr,
} from '../db/repositories/prs.repo.js';
import { listComments, getDraft } from '../db/repositories/comments.repo.js';
import {
  listByPrHead as listExplanations,
  recoverStaleRunningExplanations,
} from '../db/repositories/explanations.repo.js';
import {
  listFileReviewsByPrHead,
  clearStaleRunningFileReviews,
} from '../db/repositories/file-reviews.repo.js';
import { githubProvider } from '../host/provider-instance.js';
import { resolveGithubTokenWithFallback } from '../host/github-auth.js';
import { runSseTask, taskRegistry } from '../services/task-registry.js';
import { syncPrWorktree, computeMergeBase } from '../services/pr-sync.service.js';
import { parseGitDiff } from '../git/diff-parser.js';
import { runGit, GitExecError } from '../git/exec.js';
import { requireCacheDir } from '../git/cache-manager.js';
import { notFoundError, validationError, AppError } from '../errors.js';

export const prsRoutes = new Hono();

function loadRepo(repoId: string) {
  const repo = getRepo(repoId);
  if (!repo) throw notFoundError('Repository not found');
  return repo;
}

/** 本地已分析过的 PR 列表（纯 SQLite 查询，支持按 repoId 筛选） */
prsRoutes.get('/api/prs/analyzed', (c) => {
  const repoId = c.req.query('repoId') || undefined;
  return c.json({ items: listAnalyzedPrs(repoId) });
});

/** 概览页与详情页主数据接口 */
prsRoutes.get('/api/prs/:repoId/:prNumber', async (c) => {
  const repo = loadRepo(c.req.param('repoId'));
  const prNumber = Number(c.req.param('prNumber'));
  if (!Number.isInteger(prNumber)) throw notFoundError('Invalid pull request number');

  const existingRow = getPrByNumber(repo.id, prNumber);

  // 若远端可达则刷新元信息（首次访问未入库 PR 直接从 GitHub 拉取落库；已有本地缓存时远端失败回退本地）
  let remoteError: unknown = null;
  try {
    const remote = await githubProvider.getPullRequest(repo.owner, repo.repo, prNumber);
    upsertPr(repo.id, {
      prNumber: remote.prNumber,
      title: remote.title,
      body: remote.body,
      state: remote.state,
      isDraft: remote.isDraft,
      author: remote.author,
      authorAvatarUrl: remote.authorAvatarUrl,
      headRef: remote.headRef,
      baseRef: remote.baseRef,
      headSha: remote.headSha,
      baseSha: remote.baseSha,
      url: remote.url,
      createdAt: remote.createdAt,
      updatedAt: remote.updatedAt,
      commitsCount: remote.commitsCount,
      changedFilesCount: remote.changedFilesCount,
      additions: remote.additions,
      deletions: remote.deletions,
    });
  } catch (err) {
    remoteError = err;
  }

  if (!existingRow && remoteError) {
    throw remoteError;
  }

  // 已有远程评论（尽力而为，失败不阻塞概览）
  let remoteComments: Awaited<ReturnType<typeof githubProvider.listPullRequestComments>> = [];
  try {
    remoteComments = await githubProvider.listPullRequestComments(repo.owner, repo.repo, prNumber);
  } catch {
    remoteComments = [];
  }

  const freshRow = requirePrByNumber(repo.id, prNumber);
  const draft = getDraft(freshRow.id, freshRow.headSha);
  return c.json({
    meta: rowToDetailMeta(freshRow, repo.id),
    summaries: listSummaries(freshRow.id),
    remoteComments,
    draftSummary: draft?.summaryBody ?? '',
    draftEventType: draft?.eventType ?? null,
  });
});

/** SSE：Bare Repo Fetch + Worktree 检出实时进度 */
prsRoutes.post('/api/prs/:repoId/:prNumber/sync', async (c) => {
  const repoId = c.req.param('repoId');
  const prNumber = Number(c.req.param('prNumber'));
  const body = (await c.req.json().catch(() => ({}))) as { force?: boolean };
  return runSseTask(
    c,
    'sync',
    async ({ signal, emit, taskId }) => {
      let lastStats = '';
      const result = await syncPrWorktree({
        repoId,
        prNumber,
        force: body.force,
        signal,
        onProgress: async (info) => {
          await emit({
            type: 'progress',
            taskId,
            stage: info.stage,
            current: info.current,
            total: info.total,
            message: info.message,
          });
        },
      });
      const isZh = getSettings().uiLang === 'zh';
      lastStats = isZh
        ? `同步完成：复用 ${result.explanationsInherited} 个文件导读缓存；${result.commentsMigrated} 条意见保留；${result.commentsOutdated} 条旧意见标记过期`
        : `Sync complete: reused ${result.explanationsInherited} cached file explanation(s); kept ${result.commentsMigrated} comment(s); marked ${result.commentsOutdated} outdated`;
      await emit({
        type: 'progress',
        taskId,
        stage: 'done',
        current: 3,
        total: 3,
        message: lastStats,
      });
    },
    { scopeKey: `${repoId}:${prNumber}`, detachOnDisconnect: true },
  );
});

/** 本地解析的结构化 Diff + 合法行号范围 + 已有分析数据 */
prsRoutes.get('/api/prs/:repoId/:prNumber/diff', async (c) => {
  const repo = loadRepo(c.req.param('repoId'));
  const prNumber = Number(c.req.param('prNumber'));
  const prRow = requirePrByNumber(repo.id, prNumber);
  if (!prRow.worktreeHeadSha) {
    throw new AppError(409, 'CONFLICT', 'Local worktree is not ready yet; please sync the PR first');
  }
  const settings = getSettings();
  const bareDir = path.join(
    requireCacheDir(settings.cacheDir),
    'repos',
    repo.host,
    repo.owner,
    `${repo.repo}.git`,
  );
  const activeSha = prRow.worktreeHeadSha;
  const mergeBaseSha = await computeMergeBase(bareDir, prRow.baseSha, activeSha);
  const files = await parseGitDiff(bareDir, mergeBaseSha, activeSha, {
    ignorePatterns: settings.ignorePatterns,
    nonBusinessPatterns: settings.nonBusinessPatterns,
  });
  const activeTasks = taskRegistry.listByScope(`${repo.id}:${prNumber}`);
  if (!activeTasks.some((t) => t.kind === 'review')) {
    clearStaleRunningFileReviews({ prId: prRow.id, headSha: activeSha });
  }
  if (!activeTasks.some((t) => t.kind === 'explain')) {
    recoverStaleRunningExplanations({ prId: prRow.id, headSha: activeSha });
  }
  return c.json({
    headSha: activeSha,
    mergeBaseSha,
    files,
    explanations: listExplanations(prRow.id, activeSha),
    fileReviews: listFileReviewsByPrHead(prRow.id, activeSha),
    comments: listComments(prRow.id, activeSha),
  });
});

const MAX_FILE_CONTENT_BYTES = 2 * 1024 * 1024;

function normalizeSafeRepoRelPath(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes('\0') || trimmed.startsWith('/') || trimmed.includes('\\')) {
    throw validationError('Invalid file path');
  }
  const normalized = path.posix.normalize(trimmed);
  if (!normalized || normalized === '.' || normalized === '..' || normalized.startsWith('../')) {
    throw validationError('Invalid file path');
  }
  return normalized;
}

/** 读取 PR 指定提交（HEAD / merge-base）下的文件全文行数组，供 Diff 局部展开与全文展开 */
prsRoutes.get('/api/prs/:repoId/:prNumber/file-content', async (c) => {
  const repo = loadRepo(c.req.param('repoId'));
  const prNumber = Number(c.req.param('prNumber'));
  const prRow = requirePrByNumber(repo.id, prNumber);
  if (!prRow.worktreeHeadSha) {
    throw new AppError(409, 'CONFLICT', 'Local worktree is not ready yet; please sync the PR first');
  }
  const filePath = normalizeSafeRepoRelPath(c.req.query('path') ?? '');
  const sideParam = (c.req.query('side') ?? 'RIGHT').toUpperCase();
  if (sideParam !== 'LEFT' && sideParam !== 'RIGHT') {
    throw validationError('side must be LEFT or RIGHT');
  }
  const side: 'LEFT' | 'RIGHT' = sideParam;

  const settings = getSettings();
  const bareDir = path.join(
    requireCacheDir(settings.cacheDir),
    'repos',
    repo.host,
    repo.owner,
    `${repo.repo}.git`,
  );
  const activeSha = prRow.worktreeHeadSha;
  const targetSha =
    side === 'LEFT' ? await computeMergeBase(bareDir, prRow.baseSha, activeSha) : activeSha;

  let content: string;
  try {
    const sizeRes = await runGit(['-C', bareDir, 'cat-file', '-s', `${targetSha}:${filePath}`], {
      timeoutMs: 15_000,
    });
    const blobBytes = Number(sizeRes.stdout.trim());
    if (Number.isFinite(blobBytes) && blobBytes > MAX_FILE_CONTENT_BYTES) {
      throw new AppError(413, 'FILE_TOO_LARGE', 'File size exceeds 2MB; full-file expansion is not supported');
    }
    const res = await runGit(['-C', bareDir, 'show', `${targetSha}:${filePath}`], {
      timeoutMs: 30_000,
    });
    content = res.stdout;
  } catch (err) {
    if (err instanceof AppError) throw err;
    if (err instanceof GitExecError) {
      throw notFoundError(`File not found in target commit: ${filePath}`);
    }
    throw err;
  }

  if (Buffer.byteLength(content, 'utf8') > MAX_FILE_CONTENT_BYTES) {
    throw new AppError(413, 'FILE_TOO_LARGE', 'File size exceeds 2MB; full-file expansion is not supported');
  }
  if (content.includes('\0')) {
    return c.json({ path: filePath, side, sha: targetSha, isBinary: true, totalLines: 0, lines: [] });
  }
  const trimmedTrailing = content.endsWith('\n') ? content.slice(0, -1) : content;
  const lines = trimmedTrailing.length === 0 && content.length === 0 ? [] : trimmedTrailing.split('\n');
  return c.json({
    path: filePath,
    side,
    sha: targetSha,
    isBinary: false,
    totalLines: lines.length,
    lines,
  });
});
