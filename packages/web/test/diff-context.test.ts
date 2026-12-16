import { describe, expect, it } from 'vitest';
import type { DiffFile } from '@deepviewer/shared';
import { computeDiffGaps, sliceGapLines } from '../src/components/diff/diff-context.js';

function makeModifiedFile(): DiffFile {
  return {
    path: 'src/demo.ts',
    oldPath: null,
    status: 'modified',
    isBinary: false,
    isIgnored: false,
    isNonBusiness: false,
    fileBlobSha: 'blob1',
    fileHunkHash: 'hunk1',
    additions: 2,
    deletions: 1,
    legalLeftLines: [],
    legalRightLines: [],
    hunks: [
      {
        index: 0,
        header: '@@ -10,3 +10,4 @@',
        oldStart: 10,
        oldLines: 3,
        newStart: 10,
        newLines: 4,
        hunkHash: 'h1',
        lines: [
          { type: 'context', content: 'l10', oldLine: 10, newLine: 10 },
          { type: 'add', content: 'l11_new', oldLine: null, newLine: 11 },
          { type: 'context', content: 'l11', oldLine: 11, newLine: 12 },
          { type: 'context', content: 'l12', oldLine: 12, newLine: 13 },
        ],
      },
      {
        index: 1,
        header: '@@ -60,2 +61,2 @@',
        oldStart: 60,
        oldLines: 2,
        newStart: 61,
        newLines: 2,
        hunkHash: 'h2',
        lines: [
          { type: 'delete', content: 'old60', oldLine: 60, newLine: null },
          { type: 'add', content: 'new61', oldLine: null, newLine: 61 },
          { type: 'context', content: 'l61', oldLine: 61, newLine: 62 },
        ],
      },
    ],
  };
}

describe('diff-context gap & expansion calculations', () => {
  it('computes top, middle, and bottom gaps before and after fullLines load', () => {
    const file = makeModifiedFile();
    const beforeLoad = computeDiffGaps(file, null);
    expect(beforeLoad).toHaveLength(3);
    expect(beforeLoad[0]).toMatchObject({ position: 'top', startOld: 1, startNew: 1, totalCount: 9 });
    expect(beforeLoad[1]).toMatchObject({ position: 'middle', startOld: 13, startNew: 14, totalCount: 47 });
    expect(beforeLoad[2]).toMatchObject({ position: 'bottom', startOld: 62, startNew: 63, totalCount: null });

    const afterLoad = computeDiffGaps(file, 80);
    expect(afterLoad[2]).toMatchObject({ position: 'bottom', startOld: 62, startNew: 63, totalCount: 18 });
  });

  it('slices partial top/bottom expansions, merges when overlapping, and expands full file', () => {
    const file = makeModifiedFile();
    const fullLines = Array.from({ length: 80 }, (_, i) => `line_${i + 1}`);
    const gaps = computeDiffGaps(file, fullLines.length);
    const midGap = gaps[1]!;

    // 向下展开 20 行 + 向上展开 10 行（共 47 行，剩余 17 行）
    const partial = sliceGapLines(midGap, { fromTop: 20, fromBottom: 10 }, false, file, fullLines);
    expect(partial.topLines).toHaveLength(20);
    expect(partial.topLines[0]).toMatchObject({ oldLine: 13, newLine: 14, content: 'line_14' });
    expect(partial.bottomLines).toHaveLength(10);
    expect(partial.bottomLines[0]).toMatchObject({ oldLine: 50, newLine: 51, content: 'line_51' });
    expect(partial.bottomLines[9]).toMatchObject({ oldLine: 59, newLine: 60, content: 'line_60' });
    expect(partial.remainingCount).toBe(17);

    // 展开量覆盖整个区间时无缝合并，remainingCount === 0
    const merged = sliceGapLines(midGap, { fromTop: 30, fromBottom: 20 }, false, file, fullLines);
    expect(merged.topLines).toHaveLength(47);
    expect(merged.bottomLines).toHaveLength(0);
    expect(merged.remainingCount).toBe(0);

    // 全文展开模式一次性展开全部尾部行
    const tail = sliceGapLines(gaps[2]!, undefined, true, file, fullLines);
    expect(tail.topLines).toHaveLength(18);
    expect(tail.topLines[0]).toMatchObject({ oldLine: 62, newLine: 63, content: 'line_63' });
    expect(tail.topLines[17]).toMatchObject({ oldLine: 79, newLine: 80, content: 'line_80' });
    expect(tail.remainingCount).toBe(0);
  });

  it('handles deleted files using oldLine indices', () => {
    const deleted: DiffFile = {
      ...makeModifiedFile(),
      status: 'deleted',
      hunks: [
        {
          index: 0,
          header: '@@ -5,2 +0,0 @@',
          oldStart: 5,
          oldLines: 2,
          newStart: 0,
          newLines: 0,
          hunkHash: 'hd1',
          lines: [
            { type: 'delete', content: 'old5', oldLine: 5, newLine: null },
            { type: 'delete', content: 'old6', oldLine: 6, newLine: null },
          ],
        },
      ],
    };
    const fullLines = Array.from({ length: 10 }, (_, i) => `old_line_${i + 1}`);
    const gaps = computeDiffGaps(deleted, fullLines.length);
    expect(gaps[0]).toMatchObject({ position: 'top', startOld: 1, totalCount: 4 });
    expect(gaps[1]).toMatchObject({ position: 'bottom', startOld: 7, totalCount: 4 });
    const top = sliceGapLines(gaps[0]!, undefined, true, deleted, fullLines);
    expect(top.topLines.map((l) => [l.oldLine, l.newLine, l.content])).toEqual([
      [1, null, 'old_line_1'],
      [2, null, 'old_line_2'],
      [3, null, 'old_line_3'],
      [4, null, 'old_line_4'],
    ]);
  });
});
