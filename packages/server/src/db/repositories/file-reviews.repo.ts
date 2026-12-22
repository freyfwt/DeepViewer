import { nanoid } from 'nanoid';
import { and, asc, eq } from 'drizzle-orm';
import type { DiffFile, FileReview, FileReviewStatus, FileReviewTrace, ReviewTier } from '@deepviewer/shared';
import { FileReviewTraceSchema, ReviewTierSchema } from '@deepviewer/shared';
import { getDb } from '../client.js';
import { fileReviews } from '../schema.js';

interface FileReviewRow {
  id: string;
  prId: string;
  headSha: string;
  filePath: string;
  fileBlobSha: string;
  fileHunkHash: string;
  status: string;
  commentCount: number;
  model: string | null;
  errorMessage: string | null;
  traceJson: string | null;
  tier: string | null;
  triageReason: string | null;
  updatedAt: string;
}

function parseTier(raw: string | null): ReviewTier | null {
  if (!raw) return null;
  const parsed = ReviewTierSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

function parseTrace(raw: string | null): FileReviewTrace | null {
  if (!raw) return null;
  try {
    const parsed = FileReviewTraceSchema.safeParse(JSON.parse(raw) as unknown);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function toDomain(row: FileReviewRow): FileReview {
  return {
    id: row.id,
    prId: row.prId,
    headSha: row.headSha,
    filePath: row.filePath,
    fileBlobSha: row.fileBlobSha,
    fileHunkHash: row.fileHunkHash,
    status: row.status as FileReviewStatus,
    commentCount: row.commentCount,
    model: row.model,
    errorMessage: row.errorMessage,
    trace: parseTrace(row.traceJson),
    tier: parseTier(row.tier),
    triageReason: row.triageReason,
    updatedAt: row.updatedAt,
  };
}

export function upsertFileReview(input: {
  prId: string;
  headSha: string;
  filePath: string;
  fileBlobSha: string;
  fileHunkHash: string;
  status: FileReviewStatus;
  commentCount?: number;
  model?: string | null;
  errorMessage?: string | null;
  trace?: FileReviewTrace | null;
  tier?: ReviewTier | null;
  triageReason?: string | null;
}): FileReview {
  const now = new Date().toISOString();
  const existing = getFileReview(input.prId, input.headSha, input.filePath);
  const id = existing?.id ?? nanoid();
  const commentCount = input.commentCount ?? existing?.commentCount ?? 0;
  const model = input.model !== undefined ? input.model : (existing?.model ?? null);
  const trace = input.trace !== undefined ? input.trace : (existing?.trace ?? null);
  const traceJson = trace ? JSON.stringify(trace) : null;
  const tier = input.tier !== undefined ? input.tier : (existing?.tier ?? null);
  const triageReason = input.triageReason !== undefined ? input.triageReason : (existing?.triageReason ?? null);

  getDb()
    .insert(fileReviews)
    .values({
      id,
      prId: input.prId,
      headSha: input.headSha,
      filePath: input.filePath,
      fileBlobSha: input.fileBlobSha,
      fileHunkHash: input.fileHunkHash,
      status: input.status,
      commentCount,
      model,
      errorMessage: input.errorMessage ?? null,
      traceJson,
      tier,
      triageReason,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: [fileReviews.prId, fileReviews.headSha, fileReviews.filePath],
      set: {
        fileBlobSha: input.fileBlobSha,
        fileHunkHash: input.fileHunkHash,
        status: input.status,
        commentCount,
        model,
        errorMessage: input.errorMessage ?? null,
        traceJson,
        tier,
        triageReason,
        updatedAt: now,
      },
    })
    .run();
  const row = getFileReview(input.prId, input.headSha, input.filePath);
  if (!row) throw new Error('Failed to persist file review');
  return row;
}

export function getFileReview(prId: string, headSha: string, filePath: string): FileReview | null {
  const row = getDb()
    .select()
    .from(fileReviews)
    .where(
      and(
        eq(fileReviews.prId, prId),
        eq(fileReviews.headSha, headSha),
        eq(fileReviews.filePath, filePath),
      ),
    )
    .get() as FileReviewRow | undefined;
  return row ? toDomain(row) : null;
}

export function listFileReviewsByPrHead(prId: string, headSha: string): FileReview[] {
  const rows = getDb()
    .select()
    .from(fileReviews)
    .where(and(eq(fileReviews.prId, prId), eq(fileReviews.headSha, headSha)))
    .orderBy(asc(fileReviews.filePath))
    .all() as FileReviewRow[];
  return rows.map(toDomain);
}

export function deleteFileReviewsByPrHead(prId: string, headSha: string): number {
  const res = getDb()
    .delete(fileReviews)
    .where(and(eq(fileReviews.prId, prId), eq(fileReviews.headSha, headSha)))
    .run();
  return res.changes;
}

export function deleteFileReview(prId: string, headSha: string, filePath: string): void {
  getDb()
    .delete(fileReviews)
    .where(
      and(
        eq(fileReviews.prId, prId),
        eq(fileReviews.headSha, headSha),
        eq(fileReviews.filePath, filePath),
      ),
    )
    .run();
}

/**
 * 清理因进程强制重启 / 异常中断遗留的孤儿 `running` 检视记录：
 * - 无 scope 时用于服务启动全库清理；
 * - 传入 scope 时用于读取 Diff 发现该 PR 已无活跃检视任务时的即时自愈。
 */
export function clearStaleRunningFileReviews(scope?: { prId: string; headSha: string }): number {
  const condition = scope
    ? and(
        eq(fileReviews.prId, scope.prId),
        eq(fileReviews.headSha, scope.headSha),
        eq(fileReviews.status, 'running'),
      )
    : eq(fileReviews.status, 'running');
  const res = getDb().delete(fileReviews).where(condition).run();
  return res.changes;
}

/** PR 同步到新 head_sha 时复用未变化文件的已检视状态（含 0 意见干净文件） */
export function inheritUnchangedFileReviews(
  prId: string,
  newHeadSha: string,
  diffFiles: DiffFile[],
): number {
  let inherited = 0;
  for (const file of diffFiles) {
    const existing = getFileReview(prId, newHeadSha, file.path);
    if (existing && existing.status === 'completed') continue;

    const candidates = getDb()
      .select()
      .from(fileReviews)
      .where(
        and(
          eq(fileReviews.prId, prId),
          eq(fileReviews.filePath, file.path),
          eq(fileReviews.fileBlobSha, file.fileBlobSha),
          eq(fileReviews.fileHunkHash, file.fileHunkHash),
          eq(fileReviews.status, 'completed'),
        ),
      )
      .all() as FileReviewRow[];
    const source = candidates
      .slice()
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .find((c) => c.headSha !== newHeadSha);
    if (!source) continue;

    upsertFileReview({
      prId,
      headSha: newHeadSha,
      filePath: source.filePath,
      fileBlobSha: source.fileBlobSha,
      fileHunkHash: source.fileHunkHash,
      status: 'completed',
      commentCount: source.commentCount,
      model: source.model,
      errorMessage: null,
      trace: parseTrace(source.traceJson),
      tier: parseTier(source.tier),
      triageReason: source.triageReason,
    });
    inherited += 1;
  }
  return inherited;
}
