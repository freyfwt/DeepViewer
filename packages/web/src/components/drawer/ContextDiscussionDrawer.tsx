import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  BookOpen,
  Check,
  CheckCircle2,
  ChevronDown,
  PlusCircle,
  Sparkles,
  Square,
  X,
} from 'lucide-react';
import type { ContextThreadMsg, ReviewComment, SseEvent, SuggestedComment, TaskTraceEntry } from '@deepviewer/shared';
import { api, apiPost, consumeSseGet, consumeSsePost } from '../../lib/api.js';
import { qk } from '../../lib/query-keys.js';
import { useWorkbenchStore, type ActiveContextDiscussion } from '../../stores/workbench.store.js';
import { Markdown, SEVERITY_META, cn } from '../ui/base.js';
import { DiscussionStreamBox } from './DiscussionStreamBox.js';
import { DiscussionDrawerResizeHandle } from './DiscussionDrawerResizeHandle.js';
import { severityLabel, useI18n } from '../../i18n/index.js';

const STARTER_PROMPTS = {
  file_review: [
    {
      en: 'Double-check whether this file misses any edge cases or error handling.',
      zh: '帮我复核一下这个文件有没有遗漏边界条件或异常处理？',
    },
    {
      en: 'Could changes in this file affect callers in other modules?',
      zh: '这个文件的改动有没有可能影响其他模块的调用方？',
    },
    {
      en: 'Why are these core changes considered free of potential risks?',
      zh: '为什么认为这段核心改动没有潜在风险？',
    },
  ],
  explanation: [
    {
      en: 'Walk through the core implementation logic and design rationale of this change.',
      zh: '展开讲讲这段改动的核心实现逻辑与设计原因',
    },
    {
      en: 'How does this code impact upstream and downstream callers?',
      zh: '这段代码对上下游调用方有哪些影响？',
    },
    {
      en: 'Check whether this logic has any subtle edge-case risks.',
      zh: '帮我检查一下这部分逻辑有没有潜在边界风险',
    },
  ],
} as const;

/**
 * 导读卡片 & 无问题检视文件的 AI 深度讨论抽屉：
 * 固定定位右侧滑出（默认 460px，支持拖动左边框调整宽度），支持实时查仓工具调用、多轮持久化对话，
 * 以及将讨论中发现的新问题一键采纳为正式检视意见。
 */
