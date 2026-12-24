import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { X, Sparkles, ChevronDown, Check, Square } from 'lucide-react';
import type { CommentThreadMsg, ReviewComment, SseEvent, TaskTraceEntry } from '@deepviewer/shared';
import { api, apiPatch, apiPost, consumeSseGet, consumeSsePost } from '../../lib/api.js';
import { qk } from '../../lib/query-keys.js';
import { Markdown, cn } from '../ui/base.js';
import { DiscussionStreamBox } from './DiscussionStreamBox.js';
import { DiscussionDrawerResizeHandle } from './DiscussionDrawerResizeHandle.js';
import { useWorkbenchStore } from '../../stores/workbench.store.js';
import { useI18n } from '../../i18n/index.js';

/**
 * 单条检视意见的 AI 讨论抽屉：
 * 固定定位右侧滑出（默认 460px，支持拖动左边框调整宽度），绝不挤压或破坏主画布左右行对齐。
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
  const { tr } = useI18n();
  const queryClient = useQueryClient();
  const drawerWidth = useWorkbenchStore((s) => s.discussionDrawerWidth);
  const threadsQuery = useQuery({
    queryKey: qk.commentThreads(comment.id),
    queryFn: () => api<CommentThreadMsg[]>(`/api/comments/${comment.id}/threads`),
  });

  const [input, setInput] = useState('');
  const [pendingUserText, setPendingUserText] = useState<string | null>(null);
  const [streaming, setStreaming] = useState<{
    taskId?: string;
    content: string;
    reasoning: string;
    tools: string[];
    startedAt: number;
  } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [applyingRevision, setApplyingRevision] = useState(false);
  const [appliedMsgId, setAppliedMsgId] = useState<string | null>(null);
  const streamEndRef = useRef<HTMLDivElement>(null);
  const activeTaskIdRef = useRef<string | null>(null);
  const streamAbortRef = useRef<AbortController | null>(null);
  const scopeKey = `comment:${comment.id}`;

  useEffect(() => {
    streamEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [streaming?.content, streaming?.reasoning, streaming?.tools.length, threadsQuery.data?.length, pendingUserText]);

  const handleStreamEvent = (event: SseEvent) => {
    if (event.type === 'task_started') {
      activeTaskIdRef.current = event.taskId;
      setStreaming((s) => (s ? { ...s, taskId: event.taskId } : s));
      void queryClient.invalidateQueries({ queryKey: qk.commentThreads(comment.id) });
    } else if (event.type === 'text_delta') {
      setStreaming((s) => (s ? { ...s, content: s.content + event.delta } : s));
    } else if (event.type === 'reasoning_delta') {
      setStreaming((s) =>
        s
          ? {
              ...s,
              reasoning: (event.reset ? event.delta : `${s.reasoning}${event.delta}`).slice(-4_000),
            }
          : s,
      );
    } else if (event.type === 'tool_call') {
      const label = event.summary || event.tool;
      setStreaming((s) => (s ? { ...s, tools: [...s.tools, label].slice(-30) } : s));
    } else if (event.type === 'discussion_message') {
      activeTaskIdRef.current = null;
      setStreaming(null);
      setPendingUserText(null);
      void queryClient.invalidateQueries({ queryKey: qk.commentThreads(comment.id) });
      void queryClient.invalidateQueries({ queryKey: qk.prDiff(repoId, prNumber) });
    } else if (event.type === 'error') {
      activeTaskIdRef.current = null;
      if (event.code !== 'TASK_ABORTED') setError(event.message);
      setStreaming(null);
      setPendingUserText(null);
      void queryClient.invalidateQueries({ queryKey: qk.commentThreads(comment.id) });
    }
  };

  useEffect(() => {
    let unmounted = false;
    const reconnectController = new AbortController();
    void api<
      Array<{
        taskId: string;
        kind: string;
        startedAt: number;
        latestContent?: string;
        latestReasoning?: string;
        traces?: TaskTraceEntry[];
      }>
    >(`/api/tasks/active?scopeKey=${encodeURIComponent(scopeKey)}`)
      .then((tasks) => {
        if (unmounted || tasks.length === 0) return;
        const active = tasks[0]!;
        if (activeTaskIdRef.current === active.taskId) return;
        activeTaskIdRef.current = active.taskId;
        streamAbortRef.current = reconnectController;
        setStreaming({
          taskId: active.taskId,
          content: active.latestContent ?? '',
          reasoning: active.latestReasoning ?? '',
          tools: (active.traces ?? []).filter((t) => t.kind === 'tool').map((t) => t.label),
          startedAt: active.startedAt,
        });
        void consumeSseGet(
          `/api/tasks/${encodeURIComponent(active.taskId)}/stream`,
          { onEvent: (ev) => { if (!unmounted) handleStreamEvent(ev); } },
          reconnectController.signal,
        ).finally(() => {
          if (unmounted) return;
          if (activeTaskIdRef.current === active.taskId) activeTaskIdRef.current = null;
          setStreaming(null);
          void queryClient.invalidateQueries({ queryKey: qk.commentThreads(comment.id) });
        });
      })
      .catch(() => {});

    return () => {
      unmounted = true;
      reconnectController.abort();
      streamAbortRef.current?.abort();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scopeKey]);

  const stopGeneration = () => {
    const taskId = activeTaskIdRef.current ?? streaming?.taskId;
    if (taskId) {
      void apiPost(`/api/tasks/${encodeURIComponent(taskId)}/cancel`, {}).catch(() => {});
    }
    streamAbortRef.current?.abort();
    activeTaskIdRef.current = null;
    setStreaming(null);
    setPendingUserText(null);
    setTimeout(() => {
      void queryClient.invalidateQueries({ queryKey: qk.commentThreads(comment.id) });
    }, 250);
  };

  const send = useMutation({
    mutationFn: async (message: string) => {
      setError(null);
      setPendingUserText(message);
      setStreaming({ content: '', reasoning: '', tools: [], startedAt: Date.now() });
      const controller = new AbortController();
      streamAbortRef.current = controller;
      await consumeSsePost(
        `/api/comments/${comment.id}/discuss`,
        { message },
        {
          onEvent: handleStreamEvent,
          onError: (err) => {
            if (!controller.signal.aborted) setError(err.message);
            setStreaming(null);
            setPendingUserText(null);
          },
        },
        controller.signal,
      );
      setStreaming(null);
      setPendingUserText(null);
      void queryClient.invalidateQueries({ queryKey: qk.commentThreads(comment.id) });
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
      setError((err as Error).message || tr('Failed to update review comment', '更新检视意见失败'));
    } finally {
      setApplyingRevision(false);
    }
  };

  const threads = threadsQuery.data ?? [];
  const hasThreads = threads.length > 0 || streaming !== null;

  return (
    <div
      style={{ width: drawerWidth, maxWidth: 'calc(100vw - 48px)' }}
      className="fixed bottom-0 right-0 top-0 z-40 flex flex-col border-l border-[#2a3247] bg-[#10141d] shadow-2xl"
    >
      <DiscussionDrawerResizeHandle />
      {/* 顶部：被讨论意见摘要 */}
      <div className="shrink-0 border-b border-[#2a3247] p-4">
        <div className="mb-2 flex items-center justify-between">
          <h3 className="flex items-center gap-1.5 text-sm font-semibold text-slate-200">
            <Sparkles className="h-4 w-4 text-[#8db2ff]" /> {tr('Discuss with AI', '与 AI 讨论')}
          </h3>
          <button onClick={onClose} className="rounded p-1 text-slate-500 hover:bg-[#1b2334] hover:text-slate-200">
            <X className="h-4 w-4" />
          </button>
        </div>
        <div className="rounded-md bg-[#141a28] p-3">
          <p className="text-[13px] font-medium text-slate-100">{comment.title}</p>
          <p className="mono mt-0.5 text-[11px] text-slate-500">
            {comment.filePath}
            {comment.anchorType === 'line'
              ? `:${comment.startLine}-${comment.endLine}`
              : tr(' (File-level)', '（文件级）')}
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
            {tr(
              'Questioning this comment? Ask directly — AI will verify against the repo (reading files, searching callers, and checking git history).',
              '质疑这条意见？直接提问，AI 会现场查仓核实（支持读取任意仓库文件、搜索调用方、查看历史提交）。',
            )}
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
        {pendingUserText && threads[threads.length - 1]?.role !== 'user' && (
          <div className="ml-8 rounded-lg bg-[#1b2742] p-3 text-[13px] text-slate-100">
            <div className="whitespace-pre-wrap break-words leading-relaxed">{pendingUserText}</div>
          </div>
        )}
        {streaming && (
          <DiscussionStreamBox
            content={streaming.content}
            reasoning={streaming.reasoning}
            tools={streaming.tools}
            startedAt={streaming.startedAt}
            onStop={stopGeneration}
          />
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
          placeholder={tr('Ask a question… (Cmd/Ctrl + Enter to send)', '输入问题…（Cmd/Ctrl + Enter 发送）')}
          className="w-full resize-none rounded-md border border-[#2a3247] bg-[#0f1420] px-3 py-2 text-[13px] text-slate-200 outline-none placeholder:text-slate-600 focus:border-[#4a6dd6]"
        />
        <div className="mt-2 flex justify-end gap-2">
          {streaming ? (
            <button
              type="button"
              onClick={stopGeneration}
              className="flex items-center gap-1 rounded-md border border-red-500/50 bg-red-500/15 px-4 py-1.5 text-[13px] text-red-300 hover:bg-red-500/25 hover:text-red-200"
            >
              <Square className="h-3 w-3 fill-current" /> {tr('Stop', '停止推理')}
            </button>
          ) : (
            <button
              onClick={() => {
                send.mutate(input.trim());
                setInput('');
              }}
              disabled={!input.trim() || send.isPending}
              className="rounded-md bg-[#3b62d9] px-4 py-1.5 text-[13px] text-white hover:bg-[#4a72e8] disabled:opacity-50"
            >
              {tr('Send', '发送')}
            </button>
          )}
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
  const { tr } = useI18n();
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
            {tr('Inspected {n} repository references', '已查阅 {n} 处仓库内容', { n: msg.toolTraces.length })}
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
            <p className="mb-1 text-[11px] font-medium text-[#8db2ff]">
              {tr('Suggested Revision', '建议修订后的检视意见')}
            </p>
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
                    <Check className="h-3.5 w-3.5" /> {tr('Applied to review comment', '已更新到检视意见')}
                  </>
                ) : applyingRevision ? (
                  tr('Updating...', '更新中...')
                ) : (
                  tr('Apply suggested revision', '一键更新到检视意见')
                )}
              </button>
              {isApplied && (
                <button
                  onClick={onCloseDrawer}
                  className="shrink-0 rounded-md border border-[#2a3247] px-2.5 py-1.5 text-xs text-slate-300 hover:bg-[#1b2334] hover:text-white"
                >
                  {tr('Close & view', '关闭查看')}
                </button>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
