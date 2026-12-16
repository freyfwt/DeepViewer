import { useEffect, useRef, useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { ArrowRight, Check, Loader2, MessageSquare, Send, Sparkles, Trash2 } from 'lucide-react';
import type { PublishReviewInput } from '@deepviewer/shared';
import { apiPut, consumeSsePost } from '../../lib/api.js';
import { Markdown, Modal, cn } from '../ui/base.js';
import { useI18n } from '../../i18n/index.js';

export type ReviewEventType = PublishReviewInput['event'];

const VERDICT_OPTIONS: Array<{
  value: ReviewEventType;
  label: string;
  descEn: string;
  descZh: string;
  activeClass: string;
}> = [
  {
    value: 'COMMENT',
    label: 'Comment',
    descEn: 'General comment',
    descZh: '普通评论',
    activeClass: 'border-[#3b62d9] bg-[#1a2540] text-[#93c5fd]',
  },
  {
    value: 'REQUEST_CHANGES',
    label: 'Request Changes',
    descEn: 'Request fixes',
    descZh: '要求修改',
    activeClass: 'border-orange-500/70 bg-orange-500/15 text-orange-300',
  },
  {
    value: 'APPROVE',
    label: 'Approve',
    descEn: 'Approve merge',
    descZh: '批准合入',
    activeClass: 'border-emerald-500/70 bg-emerald-500/15 text-emerald-300',
  },
  {
    value: 'PENDING_DRAFT',
    label: 'Pending Draft',
    descEn: 'GitHub draft',
    descZh: 'GitHub 草稿',
    activeClass: 'border-slate-500 bg-slate-500/20 text-slate-200',
  },
];

const QUICK_PROMPTS = [
  { en: 'Translate to Chinese', zh: '改为英文总评' },
  { en: 'Shorten to 3 sentences', zh: '精简为 3 句话' },
  { en: 'Use a softer, constructive tone', zh: '语气更温和委婉' },
  { en: 'Comment or Request Changes?', zh: '该选 Comment 还是 RC？' },
] as const;

interface ChatTurn {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  suggestedRevision?: { summaryBody: string; eventType?: ReviewEventType } | null;
}

/**
 * 「总结所有意见」弹窗：
 * 左栏：Review 结论（Comment / RC / Approve / Draft）+ AI 生成/手动编辑总评 + 保存反馈 + 去发布；
 * 右栏：与 AI 多轮讨论并一键应用修订后的总评与结论。
 */
export function ReviewSummaryModal({
  repoId,
  prNumber,
  selectedCount,
  draftSummary,
  draftEventType,
  onClose,
  onSummaryChanged,
  onProceedToPublish,
}: {
  repoId: string;
  prNumber: number;
  selectedCount: number;
  draftSummary: string;
  draftEventType: ReviewEventType;
  onClose: () => void;
  onSummaryChanged: (body: string, eventType: ReviewEventType) => void;
  onProceedToPublish?: () => void;
}) {
  const { lang, tr } = useI18n();
  const [body, setBody] = useState(draftSummary);
  const [eventType, setEventType] = useState<ReviewEventType>(draftEventType);
  const [previewMode, setPreviewMode] = useState(false);
  const [generating, setGenerating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [savedAt, setSavedAt] = useState<string | null>(null);

  // 右栏讨论状态
  const [chatTurns, setChatTurns] = useState<ChatTurn[]>([]);
  const [chatInput, setChatInput] = useState('');
  const [chatStreaming, setChatStreaming] = useState<string | null>(null);
  const [appliedTurnId, setAppliedTurnId] = useState<string | null>(null);
  const chatEndRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    chatEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [chatTurns.length, chatStreaming]);

  const markDirty = () => {
    if (savedAt) setSavedAt(null);
  };

  const generate = useMutation({
    mutationFn: async () => {
      setError(null);
      setSavedAt(null);
      setGenerating(true);
      setBody('');
      let finalBody = '';
      let finalEvent = eventType;
      try {
        await consumeSsePost(
          `/api/prs/${repoId}/${prNumber}/summarize-review`,
          { eventType },
          {
            onEvent: (event) => {
              if (event.type === 'text_delta') {
                finalBody += event.delta;
                setBody(finalBody);
              } else if (event.type === 'review_summary') {
                finalBody = event.summaryBody;
                setBody(event.summaryBody);
                if (event.recommendedEvent) {
                  finalEvent = event.recommendedEvent;
                  setEventType(event.recommendedEvent);
                }
                onSummaryChanged(event.summaryBody, finalEvent);
                setSavedAt(new Date().toLocaleTimeString(lang === 'zh' ? 'zh-CN' : 'en-US'));
              } else if (event.type === 'error') {
                setError(event.message);
              }
            },
            onError: (err) => setError(err.message),
          },
        );
      } finally {
        setGenerating(false);
      }
    },
  });

  const save = useMutation({
    mutationFn: async (opts?: { summaryBody?: string; nextEvent?: ReviewEventType }) => {
      const nextBody = opts?.summaryBody ?? body;
      const nextEvent = opts?.nextEvent ?? eventType;
      await apiPut(`/api/prs/${repoId}/${prNumber}/draft-summary`, {
        summaryBody: nextBody,
        eventType: nextEvent,
      });
      return { nextBody, nextEvent };
    },
    onSuccess: ({ nextBody, nextEvent }) => {
      setError(null);
      onSummaryChanged(nextBody, nextEvent);
      setSavedAt(new Date().toLocaleTimeString(lang === 'zh' ? 'zh-CN' : 'en-US'));
    },
    onError: (err: Error) => setError(err.message || tr('Failed to save draft', '保存草稿失败')),
  });

  const discuss = useMutation({
    mutationFn: async (instruction: string) => {
      const trimmed = instruction.trim();
      if (!trimmed) return;
      setError(null);
      const historyPayload = chatTurns.map((t) => ({ role: t.role, content: t.content }));
      const userTurn: ChatTurn = { id: `u-${Date.now()}`, role: 'user', content: trimmed };
      setChatTurns((prev) => [...prev, userTurn]);
      setChatStreaming('');
      let streamed = '';
      let replyText: string | null = null;
      let revision: { summaryBody: string; eventType?: ReviewEventType } | null = null;
      try {
        await consumeSsePost(`/api/prs/${repoId}/${prNumber}/summarize-review`, {
          eventType,
          instruction: trimmed,
          currentSummary: body,
          history: historyPayload,
        }, {
          onEvent: (event) => {
            if (event.type === 'text_delta') {
              streamed += event.delta;
              setChatStreaming(streamed);
            } else if (event.type === 'review_summary') {
              replyText = event.replyContent ?? streamed;
              revision = event.suggestedRevision ?? null;
            } else if (event.type === 'error') {
              setError(event.message);
            }
          },
          onError: (err) => setError(err.message),
        });
        const finalReply = (replyText ?? streamed).trim();
        if (finalReply || revision) {
          setChatTurns((prev) => [
            ...prev,
            {
              id: `a-${Date.now()}`,
              role: 'assistant',
              content:
                finalReply ||
                tr('Generated a revised summary based on your request:', '已根据你的要求生成修订后的总评：'),
              suggestedRevision: revision,
            },
          ]);
        }
      } finally {
        setChatStreaming(null);
      }
    },
  });

  const applyChatRevision = async (
    turnId: string,
    rev: { summaryBody: string; eventType?: ReviewEventType },
  ) => {
    const nextEvent = rev.eventType ?? eventType;
    setBody(rev.summaryBody);
    setEventType(nextEvent);
    setAppliedTurnId(turnId);
    await save.mutateAsync({ summaryBody: rev.summaryBody, nextEvent });
  };

  const handleProceedPublish = async () => {
    await save.mutateAsync({ summaryBody: body, nextEvent: eventType });
    onProceedToPublish?.();
  };

  return (
    <Modal title={tr('Summarize All Comments & Review Verdict', '总结所有意见与评审结论')} onClose={onClose} width="940px">
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-[minmax(0,1.2fr)_minmax(300px,0.9fr)]">
        {/* 左栏：评审结论 + 总评正文 */}
        <div className="flex min-w-0 flex-col">
          <p className="mb-2.5 text-xs text-slate-500">
            {lang === 'zh' ? (
              <>
                汇总已勾选的 <span className="text-[#8db2ff]">{selectedCount}</span> 条检视意见，确定 Review
                结论并撰写顶层总评（Review Body）。
              </>
            ) : (
              <>
                Synthesize <span className="text-[#8db2ff]">{selectedCount}</span> selected review comment(s),
                choose a verdict, and draft the top-level Review Body.
              </>
            )}
          </p>

          {/* Review 结论选择（Comment / Request Changes / Approve / Pending Draft） */}
          <div className="mb-3">
            <p className="mb-1.5 text-[11px] font-medium text-slate-400">
              {tr('Review Verdict', 'Review 结论')}
            </p>
            <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-4">
              {VERDICT_OPTIONS.map((opt) => (
                <button
                  key={opt.value}
                  type="button"
                  onClick={() => {
                    setEventType(opt.value);
                    markDirty();
                  }}
                  className={cn(
                    'rounded-md border px-2 py-1.5 text-left transition-colors',
                    eventType === opt.value
                      ? opt.activeClass
                      : 'border-[#2a3247] bg-[#0f1420] text-slate-400 hover:border-[#3d4a6b] hover:text-slate-200',
                  )}
                >
                  <div className="text-xs font-medium">{opt.label}</div>
                  <div className="text-[10px] opacity-75">{tr(opt.descEn, opt.descZh)}</div>
                </button>
              ))}
            </div>
          </div>

          {error && <p className="mb-2.5 rounded bg-red-500/10 px-3 py-2 text-xs text-red-400">{error}</p>}

          <div className="mb-2 flex flex-wrap items-center gap-2">
            <button
              onClick={() => generate.mutate()}
              disabled={generating || (selectedCount === 0 && eventType !== 'APPROVE')}
              className="flex items-center gap-1.5 rounded-md bg-[#3b62d9] px-3 py-1.5 text-xs font-medium text-white hover:bg-[#4a72e8] disabled:opacity-50"
            >
              {generating ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Sparkles className="h-3.5 w-3.5" />}
              {generating
                ? tr('Generating...', '生成中...')
                : body
                  ? tr('Regenerate with AI', 'AI 重新总结')
                  : tr('Generate with AI', 'AI 生成总结')}
            </button>
            <div className="flex rounded-md border border-[#2a3247] p-0.5 text-[11px]">
              <button
                type="button"
                onClick={() => setPreviewMode(false)}
                className={cn('rounded px-2 py-0.5', !previewMode ? 'bg-[#263145] text-white' : 'text-slate-400')}
              >
                {tr('Edit', '编辑')}
              </button>
              <button
                type="button"
                onClick={() => setPreviewMode(true)}
                className={cn('rounded px-2 py-0.5', previewMode ? 'bg-[#263145] text-white' : 'text-slate-400')}
              >
                {tr('Preview', '预览')}
              </button>
            </div>
            {body && (
              <button
                type="button"
                onClick={() => {
                  setBody('');
                  markDirty();
                }}
                className="ml-auto flex items-center gap-1 text-xs text-slate-500 hover:text-red-400"
              >
                <Trash2 className="h-3 w-3" /> {tr('Clear', '清空')}
              </button>
            )}
          </div>

          {previewMode ? (
            <div className="h-[260px] overflow-y-auto rounded-md border border-[#2a3247] bg-[#0f1420] p-3">
              {body.trim() ? (
                <Markdown className="text-slate-200">{body}</Markdown>
              ) : (
                <p className="text-xs text-slate-600">{tr('(No summary yet)', '（暂无总评内容）')}</p>
              )}
            </div>
          ) : (
            <textarea
              value={body}
              onChange={(e) => {
                setBody(e.target.value);
                markDirty();
              }}
              rows={11}
              placeholder={
                selectedCount === 0 && eventType !== 'APPROVE'
                  ? tr(
                      'No inline comments selected: write a summary manually, or switch verdict to Approve to let AI generate an LGTM summary…',
                      '尚未勾选行内意见：可手动撰写总评，或将上方结论切为 Approve 让 AI 生成 LGTM 总结…',
                    )
                  : tr('Write manually, or click "Generate with AI" above…', '手动撰写，或点击上方「AI 生成总结」…')
              }
              className="mono h-[260px] w-full resize-none rounded-md border border-[#2a3247] bg-[#0f1420] px-3 py-2 text-[13px] text-slate-200 outline-none focus:border-[#4a6dd6]"
            />
          )}

          {/* 底部保存反馈与操作栏 */}
          <div className="mt-3 flex flex-wrap items-center gap-2">
            {savedAt && (
              <span className="flex items-center gap-1 text-xs text-emerald-400">
                <Check className="h-3.5 w-3.5" /> {tr('Draft saved ({time})', '已保存草稿（{time}）', { time: savedAt })}
              </span>
            )}
            <div className="ml-auto flex items-center gap-2">
              <button
                type="button"
                onClick={onClose}
                className="rounded-md px-3 py-1.5 text-xs text-slate-400 hover:text-slate-200"
              >
                {tr('Close', '关闭')}
              </button>
              <button
                type="button"
                onClick={() => save.mutate(undefined)}
                disabled={save.isPending}
                className={cn(
                  'flex items-center gap-1 rounded-md border px-3 py-1.5 text-xs font-medium transition-colors disabled:opacity-50',
                  savedAt
                    ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
                    : 'border-[#3b62d9] bg-[#1a2540] text-[#93c5fd] hover:bg-[#233258]',
                )}
              >
                {save.isPending ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : savedAt ? (
                  <Check className="h-3.5 w-3.5" />
                ) : null}
                {save.isPending
                  ? tr('Saving...', '保存中...')
                  : savedAt
                    ? tr('Draft Saved', '已保存草稿')
                    : tr('Save Draft', '保存总结草稿')}
              </button>
              {onProceedToPublish && (
                <button
                  type="button"
                  onClick={() => void handleProceedPublish()}
                  disabled={save.isPending}
                  className="flex items-center gap-1 rounded-md bg-[#3b62d9] px-3.5 py-1.5 text-xs font-medium text-white hover:bg-[#4a72e8] disabled:opacity-50"
                >
                  {tr('Proceed to Publish', '去发布 Review')} <ArrowRight className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
          </div>
        </div>

        {/* 右栏：与 AI 讨论 / 调整总评与结论 */}
        <div className="flex h-[460px] min-w-0 flex-col rounded-lg border border-[#2a3247] bg-[#0f1420]">
          <div className="flex shrink-0 items-center gap-1.5 border-b border-[#2a3247] px-3 py-2 text-xs font-medium text-slate-300">
            <MessageSquare className="h-3.5 w-3.5 text-[#8db2ff]" />
            {tr('Discuss & Refine Summary with AI', '与 AI 讨论并打磨总评')}
          </div>

          <div className="min-h-0 flex-1 space-y-2.5 overflow-y-auto p-3">
            {chatTurns.length === 0 && chatStreaming === null && (
              <div className="space-y-2.5 py-4">
                <p className="text-center text-xs text-slate-500">
                  {tr(
                    'Want to adjust tone, language, or verdict? Ask AI to rewrite or advise:',
                    '对总评语气、语言或 Review 结论有想法？直接让 AI 帮你改写或评估：',
                  )}
                </p>
                <div className="flex flex-wrap justify-center gap-1.5">
                  {QUICK_PROMPTS.map((q) => {
                    const label = tr(q.en, q.zh);
                    return (
                      <button
                        key={q.en}
                        type="button"
                        disabled={discuss.isPending}
                        onClick={() => discuss.mutate(label)}
                        className="rounded-full border border-[#2a3247] bg-[#141a28] px-2.5 py-1 text-[11px] text-slate-300 hover:border-[#3b62d9] hover:text-white disabled:opacity-50"
                      >
                        {label}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            {chatTurns.map((turn) => {
              const isApplied =
                appliedTurnId === turn.id ||
                Boolean(
                  turn.suggestedRevision &&
                    body === turn.suggestedRevision.summaryBody &&
                    (!turn.suggestedRevision.eventType || eventType === turn.suggestedRevision.eventType),
                );
              return (
                <div
                  key={turn.id}
                  className={cn('flex', turn.role === 'user' ? 'justify-end' : 'justify-start')}
                >
                  <div
                    className={cn(
                      'max-w-[95%] rounded-lg px-3 py-2 text-xs',
                      turn.role === 'user' ? 'bg-[#1f2b45] text-slate-200' : 'bg-[#141a28] text-slate-300',
                    )}
                  >
                    {turn.role === 'user' ? (
                      <div className="whitespace-pre-wrap">{turn.content}</div>
                    ) : (
                      <Markdown className="text-slate-300">{turn.content}</Markdown>
                    )}
                    {turn.role === 'assistant' && turn.suggestedRevision && (
                      <div className="mt-2 rounded-md border border-[#2d3b5c] bg-[#0d1220] p-2.5">
                        <div className="mb-1 flex items-center justify-between gap-2">
                          <span className="text-[11px] font-medium text-[#8db2ff]">
                            {tr('Suggested Revised Summary', '建议修订后的总评')}
                          </span>
                          {turn.suggestedRevision.eventType && (
                            <span className="rounded bg-[#1f2b45] px-1.5 py-0.5 text-[10px] text-[#93c5fd]">
                              {tr('Verdict: {verdict}', '结论：{verdict}', {
                                verdict: turn.suggestedRevision.eventType,
                              })}
                            </span>
                          )}
                        </div>
                        <div className="max-h-40 overflow-y-auto">
                          <Markdown className="text-slate-300">{turn.suggestedRevision.summaryBody}</Markdown>
                        </div>
                        <button
                          type="button"
                          disabled={isApplied || save.isPending}
                          onClick={() => void applyChatRevision(turn.id, turn.suggestedRevision!)}
                          className={cn(
                            'mt-2 flex w-full items-center justify-center gap-1 rounded-md px-2.5 py-1.5 text-[11px] font-medium transition-colors disabled:opacity-75',
                            isApplied
                              ? 'bg-emerald-500/15 text-emerald-400'
                              : 'bg-[#1f2b45] text-[#8db2ff] hover:bg-[#26345a]',
                          )}
                        >
                          {isApplied ? (
                            <>
                              <Check className="h-3 w-3" /> {tr('Applied & saved', '已应用并保存')}
                            </>
                          ) : (
                            tr('Apply revision to summary', '一键应用到左侧总评')
                          )}
                        </button>
                      </div>
                    )}
                  </div>
                </div>
              );
            })}

            {chatStreaming !== null && (
              <div className="rounded-lg bg-[#141a28] px-3 py-2 text-xs text-slate-300">
                {chatStreaming ? (
                  <div className="whitespace-pre-wrap">{chatStreaming}</div>
                ) : (
                  <span className="flex items-center gap-1.5 text-slate-400">
                    <Loader2 className="h-3 w-3 animate-spin" /> {tr('AI is thinking...', 'AI 思考中...')}
                  </span>
                )}
              </div>
            )}
            <div ref={chatEndRef} />
          </div>

          <div className="shrink-0 border-t border-[#2a3247] p-2.5">
            <div className="flex gap-1.5">
              <textarea
                value={chatInput}
                onChange={(e) => setChatInput(e.target.value)}
                onKeyDown={(e) => {
                  if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && chatInput.trim() && !discuss.isPending) {
                    discuss.mutate(chatInput.trim());
                    setChatInput('');
                  }
                }}
                rows={2}
                placeholder={tr(
                  'e.g. Make it more concise / Should this be Request Changes? (⌘+Enter)',
                  '如：改成英文 / 结论选 RC 合适吗？(⌘+Enter)',
                )}
                className="min-w-0 flex-1 resize-none rounded-md border border-[#2a3247] bg-[#141a28] px-2.5 py-1.5 text-xs text-slate-200 outline-none placeholder:text-slate-600 focus:border-[#4a6dd6]"
              />
              <button
                type="button"
                disabled={!chatInput.trim() || discuss.isPending}
                onClick={() => {
                  discuss.mutate(chatInput.trim());
                  setChatInput('');
                }}
                className="flex shrink-0 items-center justify-center rounded-md bg-[#3b62d9] px-3 text-white hover:bg-[#4a72e8] disabled:opacity-50"
                title={tr('Send', '发送')}
              >
                <Send className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>
        </div>
      </div>
    </Modal>
  );
}