export function ContextDiscussionDrawer({
  repoId,
  prNumber,
  target,
  onClose,
  onCommentCreated,
}: {
  repoId: string;
  prNumber: number;
  target: ActiveContextDiscussion;
  onClose: () => void;
  onCommentCreated: (comment: ReviewComment) => void;
}) {
  const { tr } = useI18n();
  const queryClient = useQueryClient();
  const drawerWidth = useWorkbenchStore((s) => s.discussionDrawerWidth);
  const threadKey = qk.contextThreads(repoId, prNumber, target.targetType, target.targetKey);
  const threadsQuery = useQuery({
    queryKey: threadKey,
    queryFn: () =>
      api<ContextThreadMsg[]>(
        `/api/prs/${repoId}/${prNumber}/context-threads?targetType=${encodeURIComponent(target.targetType)}&targetKey=${encodeURIComponent(target.targetKey)}`,
      ),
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
  const [adoptingMsgId, setAdoptingMsgId] = useState<string | null>(null);
  const [adoptedMsgIds, setAdoptedMsgIds] = useState<Record<string, boolean>>({});
  const streamEndRef = useRef<HTMLDivElement>(null);
  const activeTaskIdRef = useRef<string | null>(null);
  const streamAbortRef = useRef<AbortController | null>(null);
  // 兼容 macOS WKWebView 中文输入法：compositionend 后紧随的 Enter keydown 不能误触发发送
  const composingRef = useRef(false);
  const lastCompositionEndAtRef = useRef(0);
  const scopeKey = `ctx:${repoId}:${prNumber}:${target.targetType}:${target.targetKey}`;

  useEffect(() => {
    streamEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [streaming?.content, streaming?.reasoning, streaming?.tools.length, threadsQuery.data?.length, pendingUserText]);

  const handleStreamEvent = (event: SseEvent) => {
    if (event.type === 'task_started') {
      activeTaskIdRef.current = event.taskId;
      setStreaming((s) => (s ? { ...s, taskId: event.taskId } : s));
      void queryClient.invalidateQueries({ queryKey: threadKey });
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
    } else if (event.type === 'context_discussion_message') {
      activeTaskIdRef.current = null;
      setStreaming(null);
      setPendingUserText(null);
      void queryClient.invalidateQueries({ queryKey: threadKey });
    } else if (event.type === 'error') {
      activeTaskIdRef.current = null;
      if (event.code !== 'TASK_ABORTED') setError(event.message);
      setStreaming(null);
      setPendingUserText(null);
      void queryClient.invalidateQueries({ queryKey: threadKey });
    }
  };

  // 页面刷新/重开抽屉后自动重连仍在后台运行的讨论任务，绝不丢失进度与回复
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
          void queryClient.invalidateQueries({ queryKey: threadKey });
        });
      })
      .catch(() => {});

    return () => {
      unmounted = true;
      // 关闭抽屉/刷新仅断开本地监听流，不中止后端后台推理任务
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
      void queryClient.invalidateQueries({ queryKey: threadKey });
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
        `/api/prs/${repoId}/${prNumber}/context-discuss`,
        {
          targetType: target.targetType,
          targetKey: target.targetKey,
          filePath: target.filePath,
          blockId: target.block?.id,
          block: target.block,
          message,
        },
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
      void queryClient.invalidateQueries({ queryKey: threadKey });
    },
  });

  const adoptAsComment = async (msgId: string, suggestion: SuggestedComment) => {
    setAdoptingMsgId(msgId);
    setError(null);
    try {
      const created = await apiPost<ReviewComment>(`/api/prs/${repoId}/${prNumber}/comments`, {
        filePath: target.filePath,
        side: suggestion.side,
        startLine: suggestion.startLine,
        endLine: suggestion.endLine,
        severity: suggestion.severity,
        title: suggestion.title,
        body: suggestion.body,
      });
      onCommentCreated(created);
      setAdoptedMsgIds((prev) => ({ ...prev, [msgId]: true }));
      void queryClient.invalidateQueries({ queryKey: qk.prDiff(repoId, prNumber) });
      void queryClient.invalidateQueries({ queryKey: qk.prOverview(repoId, prNumber) });
    } catch (err) {
      setError((err as Error).message || tr('Failed to create review comment', '采纳为检视意见失败'));
    } finally {
      setAdoptingMsgId(null);
    }
  };

  const threads = threadsQuery.data ?? [];
  const hasThreads = threads.length > 0 || streaming !== null;
  const isFileReview = target.targetType === 'file_review';
  const starters = (isFileReview ? STARTER_PROMPTS.file_review : STARTER_PROMPTS.explanation).map((p) =>
    tr(p.en, p.zh),
  );

  const submitMessage = (text: string) => {
    const trimmed = text.trim();
    if (!trimmed || send.isPending) return;
    setInput('');
    send.mutate(trimmed);
  };

  return (
    <div
      style={{ width: drawerWidth, maxWidth: 'calc(100vw - 48px)' }}
      className="fixed bottom-0 right-0 top-0 z-40 flex flex-col border-l border-[#2a3247] bg-[#10141d] shadow-2xl"
    >
      <DiscussionDrawerResizeHandle />
      {/* 顶部：讨论对象摘要 */}
      <div className="shrink-0 border-b border-[#2a3247] p-4">
        <div className="mb-2 flex items-center justify-between">
          <h3 className="flex items-center gap-1.5 text-sm font-semibold text-slate-200">
            <Sparkles className="h-4 w-4 text-[#8db2ff]" />
            {isFileReview ? tr('Re-check file with AI', '与 AI 复核此文件') : tr('Ask AI about walkthrough', '围绕导读追问 AI')}
          </h3>
          <button
            onClick={onClose}
            className="rounded p-1 text-slate-500 hover:bg-[#1b2334] hover:text-slate-200"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="rounded-md bg-[#141a28] p-3">
          {isFileReview ? (
            <>
              <p className="flex items-center gap-1.5 text-[13px] font-medium text-emerald-300">
                <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
                {tr('AI Review Verdict: No concrete issues found', 'AI 检视结论：未发现确凿问题')}
              </p>
              <p className="mono mt-1 truncate text-[11px] text-slate-400">{target.filePath}</p>
              {target.fileReview?.model && (
                <p className="mt-1 text-[11px] text-slate-500">
                  {tr('Model {model}', '检视模型 {model}', { model: target.fileReview.model })}
                  {target.fileReview.trace
                    ? tr(' · {steps} verification steps', ' · 经过 {steps} 轮查证', {
                        steps: target.fileReview.trace.steps,
                      })
                    : ''}
                </p>
              )}
            </>
          ) : (
            <>
              <p className="flex items-center gap-1.5 text-[13px] font-medium text-slate-100">
                <BookOpen className="h-3.5 w-3.5 shrink-0 text-[#8db2ff]" />
                <span className="truncate">{target.block?.title ?? tr('Code Walkthrough', '代码导读')}</span>
              </p>
              <p className="mono mt-0.5 text-[11px] text-slate-500">
                {target.filePath}
                {target.block?.granularity === 'chunk'
                  ? `:${target.block.startLine}-${target.block.endLine}`
                  : tr(' (File-level)', '（文件级）')}
              </p>
              {target.block?.content && (
                <div className="mt-1.5 max-h-24 overflow-y-auto">
                  <Markdown className="text-slate-400">{target.block.content}</Markdown>
                </div>
              )}
            </>
          )}
        </div>
      </div>

      {/* 中间：对话流 */}
      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-4">
        {!hasThreads && !threadsQuery.isLoading && (
          <div className="space-y-3 py-4">
            <p className="text-center text-xs text-slate-500">
              {isFileReview
                ? tr(
                    'Suspect AI missed an edge case or cross-file impact? Ask directly — AI will verify against the repo, and you can convert confirmed issues into review comments in one click.',
                    '怀疑 AI 漏检了边界条件或跨文件影响？直接追问，AI 会现场查仓核实；如确有问题可一键转为检视意见。',
                  )
                : tr(
                    'Have questions about this walkthrough, implementation details, or caller impact? Ask directly — AI will read the repo source to answer.',
                    '对这段导读有疑问，或想深入追问实现原理与上下游影响？直接提问，AI 会现场读取仓库源码作答。',
                  )}
            </p>
            <div className="space-y-1.5">
              {starters.map((prompt) => (
                <button
                  key={prompt}
                  onClick={() => submitMessage(prompt)}
                  className="block w-full rounded-md border border-[#25314a] bg-[#141a28] px-3 py-2 text-left text-xs text-slate-300 transition-colors hover:border-[#3b62d9] hover:bg-[#192338] hover:text-white"
                >
                  {prompt}
                </button>
              ))}
            </div>
          </div>
        )}

        {threads.map((msg) => (
          <ContextThreadBubble
            key={msg.id}
            msg={msg}
            filePath={target.filePath}
            adopting={adoptingMsgId === msg.id}
            adopted={Boolean(adoptedMsgIds[msg.id])}
            onAdopt={(suggestion) => void adoptAsComment(msg.id, suggestion)}
          />
        ))}

        {pendingUserText &&
          threads[threads.length - 1]?.role !== 'user' && (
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
        {error && (
          <div className="rounded border border-red-500/40 bg-red-500/10 p-2.5 text-xs text-red-400">
            {error}
          </div>
        )}
        <div ref={streamEndRef} />
      </div>

      {/* 底部输入栏 */}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          submitMessage(input);
        }}
        className="shrink-0 border-t border-[#2a3247] p-3"
      >
        <div className="flex gap-2">
          <textarea
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onCompositionStart={() => {
              composingRef.current = true;
            }}
            onCompositionEnd={() => {
              composingRef.current = false;
              lastCompositionEndAtRef.current = Date.now();
            }}
            onKeyDown={(e) => {
              const isImeComposing =
                composingRef.current ||
                e.nativeEvent.isComposing ||
                e.keyCode === 229 ||
                Date.now() - lastCompositionEndAtRef.current < 100;
              if (e.key === 'Enter' && !e.shiftKey && !isImeComposing) {
                e.preventDefault();
                submitMessage(input);
              }
            }}
            rows={2}
            placeholder={
              isFileReview
                ? tr(
                    'Question or probe AI, e.g. "Check line 120 for null/bounds risks"… (Enter to send)',
                    '质疑或追问 AI，如“检查第 120 行的空指针/越界风险”…（Enter 发送）',
                  )
                : tr(
                    'Ask about implementation details, callers, or risks… (Enter to send, Shift+Enter for newline)',
                    '追问实现细节、调用方或潜在风险…（Enter 发送，Shift+Enter 换行）',
                  )
            }
            className="min-w-0 flex-1 resize-none rounded-md border border-[#2a3247] bg-[#0f1420] px-2.5 py-1.5 text-xs text-slate-200 placeholder-slate-600 focus:border-[#3b62d9] focus:outline-none"
          />
          {streaming ? (
            <button
              type="button"
              onClick={stopGeneration}
              className="flex shrink-0 items-center gap-1 self-end rounded-md border border-red-500/50 bg-red-500/15 px-3 py-2 text-xs font-medium text-red-300 hover:bg-red-500/25 hover:text-red-200"
            >
              <Square className="h-3 w-3 fill-current" /> {tr('Stop', '停止')}
            </button>
          ) : (
            <button
              type="submit"
              disabled={send.isPending || !input.trim()}
              className="shrink-0 self-end rounded-md bg-[#3b62d9] px-3 py-2 text-xs font-medium text-white hover:bg-[#4a72ea] disabled:opacity-50"
            >
              {tr('Send', '发送')}
            </button>
          )}
        </div>
      </form>
    </div>
  );
}

