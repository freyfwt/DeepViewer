import type { DiffFile, DiffSide } from '@deepviewer/shared';

export interface AnchorCandidate {
  filePath: string;
  side: DiffSide;
  startLine: number | null;
  endLine: number | null;
}

export interface ValidatedAnchor {
  anchorType: 'line' | 'file';
  side: DiffSide;
  startLine: number | null;
  endLine: number | null;
  lineAdjustedNote: string | null; // 未修改为 null；纠偏或降级时给出可读说明
}

function hunkSideLines(
  file: DiffFile,
  side: DiffSide,
): Array<{ hunkIndex: number; lines: number[] }> {
  return file.hunks.map((hunk) => ({
    hunkIndex: hunk.index,
    lines: hunk.lines
      .map((l) => (side === 'LEFT' ? l.oldLine : l.newLine))
      .filter((n): n is number => n !== null)
      .sort((a, b) => a - b),
  }));
}

function fileLevel(side: DiffSide, note: string): ValidatedAnchor {
  return { anchorType: 'file', side, startLine: null, endLine: null, lineAdjustedNote: note };
}

/**
 * GitHub Review 行号合法性校验与纠偏。
 * 所有 AI 生成/人工输入的检视意见在入库前与发布前都必须经过本函数。
 */
export function validateAndClampAnchor(
  diffFiles: DiffFile[],
  candidate: AnchorCandidate,
): ValidatedAnchor {
  // 1. 查找文件；找不到 / 二进制 / 无 hunk → 文件级降级
  const file = diffFiles.find((f) => f.path === candidate.filePath);
  if (!file || file.isBinary || file.hunks.length === 0) {
    return fileLevel(
      candidate.side,
      'Target line is outside the diff range; automatically downgraded to a file-level comment',
    );
  }

  // 2. 规范化输入
  let { startLine, endLine } = candidate;
  if (endLine === null && startLine !== null) endLine = startLine;
  if (startLine === null && endLine !== null) startLine = endLine;
  if (startLine === null || endLine === null) {
    // 两者皆 null → 文件级评论
    return { anchorType: 'file', side: candidate.side, startLine: null, endLine: null, lineAdjustedNote: null };
  }
  if (startLine > endLine) [startLine, endLine] = [endLine, startLine];

  // 3. 选定合法行列表；为空时尝试切换到另一侧
  let side = candidate.side;
  let legal = side === 'LEFT' ? file.legalLeftLines : file.legalRightLines;
  if (legal.length === 0) {
    const otherSide: DiffSide = side === 'LEFT' ? 'RIGHT' : 'LEFT';
    const otherLegal = otherSide === 'LEFT' ? file.legalLeftLines : file.legalRightLines;
    if (otherLegal.length === 0) {
      return fileLevel(
        side,
        'Target line is outside the diff range; automatically downgraded to a file-level comment',
      );
    }
    side = otherSide;
    legal = otherLegal;
  }

  // 4. 寻找匹配 Hunk
  const hunkLineSets = hunkSideLines(file, side);
  const hunkContainingEnd = hunkLineSets.find((h) => h.lines.includes(endLine!));
  if (hunkContainingEnd) {
    if (hunkContainingEnd.lines.includes(startLine!)) {
      // 完全合法
      return { anchorType: 'line', side, startLine, endLine, lineAdjustedNote: null };
    }
    // 跨 Hunk：夹紧 startLine 到该 hunk 内
    let clampedStart = Math.max(startLine!, hunkContainingEnd.lines[0]!);
    if (!hunkContainingEnd.lines.includes(clampedStart)) {
      const withinHunk = hunkContainingEnd.lines.filter((l) => l <= endLine!);
      clampedStart = withinHunk.length > 0 ? withinHunk[withinHunk.length - 1]! : hunkContainingEnd.lines[0]!;
    }
    if (clampedStart > endLine!) clampedStart = endLine!;
    return {
      anchorType: 'line',
      side,
      startLine: clampedStart,
      endLine,
      lineAdjustedNote: 'Multi-line comment crossed diff hunks; automatically clamped within a single hunk',
    };
  }

  // 5. ±3 行近邻吸附
  let nearestEnd: number | null = null;
  let nearestDist = Number.POSITIVE_INFINITY;
  for (const n of legal) {
    const dist = Math.abs(n - endLine!);
    if (dist < nearestDist) {
      nearestDist = dist;
      nearestEnd = n;
    }
  }
  if (nearestEnd !== null && nearestDist <= 3) {
    const targetHunk = hunkLineSets.find((h) => h.lines.includes(nearestEnd!))!;
    let clampedStart = Math.max(Math.min(startLine!, nearestEnd), targetHunk.lines[0]!);
    if (!targetHunk.lines.includes(clampedStart)) {
      const withinHunk = targetHunk.lines.filter((l) => l <= nearestEnd);
      clampedStart = withinHunk.length > 0 ? withinHunk[withinHunk.length - 1]! : targetHunk.lines[0]!;
    }
    if (clampedStart > nearestEnd) clampedStart = nearestEnd;
    return {
      anchorType: 'line',
      side,
      startLine: clampedStart,
      endLine: nearestEnd,
      lineAdjustedNote: `Original line L${candidate.endLine} is outside the diff context; automatically snapped to nearest valid line L${nearestEnd}`,
    };
  }

  // 6. 兜底降级
  return fileLevel(
    side,
    `Original line L${candidate.endLine} is too far from any diff hunk; downgraded to a file-level comment`,
  );
}
