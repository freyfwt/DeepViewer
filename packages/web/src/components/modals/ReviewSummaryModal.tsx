import { useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { Loader2, Sparkles, Trash2 } from 'lucide-react';
import type { ReviewComment } from '@deepviewer/shared';
import { apiPut, apiPost, consumeSsePost } from '../../lib/api.js';
import { Markdown, Modal } from '../ui/base.js';

/**
 * 「总结所有意见」弹窗：
 * 回显已有总结草稿；AI 流式生成；手动编辑保存；清空。
 */
export function ReviewSummaryModal({
  repoId,
  prNumber,
  selectedCount,
  draftSummary,
  onClose,
  onSummaryChanged,
}: {
  repoId: string;
  prNumber: number;
  selectedCount: number;
  draftSummary: string;
  onClose: () => void;
  onSummaryChanged: (body: string) => void;
}) {
  const [body, setBody] = useState(draftSummary);
  const [generating, setGenerating] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const generate = useMutation({
    mutationFn: async () => {
      setError(null);
      setGenerating(true);
      setBody('');
      await consumeSsePost(
        `/api/prs/${repoId}/${prNumber}/summarize-review`,
        {},
        {
          onEvent: (event) => {
            if (event.type === 'text_delta') {
              setBody((prev) => prev + event.delta);
            } else if (event.type === 'review_summary') {
              setBody(event.summaryBody);
              onSummaryChanged(event.summaryBody);
            } else if (event.type === 'error') {
              setError(event.message);
            }
          },
          onError: (err) => setError(err.message),
        },
      );
      setGenerating(false);
    },
  });

  const save = useMutation({
    mutationFn: () => apiPut(`/api/prs/${repoId}/${prNumber}/draft-summary`, { summaryBody: body }),
    onSuccess: () => onSummaryChanged(body),
  });

  return (
    <Modal title="总结所有意见" onClose={onClose} width="640px">
      <p className="mb-3 text-xs text-slate-500">
        汇总当前已勾选的 <span className="text-[#8db2ff]">{selectedCount}</span>{' '}
        条检视意见，生成可编辑的 PR 顶层总结（Review Body）。
        {selectedCount === 0 && (
          <span className="ml-1 text-amber-400">尚未勾选任何意见，AI 无法生成总结。</span>
        )}
      </p>

      {error && <p className="mb-3 rounded bg-red-500/10 px-3 py-2 text-xs text-red-400">{error}</p>}

      <div className="mb-3 flex items-center gap-2">
        <button
          onClick={() => generate.mutate()}
          disabled={generating || selectedCount === 0}
          className="flex items-center gap-1.5 rounded-md bg-[#3b62d9] px-3 py-1.5 text-[13px] text-white hover:bg-[#4a72e8] disabled:opacity-50"
        >
          {generating ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Sparkles className="h-3.5 w-3.5" />}
          {generating ? '生成中...' : draftSummary ? 'AI 重新总结' : 'AI 生成总结'}
        </button>
        {body && (
          <button
            onClick={() => setBody('')}
            className="flex items-center gap-1 text-xs text-slate-500 hover:text-red-400"
          >
            <Trash2 className="h-3 w-3" /> 清空总结
          </button>
        )}
      </div>

      <textarea
        value={body}
        onChange={(e) => setBody(e.target.value)}
        rows={12}
        placeholder="手动撰写，或点击上方按钮让 AI 生成…"
        className="mono w-full rounded-md border border-[#2a3247] bg-[#0f1420] px-3 py-2 text-[13px] text-slate-200 outline-none focus:border-[#4a6dd6]"
      />

      {body && !generating && (
        <details className="mt-2 rounded-md bg-[#0f1420] p-3">
          <summary className="cursor-pointer text-xs text-slate-500">预览 Markdown</summary>
          <div className="mt-2">
            <Markdown>{body}</Markdown>
          </div>
        </details>
      )}

      <div className="mt-4 flex justify-end gap-2">
        <button onClick={onClose} className="rounded-md px-3 py-1.5 text-sm text-slate-400 hover:text-slate-200">
          关闭
        </button>
        <button
          onClick={() => save.mutate()}
          disabled={save.isPending}
          className="rounded-md bg-[#3b62d9] px-4 py-1.5 text-sm text-white hover:bg-[#4a72e8] disabled:opacity-50"
        >
          保存总结草稿
        </button>
      </div>
    </Modal>
  );
}