function ContextThreadBubble({
  msg,
  filePath,
  adopting,
  adopted,
  onAdopt,
}: {
  msg: ContextThreadMsg;
  filePath: string;
  adopting: boolean;
  adopted: boolean;
  onAdopt: (suggestion: SuggestedComment) => void;
}) {
  const { lang, tr } = useI18n();
  const [traceOpen, setTraceOpen] = useState(false);
  const isUser = msg.role === 'user';
  const sevMeta = msg.suggestedComment ? SEVERITY_META[msg.suggestedComment.severity] : null;

  return (
    <div
      className={cn(
        'rounded-lg p-3 text-[13px]',
        isUser ? 'ml-8 bg-[#1b2742] text-slate-100' : 'mr-2 bg-[#141a28] text-slate-300',
      )}
    >
      {!isUser && msg.toolTraces.length > 0 && (
        <div className="mb-2">
          <button
            onClick={() => setTraceOpen((v) => !v)}
            className="flex items-center gap-1 text-[11px] text-slate-500 hover:text-slate-300"
          >
            <ChevronDown className={cn('h-3 w-3 transition-transform', !traceOpen && '-rotate-90')} />
            {tr('Repo inspection trace ({n} tool calls)', '查仓轨迹（{n} 次工具调用）', {
              n: msg.toolTraces.length,
            })}
          </button>
          {traceOpen && (
            <div className="mono mt-1 space-y-0.5 rounded bg-[#0f1420] p-2 text-[11px] text-slate-500">
              {msg.toolTraces.map((t, i) => (
                <div key={i} className="truncate">
                  {t.summary}
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {isUser ? (
        <div className="whitespace-pre-wrap break-words leading-relaxed">{msg.content}</div>
      ) : (
        <Markdown>{msg.content}</Markdown>
      )}

      {msg.suggestedComment && (
        <div className="mt-2.5 rounded-md border border-[#3b62d9]/40 bg-[#10182b] p-2.5">
          <div className="mb-1.5 flex items-center justify-between gap-2">
            <span className="text-[11px] font-medium text-[#8db2ff]">
              {tr('New Review Comment from Discussion', '讨论发现的新检视意见')}
            </span>
            {sevMeta && (
              <span className={cn('rounded px-1.5 py-0.5 text-[10px] font-medium', sevMeta.className)}>
                {severityLabel(msg.suggestedComment.severity, lang)}
              </span>
            )}
          </div>
          <p className="text-xs font-medium text-slate-100">{msg.suggestedComment.title}</p>
          <p className="mono mt-0.5 text-[10px] text-slate-500">
            {filePath}
            {msg.suggestedComment.startLine !== null
              ? `:${msg.suggestedComment.startLine}${msg.suggestedComment.endLine && msg.suggestedComment.endLine !== msg.suggestedComment.startLine ? `-${msg.suggestedComment.endLine}` : ''}`
              : tr(' (File-level)', '（文件级）')}
          </p>
          {msg.suggestedComment.body && (
            <div className="mt-1.5 max-h-40 overflow-y-auto rounded bg-[#0c111f] px-2.5 py-2">
              <Markdown className="text-slate-300">{msg.suggestedComment.body}</Markdown>
            </div>
          )}
          <button
            onClick={() => onAdopt(msg.suggestedComment!)}
            disabled={adopting || adopted}
            className={cn(
              'mt-2 flex w-full items-center justify-center gap-1 rounded px-2.5 py-1.5 text-xs font-medium transition-colors',
              adopted
                ? 'border border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
                : 'border border-[#3b62d9]/50 bg-[#1b2742] text-[#8db2ff] hover:bg-[#233256] disabled:opacity-50',
            )}
          >
            {adopted ? (
              <>
                <Check className="h-3.5 w-3.5" /> {tr('Added to review comments', '已加入检视意见栏')}
              </>
            ) : adopting ? (
              tr('Creating...', '正在创建...')
            ) : (
              <>
                <PlusCircle className="h-3.5 w-3.5" /> {tr('Create review comment', '一键采纳为检视意见')}
              </>
            )}
          </button>
        </div>
      )}
    </div>
  );
}
