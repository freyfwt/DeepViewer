import { useState } from 'react';
import { BookOpen, AlignStartVertical, MessageSquare } from 'lucide-react';
import type { ExplanationBlock } from '@deepviewer/shared';
import { Markdown, cn } from '../ui/base.js';
import { useI18n } from '../../i18n/index.js';

export interface ExplanationCardProps {
  block: ExplanationBlock;
  filePath: string;
  active: boolean;
  onActivate: () => void;
  onDiscuss?: () => void;
}

export function ExplanationCard({ block, filePath, active, onActivate, onDiscuss }: ExplanationCardProps) {
  const { tr } = useI18n();
  const [expanded, setExpanded] = useState(true);
  return (
    <div
      onClick={onActivate}
      className={cn(
        'cursor-pointer rounded-lg border bg-[#141a28] transition-colors',
        active ? 'border-[#3b62d9] shadow-[0_0_0_1px_#3b62d9]' : 'border-[#2a3247] hover:border-[#3d4a6b]',
      )}
    >
      <div
        className="flex items-center gap-2 border-b border-[#2a3247] px-3 py-2"
        onClick={(e) => {
          e.stopPropagation();
          setExpanded(!expanded);
        }}
      >
        <BookOpen className="h-3.5 w-3.5 shrink-0 text-[#8db2ff]" />
        <span className="truncate text-[13px] font-medium text-slate-200">{block.title}</span>
        {block.granularity === 'file' ? (
          <span className="ml-auto rounded bg-slate-500/20 px-1.5 py-0.5 text-[11px] text-slate-400">
            {tr('File-level', '文件级')}
          </span>
        ) : (
          <span className="mono ml-auto rounded bg-[#1f2b45] px-1.5 py-0.5 text-[11px] text-[#8db2ff]">
            {block.side}:{block.startLine}-{block.endLine}
          </span>
        )}
      </div>
      {expanded && (
        <div className="px-3 py-2.5">
          <Markdown>{block.content}</Markdown>
          {block.meaning && (
            <div className="mt-2 border-t border-[#2a3247] pt-2">
              <p className="mb-1 flex items-center gap-1 text-[11px] font-medium uppercase tracking-wide text-slate-500">
                <AlignStartVertical className="h-3 w-3" /> {tr('Business Impact', '业务意义')}
              </p>
              <Markdown className="text-slate-400">{block.meaning}</Markdown>
            </div>
          )}
          <div className="mt-2.5 flex items-center justify-between gap-2 border-t border-[#21293d] pt-2">
            <span className="mono truncate text-[11px] text-slate-600">
              {block.granularity !== 'file' ? `${filePath}:${block.startLine}-${block.endLine}` : filePath}
            </span>
            {onDiscuss && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onDiscuss();
                }}
                className="flex shrink-0 items-center gap-1 rounded px-2 py-0.5 text-[11px] text-slate-400 hover:bg-[#1b2334] hover:text-[#8db2ff]"
              >
                <MessageSquare className="h-3 w-3" /> {tr('Discuss with AI', '与 AI 讨论')}
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
