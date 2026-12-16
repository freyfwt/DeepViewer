import { useEffect, useRef, useState } from 'react';
import { Brain, ChevronDown, ChevronRight, RefreshCw, Square, Wrench } from 'lucide-react';
import { useI18n } from '../../i18n/index.js';

/** 讨论抽屉共用的流式推理卡片：展示实时思考流、查仓工具列表、耗时与手动中断按钮 */
export function DiscussionStreamBox({
  content,
  reasoning,
  tools,
  startedAt,
  onStop,
}: {
  content: string;
  reasoning: string;
  tools: string[];
  startedAt: number;
  onStop?: () => void;
}) {
  const { tr } = useI18n();
  const [thinkingOpen, setThinkingOpen] = useState(true);
  const [elapsedSec, setElapsedSec] = useState(() =>
    Math.max(0, Math.floor((Date.now() - startedAt) / 1000)),
  );
  const thinkingRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const tick = () => setElapsedSec(Math.max(0, Math.floor((Date.now() - startedAt) / 1000)));
    tick();
    const timer = setInterval(tick, 1000);
    return () => clearInterval(timer);
  }, [startedAt]);

  useEffect(() => {
    if (thinkingOpen && thinkingRef.current) {
      thinkingRef.current.scrollTop = thinkingRef.current.scrollHeight;
    }
  }, [reasoning, thinkingOpen]);

  const dur = elapsedSec >= 60 ? `${Math.floor(elapsedSec / 60)}m${elapsedSec % 60}s` : `${elapsedSec}s`;

  return (
    <div className="mr-2 rounded-lg border border-[#2a3859] bg-[#141a28] p-3">
      <div className="mb-2 flex items-center gap-2 text-[11px]">
        <RefreshCw className="h-3 w-3 shrink-0 animate-spin text-[#8db2ff]" />
        <span className="font-medium text-[#93c5fd]">
          {content
            ? tr('Generating reply', '正在生成回复')
            : reasoning
              ? tr('AI is reasoning deeply', 'AI 深度思考中')
              : tr('Thinking & inspecting repo', '正在思考与查仓')}
        </span>
        <span className="mono text-slate-500">{dur}</span>
        {onStop && (
          <button
            type="button"
            onClick={onStop}
            className="ml-auto flex shrink-0 items-center gap-1 rounded border border-red-500/40 bg-red-500/10 px-2 py-0.5 text-[11px] text-red-300 hover:bg-red-500/20 hover:text-red-200"
          >
            <Square className="h-2.5 w-2.5 fill-current" /> {tr('Stop', '停止')}
          </button>
        )}
      </div>

      {tools.length > 0 && (
        <div className="mb-2 max-h-24 space-y-0.5 overflow-y-auto rounded bg-[#0e1422] px-2 py-1.5">
          {tools.map((t, i) => (
            <p key={`${t}-${i}`} className="mono flex items-start gap-1.5 text-[11px] text-slate-400">
              <Wrench className="mt-0.5 h-3 w-3 shrink-0 text-sky-400" />
              <span className="min-w-0 flex-1 break-all">{t}</span>
            </p>
          ))}
        </div>
      )}

      {reasoning.trim().length > 0 && (
        <div className="mb-2 rounded border border-[#232f4a] bg-[#0c111e] px-2.5 py-1.5">
          <button
            type="button"
            onClick={() => setThinkingOpen((v) => !v)}
            className="flex w-full items-center gap-1.5 text-[11px] text-violet-300/90 hover:text-violet-200"
          >
            {thinkingOpen ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
            <Brain className="h-3 w-3" />
            <span>{tr('AI Live Reasoning', 'AI 实时思考过程')}</span>
            <span className="mono ml-auto text-[10px] text-slate-500">
              {tr('{n} chars', '{n} 字', { n: reasoning.length })}
            </span>
          </button>
          {thinkingOpen && (
            <div
              ref={thinkingRef}
              className="mono mt-1.5 max-h-40 overflow-y-auto whitespace-pre-wrap break-words text-[11px] leading-relaxed text-slate-400"
            >
              {reasoning}
            </div>
          )}
        </div>
      )}

      {content ? (
        <div className="md-body whitespace-pre-wrap text-[13px] text-slate-300">{content}</div>
      ) : (
        !reasoning.trim() && (
          <div className="text-xs text-slate-500">{tr('Waiting for model response…', '等待模型响应…')}</div>
        )
      )}
    </div>
  );
}
