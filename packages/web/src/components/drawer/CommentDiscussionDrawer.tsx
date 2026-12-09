import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { X, Sparkles, RefreshCw, ChevronDown, Check } from 'lucide-react';
import type { CommentThreadMsg, ReviewComment } from '@deepviewer/shared';
import { api, apiPatch, consumeSsePost } from '../../lib/api.js';
import { qk } from '../../lib/query-keys.js';
import { Markdown, cn } from '../ui/base.js';

/**
 * 单条检视意见的 AI 讨论抽屉：
 * 固定定位右侧滑出（460px），绝不挤压或破坏主画布左右行对齐。
 */
export function CommentDiscussionDrawer({
  repoId,
  prNumber,
  comment,
  onClose,
  onCommentUpdated,
}: {
  repoId: string;
  prNumber: number;
  comment: ReviewComment;
  onClose: () => void;
  onCommentUpdated: (comment: ReviewComment) => void;
}) {
  const queryClient = useQueryClient();
  const threadsQuery = useQuery({
    queryKey: qk.commentThreads(comment.id),
    queryFn: () => api<CommentThreadMsg[]>(`/api/comments/${comment.id}/threads`),
  });

  const [input, setInput] = useState('');
  const [streaming, setStreaming] = useState<{ id: string; content: string } | null>(null);
  const [streamTool, setStreamTool] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [applyingRevision, setApplyingRevision] = useState(false);
  const [appliedMsgId, setAppliedMsgId] = useState<string | null>(null);
  const streamEndRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    streamEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [streaming?.content, streamTool]);

  const send = useMutation({
    mutationFn: async (message: string) => {
      setError(null);
      const tempId = `stream-${Date.now()}`;
      setStreaming({ id: tempId, content: '' });
      const controller = new AbortController();
      await consumeSsePost(
        `/api/comments/${comment.id}/discuss`,
        { message },
        {
          onEvent: (event) => {
            if (event.type === 'text_delta') {
              setStreaming((s) => (s ? { ...s, content: s.content + event.delta } : s));
            } else if (event.type === 'tool_call') {
              setStreamTool(event.summary || event.tool);
            } else if (event.type === 'discussion_message') {
              // 服务端完整回复落库后推送
              setStreaming(null);
              setStreamTool(null);
              void queryClient.invalidateQueries({ queryKey: qk.commentThreads(comment.id) });
              void queryClient.invalidateQueries({ queryKey: qk.prDiff(repoId, prNumber) });
            } else if (event.type === 'error') {
              setError(event.message);
              setStreaming(null);
              setStreamTool(null);
            }
          },
          onError: (err) => {
            setError(err.message);
            setStreaming(null);
          },
        },
        controller.signal,
      );
      setStreaming(null);
      setStreamTool(null);
    },
  });

  const applyRevision = async (msgId: string, revision: { title: string; body: string }) => {
    setApplyingRevision(true);
    setError(null);
    try {
      const updated = await apiPatch<ReviewComment>(`/api/comments/${comment.id}`, revision);
      onCommentUpdated(updated);
      setAppliedMsgId(msgId);
      await queryClient.invalidateQueries({ queryKey: qk.prDiff(repoId, prNumber) });
      void queryClient.invalidateQueries({ queryKey: qk.prOverview(repoId, prNumber) });
    } catch (err) {
      setError((err as Error).message || '更新检视意见失败');
    } finally {
      setApplyingRevision(false);
    }
  };

  const threads = threadsQuery.data ?? [];
  const hasThreads = threads.length > 0 || streaming !== null;

  return (
    <div className="fixed bottom-0 right-0 top-0 z-40 flex w-[460px] flex-col border-l border-[#2a3247] bg-[#10141d] shadow-2xl">
      {/* 顶部：被讨论意见摘要 */}
      <div className="shrink-0 border-b border-[#2a3247] p-4">
        <div className="mb-2 flex items-center justify-between">
          <h3 className="flex items-center gap-1.5 text-sm font-semibold text-slate-200">
            <Sparkles className="h-4 w-4 text-[#8db2ff]" /> 与 AI 讨论
          </h3>
          <button onClick={onClose} className="rounded p-1 text-slate-500 hover:bg-[#1b2334] hover:text-slate-200">
            <X className="h-4 w-4" />
          </button>
        </div>
        <div className="rounded-md bg-[#141a28] p-3">
          <p className="text-[13px] font-medium text-slate-100">{comment.title}</p>
          <p className="mono mt-0.5 text-[11px] text-slate-500">
            {comment.filePath}
            {comment.anchorType === 'line' ? `:${comment.startLine}-${comment.endLine}` : '（文件级）'}
          </p>
          <div className="mt-1.5 max-h-24 overflow-y-auto">
            <Markdown className="text-slate-400">{comment.body}</Markdown>
          </div>
        </div>
      </div>

      {/* 中间：对话流 */}
      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-4">
        {!hasThreads && !threadsQuery.isLoading && (
          <p className="py-8 text-center text-xs text-slate-600">
            质疑这条意见？直接提问，AI 会现场查仓核实（支持读取任意仓库文件、搜索调用方、查看历史提交）。
          </p>
        )}
        {threads.map((msg) => (
          <ThreadBubble
            key={msg.id}
            msg={msg}
            currentComment={comment}
            isApplied={
              appliedMsgId === msg.id ||
              Boolean(
                msg.suggestedRevision &&
                  comment.title === msg.suggestedRevision.title &&
                  comment.body === msg.suggestedRevision.body,
              )
            }
            onApplyRevision={(rev) => applyRevision(msg.id, rev)}
            applyingRevision={applyingRevision}
            onCloseDrawer={onClose}
          />
        ))}
        {streaming && (
          <div className="rounded-lg bg-[#141a28] p-3">
            {streamTool && (
              <p className="mono mb-1.5 flex items-center gap-1 text-[11px] text-slate-500">
                <RefreshCw className="h-3 w-3 animate-spin" /> {streamTool}
              </p>
            )}
            <div className="md-body whitespace-pre-wrap text-[13px] text-slate-300">
              {streaming.content || '思考中...'}
            </div>
          </div>
        )}
        {error && <p className="rounded bg-red-500/10 px-3 py-2 text-xs text-red-400">{error}</p>}
        <div ref={streamEndRef} />
      </div>

      {/* 底部：输入框 */}
      <div className="shrink-0 border-t border-[#2a3247] p-3">
        <textarea
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => {
            if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && input.trim()) {
              send.mutate(input.trim());
              setInput('');
            }
          }}
          rows={3}
          placeholder="输入问题…（Cmd/Ctrl + Enter 发送）"
          className="w-full resize-none rounded-md border border-[#2a3247] bg-[#0f1420] px-3 py-2 text-[13px] text-slate-200 outline-none placeholder:text-slate-600 focus:border-[#4a6dd6]"
        />
        <div className="mt-2 flex justify-end">
          <button
            onClick={() => {
              send.mutate(input.trim());
              setInput('');
            }}
            disabled={!input.trim() || send.isPending}
            className="rounded-md bg-[#3b62d9] px-4 py-1.5 text-[13px] text-white hover:bg-[#4a72e8] disabled:opacity-50"
          >
            发送
          </button>
        </div>
      </div>
    </div>
  );
}

