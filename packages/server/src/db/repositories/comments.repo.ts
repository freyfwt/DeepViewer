import { nanoid } from 'nanoid';
import { and, asc, eq, inArray, isNull } from 'drizzle-orm';
import type {
  CommentSeverity,
  CommentThreadMsg,
  DiffFile,
  DiffSide,
  ReviewComment,
} from '@deepviewer/shared';
import { CommentThreadMsgSchema } from '@deepviewer/shared';
import { getDb } from '../client.js';
import { reviewComments, commentThreads, reviewDrafts } from '../schema.js';

interface CommentRow {
  id: string;
  prId: string;
  headSha: string;
  filePath: string;
  anchorType: string;
  side: string;
  startLine: number | null;
  endLine: number | null;
  severity: string;
  source: string;
  title: string;
  body: string;
  selectedForPublish: boolean;
  isOutdated: boolean;
  lineAdjustedNote: string | null;
  publishedReviewId: string | null;
  createdAt: string;
  updatedAt: string;
}

function rowToComment(row: CommentRow, threadCount = 0): ReviewComment {
  return {
    id: row.id,
    prId: row.prId,
    headSha: row.headSha,
    filePath: row.filePath,
    anchorType: row.anchorType === 'file' ? 'file' : 'line',
    side: (row.side === 'LEFT' ? 'LEFT' : 'RIGHT') as DiffSide,
    startLine: row.startLine,
    endLine: row.endLine,
    severity: row.severity as CommentSeverity,
    source: row.source === 'manual' ? 'manual' : 'ai',
    title: row.title,
    body: row.body,
    selectedForPublish: row.selectedForPublish,
    isOutdated: row.isOutdated,
    lineAdjustedNote: row.lineAdjustedNote,
    publishedReviewId: row.publishedReviewId,
    threadCount,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function threadCounts(commentIds: string[]): Map<string, number> {
  const map = new Map<string, number>();
  if (commentIds.length === 0) return map;
  const rows = getDb()
    .select({ commentId: commentThreads.commentId })
    .from(commentThreads)
    .where(inArray(commentThreads.commentId, commentIds))
    .all();
  for (const row of rows) {
    map.set(row.commentId, (map.get(row.commentId) ?? 0) + 1);
  }
  return map;
}

export interface CreateCommentInput {
  prId: string;
  headSha: string;
  filePath: string;
  anchorType: 'line' | 'file';
  side: DiffSide;
  startLine: number | null;
  endLine: number | null;
  severity: CommentSeverity;
  source: 'ai' | 'manual';
  title: string;
  body: string;
  lineAdjustedNote?: string | null;
}

/** 创建检视意见。铁律：无论来源，selectedForPublish 一律强制 false。 */
export function createComment(input: CreateCommentInput): ReviewComment {
  const now = new Date().toISOString();
  const id = nanoid();
  // 铁律：AI 意见入库强制 selectedForPublish = false，禁止接受上游传入 true
  getDb()
    .insert(reviewComments)
    .values({
      id,
      prId: input.prId,
      headSha: input.headSha,
      filePath: input.filePath,
      anchorType: input.anchorType,
      side: input.side,
      startLine: input.startLine,
      endLine: input.endLine,
      severity: input.severity,
      source: input.source,
      title: input.title,
      body: input.body,
      // 强制默认不勾选
      selectedForPublish: false,
      isOutdated: false,
      lineAdjustedNote: input.lineAdjustedNote ?? null,
      publishedReviewId: null,
      createdAt: now,
      updatedAt: now,
    })
    .run();
  return getCommentById(id)!;
}

export function getCommentById(id: string): ReviewComment | null {
  const row = getDb().select().from(reviewComments).where(eq(reviewComments.id, id)).get() as
    | CommentRow
    | undefined;
  if (!row) return null;
  const counts = threadCounts([id]);
  return rowToComment(row, counts.get(id) ?? 0);
}

export function listComments(prId: string, headSha?: string): ReviewComment[] {
  const where = headSha
    ? and(eq(reviewComments.prId, prId), eq(reviewComments.headSha, headSha))
    : eq(reviewComments.prId, prId);
  const rows = getDb()
    .select()
    .from(reviewComments)
    .where(where)
    .orderBy(asc(reviewComments.createdAt))
    .all() as CommentRow[];
  const counts = threadCounts(rows.map((r) => r.id));
  return rows.map((r) => rowToComment(r, counts.get(r.id) ?? 0));
}

export function updateComment(
  id: string,
  patch: { title?: string; body?: string; severity?: CommentSeverity; selectedForPublish?: boolean },
): ReviewComment {
  const existing = getDb()
    .select()
    .from(reviewComments)
    .where(eq(reviewComments.id, id))
    .get() as CommentRow | undefined;
  if (!existing) throw new Error(`Comment ${id} not found`);
  getDb()
    .update(reviewComments)
    .set({
      title: patch.title ?? existing.title,
      body: patch.body ?? existing.body,
      severity: patch.severity ?? existing.severity,
      selectedForPublish: patch.selectedForPublish ?? existing.selectedForPublish,
      updatedAt: new Date().toISOString(),
    })
    .where(eq(reviewComments.id, id))
    .run();
  return getCommentById(id)!;
}

export function deleteComment(id: string): void {
  getDb().delete(reviewComments).where(eq(reviewComments.id, id)).run();
}

/** 清除未发布的旧 AI 意见（保留人工新建与已发布记录），返回删除条数 */
export function deleteUnpublishedAiComments(prId: string, headSha: string): number {
  const rows = getDb()
    .select({ id: reviewComments.id })
    .from(reviewComments)
    .where(
      and(
        eq(reviewComments.prId, prId),
        eq(reviewComments.headSha, headSha),
        eq(reviewComments.source, 'ai'),
        isNull(reviewComments.publishedReviewId),
      ),
    )
    .all();
  if (rows.length === 0) return 0;
  getDb()
    .delete(reviewComments)
    .where(
      and(
        eq(reviewComments.prId, prId),
        eq(reviewComments.headSha, headSha),
        eq(reviewComments.source, 'ai'),
        isNull(reviewComments.publishedReviewId),
      ),
    )
    .run();
  return rows.length;
}

export function markPublished(commentIds: string[], reviewId: string): void {
  if (commentIds.length === 0) return;
  const now = new Date().toISOString();
  for (const id of commentIds) {
    getDb()
      .update(reviewComments)
      .set({ publishedReviewId: reviewId, updatedAt: now })
      .where(eq(reviewComments.id, id))
      .run();
  }
}

// ---------- 新 Commit 增量同步时的意见一致性 ----------

export interface ReconcileResult {
  migrated: number;
  outdated: number;
}

/**
 * 未发布意见迁移到新 headSha：
 * - 行号仍在新 Diff 合法集合内 → 保留（含勾选状态）；
 * - 否则 is_outdated=1 且 selected_for_publish=0。
 */
export function reconcileCommentsOnNewCommit(
  prId: string,
  oldHeadSha: string,
  newHeadSha: string,
  diffFiles: DiffFile[],
): ReconcileResult {
  const rows = getDb()
    .select()
    .from(reviewComments)
    .where(
      and(
        eq(reviewComments.prId, prId),
        eq(reviewComments.headSha, oldHeadSha),
        isNull(reviewComments.publishedReviewId),
      ),
    )
    .all() as CommentRow[];
  let migrated = 0;
  let outdated = 0;
  const now = new Date().toISOString();
  for (const row of rows) {
    const stillValid = isCommentValidAgainstDiff(row, diffFiles);
    getDb()
      .update(reviewComments)
      .set({
        headSha: newHeadSha,
        isOutdated: stillValid ? row.isOutdated : true,
        selectedForPublish: stillValid ? row.selectedForPublish : false,
        updatedAt: now,
      })
      .where(eq(reviewComments.id, row.id))
      .run();
    if (stillValid) migrated += 1;
    else outdated += 1;
  }
  return { migrated, outdated };
}

function isCommentValidAgainstDiff(row: CommentRow, diffFiles: DiffFile[]): boolean {
  const file = diffFiles.find((f) => f.path === row.filePath);
  if (!file) return false;
  if (row.anchorType === 'file') return true;
  if (row.endLine === null || row.startLine === null) return false;
  if (file.hunks.length > 0) {
    // 起止行必须落在同一个 Hunk 的合法行集合内（GitHub 跨 Hunk 会报 422）
    return file.hunks.some((hunk) => {
      const hunkLines = new Set(
        hunk.lines
          .map((l) => (row.side === 'LEFT' ? l.oldLine : l.newLine))
          .filter((n): n is number => n !== null),
      );
      return hunkLines.has(row.startLine!) && hunkLines.has(row.endLine!);
    });
  }
  const legal = row.side === 'LEFT' ? file.legalLeftLines : file.legalRightLines;
  return legal.includes(row.endLine) && legal.includes(row.startLine);
}

// ---------- 讨论线程 ----------

export interface AddThreadInput {
  commentId: string;
  role: 'user' | 'assistant';
  content: string;
  suggestedRevision?: { title: string; body: string } | null;
  toolTraces?: Array<{ tool: string; summary: string }>;
}

export function addThreadMsg(input: AddThreadInput): CommentThreadMsg {
  const id = nanoid();
  const now = new Date().toISOString();
  getDb()
    .insert(commentThreads)
    .values({
      id,
      commentId: input.commentId,
      role: input.role,
      content: input.content,
      suggestedRevisionJson: input.suggestedRevision
        ? JSON.stringify(input.suggestedRevision)
        : null,
      toolTracesJson: JSON.stringify(input.toolTraces ?? []),
      createdAt: now,
    })
    .run();
  const msg = getDb()
    .select()
    .from(commentThreads)
    .where(eq(commentThreads.id, id))
    .get();
  return CommentThreadMsgSchema.parse({
    id: msg!.id,
    commentId: msg!.commentId,
    role: msg!.role,
    content: msg!.content,
    suggestedRevision: msg!.suggestedRevisionJson
      ? JSON.parse(msg!.suggestedRevisionJson as string)
      : null,
    toolTraces: JSON.parse(msg!.toolTracesJson) as Array<{ tool: string; summary: string }>,
    createdAt: msg!.createdAt,
  });
}

export function listThreads(commentId: string): CommentThreadMsg[] {
  const rows = getDb()
    .select()
    .from(commentThreads)
    .where(eq(commentThreads.commentId, commentId))
    .orderBy(asc(commentThreads.createdAt))
    .all();
  return CommentThreadMsgSchema.array().parse(
    rows.map((msg) => ({
      id: msg.id,
      commentId: msg.commentId,
      role: msg.role,
      content: msg.content,
      suggestedRevision: msg.suggestedRevisionJson
        ? JSON.parse(msg.suggestedRevisionJson as string)
        : null,
      toolTraces: JSON.parse(msg.toolTracesJson) as Array<{ tool: string; summary: string }>,
      createdAt: msg.createdAt,
    })),
  );
}

// ---------- Review 总结草稿 ----------

export interface ReviewDraftRow {
  id: string;
  prId: string;
  headSha: string;
  summaryBody: string;
  eventType: string | null;
  githubReviewId: string | null;
  publishedAt: string | null;
  updatedAt: string;
}

/** 获取（或惰性创建）当前 head 的总结草稿记录 */
export function ensureDraft(prId: string, headSha: string): ReviewDraftRow {
  const existing = getDb()
    .select()
    .from(reviewDrafts)
    .where(and(eq(reviewDrafts.prId, prId), eq(reviewDrafts.headSha, headSha)))
    .get() as ReviewDraftRow | undefined;
  if (existing) return existing;
  const id = nanoid();
  getDb()
    .insert(reviewDrafts)
    .values({
      id,
      prId,
      headSha,
      summaryBody: '',
      updatedAt: new Date().toISOString(),
    })
    .run();
  return getDb()
    .select()
    .from(reviewDrafts)
    .where(eq(reviewDrafts.id, id))
    .get() as ReviewDraftRow;
}

export function saveDraftSummary(
  prId: string,
  headSha: string,
  summaryBody: string,
  eventType?: string | null,
): void {
  const draft = ensureDraft(prId, headSha);
  getDb()
    .update(reviewDrafts)
    .set({
      summaryBody,
      ...(eventType !== undefined ? { eventType } : {}),
      updatedAt: new Date().toISOString(),
    })
    .where(eq(reviewDrafts.id, draft.id))
    .run();
}

export function markDraftPublished(
  prId: string,
  headSha: string,
  eventType: string,
  githubReviewId: string,
): void {
  const draft = ensureDraft(prId, headSha);
  getDb()
    .update(reviewDrafts)
    .set({
      eventType,
      githubReviewId,
      publishedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    })
    .where(eq(reviewDrafts.id, draft.id))
    .run();
}

export function getDraft(prId: string, headSha: string): ReviewDraftRow | null {
  const row = getDb()
    .select()
    .from(reviewDrafts)
    .where(and(eq(reviewDrafts.prId, prId), eq(reviewDrafts.headSha, headSha)))
    .get() as ReviewDraftRow | undefined;
  return row ?? null;
}
