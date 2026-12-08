import { nanoid } from 'nanoid';
import { and, eq, inArray } from 'drizzle-orm';
import type { PrDetailMeta, PrLocalStatus, PrSummary, SummaryLang } from '@deepviewer/shared';
import { PrSummarySchema, ReadingOrderItemSchema } from '@deepviewer/shared';
import { getDb } from '../client.js';
import { pullRequests, prSummaries, fileExplanations, reviewComments } from '../schema.js';
import { notFoundError } from '../../errors.js';

export interface PullRequestRow {
  id: string;
  repoId: string;
  prNumber: number;
  title: string;
  body: string;
  state: string;
  isDraft: boolean;
  author: string;
  authorAvatarUrl: string | null;
  headRef: string;
  baseRef: string;
  headSha: string;
  baseSha: string;
  worktreeHeadSha: string | null;
  commitsCount: number;
  changedFilesCount: number;
  additions: number;
  deletions: number;
  url: string;
  createdAt: string;
  updatedAt: string;
}

export interface RemotePrUpsertInput {
  prNumber: number;
  title: string;
  body?: string;
  state: string;
  isDraft?: boolean;
  author: string;
  authorAvatarUrl?: string | null;
  headRef: string;
  baseRef: string;
  headSha: string;
  baseSha: string;
  url: string;
  createdAt: string;
  updatedAt: string;
  commitsCount?: number;
  changedFilesCount?: number;
  additions?: number;
  deletions?: number;
}

/** 从 GitHub 远端数据插入或更新 PR 行（保留 worktree_head_sha） */
export function upsertPr(repoId: string, input: RemotePrUpsertInput): PullRequestRow {
  const existing = getPrByNumber(repoId, input.prNumber);
  if (existing) {
    getDb()
      .update(pullRequests)
      .set({
        title: input.title,
        body: input.body ?? existing.body,
        state: input.state,
        isDraft: input.isDraft ?? existing.isDraft,
        author: input.author,
        authorAvatarUrl: input.authorAvatarUrl ?? existing.authorAvatarUrl,
        headRef: input.headRef,
        baseRef: input.baseRef,
        headSha: input.headSha,
        baseSha: input.baseSha,
        commitsCount: input.commitsCount ?? existing.commitsCount,
        changedFilesCount: input.changedFilesCount ?? existing.changedFilesCount,
        additions: input.additions ?? existing.additions,
        deletions: input.deletions ?? existing.deletions,
        url: input.url,
        createdAt: input.createdAt || existing.createdAt,
        updatedAt: input.updatedAt || existing.updatedAt,
      })
      .where(eq(pullRequests.id, existing.id))
      .run();
    return getPrById(existing.id)!;
  }
  const id = nanoid();
  getDb()
    .insert(pullRequests)
    .values({
      id,
      repoId,
      prNumber: input.prNumber,
      title: input.title,
      body: input.body ?? '',
      state: input.state,
      isDraft: input.isDraft ?? false,
      author: input.author,
      authorAvatarUrl: input.authorAvatarUrl ?? null,
      headRef: input.headRef,
      baseRef: input.baseRef,
      headSha: input.headSha,
      baseSha: input.baseSha,
      worktreeHeadSha: null,
      commitsCount: input.commitsCount ?? 0,
      changedFilesCount: input.changedFilesCount ?? 0,
      additions: input.additions ?? 0,
      deletions: input.deletions ?? 0,
      url: input.url,
      createdAt: input.createdAt || new Date().toISOString(),
      updatedAt: input.updatedAt || new Date().toISOString(),
    })
    .run();
  return getPrById(id)!;
}

export function getPrByNumber(repoId: string, prNumber: number): PullRequestRow | null {
  const row = getDb()
    .select()
    .from(pullRequests)
    .where(and(eq(pullRequests.repoId, repoId), eq(pullRequests.prNumber, prNumber)))
    .get() as PullRequestRow | undefined;
  return row ?? null;
}

export function getPrById(id: string): PullRequestRow | null {
  const row = getDb().select().from(pullRequests).where(eq(pullRequests.id, id)).get() as
    | PullRequestRow
    | undefined;
  return row ?? null;
}

export function requirePrByNumber(repoId: string, prNumber: number): PullRequestRow {
  const row = getPrByNumber(repoId, prNumber);
  if (!row) throw notFoundError(`本地尚未记录 PR #${prNumber}，请先同步`);
  return row;
}

export function listPrRowsByRepo(repoId: string): PullRequestRow[] {
  return getDb()
    .select()
    .from(pullRequests)
    .where(eq(pullRequests.repoId, repoId))
    .all() as PullRequestRow[];
}

export function setWorktreeHead(prId: string, headSha: string | null): void {
  getDb().update(pullRequests).set({ worktreeHeadSha: headSha }).where(eq(pullRequests.id, prId)).run();
}

/**
 * 计算每个 PR 的本地分析状态：
 * cachedHeadSha 取该 PR 最近一次分析产物（摘要/导读/检视）所基于的 head_sha。
 */
