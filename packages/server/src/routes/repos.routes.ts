import { Hono } from 'hono';
import { parseRepoReference, parsePrReference } from '@deepviewer/shared';
import { listRepos, getRepo, addRepo, deleteRepo } from '../db/repositories/repos.repo.js';
import {
  listPrRowsByRepo,
  upsertPr,
  computeLocalStatuses,
  requirePrByNumber,
} from '../db/repositories/prs.repo.js';
import { githubProvider } from '../host/provider-instance.js';
import { validationError, notFoundError } from '../errors.js';
import type { PrListItem } from '@deepviewer/shared';

export const reposRoutes = new Hono();

reposRoutes.get('/api/repos', (c) => {
  return c.json(listRepos());
});

reposRoutes.post('/api/repos', async (c) => {
  const body = (await c.req.json().catch(() => null)) as { input?: string } | null;
  const ref = parseRepoReference(body?.input ?? '');
  if (!ref) {
    throw validationError('Please enter a valid owner/repo or GitHub repository URL');
  }
  const meta = await githubProvider.getRepoMeta(ref.owner, ref.repo);
  const repo = addRepo({
    host: 'github',
    owner: ref.owner,
    repo: ref.repo,
    defaultBranch: meta.defaultBranch,
    isPrivate: meta.isPrivate,
  });
  return c.json(repo, 201);
});

reposRoutes.delete('/api/repos/:id', (c) => {
  deleteRepo(c.req.param('id'));
  return c.json({ deleted: true });
});

reposRoutes.get('/api/repos/:id/prs', async (c) => {
  const repo = getRepo(c.req.param('id'));
  if (!repo) throw notFoundError('Repository not found');
  const state = (c.req.query('state') ?? 'open') as 'open' | 'closed' | 'all';
  const author = c.req.query('author') || undefined;
  const reviewRequested = c.req.query('reviewRequested') === 'true';
  const page = Number(c.req.query('page') ?? '1') || 1;
  const perPage = Number(c.req.query('perPage') ?? '30') || 30;

  const remoteItems = await githubProvider.listPullRequests(repo.owner, repo.repo, {
    state,
    author,
    reviewRequested,
    page,
    perPage,
  });

  // 远端列表同步进本地库（保留 worktree_head_sha 等本地字段）
  for (const item of remoteItems) {
    upsertPr(repo.id, {
      prNumber: item.prNumber,
      title: item.title,
      state: item.state,
      isDraft: item.isDraft,
      author: item.author,
      authorAvatarUrl: item.authorAvatarUrl,
      headRef: item.headRef,
      baseRef: item.baseRef,
      headSha: item.headSha,
      baseSha: item.baseSha,
      url: item.url,
      createdAt: item.createdAt,
      updatedAt: item.updatedAt,
    });
  }

  // 叠加本地状态
  const rows = listPrRowsByRepo(repo.id);
  const statuses = computeLocalStatuses(rows);
  const remoteByNumber = new Map(remoteItems.map((i) => [i.prNumber, i]));
  const items: PrListItem[] = remoteItems.map((item) => {
    const row = rows.find((r) => r.prNumber === item.prNumber);
    const status = row ? statuses.get(row.id)! : {
      hasSummary: false,
      hasExplanation: false,
      hasReview: false,
      pendingCommentCount: 0,
      selectedCommentCount: 0,
      cachedHeadSha: null,
      hasNewCommits: false,
    };
    return { ...item, localStatus: status };
  });

  const hasNextPage = items.length === perPage || remoteItems.length > perPage;
  void remoteByNumber;
  return c.json({ items, hasNextPage });
});

export async function resolvePrRepo(input: string, fallbackRepoId?: string) {
  let fallbackRepo: { owner: string; repo: string } | undefined;
  if (fallbackRepoId) {
    const repo = getRepo(fallbackRepoId);
    if (repo) fallbackRepo = { owner: repo.owner, repo: repo.repo };
  }
  const ref = parsePrReference(input, fallbackRepo);
  if (!ref) {
    throw validationError('Unable to parse PR reference; supported formats: GitHub PR URL, owner/repo#123, or #123');
  }
  // 若仓库不在关注列表：自动校验并加入
  const { getRepoBySlug } = await import('../db/repositories/repos.repo.js');
  let repo = getRepoBySlug(ref.host, ref.owner, ref.repo);
  if (!repo) {
    const meta = await githubProvider.getRepoMeta(ref.owner, ref.repo);
    repo = addRepo({
      host: ref.host,
      owner: ref.owner,
      repo: ref.repo,
      defaultBranch: meta.defaultBranch,
      isPrivate: meta.isPrivate,
    });
  }
  // 确保 PR 本地记录存在
  try {
    requirePrByNumber(repo.id, ref.prNumber);
  } catch {
    const remotePr = await githubProvider.getPullRequest(ref.owner, ref.repo, ref.prNumber);
    upsertPr(repo.id, {
      prNumber: remotePr.prNumber,
      title: remotePr.title,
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
    });
  }
  return { repoId: repo.id, prNumber: ref.prNumber };
}

reposRoutes.post('/api/prs/resolve', async (c) => {
  const body = (await c.req.json().catch(() => null)) as {
    input?: string;
    fallbackRepoId?: string;
  } | null;
  if (!body?.input) throw validationError('input must not be empty');
  return c.json(await resolvePrRepo(body.input, body.fallbackRepoId));
});
