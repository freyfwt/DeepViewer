import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import type { DiffFile, DiffHunk, DiffLine, DiffSide } from '@deepviewer/shared';
import {
  CONTEXT_EXPAND_STEP,
  computeDiffGaps,
  sliceGapLines,
  type GapExpansion,
} from './diff-context.js';
import { GapExpanderRow } from './DiffContextRows.js';
import { useI18n } from '../../i18n/index.js';

// ---------- shiki 异步高亮（按需缓存） ----------

type Highlighter = {
  codeToTokens: (
    code: string,
    opts: { lang: string; theme: string },
  ) => { tokens: Array<{ content: string; color: string }>[] };
};

type ShikiHighlighter = {
  codeToTokens: (
    code: string,
    opts: { lang: never; theme: string },
  ) => { tokens: Array<Array<{ content: string; color: string }>> };
};

let highlighterPromise: Promise<Highlighter> | null = null;
const LANG_MAP: Record<string, string> = {
  ts: 'typescript',
  tsx: 'tsx',
  js: 'javascript',
  jsx: 'jsx',
  mjs: 'javascript',
  cjs: 'javascript',
  json: 'json',
  md: 'markdown',
  mdx: 'markdown',
  py: 'python',
  go: 'go',
  rs: 'rust',
  rb: 'ruby',
  java: 'java',
  kt: 'kotlin',
  swift: 'swift',
  c: 'c',
  h: 'c',
  cpp: 'cpp',
  hpp: 'cpp',
  cs: 'csharp',
  php: 'php',
  sh: 'shellscript',
  bash: 'shellscript',
  zsh: 'shellscript',
  yaml: 'yaml',
  yml: 'yaml',
  toml: 'toml',
  sql: 'sql',
  css: 'css',
  html: 'html',
  vue: 'vue',
  svelte: 'svelte',
  lua: 'lua',
  dockerfile: 'dockerfile',
};

function detectLang(filePath: string): string {
  const ext = filePath.split('.').pop()?.toLowerCase() ?? '';
  return LANG_MAP[ext] ?? 'text';
}

async function getHighlighter(): Promise<Highlighter> {
  if (!highlighterPromise) {
    highlighterPromise = (async () => {
      const shiki = await import('shiki');
      const langs = [...new Set(Object.values(LANG_MAP))];
      // 加载常用语言集（含 text 兜底）
      const highlighter = await shiki.createHighlighter({
        themes: ['github-dark'],
        langs: [...langs, 'text'],
      });
      const typed = highlighter as unknown as ShikiHighlighter;
      return {
        codeToTokens: (code: string, opts: { lang: string; theme: string }) =>
          typed.codeToTokens(code, {
            lang: opts.lang as never,
            theme: opts.theme,
          }),
      };
    })().catch(() => {
      throw new Error('shiki init failed');
    });
  }
  return highlighterPromise;
}

const tokenCache = new Map<string, Array<Array<{ content: string; color: string }>>>();

