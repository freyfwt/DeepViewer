import { useEffect, useRef, useState } from 'react';
import {
  Brain,
  ChevronDown,
  ChevronRight,
  FileCode2,
  GitBranch,
  Loader2,
  Search,
  Sparkles,
  Wrench,
  X,
} from 'lucide-react';
import type { FileReviewTrace, TaskTraceEntry } from '@deepviewer/shared';
import type { RunningTask } from '../../stores/workbench.store.js';
import { useI18n } from '../../i18n/index.js';

function formatDuration(ms: number): string {
  const sec = Math.max(0, Math.round(ms / 1000));
  return sec >= 60 ? `${Math.floor(sec / 60)}m${sec % 60}s` : `${sec}s`;
}

function TraceIcon({ entry }: { entry: TaskTraceEntry }) {
  if (entry.kind === 'step') return <Sparkles className="mt-0.5 h-3 w-3 shrink-0 text-[#8db2ff]" />;
  if (entry.tool === 'read_file') return <FileCode2 className="mt-0.5 h-3 w-3 shrink-0 text-sky-400" />;
  if (entry.tool === 'search_code') return <Search className="mt-0.5 h-3 w-3 shrink-0 text-amber-400" />;
  if (entry.tool === 'git_show_base' || entry.tool === 'git_blame') {
    return <GitBranch className="mt-0.5 h-3 w-3 shrink-0 text-emerald-400" />;
  }
  return <Wrench className="mt-0.5 h-3 w-3 shrink-0 text-slate-400" />;
}

