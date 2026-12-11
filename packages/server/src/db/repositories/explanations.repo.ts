import { nanoid } from 'nanoid';
import { and, asc, eq } from 'drizzle-orm';
import type { DiffFile, ExplanationBlock, FileExplanation, FileExplanationStatus } from '@deepviewer/shared';
import { ExplanationBlockSchema } from '@deepviewer/shared';
import { getDb } from '../client.js';
import { fileExplanations } from '../schema.js';

interface ExplanationRow {
  id: string;
  prId: string;
  headSha: string;
  filePath: string;
  fileBlobSha: string;
  fileHunkHash: string;
  granularityMode: string;
  blocksJson: string;
  status: string;
  errorMessage: string | null;
  updatedAt: string;
}

function toDomain(row: ExplanationRow): FileExplanation {
  const blocks = ExplanationBlockSchema.array().parse(JSON.parse(row.blocksJson) as unknown);
  return {
    id: row.id,
    prId: row.prId,
    headSha: row.headSha,
    filePath: row.filePath,
    fileBlobSha: row.fileBlobSha,
    fileHunkHash: row.fileHunkHash,
    granularityMode: row.granularityMode === 'file' ? 'file' : 'chunk',
    blocks,
    status: row.status as FileExplanationStatus,
    errorMessage: row.errorMessage,
    updatedAt: row.updatedAt,
  };
}

export function upsertExplanation(input: {
  prId: string;
  headSha: string;
  filePath: string;
  fileBlobSha: string;
  fileHunkHash: string;
  granularityMode: 'file' | 'chunk';
  blocks: ExplanationBlock[];
  status: FileExplanationStatus;
  errorMessage?: string | null;
}): FileExplanation {
  const now = new Date().toISOString();
  const existing = getByFile(input.prId, input.headSha, input.filePath);
  const id = existing?.id ?? nanoid();
  getDb()
    .insert(fileExplanations)
    .values({
      id,
      prId: input.prId,
      headSha: input.headSha,
      filePath: input.filePath,
      fileBlobSha: input.fileBlobSha,
      fileHunkHash: input.fileHunkHash,
      granularityMode: input.granularityMode,
      blocksJson: JSON.stringify(input.blocks),
      status: input.status,
      errorMessage: input.errorMessage ?? null,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: [fileExplanations.prId, fileExplanations.headSha, fileExplanations.filePath],
      set: {
        fileBlobSha: input.fileBlobSha,
        fileHunkHash: input.fileHunkHash,
        granularityMode: input.granularityMode,
        blocksJson: JSON.stringify(input.blocks),
        status: input.status,
        errorMessage: input.errorMessage ?? null,
        updatedAt: now,
      },
    })
    .run();
  const row = getByFile(input.prId, input.headSha, input.filePath);
  if (!row) throw new Error('Failed to persist explanation');
  return row;
}

export function getByFile(
  prId: string,
  headSha: string,
  filePath: string,
): FileExplanation | null {
  const row = getDb()
    .select()
    .from(fileExplanations)
    .where(
      and(
        eq(fileExplanations.prId, prId),
        eq(fileExplanations.headSha, headSha),
        eq(fileExplanations.filePath, filePath),
      ),
    )
    .get() as ExplanationRow | undefined;
  return row ? toDomain(row) : null;
}

export function listByPrHead(prId: string, headSha: string): FileExplanation[] {
  const rows = getDb()
    .select()
    .from(fileExplanations)
    .where(and(eq(fileExplanations.prId, prId), eq(fileExplanations.headSha, headSha)))
    .orderBy(asc(fileExplanations.filePath))
    .all() as ExplanationRow[];
  return rows.map(toDomain);
}

export function markStatus(
  id: string,
  status: FileExplanationStatus,
  errorMessage?: string | null,
): void {
  getDb()
    .update(fileExplanations)
    .set({ status, errorMessage: errorMessage ?? null, updatedAt: new Date().toISOString() })
    .where(eq(fileExplanations.id, id))
    .run();
}

/**
 * 清理因进程强制重启 / 异常中断遗留的孤儿 `running` 导读记录：
 * - 若已有历史导读块（重跑途中中断），恢复为 `completed` 避免丢失旧导读；
 * - 若为空占位记录，直接删除回到未导读状态。
 */
export function recoverStaleRunningExplanations(scope?: { prId: string; headSha: string }): number {
  const condition = scope
    ? and(
        eq(fileExplanations.prId, scope.prId),
        eq(fileExplanations.headSha, scope.headSha),
        eq(fileExplanations.status, 'running'),
      )
    : eq(fileExplanations.status, 'running');
  const staleRows = getDb()
    .select()
    .from(fileExplanations)
    .where(condition)
    .all() as ExplanationRow[];
  if (staleRows.length === 0) return 0;

  const now = new Date().toISOString();
  for (const row of staleRows) {
    const hasBlocks = row.blocksJson.trim() !== '[]' && row.blocksJson.trim() !== '';
    if (hasBlocks) {
      getDb()
        .update(fileExplanations)
        .set({ status: 'completed', errorMessage: null, updatedAt: now })
        .where(eq(fileExplanations.id, row.id))
        .run();
    } else {
      getDb().delete(fileExplanations).where(eq(fileExplanations.id, row.id)).run();
    }
  }
  return staleRows.length;
}

/**
 * PR 更新到新 head_sha 时复用未变化文件的导读缓存：
 * 对新 Diff 中每个文件，在同 pr 历史记录中查找
 * file_path + file_blob_sha + file_hunk_hash 完全一致且 status='completed' 的记录，
 * 复制一条指向 newHeadSha 的记录。返回复用条数。
 */
export function inheritUnchangedExplanations(
  prId: string,
  newHeadSha: string,
  diffFiles: DiffFile[],
): number {
  let inherited = 0;
  for (const file of diffFiles) {
    // 新 head 下已有缓存则不覆盖
    const existing = getByFile(prId, newHeadSha, file.path);
    if (existing && existing.status === 'completed') continue;

    const candidates = getDb()
      .select()
      .from(fileExplanations)
      .where(
        and(
          eq(fileExplanations.prId, prId),
          eq(fileExplanations.filePath, file.path),
          eq(fileExplanations.fileBlobSha, file.fileBlobSha),
          eq(fileExplanations.fileHunkHash, file.fileHunkHash),
          eq(fileExplanations.status, 'completed'),
        ),
      )
      .all() as ExplanationRow[];
    const source = candidates
      .slice()
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .find((c) => c.headSha !== newHeadSha);
    if (!source) continue;

    const now = new Date().toISOString();
    getDb()
      .insert(fileExplanations)
      .values({
        id: nanoid(),
        prId,
        headSha: newHeadSha,
        filePath: source.filePath,
        fileBlobSha: source.fileBlobSha,
        fileHunkHash: source.fileHunkHash,
        granularityMode: source.granularityMode,
        blocksJson: source.blocksJson,
        status: 'completed',
        errorMessage: null,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: [fileExplanations.prId, fileExplanations.headSha, fileExplanations.filePath],
        set: {
          fileBlobSha: source.fileBlobSha,
          fileHunkHash: source.fileHunkHash,
          granularityMode: source.granularityMode,
          blocksJson: source.blocksJson,
          status: 'completed',
          errorMessage: null,
          updatedAt: now,
        },
      })
      .run();
    inherited += 1;
  }
  return inherited;
}
