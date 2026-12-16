import type { DiffFile, DiffHunk, DiffLine } from '@deepviewer/shared';

export const CONTEXT_EXPAND_STEP = 20;

export interface GapSpec {
  id: number;
  position: 'top' | 'middle' | 'bottom';
  startOld: number;
  startNew: number;
  /** 未知尾部总行数时为 null（加载文件全文后变为精确非负整数） */
  totalCount: number | null;
}

export interface GapExpansion {
  fromTop: number;
  fromBottom: number;
}

export interface SlicedGap {
  topLines: DiffLine[];
  bottomLines: DiffLine[];
  remainingCount: number | null;
}

function getHunkEndLines(hunk: DiffHunk): { oldEnd: number; newEnd: number } {
  let oldEnd = hunk.oldLines > 0 ? hunk.oldStart + hunk.oldLines - 1 : hunk.oldStart;
  let newEnd = hunk.newLines > 0 ? hunk.newStart + hunk.newLines - 1 : hunk.newStart;
  for (let i = hunk.lines.length - 1; i >= 0; i -= 1) {
    const l = hunk.lines[i]!;
    if (l.oldLine !== null) {
      oldEnd = Math.max(oldEnd, l.oldLine);
      break;
    }
  }
  for (let i = hunk.lines.length - 1; i >= 0; i -= 1) {
    const l = hunk.lines[i]!;
    if (l.newLine !== null) {
      newEnd = Math.max(newEnd, l.newLine);
      break;
    }
  }
  return { oldEnd, newEnd };
}

/** 计算 Diff 文件各个 Hunk 上方、之间与下方的可展开上下文区间 */
export function computeDiffGaps(file: DiffFile, totalFileLines: number | null): GapSpec[] {
  const { hunks } = file;
  if (hunks.length === 0) return [];
  const isDeleted = file.status === 'deleted';
  const isAdded = file.status === 'added';
  const gaps: GapSpec[] = [];

  // Gap 0: 第一个 Hunk 之前（文件顶部）
  const first = hunks[0]!;
  const topCount = isDeleted ? Math.max(0, first.oldStart - 1) : Math.max(0, first.newStart - 1);
  gaps.push({
    id: 0,
    position: 'top',
    startOld: isAdded ? 0 : 1,
    startNew: isDeleted ? 0 : 1,
    totalCount: topCount,
  });

  // Gap 1..hunks.length-1: 相邻 Hunk 之间
  for (let i = 1; i < hunks.length; i += 1) {
    const prevEnd = getHunkEndLines(hunks[i - 1]!);
    const next = hunks[i]!;
    const startOld = prevEnd.oldEnd + 1;
    const startNew = prevEnd.newEnd + 1;
    const count = isDeleted
      ? Math.max(0, next.oldStart - startOld)
      : Math.max(0, next.newStart - startNew);
    gaps.push({
      id: i,
      position: 'middle',
      startOld,
      startNew,
      totalCount: count,
    });
  }

  // Gap hunks.length: 最后一个 Hunk 之后（文件底部）
  const lastEnd = getHunkEndLines(hunks[hunks.length - 1]!);
  const tailStartOld = lastEnd.oldEnd + 1;
  const tailStartNew = lastEnd.newEnd + 1;
  let bottomCount: number | null;
  if (totalFileLines !== null) {
    bottomCount = isDeleted
      ? Math.max(0, totalFileLines - lastEnd.oldEnd)
      : Math.max(0, totalFileLines - lastEnd.newEnd);
  } else if (isAdded || isDeleted) {
    bottomCount = 0;
  } else {
    bottomCount = null;
  }
  gaps.push({
    id: hunks.length,
    position: 'bottom',
    startOld: tailStartOld,
    startNew: tailStartNew,
    totalCount: bottomCount,
  });

  return gaps;
}

function buildContextLine(
  file: DiffFile,
  gap: GapSpec,
  offset: number,
  fullLines: string[],
): DiffLine {
  const isDeleted = file.status === 'deleted';
  const isAdded = file.status === 'added';
  const oldLine = isAdded ? null : gap.startOld + offset;
  const newLine = isDeleted ? null : gap.startNew + offset;
  const idx = (isDeleted ? oldLine! : newLine!) - 1;
  return {
    type: 'context',
    content: fullLines[idx] ?? '',
    oldLine,
    newLine,
  };
}

/** 按当前局部展开/全文展开状态，切出该区间上方已展开行、下方已展开行与剩余隐藏行数 */
export function sliceGapLines(
  gap: GapSpec,
  expansion: GapExpansion | undefined,
  expandAll: boolean,
  file: DiffFile,
  fullLines: string[] | null,
): SlicedGap {
  if (gap.totalCount === 0) {
    return { topLines: [], bottomLines: [], remainingCount: 0 };
  }
  if (!fullLines) {
    return { topLines: [], bottomLines: [], remainingCount: gap.totalCount };
  }
  const total = gap.totalCount ?? 0;
  if (total <= 0) {
    return { topLines: [], bottomLines: [], remainingCount: 0 };
  }

  if (expandAll) {
    const all: DiffLine[] = [];
    for (let k = 0; k < total; k += 1) {
      all.push(buildContextLine(file, gap, k, fullLines));
    }
    return { topLines: all, bottomLines: [], remainingCount: 0 };
  }

  const reqTop = Math.max(0, expansion?.fromTop ?? 0);
  const reqBottom = Math.max(0, expansion?.fromBottom ?? 0);

  if (reqTop + reqBottom >= total) {
    const all: DiffLine[] = [];
    for (let k = 0; k < total; k += 1) {
      all.push(buildContextLine(file, gap, k, fullLines));
    }
    return { topLines: all, bottomLines: [], remainingCount: 0 };
  }

  const topLines: DiffLine[] = [];
  for (let k = 0; k < reqTop; k += 1) {
    topLines.push(buildContextLine(file, gap, k, fullLines));
  }
  const bottomLines: DiffLine[] = [];
  for (let k = total - reqBottom; k < total; k += 1) {
    bottomLines.push(buildContextLine(file, gap, k, fullLines));
  }
  return {
    topLines,
    bottomLines,
    remainingCount: total - reqTop - reqBottom,
  };
}