function ThreadBubble({
  msg,
  currentComment,
  isApplied,
  onApplyRevision,
  applyingRevision,
  onCloseDrawer,
}: {
  msg: CommentThreadMsg;
  currentComment: ReviewComment;
  isApplied: boolean;
  onApplyRevision: (revision: { title: string; body: string }) => Promise<void>;
  applyingRevision: boolean;
  onCloseDrawer: () => void;
}) {
  void currentComment;
  const [showTraces, setShowTraces] = useState(false);
  const isUser = msg.role === 'user';
  return (
    <div className={cn('flex', isUser ? 'justify-end' : 'justify-start')}>
      <div
        className={cn(
          'max-w-[94%] rounded-lg px-3 py-2.5',
          isUser ? 'bg-[#1f2b45] text-slate-200' : 'bg-[#141a28]',
        )}
      >
        {!isUser && msg.toolTraces.length > 0 && (
          <button
            onClick={() => setShowTraces(!showTraces)}
            className="mb-1.5 flex items-center gap-1 text-[11px] text-slate-500 hover:text-slate-300"
          >
            <ChevronDown className={cn('h-3 w-3 transition-transform', showTraces && 'rotate-180')} />
            已查阅 {msg.toolTraces.length} 处仓库内容
          </button>
        )}
        {showTraces && (
          <div className="mono mb-1.5 space-y-0.5 rounded bg-[#0f1420] p-2 text-[11px] text-slate-500">
            {msg.toolTraces.map((t, i) => (
              <p key={i} className="truncate">
                🔍 {t.summary || t.tool}
              </p>
            ))}
          </div>
        )}
        {isUser ? (
          <div className="whitespace-pre-wrap text-[13px]">{msg.content}</div>
        ) : (
          <Markdown className="text-slate-300">{msg.content}</Markdown>
        )}
        {!isUser && msg.suggestedRevision && (
          <div className="mt-2.5 rounded-md border border-[#2d3b5c] bg-[#0f1524] p-3">
            <p className="mb-1 text-[11px] font-medium text-[#8db2ff]">建议修订后的检视意见</p>
            <p className="text-[13px] font-medium text-slate-100">{msg.suggestedRevision.title}</p>
            <Markdown className="mt-1.5 text-slate-300">{msg.suggestedRevision.body}</Markdown>
            <div className="mt-2.5 flex items-center gap-2">
              <button
                onClick={() => void onApplyRevision(msg.suggestedRevision!)}
                disabled={applyingRevision || isApplied}
                className={cn(
                  'flex flex-1 items-center justify-center gap-1.5 rounded-md px-3 py-1.5 text-xs transition-colors disabled:opacity-70',
                  isApplied
                    ? 'bg-emerald-500/15 text-emerald-400'
                    : 'bg-[#1f2b45] text-[#8db2ff] hover:bg-[#26345a]',
                )}
              >
                {isApplied ? (
                  <>
                    <Check className="h-3.5 w-3.5" /> 已更新到检视意见
                  </>
                ) : applyingRevision ? (
                  '更新中...'
                ) : (
                  '一键更新到检视意见'
                )}
              </button>
              {isApplied && (
                <button
                  onClick={onCloseDrawer}
                  className="shrink-0 rounded-md border border-[#2a3247] px-2.5 py-1.5 text-xs text-slate-300 hover:bg-[#1b2334] hover:text-white"
                >
                  关闭查看
                </button>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
