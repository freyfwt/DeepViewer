import { ArrowDownToLine, ArrowUpToLine, ChevronsUpDown, Loader2 } from 'lucide-react';
import { CONTEXT_EXPAND_STEP, type GapSpec } from './diff-context.js';
import { useI18n } from '../../i18n/index.js';

export interface GapExpanderRowProps {
  gap: GapSpec;
  remainingCount: number | null;
  colSpan: number;
  hunkHeader?: string;
  loading: boolean;
  error?: string | null;
  onExpand: (gapId: number, mode: 'up' | 'down' | 'all') => void;
}

/** Hunk 上方 / 之间 / 下方的局部上下文展开控制条 */
export function GapExpanderRow({
  gap,
  remainingCount,
  colSpan,
  hunkHeader,
  loading,
  error,
  onExpand,
}: GapExpanderRowProps) {
  const { tr } = useI18n();
  if (remainingCount === 0) return null;

  const isTop = gap.position === 'top';
  const isBottom = gap.position === 'bottom';
  const isMiddle = gap.position === 'middle';
  const knownSmall = remainingCount !== null && remainingCount <= CONTEXT_EXPAND_STEP;

  return (
    <tr>
      <td
        colSpan={colSpan}
        className="border-y border-[#1e2536] bg-[#111827] px-2.5 py-1 text-[11px] text-slate-400"
      >
        <div className="flex flex-wrap items-center gap-1.5">
          {loading ? (
            <span className="flex items-center gap-1 text-[#8db2ff]">
              <Loader2 className="h-3 w-3 animate-spin" /> {tr('Loading context…', '正在加载上下文…')}
            </span>
          ) : (
            <>
              {/* 向下展开（从上一个 Hunk 往下，或文件底部往下） */}
              {(isMiddle || isBottom) && !knownSmall && (
                <button
                  type="button"
                  onClick={() => onExpand(gap.id, 'down')}
                  className="inline-flex items-center gap-1 rounded border border-[#25314a] bg-[#162033] px-1.5 py-0.5 text-[11px] text-slate-300 hover:border-[#3b62d9] hover:text-white"
                  title={tr('Expand {n} lines down', '向下展开 {n} 行上下文', { n: CONTEXT_EXPAND_STEP })}
                >
                  <ArrowDownToLine className="h-3 w-3 text-[#8db2ff]" />
                  {remainingCount === null
                    ? tr('Expand {n} lines down', '向下展开 {n} 行', { n: CONTEXT_EXPAND_STEP })
                    : tr('Down {n} lines', '向下 {n} 行', { n: CONTEXT_EXPAND_STEP })}
                </button>
              )}

              {/* 向上展开（从当前 Hunk 往上） */}
              {(isTop || isMiddle) && !knownSmall && (
                <button
                  type="button"
                  onClick={() => onExpand(gap.id, 'up')}
                  className="inline-flex items-center gap-1 rounded border border-[#25314a] bg-[#162033] px-1.5 py-0.5 text-[11px] text-slate-300 hover:border-[#3b62d9] hover:text-white"
                  title={tr('Expand {n} lines up', '向上展开 {n} 行上下文', { n: CONTEXT_EXPAND_STEP })}
                >
                  <ArrowUpToLine className="h-3 w-3 text-[#8db2ff]" />
                  {tr('Up {n} lines', '向上 {n} 行', { n: CONTEXT_EXPAND_STEP })}
                </button>
              )}

              {/* 展开整个区间 */}
              <button
                type="button"
                onClick={() => onExpand(gap.id, 'all')}
                className="inline-flex items-center gap-1 rounded border border-[#25314a] bg-[#141c2d] px-1.5 py-0.5 text-[11px] text-[#93c5fd] hover:border-[#3b62d9] hover:bg-[#1a2640] hover:text-white"
                title={tr('Expand all hidden lines here', '展开该处全部隐藏行')}
              >
                <ChevronsUpDown className="h-3 w-3" />
                {remainingCount === null
                  ? tr('Expand to end', '展开到底')
                  : isTop
                    ? tr('Expand all {n} lines above', '展开上方全部 {n} 行', { n: remainingCount })
                    : isBottom
                      ? tr('Expand all {n} lines below', '展开下方全部 {n} 行', { n: remainingCount })
                      : tr('Expand all {n} lines', '展开全部 {n} 行', { n: remainingCount })}
              </button>
            </>
          )}

          {hunkHeader && (
            <span className="mono ml-2 min-w-0 flex-1 truncate text-[11px] text-slate-500">
              {hunkHeader}
            </span>
          )}
          {error && <span className="text-[11px] text-red-400">{error}</span>}
        </div>
      </td>
    </tr>
  );
}
