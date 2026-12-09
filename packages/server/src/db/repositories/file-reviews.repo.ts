import { nanoid } from 'nanoid';
import { and, asc, eq } from 'drizzle-orm';
import type { DiffFile, FileReview, FileReviewStatus } from '@deepviewer/shared';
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
  updatedAt: string;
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
}): FileReview {
  const now = new Date().toISOString();
  const existing = getFileReview(input.prId, input.headSha, input.filePath);
  const id = existing?.id ?? nanoid();
  const commentCount = input.commentCount ?? existing?.commentCount ?? 0;
  const model = input.model !== undefined ? input.model : (existing?.model ?? null);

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
    });
    inherited += 1;
  }
  return inherited;
}