function useHighlightedLines(
  filePath: string,
  hunkHash: string,
  lines: string[],
): Array<Array<{ content: string; color: string }>> {
  const lang = detectLang(filePath);
  const key = `${lang}:${filePath}:${hunkHash}`;
  const [, forceUpdate] = useState(0);

  useEffect(() => {
    let cancelled = false;
    getHighlighter()
      .then((h) => {
        if (cancelled || tokenCache.has(key)) return;
        try {
          const result = h.codeToTokens(lines.join('\n'), { lang, theme: 'github-dark' });
          tokenCache.set(key, result.tokens);
          forceUpdate((n) => n + 1);
        } catch {
          // 语言包缺失等 → 保持纯文本
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  return useMemo(() => tokenCache.get(key) ?? [], [key, lines]);
}

function CodeSpan({ tokens, fallback }: { tokens?: Array<{ content: string; color: string }>; fallback: string }) {
  if (!tokens || tokens.length === 0) return <>{fallback}</>;
  return (
    <>
      {tokens.map((tok, i) => (
        <span key={i} style={{ color: tok.color }}>
          {tok.content}
        </span>
      ))}
    </>
  );
}

// ---------- 行选择状态 ----------

export interface DiffViewerProps {
  file: DiffFile;
  layout: 'unified' | 'split';
  activeAnchor: { filePath: string; side: DiffSide; startLine: number | null; endLine: number | null; cardId?: string } | null;
  remoteComments: Array<{ id: number; author: string; filePath: string | null; side: string | null; line: number | null; body: string }>;
  onLineSelect: (selection: { side: DiffSide; startLine: number; endLine: number }) => void;
  onCodeLineClick?: (side: DiffSide, lineNo: number) => void;
  fullLines?: string[] | null;
  loadingFullLines?: boolean;
  fullLinesError?: string | null;
  expandAll?: boolean;
  resetToken?: number;
  onRequestFullLines?: () => void;
  onHasPartialExpansionChange?: (has: boolean) => void;
}

export function DiffViewer({
  file,
  layout,
  activeAnchor,
  remoteComments,
  onLineSelect,
  onCodeLineClick,
  fullLines = null,
  loadingFullLines = false,
  fullLinesError = null,
  expandAll = false,
  resetToken = 0,
  onRequestFullLines,
  onHasPartialExpansionChange,
}: DiffViewerProps) {
  const { tr } = useI18n();
  // 人工划行选择（单击直接单行建评；Shift+点击起止两行选中区间）
  const [pending, setPending] = useState<{ side: DiffSide; line: number } | null>(null);
  const [gapExpansions, setGapExpansions] = useState<Record<number, GapExpansion>>({});

  useEffect(() => {
    setGapExpansions({});
  }, [resetToken, file.path, file.fileHunkHash]);

  useEffect(() => {
    onHasPartialExpansionChange?.(Object.keys(gapExpansions).length > 0);
  }, [gapExpansions, onHasPartialExpansionChange]);

  const handleGapExpand = (gapId: number, mode: 'up' | 'down' | 'all') => {
    if (!fullLines) onRequestFullLines?.();
    setGapExpansions((prev) => {
      const cur = prev[gapId] ?? { fromTop: 0, fromBottom: 0 };
      if (mode === 'all') {
        return { ...prev, [gapId]: { fromTop: Number.MAX_SAFE_INTEGER, fromBottom: 0 } };
      }
      if (mode === 'down') {
        return { ...prev, [gapId]: { ...cur, fromTop: cur.fromTop + CONTEXT_EXPAND_STEP } };
      }
      return { ...prev, [gapId]: { ...cur, fromBottom: cur.fromBottom + CONTEXT_EXPAND_STEP } };
    });
  };

  const isAnchorActive = (line: DiffLine): boolean => {
    if (!activeAnchor || activeAnchor.filePath !== file.path) return false;
    if (activeAnchor.startLine === null || activeAnchor.endLine === null) return false;
    if (activeAnchor.side === 'LEFT') return line.oldLine !== null && line.oldLine >= activeAnchor.startLine && line.oldLine <= activeAnchor.endLine;
    return line.newLine !== null && line.newLine >= activeAnchor.startLine && line.newLine <= activeAnchor.endLine;
  };

  const handleLineClick = (side: DiffSide, lineNo: number, shiftKey: boolean) => {
    if (shiftKey && pending && pending.side === side) {
      const start = Math.min(pending.line, lineNo);
      const end = Math.max(pending.line, lineNo);
      setPending(null);
      onLineSelect({ side, startLine: start, endLine: end });
      return;
    }
    setPending({ side, line: lineNo });
    if (!shiftKey) {
      onLineSelect({ side, startLine: lineNo, endLine: lineNo });
    }
  };

  const remoteByLine = useMemo(() => {
    const map = new Map<number, Array<{ author: string; body: string }>>();
    for (const c of remoteComments) {
      if (c.filePath !== file.path || c.line === null) continue;
      const arr = map.get(c.line) ?? [];
      arr.push({ author: c.author, body: c.body });
      map.set(c.line, arr);
    }
    return map;
  }, [remoteComments, file.path]);

  const gaps = useMemo(
    () => computeDiffGaps(file, fullLines ? fullLines.length : null),
    [file, fullLines],
  );
  const colSpan = layout === 'split' ? 4 : 3;

  if (file.hunks.length === 0) {
    if (!file.isBinary && expandAll && fullLines && fullLines.length > 0) {
      const allLines: DiffLine[] = fullLines.map((content, idx) => ({
        type: 'context',
        content,
        oldLine: file.status === 'added' ? null : idx + 1,
        newLine: file.status === 'deleted' ? null : idx + 1,
      }));
      return (
        <div className="overflow-x-auto rounded-md border border-[#1e2536] bg-[#0d1119]">
          <table className="mono w-full table-fixed border-collapse text-[12.5px] leading-[1.55]">
            {layout === 'split' ? (
              <colgroup>
                <col style={{ width: '44px' }} />
                <col />
                <col style={{ width: '44px' }} />
                <col />
              </colgroup>
            ) : (
              <colgroup>
                <col style={{ width: '48px' }} />
                <col style={{ width: '48px' }} />
                <col />
              </colgroup>
            )}
            <tbody>
              <ExpandedContextRows
                filePath={file.path}
                cacheKey={`full:${file.fileBlobSha}`}
                lines={allLines}
                layout={layout}
              />
            </tbody>
          </table>
        </div>
      );
    }
    return (
      <div className="rounded-md border border-[#1e2536] bg-[#0f1420] p-4 text-xs text-slate-500">
        {file.isBinary
          ? tr('Binary file — diff not available', '二进制文件，无法展示 Diff')
          : tr(
              'No content changes in this file (e.g. pure rename; click "Full File" in the top-right to view complete code)',
              '该文件无内容级变更（如纯重命名，可点击右上角「展开全文」查看完整代码）',
            )}
      </div>
    );
  }

  const bottomGap = gaps[file.hunks.length];
  const slicedBottom = bottomGap
    ? sliceGapLines(bottomGap, gapExpansions[bottomGap.id], expandAll, file, fullLines)
    : null;

  return (
    <div className="overflow-x-auto rounded-md border border-[#1e2536] bg-[#0d1119]">
      <table className="mono w-full table-fixed border-collapse text-[12.5px] leading-[1.55]">
        {layout === 'split' ? (
          <colgroup>
            <col style={{ width: '44px' }} />
            <col />
            <col style={{ width: '44px' }} />
            <col />
          </colgroup>
        ) : (
          <colgroup>
            <col style={{ width: '48px' }} />
            <col style={{ width: '48px' }} />
            <col />
          </colgroup>
        )}
        <tbody>
          {file.hunks.map((hunk, hunkIdx) => {
            const gap = gaps[hunkIdx];
            const sliced = gap
              ? sliceGapLines(gap, gapExpansions[gap.id], expandAll, file, fullLines)
              : null;
            const hasVisibleExpander = Boolean(gap && sliced && sliced.remainingCount !== 0);
            const showHunkHeader = !expandAll && !hasVisibleExpander && (gap?.totalCount ?? 0) === 0;
            return (
              <Fragment key={hunk.hunkHash}>
                {gap && sliced && (
                  <>
                    {sliced.topLines.length > 0 && (
                      <ExpandedContextRows
                        filePath={file.path}
                        cacheKey={`gap:${gap.id}:top:${sliced.topLines[0]?.newLine ?? sliced.topLines[0]?.oldLine}:${sliced.topLines.length}`}
                        lines={sliced.topLines}
                        layout={layout}
                      />
                    )}
                    <GapExpanderRow
                      gap={gap}
                      remainingCount={sliced.remainingCount}
                      colSpan={colSpan}
                      hunkHeader={sliced.bottomLines.length === 0 ? hunk.header : undefined}
                      loading={loadingFullLines}
                      error={fullLinesError}
                      onExpand={handleGapExpand}
                    />
                    {sliced.bottomLines.length > 0 && (
                      <ExpandedContextRows
                        filePath={file.path}
                        cacheKey={`gap:${gap.id}:bot:${sliced.bottomLines[0]?.newLine ?? sliced.bottomLines[0]?.oldLine}:${sliced.bottomLines.length}`}
                        lines={sliced.bottomLines}
                        layout={layout}
                      />
                    )}
                  </>
                )}
                <HunkRows
                  hunk={hunk}
                  layout={layout}
                  file={file}
                  showHeader={showHunkHeader}
                  isAnchorActive={isAnchorActive}
                  onLineClick={handleLineClick}
                  onCodeLineClick={onCodeLineClick}
                  pending={pending}
                  remoteByLine={remoteByLine}
                />
              </Fragment>
            );
          })}
          {bottomGap && slicedBottom && (
            <>
              {slicedBottom.topLines.length > 0 && (
                <ExpandedContextRows
                  filePath={file.path}
                  cacheKey={`gap:${bottomGap.id}:top:${slicedBottom.topLines[0]?.newLine ?? slicedBottom.topLines[0]?.oldLine}:${slicedBottom.topLines.length}`}
                  lines={slicedBottom.topLines}
                  layout={layout}
                />
              )}
              <GapExpanderRow
                gap={bottomGap}
                remainingCount={slicedBottom.remainingCount}
                colSpan={colSpan}
                loading={loadingFullLines}
                error={fullLinesError}
                onExpand={handleGapExpand}
              />
            </>
          )}
        </tbody>
      </table>
    </div>
  );
}

/** 渲染展开的未改动上下文行（支持 Shiki 语法高亮与 Unified/Split 双布局） */
function ExpandedContextRows({
  filePath,
  cacheKey,
  lines,
  layout,
}: {
  filePath: string;
  cacheKey: string;
  lines: DiffLine[];
  layout: 'unified' | 'split';
}) {
  const { tr } = useI18n();
  const plainLines = useMemo(() => lines.map((l) => l.content), [lines]);
  const tokens = useHighlightedLines(filePath, cacheKey, plainLines);

  if (layout === 'split') {
    return (
      <>
        {lines.map((line, idx) => (
          <tr key={`${line.oldLine ?? 'n'}-${line.newLine ?? 'n'}-${idx}`} className="align-top bg-[#0a0e16]">
            <td
              className="w-10 select-none border-r border-[#1e2536] bg-[#0c101a] px-1 text-right text-[11px] text-slate-600/80"
              title={tr('Expanded context line', '展开的上下文行')}
            >
              {line.oldLine ?? ''}
            </td>
            <td className="break-words whitespace-pre-wrap px-2 text-slate-300/90">
              <CodeSpan tokens={tokens[idx]} fallback={line.content} />
            </td>
            <td
              className="w-11 select-none border-l border-r border-[#1e2536] bg-[#0c101a] px-1.5 text-right text-[11px] text-slate-600/80"
              title={tr('Expanded context line', '展开的上下文行')}
            >
              {line.newLine ?? ''}
            </td>
            <td className="break-words whitespace-pre-wrap px-2 text-slate-300/90">
              <CodeSpan tokens={tokens[idx]} fallback={line.content} />
            </td>
          </tr>
        ))}
      </>
    );
  }

  return (
    <>
      {lines.map((line, idx) => (
        <tr key={`${line.oldLine ?? 'n'}-${line.newLine ?? 'n'}-${idx}`} className="bg-[#0a0e16]">
          <td
            className="w-10 select-none border-r border-[#1e2536] bg-[#0c101a] px-1 text-right text-[11px] text-slate-600/80"
            title={tr('Expanded context line', '展开的上下文行')}
          >
            {line.oldLine ?? ''}
          </td>
          <td
            className="w-10 select-none border-r border-[#1e2536] bg-[#0c101a] px-1 text-right text-[11px] text-slate-600/80"
            title={tr('Expanded context line', '展开的上下文行')}
          >
            {line.newLine ?? ''}
          </td>
          <td className="break-words whitespace-pre-wrap px-2.5 text-slate-300/90">
            <span className="mr-1.5 inline-block w-3 select-none text-slate-600"> </span>
            <CodeSpan tokens={tokens[idx]} fallback={line.content} />
          </td>
        </tr>
      ))}
    </>
  );
}

interface HunkRowsProps {
  hunk: DiffHunk;
  layout: 'unified' | 'split';
  file: DiffFile;
  showHeader: boolean;
  isAnchorActive: (line: DiffLine) => boolean;
  onLineClick: (side: DiffSide, lineNo: number, shiftKey: boolean) => void;
  onCodeLineClick?: (side: DiffSide, lineNo: number) => void;
  pending: { side: DiffSide; line: number } | null;
  remoteByLine: Map<number, Array<{ author: string; body: string }>>;
}

function HunkRows({ hunk, layout, file, showHeader, isAnchorActive, onLineClick, onCodeLineClick, pending, remoteByLine }: HunkRowsProps) {
  const { tr } = useI18n();
  const plainLines = useMemo(() => hunk.lines.map((l) => l.content), [hunk.lines]);
  const tokens = useHighlightedLines(file.path, hunk.hunkHash, plainLines);

  if (layout === 'split') {
    // Split 布局：按 context 对齐行对，左右各自保留原始 token 索引
    const rows: Array<{ left?: DiffLine; leftIdx?: number; right?: DiffLine; rightIdx?: number }> = [];
    let i = 0;
    while (i < hunk.lines.length) {
      const line = hunk.lines[i]!;
      if (line.type === 'context') {
        rows.push({ left: line, leftIdx: i, right: line, rightIdx: i });
        i += 1;
      } else {
        const dels: Array<{ line: DiffLine; idx: number }> = [];
        const adds: Array<{ line: DiffLine; idx: number }> = [];
        while (i < hunk.lines.length && hunk.lines[i]!.type === 'delete') {
          dels.push({ line: hunk.lines[i]!, idx: i });
          i += 1;
        }
        while (i < hunk.lines.length && hunk.lines[i]!.type === 'add') {
          adds.push({ line: hunk.lines[i]!, idx: i });
          i += 1;
        }
        const max = Math.max(dels.length, adds.length);
        for (let k = 0; k < max; k += 1) {
          rows.push({
            left: dels[k]?.line,
            leftIdx: dels[k]?.idx,
            right: adds[k]?.line,
            rightIdx: adds[k]?.idx,
          });
        }
      }
    }
    return (
      <>
        {showHeader && (
          <tr>
            <td colSpan={4} className="border-y border-[#1e2536] bg-[#131a28] px-3 py-1 text-[11px] text-slate-500">
              {hunk.header}
            </td>
          </tr>
        )}
        {rows.map((row, idx) => (
          <tr key={idx} className="align-top">
            <td
              onClick={(e) => row.left?.oldLine && onLineClick('LEFT', row.left.oldLine, e.shiftKey)}
              className="w-10 cursor-pointer select-none border-r border-[#1e2536] bg-[#0f1420] px-1 text-right text-[11px] text-slate-600 hover:text-[#8db2ff]"
              title={tr('Click to select line, Shift+Click to select range', '单击选行，Shift+单击选区间')}
            >
              {row.left?.oldLine ?? ''}
            </td>
            <td
              className={`break-words whitespace-pre-wrap px-2 ${row.left?.type === 'delete' ? 'bg-red-500/10' : row.left ? 'bg-transparent' : 'bg-[#131824]'} ${row.left && isAnchorActive(row.left) ? 'border-l-2 border-[#f0b429]' : ''}`}
              onClick={() => row.left?.oldLine && onCodeLineClick?.('LEFT', row.left.oldLine)}
            >
              {row.left ? <CodeSpan tokens={row.leftIdx !== undefined ? tokens[row.leftIdx] : undefined} fallback={row.left.content} /> : ' '}
            </td>
            <td
              onClick={(e) => row.right?.newLine && onLineClick('RIGHT', row.right.newLine, e.shiftKey)}
              className="w-11 cursor-pointer select-none border-l border-r border-[#1e2536] bg-[#0f1420] px-1.5 text-right text-[11px] text-slate-600 hover:text-[#8db2ff]"
              title={tr('Click to select line, Shift+Click to select range', '单击选行，Shift+单击选区间')}
            >
              {row.right?.newLine ?? ''}
            </td>
            <td
              className={`break-words whitespace-pre-wrap px-2 ${row.right?.type === 'add' ? 'bg-emerald-500/10' : row.right ? 'bg-transparent' : 'bg-[#131824]'} ${row.right && isAnchorActive(row.right) ? 'border-l-2 border-[#f0b429]' : ''}`}
              onClick={() => row.right?.newLine && onCodeLineClick?.('RIGHT', row.right.newLine)}
            >
              {row.right ? <CodeSpan tokens={row.rightIdx !== undefined ? tokens[row.rightIdx] : undefined} fallback={row.right.content} /> : ' '}
            </td>
          </tr>
        ))}
      </>
    );
  }

  // Unified 布局
  return (
    <>
      {showHeader && (
        <tr>
          <td colSpan={3} className="border-y border-[#1e2536] bg-[#131a28] px-3 py-1 text-[11px] text-slate-500">
            {hunk.header}
          </td>
        </tr>
      )}
      {hunk.lines.map((line, ti) => {
        const active = isAnchorActive(line);
        const side: DiffSide = line.type === 'delete' ? 'LEFT' : 'RIGHT';
        const lineNo = line.oldLine ?? line.newLine;
        const pendingHere = pending !== null && lineNo !== null && pending.side === side && pending.line === lineNo;
        const remotes = lineNo !== null ? remoteByLine.get(lineNo) : undefined;
        const bg =
          line.type === 'add'
            ? 'bg-emerald-500/10'
            : line.type === 'delete'
              ? 'bg-red-500/10'
              : '';
        return (
          <LineRow
            key={ti}
            line={line}
            ti={ti}
            bg={bg}
            active={active}
            pendingHere={pendingHere}
            tokens={tokens[ti]}
            onLineClick={onLineClick}
            onCodeLineClick={onCodeLineClick}
            remotes={remotes}
          />
        );
      })}
    </>
  );
}

function LineRow({
  line,
  ti,
  bg,
  active,
  pendingHere,
  tokens,
  onLineClick,
  onCodeLineClick,
  remotes,
}: {
  line: DiffLine;
  ti: number;
  bg: string;
  active: boolean;
  pendingHere: boolean;
  tokens?: Array<{ content: string; color: string }>;
  onLineClick: (side: DiffSide, lineNo: number, shiftKey: boolean) => void;
  onCodeLineClick?: (side: DiffSide, lineNo: number) => void;
  remotes?: Array<{ author: string; body: string }>;
}) {
  const { tr } = useI18n();
  const rowRef = useRef<HTMLTableRowElement>(null);
  useEffect(() => {
    if (active) {
      rowRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active]);

  const prefix = line.type === 'add' ? '+' : line.type === 'delete' ? '-' : ' ';
  const codeSide: DiffSide = line.type === 'delete' ? 'LEFT' : 'RIGHT';
  const codeLineNo = codeSide === 'LEFT' ? line.oldLine : line.newLine;
  return (
    <>
      <tr
        ref={rowRef}
        className={`group ${bg} ${active ? 'border-l-2 border-[#f0b429]' : ''} ${pendingHere ? 'outline outline-1 outline-[#3b62d9]' : ''}`}
      >
        <td className="relative w-10 select-none border-r border-[#1e2536] bg-[#0f1420] px-1 text-right text-[11px] text-slate-600">
          {line.oldLine ?? ''}
          {line.oldLine !== null && (
            <button
              title={tr('Click to comment on line, Shift+Click to select range', '单击选行建评，Shift+单击选多行区间')}
              onClick={(e) => onLineClick('LEFT', line.oldLine!, e.shiftKey)}
              className="absolute left-0 top-0 hidden h-full w-full items-center justify-center text-[#8db2ff] hover:bg-[#1b2334] group-hover:flex"
            >
              +
            </button>
          )}
        </td>
        <td className="relative w-10 select-none border-r border-[#1e2536] bg-[#0f1420] px-1 text-right text-[11px] text-slate-600">
          {line.newLine ?? ''}
          {line.newLine !== null && (
            <button
              title={tr('Click to comment on line, Shift+Click to select range', '单击选行建评，Shift+单击选多行区间')}
              onClick={(e) => onLineClick('RIGHT', line.newLine!, e.shiftKey)}
              className="absolute left-0 top-0 hidden h-full w-full items-center justify-center text-[#8db2ff] hover:bg-[#1b2334] group-hover:flex"
            >
              +
            </button>
          )}
        </td>
        <td
          className="cursor-pointer break-words whitespace-pre-wrap px-2.5"
          onClick={() => codeLineNo !== null && onCodeLineClick?.(codeSide, codeLineNo)}
        >
          <span className="mr-1.5 inline-block w-3 select-none text-slate-500">{prefix}</span>
          <CodeSpan tokens={tokens} fallback={line.content} />
        </td>
      </tr>
      {remotes && remotes.length > 0 && (
        <tr>
          <td colSpan={3} className="bg-[#131a28] px-8 py-1.5 text-[12px] text-slate-500">
            {remotes.map((r, i) => (
              <div key={i} className="flex gap-2">
                <span className="shrink-0 text-[#8db2ff]">
                  {tr('Existing GitHub comment ({author})', 'GitHub 已有评论 ({author})', { author: r.author })}
                </span>
                <span className="line-clamp-2 opacity-80">{r.body.slice(0, 160)}</span>
              </div>
            ))}
          </td>
        </tr>
      )}
    </>
  );
}