export function computeLocalStatuses(prRows: PullRequestRow[]): Map<string, PrLocalStatus> {
  const result = new Map<string, PrLocalStatus>();
  if (prRows.length === 0) return result;
  const prIds = prRows.map((r) => r.id);

  const summaryRows = getDb()
    .select({
      prId: prSummaries.prId,
      headSha: prSummaries.headSha,
      updatedAt: prSummaries.createdAt,
    })
    .from(prSummaries)
    .where(inArray(prSummaries.prId, prIds))
    .all();
  const explanationRows = getDb()
    .select({
      prId: fileExplanations.prId,
      headSha: fileExplanations.headSha,
      status: fileExplanations.status,
      updatedAt: fileExplanations.updatedAt,
    })
    .from(fileExplanations)
    .where(inArray(fileExplanations.prId, prIds))
    .all();
  const commentRows = getDb()
    .select({
      prId: reviewComments.prId,
      headSha: reviewComments.headSha,
      selected: reviewComments.selectedForPublish,
      outdated: reviewComments.isOutdated,
      published: reviewComments.publishedReviewId,
      updatedAt: reviewComments.updatedAt,
    })
    .from(reviewComments)
    .where(inArray(reviewComments.prId, prIds))
    .all();

  for (const pr of prRows) {
    const hasSummary = summaryRows.some((s) => s.prId === pr.id);
    const completedExps = explanationRows.filter((e) => e.prId === pr.id && e.status === 'completed');
    const prComments = commentRows.filter((c) => c.prId === pr.id);
    const pendingCommentCount = prComments.filter(
      (c) => !c.published && !c.outdated,
    ).length;
    const selectedCommentCount = prComments.filter((c) => c.selected && !c.published).length;

    // 最近一次分析产物 head_sha（按产物时间戳取最新）
    let cachedHeadSha: string | null = null;
    let latest = '';
    for (const s of summaryRows) {
      if (s.prId !== pr.id) continue;
      if (s.updatedAt >= latest) {
        latest = s.updatedAt;
        cachedHeadSha = s.headSha;
      }
    }
    for (const e of completedExps) {
      if (e.updatedAt >= latest) {
        latest = e.updatedAt;
        cachedHeadSha = e.headSha;
      }
    }
    for (const c of prComments) {
      if (c.updatedAt >= latest) {
        latest = c.updatedAt;
        cachedHeadSha = c.headSha;
      }
    }

    result.set(pr.id, {
      hasSummary,
      hasExplanation: completedExps.length > 0,
      pendingCommentCount,
      selectedCommentCount,
      cachedHeadSha,
      hasNewCommits: cachedHeadSha !== null && cachedHeadSha !== pr.headSha,
    });
  }
  return result;
}

export function rowToDetailMeta(row: PullRequestRow, repoId: string): PrDetailMeta {
  const status = computeLocalStatuses([row]).get(row.id)!;
  return {
    id: row.id,
    repoId,
    prNumber: row.prNumber,
    title: row.title,
    body: row.body,
    state: row.state === 'merged' ? 'merged' : row.state === 'closed' ? 'closed' : 'open',
    isDraft: row.isDraft,
    author: row.author,
    authorAvatarUrl: row.authorAvatarUrl,
    headRef: row.headRef,
    baseRef: row.baseRef,
    headSha: row.headSha,
    baseSha: row.baseSha,
    url: row.url,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    commitsCount: row.commitsCount,
    changedFilesCount: row.changedFilesCount,
    additions: row.additions,
    deletions: row.deletions,
    worktreeReady:
      row.worktreeHeadSha !== null && row.worktreeHeadSha === row.headSha,
    worktreeHeadSha: row.worktreeHeadSha,
    localStatus: status,
  };
}

// ---------- pr_summaries ----------

export function saveSummary(input: {
  prId: string;
  headSha: string;
  lang: SummaryLang;
  motivation: string;
  keyChanges: string[];
  impact: string;
  readingOrder: Array<{ filePath: string; category: 'core' | 'adapter' | 'config' | 'test' | 'docs'; reason: string }>;
}): PrSummary {
  const id = nanoid();
  getDb()
    .insert(prSummaries)
    .values({
      id,
      prId: input.prId,
      headSha: input.headSha,
      lang: input.lang,
      motivation: input.motivation,
      keyChangesJson: JSON.stringify(input.keyChanges),
      impact: input.impact,
      readingOrderJson: JSON.stringify(input.readingOrder),
      createdAt: new Date().toISOString(),
    })
    .onConflictDoUpdate({
      target: [prSummaries.prId, prSummaries.headSha, prSummaries.lang],
      set: {
        motivation: input.motivation,
        keyChangesJson: JSON.stringify(input.keyChanges),
        impact: input.impact,
        readingOrderJson: JSON.stringify(input.readingOrder),
        createdAt: new Date().toISOString(),
      },
    })
    .run();
  const summary = getSummary(input.prId, input.lang, input.headSha);
  if (!summary) throw new Error('Failed to save summary');
  return summary;
}

function rowToSummary(row: {
  id: string;
  prId: string;
  headSha: string;
  lang: string;
  motivation: string;
  keyChangesJson: string;
  impact: string;
  readingOrderJson: string;
  createdAt: string;
}): PrSummary {
  return PrSummarySchema.parse({
    id: row.id,
    prId: row.prId,
    headSha: row.headSha,
    lang: row.lang,
    motivation: row.motivation,
    keyChanges: JSON.parse(row.keyChangesJson) as string[],
    impact: row.impact,
    readingOrder: ReadingOrderItemSchema.array().parse(JSON.parse(row.readingOrderJson) as unknown),
    createdAt: row.createdAt,
  });
}

export function getSummary(
  prId: string,
  lang: SummaryLang,
  headSha: string,
): PrSummary | null {
  const row = getDb()
    .select()
    .from(prSummaries)
    .where(
      and(
        eq(prSummaries.prId, prId),
        eq(prSummaries.lang, lang),
        eq(prSummaries.headSha, headSha),
      ),
    )
    .get();
  return row ? rowToSummary(row) : null;
}

export function listSummaries(prId: string): Partial<Record<SummaryLang, PrSummary>> {
  const rows = getDb()
    .select()
    .from(prSummaries)
    .where(eq(prSummaries.prId, prId))
    .all()
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const out: Partial<Record<SummaryLang, PrSummary>> = {};
  for (const row of rows) {
    const lang = row.lang as SummaryLang;
    out[lang] = rowToSummary(row);
  }
  return out;
}