/** 实时 AI 检视轨迹卡片（展示时间线 + 可折叠流式思考过程） */
export function LiveFileReviewTraceCard({
  filePath,
  running,
  onCancel,
}: {
  filePath: string;
  running?: RunningTask;
  onCancel?: () => void;
}) {
  const { tr } = useI18n();
  const [thinkingOpen, setThinkingOpen] = useState(true);
  const [elapsedSec, setElapsedSec] = useState(() =>
    running?.startedAt ? Math.max(0, Math.floor((Date.now() - running.startedAt) / 1000)) : 0,
  );
  const traceEndRef = useRef<HTMLDivElement>(null);
  const thinkingRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const start = running?.startedAt ?? Date.now();
    const tick = () => setElapsedSec(Math.max(0, Math.floor((Date.now() - start) / 1000)));
    tick();
    const timer = setInterval(tick, 1000);
    return () => clearInterval(timer);
  }, [running?.startedAt]);

  const allTraces = running?.traces ?? [];
  const fileTraces = allTraces.filter(
    (t) => !t.filePaths || t.filePaths.length === 0 || t.filePaths.includes(filePath),
  );
  const reasoning = running?.reasoningByFile?.[filePath] ?? running?.latestReasoning ?? '';
  const statusLine =
    running?.latestMessageByFile?.[filePath] ??
    running?.message ??
    tr('Preparing context and starting deep review…', '正在准备上下文并启动深度检视…');
  const startedAt = running?.startedAt;

  useEffect(() => {
    traceEndRef.current?.scrollIntoView({ block: 'nearest' });
  }, [fileTraces.length]);

  useEffect(() => {
    if (thinkingOpen && thinkingRef.current) {
      thinkingRef.current.scrollTop = thinkingRef.current.scrollHeight;
    }
  }, [reasoning, thinkingOpen]);

  return (
    <div className="rounded-lg border border-[#3b62d9]/40 bg-[#121a2d] p-3 text-xs">
      <div className="flex items-center gap-2">
        <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-[#8db2ff]" />
        <span className="min-w-0 flex-1 truncate font-medium text-[#b5ceff]">{statusLine}</span>
        <span className="mono shrink-0 text-[11px] text-slate-500">{formatDuration(elapsedSec * 1000)}</span>
        {onCancel && (
          <button
            onClick={onCancel}
            title={tr('Cancel current review task', '取消当前检视任务')}
            className="flex shrink-0 items-center gap-0.5 rounded px-1.5 py-0.5 text-[11px] text-red-400 hover:bg-red-500/15 hover:text-red-300"
          >
            <X className="h-3 w-3" /> {tr('Cancel', '取消')}
          </button>
        )}
      </div>

      {/* 步骤与工具调用时间线 */}
      {fileTraces.length > 0 && (
        <div className="mt-2.5 max-h-40 space-y-1 overflow-y-auto border-t border-[#22304d] pt-2 pr-1">
          {fileTraces.map((entry, idx) => (
            <div key={`${entry.at}-${idx}`} className="flex items-start gap-1.5 text-[11px] leading-relaxed">
              <TraceIcon entry={entry} />
              <span
                className={
                  entry.kind === 'tool'
                    ? 'mono min-w-0 flex-1 break-all text-slate-300'
                    : 'min-w-0 flex-1 text-slate-400'
                }
              >
                {entry.label}
              </span>
              {startedAt && (
                <span className="mono shrink-0 text-[10px] text-slate-600">
                  +{formatDuration(Math.max(0, entry.at - startedAt))}
                </span>
              )}
            </div>
          ))}
          <div ref={traceEndRef} />
        </div>
      )}

      {/* 实时思考流（可折叠） */}
      {reasoning.trim().length > 0 && (
        <div className="mt-2 border-t border-[#22304d] pt-2">
          <button
            onClick={() => setThinkingOpen((v) => !v)}
            className="flex w-full items-center gap-1.5 text-[11px] text-slate-400 hover:text-slate-200"
          >
            {thinkingOpen ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
            <Brain className="h-3 w-3 text-violet-400" />
            <span>{tr('AI Live Reasoning', 'AI 实时思考过程')}</span>
            <span className="mono ml-auto text-[10px] text-slate-600">
              {tr('{n} chars', '{n} 字', { n: reasoning.length })}
            </span>
          </button>
          {thinkingOpen && (
            <div
              ref={thinkingRef}
              className="mono mt-1.5 max-h-36 overflow-y-auto whitespace-pre-wrap break-words rounded border border-[#1e2942] bg-[#0b101c] px-2.5 py-2 text-[11px] leading-relaxed text-slate-400"
            >
              {reasoning}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/** 检视完成后默认折叠的查证过程摘要（Part 4：确认 AI 查了哪些代码与耗时） */
export function CompletedReviewTraceDisclosure({
  trace,
  model,
}: {
  trace: FileReviewTrace;
  model?: string | null;
}) {
  const { tr } = useI18n();
  const [open, setOpen] = useState(false);
  const [thinkingOpen, setThinkingOpen] = useState(false);

  return (
    <div className="mt-2 rounded-md border border-[#222c42] bg-[#0e1422] px-2.5 py-1.5 text-[11px]">
      <button
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center gap-1.5 text-left text-slate-400 hover:text-slate-200"
      >
        {open ? <ChevronDown className="h-3 w-3 shrink-0" /> : <ChevronRight className="h-3 w-3 shrink-0" />}
        <span className="truncate">
          {tr('AI verification trace · {steps} steps', 'AI 查证过程 · {steps} 轮', { steps: trace.steps })}
          {trace.toolCalls.length > 0
            ? tr(' · {n} tool calls', ' · {n} 次工具调用', { n: trace.toolCalls.length })
            : tr(' · Diff & preloaded context only', ' · 仅基于 Diff 与预加载上下文')}
          {' · '}
          {formatDuration(trace.durationMs)}
        </span>
        {model && <span className="mono ml-auto shrink-0 text-[10px] text-slate-600">{model}</span>}
      </button>
      {open && (
        <div className="mt-2 space-y-1.5 border-t border-[#1e273a] pt-2">
          {trace.toolCalls.length > 0 ? (
            <div className="max-h-36 space-y-1 overflow-y-auto pr-1">
              {trace.toolCalls.map((call, idx) => (
                <div key={`${call}-${idx}`} className="mono flex items-start gap-1.5 text-[11px] text-slate-300">
                  <span className="shrink-0 text-slate-600">{idx + 1}.</span>
                  <span className="min-w-0 flex-1 break-all">{call}</span>
                </div>
              ))}
            </div>
          ) : (
            <p className="text-slate-500">
              {tr(
                'Context for this file was already preloaded; no additional tool queries were needed.',
                '本文件上下文已在预加载中覆盖，未发起额外工具查询。',
              )}
            </p>
          )}
          {trace.thinkingPreview && (
            <div className="border-t border-[#1e273a] pt-1.5">
              <button
                onClick={() => setThinkingOpen((v) => !v)}
                className="flex items-center gap-1 text-[11px] text-violet-400/90 hover:text-violet-300"
              >
                {thinkingOpen ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
                <Brain className="h-3 w-3" />
                <span>{tr('View final-stage reasoning summary', '查看最后阶段思考摘要')}</span>
              </button>
              {thinkingOpen && (
                <div className="mono mt-1 max-h-36 overflow-y-auto whitespace-pre-wrap break-words rounded border border-[#1d2538] bg-[#090d17] px-2 py-1.5 text-[11px] leading-relaxed text-slate-400">
                  {trace.thinkingPreview}
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/** 顶部任务条点击「过程」后展开的全任务实时日志面板 */
export function TaskTraceDrawer({ running }: { running: RunningTask }) {
  const { tr } = useI18n();
  const traces = running.traces ?? [];
  const reasoning = running.latestReasoning ?? '';
  const startedAt = running.startedAt;
  const endRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    endRef.current?.scrollIntoView({ block: 'nearest' });
  }, [traces.length]);

  return (
    <div className="mt-2 grid gap-2 border-t border-[#1e2940] pt-2 md:grid-cols-2">
      <div className="max-h-40 space-y-1 overflow-y-auto rounded border border-[#1d263b] bg-[#0b101c] p-2">
        <div className="mb-1 text-[10px] font-medium uppercase tracking-wide text-slate-500">
          {tr('Execution Trace ({n})', '执行轨迹（{n}）', { n: traces.length })}
        </div>
        {traces.length === 0 ? (
          <p className="text-[11px] text-slate-600">
            {tr('Waiting for the first reasoning step…', '等待首个推理步骤…')}
          </p>
        ) : (
          traces.map((entry, idx) => (
            <div key={`${entry.at}-${idx}`} className="flex items-start gap-1.5 text-[11px]">
              <TraceIcon entry={entry} />
              <span className={entry.kind === 'tool' ? 'mono min-w-0 flex-1 break-all text-slate-300' : 'min-w-0 flex-1 text-slate-400'}>
                {entry.label}
              </span>
              {startedAt && (
                <span className="mono shrink-0 text-[10px] text-slate-600">
                  +{formatDuration(Math.max(0, entry.at - startedAt))}
                </span>
              )}
            </div>
          ))
        )}
        <div ref={endRef} />
      </div>
      <div className="max-h-40 overflow-y-auto rounded border border-[#1d263b] bg-[#0b101c] p-2">
        <div className="mb-1 flex items-center gap-1 text-[10px] font-medium uppercase tracking-wide text-violet-400/90">
          <Brain className="h-3 w-3" /> {tr('Live Reasoning Stream', '实时思考流')}
        </div>
        {reasoning.trim() ? (
          <pre className="mono whitespace-pre-wrap break-words text-[11px] leading-relaxed text-slate-400">
            {reasoning}
          </pre>
        ) : (
          <p className="text-[11px] text-slate-600">
            {tr('No reasoning stream output yet (or waiting for tool results)…', '当前模型暂未输出思考流（或正等待工具结果）…')}
          </p>
        )}
      </div>
    </div>
  );
}
