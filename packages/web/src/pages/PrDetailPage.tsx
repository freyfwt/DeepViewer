import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import {
  ArrowLeft,
  BookOpen,
  ListTree,
  Sparkles,
  SearchCode,
  FileText,
  RotateCcw,
  ChevronDown,
  ChevronRight,
  ChevronsUpDown,
  Minimize2,
  X,
  Loader2,
  CheckCircle2,
  Zap,
  Layers,
  ShieldCheck,
  SkipForward,
} from 'lucide-react';
import type {
  DiffFile,
  FileExplanation,
  FileReview,
  PrDetailMeta,
  ReviewComment,
  ReviewMode,
  RemotePrComment,
  CommentSeverity,
  TaskTraceEntry,
} from '@deepviewer/shared';
import { api, apiDelete, apiPost, cancelTask, consumeSseGet, consumeSsePost } from '../lib/api.js';
import { qk } from '../lib/query-keys.js';
import {
  useWorkbenchStore,
  applyTaskEvent,
  DEFAULT_DIFF_SPLIT_RATIO,
  MIN_DIFF_SPLIT_RATIO,
  MAX_DIFF_SPLIT_RATIO,
  type DraftLineSelection,
  type RunningTask,
} from '../stores/workbench.store.js';
import { DiffViewer } from '../components/diff/DiffViewer.js';
import { FileCardsColumn } from '../components/cards/FileCardsColumn.js';
import { TaskTraceDrawer } from '../components/cards/ReviewTracePanel.js';
import { CommentDiscussionDrawer } from '../components/drawer/CommentDiscussionDrawer.js';
import { ContextDiscussionDrawer } from '../components/drawer/ContextDiscussionDrawer.js';
import { ReviewSummaryModal } from '../components/modals/ReviewSummaryModal.js';
import { PublishReviewModal } from '../components/modals/PublishReviewModal.js';
import { cn, SEVERITY_META, FILE_STATUS_META } from '../components/ui/base.js';
import { useI18n, severityLabel, formatDateTime } from '../i18n';

interface DiffResponse {
  headSha: string;
  mergeBaseSha: string;
  files: DiffFile[];
  explanations: FileExplanation[];
  fileReviews: FileReview[];
  comments: ReviewComment[];
}

interface OverviewResponse {
  meta: PrDetailMeta;
  remoteComments: RemotePrComment[];
  draftSummary: string;
  draftEventType?: 'COMMENT' | 'APPROVE' | 'REQUEST_CHANGES' | 'PENDING_DRAFT' | null;
}

interface TaskOutcome {
  taskId: string;
  kind: string;
  status: 'done' | 'error' | 'cancelled';
  message: string;
  startedAt: number;
  finishedAt: number;
  durationMs: number;
}

export function PrDetailPage() {
  const { repoId, prNumber: prNumberStr } = useParams<{ repoId: string; prNumber: string }>();
  const prNumber = Number(prNumberStr);
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [searchParams] = useSearchParams();
  const initialFile = searchParams.get('file');
  const { lang, tr } = useI18n();

  const store = useWorkbenchStore();
  const diffLayout = useWorkbenchStore((s) => s.diffLayout);
  const setDiffLayout = useWorkbenchStore((s) => s.setDiffLayout);
  const viewFilter = useWorkbenchStore((s) => s.viewFilter);
  const setViewFilter = useWorkbenchStore((s) => s.setViewFilter);
  const severityFilter = useWorkbenchStore((s) => s.severityFilter);
  const setSeverityFilter = useWorkbenchStore((s) => s.setSeverityFilter);
  const fileOrderMode = useWorkbenchStore((s) => s.fileOrderMode);
  const setFileOrderMode = useWorkbenchStore((s) => s.setFileOrderMode);
  const fileDrawerOpen = useWorkbenchStore((s) => s.fileDrawerOpen);
  const setFileDrawerOpen = useWorkbenchStore((s) => s.setFileDrawerOpen);
  const activeAnchor = useWorkbenchStore((s) => s.activeAnchor);
  const setActiveAnchor = useWorkbenchStore((s) => s.setActiveAnchor);
  const draftLineSelection = useWorkbenchStore((s) => s.draftLineSelection);
  const setDraftLineSelection = useWorkbenchStore((s) => s.setDraftLineSelection);
  const activeDiscussionCommentId = useWorkbenchStore((s) => s.activeDiscussionCommentId);
  const setActiveDiscussionCommentId = useWorkbenchStore((s) => s.setActiveDiscussionCommentId);
  const activeContextDiscussion = useWorkbenchStore((s) => s.activeContextDiscussion);
  const setActiveContextDiscussion = useWorkbenchStore((s) => s.setActiveContextDiscussion);
  const setRunningTask = useWorkbenchStore((s) => s.setRunningTask);
  const updateRunningTask = useWorkbenchStore((s) => s.updateRunningTask);

  const [summaryModalOpen, setSummaryModalOpen] = useState(false);
  const [publishModalOpen, setPublishModalOpen] = useState(false);
  const [ignoredExpanded, setIgnoredExpanded] = useState(false);
  const [collapsedFiles, setCollapsedFiles] = useState<Set<string>>(new Set());
  const [draftSummary, setDraftSummary] = useState<string | null>(null);
  const [draftEventType, setDraftEventType] = useState<
    'COMMENT' | 'APPROVE' | 'REQUEST_CHANGES' | 'PENDING_DRAFT' | null
  >(null);
  const [pageError, setPageError] = useState<string | null>(null);

  const diffQuery = useQuery({
    queryKey: qk.prDiff(repoId ?? '', prNumber),
    queryFn: () => api<DiffResponse>(`/api/prs/${repoId}/${prNumber}/diff`),
    enabled: Boolean(repoId),
  });
  const overviewQuery = useQuery({
    queryKey: qk.prOverview(repoId ?? '', prNumber),
    queryFn: () => api<OverviewResponse>(`/api/prs/${repoId}/${prNumber}`),
    enabled: Boolean(repoId),
  });
  const outcomesQuery = useQuery({
    queryKey: ['pr-task-outcomes', repoId ?? '', prNumber],
    queryFn: () => api<TaskOutcome[]>(`/api/prs/${repoId}/${prNumber}/task-outcomes`),
    enabled: Boolean(repoId && Number.isInteger(prNumber)),
  });

  const diff = diffQuery.data;
  const meta = overviewQuery.data?.meta;
  const remoteComments = overviewQuery.data?.remoteComments ?? [];
  const currentDraftSummary = draftSummary ?? overviewQuery.data?.draftSummary ?? '';

  // 从概览页「建议阅读顺序」带 ?file= 跳转时，自动展开并滚动定位到目标文件
  useEffect(() => {
    if (!initialFile || !diff) return;
    setCollapsedFiles((prev) => {
      if (!prev.has(initialFile)) return prev;
      const next = new Set(prev);
      next.delete(initialFile);
      return next;
    });
    setActiveAnchor({ filePath: initialFile, side: 'RIGHT', startLine: null, endLine: null });
    const timer = setTimeout(() => {
      document
        .getElementById(`file-section-${CSS.escape(initialFile)}`)
        ?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }, 50);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialFile, Boolean(diff)]);

  // 文件排序：建议阅读顺序 / 文件树（目录字典序）
  const orderedFiles = useMemo(() => {
    if (!diff) return [];
    const visible = diff.files.filter((f) => !f.isIgnored);
    const ignored = diff.files.filter((f) => f.isIgnored);
    void ignored;
    if (fileOrderMode === 'file_tree') {
      return [...visible].sort((a, b) => a.path.localeCompare(b.path));
    }
    // reading_order：用概览页 summaries 的 readingOrder（若存在），否则保持 diff 顺序
    const summaries = (overviewQuery.data as unknown as {
      summaries?: Record<string, { readingOrder?: Array<{ filePath: string }> }>;
    })?.summaries;
    const order = Object.values(summaries ?? {})
      .flatMap((s) => s?.readingOrder ?? [])
      .map((r) => r.filePath);
    if (order.length === 0) return visible;
    const rank = new Map(order.map((p, i) => [p, i]));
    return [...visible].sort(
      (a, b) => (rank.get(a.path) ?? 9999) - (rank.get(b.path) ?? 9999),
    );
  }, [diff, fileOrderMode, overviewQuery.data]);

  const ignoredFiles = diff?.files.filter((f) => f.isIgnored) ?? [];

  const isFiltered = viewFilter !== 'all' || severityFilter !== 'all';
  const visibleFiles = useMemo(() => {
    if (!diff || !isFiltered) return orderedFiles;
    const matchSeverity = (c: ReviewComment) =>
      severityFilter === 'all' || c.severity === severityFilter;
    return orderedFiles.filter((file) => {
      const fileExps = diff.explanations.filter(
        (e) => e.filePath === file.path && e.status === 'completed' && e.blocks.length > 0,
      );
      const fileComments = diff.comments.filter((c) => c.filePath === file.path);
      if (viewFilter === 'explanations') return fileExps.length > 0;
      if (viewFilter === 'reviews') return fileComments.some(matchSeverity);
      if (viewFilter === 'selected') {
        return fileComments.some(
          (c) => c.selectedForPublish && !c.isOutdated && !c.publishedReviewId && matchSeverity(c),
        );
      }
      // viewFilter === 'all' 但选了 severityFilter
      return fileComments.some(matchSeverity);
    });
  }, [diff, isFiltered, orderedFiles, viewFilter, severityFilter]);

  const selectedComments = diff?.comments.filter(
    (c) => c.selectedForPublish && !c.isOutdated && !c.publishedReviewId,
  ) ?? [];
  const inferredEventType: 'COMMENT' | 'APPROVE' | 'REQUEST_CHANGES' | 'PENDING_DRAFT' =
    selectedComments.some((c) => c.severity === 'blocker' || c.severity === 'bug')
      ? 'REQUEST_CHANGES'
      : 'COMMENT';
  const currentDraftEventType =
    draftEventType ?? overviewQuery.data?.draftEventType ?? inferredEventType;

  // ---------- AI 任务（导读 / 检视，彼此独立可取消） ----------

  const updateDiffCache = (updater: (old: DiffResponse) => DiffResponse) => {
    queryClient.setQueryData<DiffResponse>(qk.prDiff(repoId ?? '', prNumber), (old) =>
      old ? updater(old) : old,
    );
  };

  const runExplain = async (opts: { force?: boolean; filePaths?: string[] }) => {
    setPageError(null);
    const controller = new AbortController();
    setRunningTask('explain', {
      message: tr('Preparing walkthrough...', '准备导读...'),
      current: 0,
      total: 0,
      abortController: controller,
    });
    try {
      await consumeSsePost(
        `/api/prs/${repoId}/${prNumber}/explain`,
        { force: opts.force ?? false, filePaths: opts.filePaths },
        {
          onEvent: (event) => {
            applyTaskEvent('explain', event, { setRunningTask, updateRunningTask }, controller);
            if (event.type === 'file_explanation') {
              // 原地热更新防闪烁
              updateDiffCache((old) => {
                const rest = old.explanations.filter(
                  (e) => e.filePath !== event.explanation.filePath,
                );
                return { ...old, explanations: [...rest, event.explanation] };
              });
            } else if (event.type === 'error') {
              setPageError(event.message);
            }
          },
          onError: (err) => setPageError(err.message),
        },
        controller.signal,
      );
    } finally {
      setRunningTask('explain', null);
      void outcomesQuery.refetch();
    }
  };

  const runReview = async (opts: {
    filePaths?: string[];
    mode?: ReviewMode;
    clearPreviousAi?: boolean;
    force?: boolean;
  }) => {
    setPageError(null);
    if (opts.clearPreviousAi) {
      // 同步清除本地缓存中未发布的旧 AI 意见与旧检视状态，避免新旧混排
      updateDiffCache((old) => ({
        ...old,
        fileReviews: [],
        comments: old.comments.filter((c) => !(c.source === 'ai' && !c.publishedReviewId)),
      }));
    }
    const controller = new AbortController();
    setRunningTask('review', {
      message: tr('Preparing code review...', '准备检视...'),
      current: 0,
      total: 0,
      abortController: controller,
    });
    try {
      await consumeSsePost(
        `/api/prs/${repoId}/${prNumber}/review`,
        {
          filePaths: opts.filePaths,
          mode: opts.mode,
          clearPreviousAi: opts.clearPreviousAi,
          force: opts.force,
        },
        {
          onEvent: (event) => {
            applyTaskEvent('review', event, { setRunningTask, updateRunningTask }, controller);
            if (event.type === 'review_comment') {
              updateDiffCache((old) => ({
                ...old,
                comments: [...old.comments, event.comment],
              }));
            } else if (event.type === 'file_review') {
              updateDiffCache((old) => {
                const prev = old.fileReviews ?? [];
                const rest = prev.filter((r) => r.filePath !== event.review.filePath);
                return { ...old, fileReviews: [...rest, event.review] };
              });
            } else if (event.type === 'error') {
              setPageError(event.message);
            }
          },
          onError: (err) => setPageError(err.message),
        },
        controller.signal,
      );
    } finally {
      setRunningTask('review', null);
      void outcomesQuery.refetch();
      void queryClient.invalidateQueries({ queryKey: qk.prDiff(repoId ?? '', prNumber) });
    }
  };

  // ---------- 人工划行新建意见 ----------

  const [commentForm, setCommentForm] = useState<{
    severity: CommentSeverity;
    title: string;
    body: string;
  }>({ severity: 'suggestion', title: '', body: '' });

  const submitManualComment = async () => {
    if (!draftLineSelection || !commentForm.title.trim()) return;
    const created = await apiPost<ReviewComment>(`/api/prs/${repoId}/${prNumber}/comments`, {
      filePath: draftLineSelection.filePath,
      side: draftLineSelection.side,
      startLine: draftLineSelection.startLine,
      endLine: draftLineSelection.endLine,
      severity: commentForm.severity,
      title: commentForm.title.trim(),
      body: commentForm.body,
    });
    updateDiffCache((old) => ({ ...old, comments: [...old.comments, created] }));
    setDraftLineSelection(null);
    setCommentForm({ severity: 'suggestion', title: '', body: '' });
  };

  const deleteComment = async (id: string) => {
    await apiDelete(`/api/comments/${id}`);
    updateDiffCache((old) => ({ ...old, comments: old.comments.filter((c) => c.id !== id) }));
  };

  const updateCommentInCache = (updated: ReviewComment) => {
    updateDiffCache((old) => ({
      ...old,
      comments: old.comments.map((c) => (c.id === updated.id ? updated : c)),
    }));
  };

  // 页面刷新或切回时，自动探测并重连该 PR 仍在后台运行的任务（sync / explain / review）
  useEffect(() => {
    if (!repoId || !Number.isInteger(prNumber)) return;
    let unmounted = false;
    const controllers: AbortController[] = [];

    void api<
      Array<{
        taskId: string;
        kind: string;
        message: string;
        current: number;
        total: number;
        startedAt?: number;
        lastToolCall?: string;
        traces?: TaskTraceEntry[];
        latestReasoning?: string;
        reasoningByFile?: Record<string, string>;
      }>
    >(`/api/prs/${repoId}/${prNumber}/tasks`)
      .then((activeTasks) => {
        if (unmounted) return;
        for (const t of activeTasks) {
          if (t.kind !== 'sync' && t.kind !== 'explain' && t.kind !== 'review') continue;
          const kind = t.kind;
          if (useWorkbenchStore.getState().runningTasks[kind]?.taskId === t.taskId) continue;

          const controller = new AbortController();
          controllers.push(controller);
          setRunningTask(kind, {
            taskId: t.taskId,
            message: t.message,
            current: t.current,
            total: t.total,
            startedAt: t.startedAt,
            lastToolCall: t.lastToolCall,
            traces: t.traces ?? [],
            latestReasoning: t.latestReasoning ?? '',
            reasoningByFile: t.reasoningByFile ?? {},
            abortController: controller,
          });

          void consumeSseGet(
            `/api/tasks/${encodeURIComponent(t.taskId)}/stream`,
            {
              onEvent: (event) => {
                if (unmounted) return;
                applyTaskEvent(kind, event, { setRunningTask, updateRunningTask }, controller);
                if (event.type === 'file_explanation') {
                  updateDiffCache((old) => {
                    const rest = old.explanations.filter(
                      (e) => e.filePath !== event.explanation.filePath,
                    );
                    return { ...old, explanations: [...rest, event.explanation] };
                  });
                } else if (event.type === 'file_review') {
                  updateDiffCache((old) => {
                    const prev = old.fileReviews ?? [];
                    const rest = prev.filter((r) => r.filePath !== event.review.filePath);
                    return { ...old, fileReviews: [...rest, event.review] };
                  });
                } else if (event.type === 'review_comment') {
                  updateDiffCache((old) => {
                    if (old.comments.some((c) => c.id === event.comment.id)) return old;
                    return { ...old, comments: [...old.comments, event.comment] };
                  });
                } else if (event.type === 'error') {
                  setPageError(event.message);
                }
              },
            },
            controller.signal,
          ).finally(() => {
            if (unmounted) return;
            if (useWorkbenchStore.getState().runningTasks[kind]?.taskId === t.taskId) {
              setRunningTask(kind, null);
            }
            void queryClient.invalidateQueries({ queryKey: qk.prDiff(repoId, prNumber) });
            void queryClient.invalidateQueries({ queryKey: qk.prOverview(repoId, prNumber) });
            void outcomesQuery.refetch();
          });
        }
      })
      .catch(() => {});

    return () => {
      unmounted = true;
      // 仅断开本页面监听流，不取消后端后台任务
      for (const c of controllers) c.abort();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [repoId, prNumber]);

  const runningExplain = useWorkbenchStore((s) => s.runningTasks['explain']);
  const runningReview = useWorkbenchStore((s) => s.runningTasks['review']);
  const runningSync = useWorkbenchStore((s) => s.runningTasks['sync']);
  const visibleOutcomes = (outcomesQuery.data ?? []).filter((o) => {
    if (o.kind === 'review' && runningReview) return false;
    if (o.kind === 'explain' && runningExplain) return false;
    return o.kind === 'review' || o.kind === 'explain';
  });

  const discussedComment = diff?.comments.find((c) => c.id === activeDiscussionCommentId) ?? null;

  if (diffQuery.isLoading || overviewQuery.isLoading) {
    return (
      <div className="flex h-full items-center justify-center text-sm text-slate-500">
        {tr('Loading workbench data...', '加载工作台数据...')}
      </div>
    );
  }
  if (diffQuery.isError || !diff || !meta) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 p-8">
        <p className="text-sm text-red-400">
          {(diffQuery.error as Error)?.message ?? tr('Failed to load', '加载失败')}
        </p>
        <button
          className="rounded-md border border-[#2a3247] px-3 py-1.5 text-sm text-slate-300"
          onClick={() => diffQuery.refetch()}
        >
          {tr('Retry', '重试')}
        </button>
      </div>
    );
  }

  return (
    <div className="relative flex h-full flex-col overflow-hidden">
      {/* 顶部 Sticky PR 级导航栏 56px */}
      <div className="flex h-14 shrink-0 items-center gap-2 border-b border-[#1e2536] bg-[#10141d] px-4">
        <button
          onClick={() => navigate(`/repos/${repoId}/pr/${prNumber}`)}
          className="flex shrink-0 items-center gap-1 whitespace-nowrap rounded-md px-2 py-1 text-[13px] text-slate-400 hover:bg-[#1b2334] hover:text-slate-200"
        >
          <ArrowLeft className="h-4 w-4" /> {tr('PR Overview', '概览')}
        </button>
        <span
          title={`#${prNumber} ${meta.title}`}
          className="mono min-w-0 flex-1 truncate text-[13px] text-slate-300"
        >
          #{prNumber} {meta.title}
        </span>
        {(!meta.worktreeReady || diff.headSha !== meta.headSha) && (
          <button
            disabled={Boolean(runningSync)}
            onClick={async () => {
              const controller = new AbortController();
              setRunningTask('sync', {
                message: tr('Syncing latest commits...', '正在同步最新提交...'),
                current: 0,
                total: 3,
                abortController: controller,
              });
              await consumeSsePost(
                `/api/prs/${repoId}/${prNumber}/sync`,
                { force: true },
                {
                  onEvent: (event) => {
                    applyTaskEvent('sync', event, { setRunningTask, updateRunningTask }, controller);
                    if (event.type === 'error') setPageError(event.message);
                  },
                  onError: (err) => setPageError(err.message),
                },
                controller.signal,
              );
              setRunningTask('sync', null);
              void queryClient.invalidateQueries({ queryKey: qk.prDiff(repoId ?? '', prNumber) });
              void queryClient.invalidateQueries({ queryKey: qk.prOverview(repoId ?? '', prNumber) });
            }}
            className="shrink-0 whitespace-nowrap rounded bg-amber-500/15 px-2 py-0.5 text-[11px] text-amber-400 hover:bg-amber-500/25 disabled:opacity-50"
          >
            {runningSync ? tr('Syncing...', '同步中...') : tr('New commits · Sync', '有新提交 · 同步')}
          </button>
        )}
        {meta.worktreeReady && diff.headSha === meta.headSha && meta.localStatus.hasNewCommits && (
          <span
            title={tr(
              'Local code is up to date ({latest}), while existing AI analysis is based on an older commit ({cached}); click the AI buttons on the right to refresh on the latest code',
              '本地代码已是最新 {latest}，已有 AI 分析基于旧提交 {cached}；点击右侧 AI 按钮可按最新代码更新',
              {
                latest: meta.headSha.slice(0, 8),
                cached: meta.localStatus.cachedHeadSha?.slice(0, 8) ?? '',
              },
            )}
            className="hidden shrink-0 whitespace-nowrap rounded bg-amber-500/10 px-2 py-0.5 text-[11px] text-amber-400/90 lg:inline"
          >
            {tr('Up to date · Analysis outdated', '代码已最新 · 旧分析待更新')}
          </span>
        )}
        {meta.worktreeReady && (
          <span className="mono hidden shrink-0 whitespace-nowrap rounded bg-emerald-500/10 px-2 py-0.5 text-[11px] text-emerald-500 xl:inline">
            {diff.headSha.slice(0, 8)}
          </span>
        )}

        {/* 文件目录开关 */}
        <button
          onClick={() => setFileDrawerOpen(!fileDrawerOpen)}
          className="flex shrink-0 items-center gap-1 whitespace-nowrap rounded-md border border-[#2a3247] px-2.5 py-1 text-[13px] text-slate-300 hover:border-[#3d4a6b]"
        >
          <ListTree className="h-3.5 w-3.5" />
          {isFiltered
            ? tr('{visible}/{total} files', '{visible}/{total} 文件', {
                visible: visibleFiles.length,
                total: orderedFiles.length,
              })
            : tr('{total} files', '{total} 文件', { total: orderedFiles.length })}
        </button>

        {/* 视图过滤 */}
        <div className="flex shrink-0 whitespace-nowrap rounded-md border border-[#2a3247] p-0.5 text-xs">
          {(
            [
              ['all', tr('All', '全部')],
              ['explanations', tr('Walkthrough', '仅导读')],
              ['reviews', tr('Review', '仅检视')],
              ['selected', tr('Selected ({n})', '已勾选({n})', { n: selectedComments.length })],
            ] as Array<[typeof viewFilter, string]>
          ).map(([value, label]) => (
            <button
              key={value}
              onClick={() => setViewFilter(value)}
              className={cn('whitespace-nowrap rounded px-2 py-1', viewFilter === value ? 'bg-[#263145] text-white' : 'text-slate-400')}
            >
              {label}
            </button>
          ))}
        </div>
        <select
          value={severityFilter}
          onChange={(e) => setSeverityFilter(e.target.value as CommentSeverity | 'all')}
          className="shrink-0 rounded-md border border-[#2a3247] bg-[#0f1420] px-2 py-1 text-xs text-slate-300"
        >
          <option value="all">{tr('All Severities', '全部级别')}</option>
          {Object.keys(SEVERITY_META).map((key) => (
            <option key={key} value={key}>
              {severityLabel(key as CommentSeverity, lang)}
            </option>
          ))}
        </select>

        {/* Diff 模式 */}
        <div className="flex shrink-0 whitespace-nowrap rounded-md border border-[#2a3247] p-0.5 text-xs">
          {(['unified', 'split'] as const).map((mode) => (
            <button
              key={mode}
              onClick={() => setDiffLayout(mode)}
              className={cn('rounded px-2 py-1 capitalize', diffLayout === mode ? 'bg-[#263145] text-white' : 'text-slate-400')}
            >
              {mode === 'unified' ? 'Unified' : 'Split'}
            </button>
          ))}
        </div>

        {/* 两个独立 AI 按钮（固定紧凑宽度，绝不撑爆导航栏） */}
        <div className="flex shrink-0 items-center gap-2">
          <AiTaskButton
            icon={<BookOpen className="h-3.5 w-3.5" />}
            label={tr('AI Code Walkthrough', 'AI 代码导读')}
            runningLabel={tr('Walkthrough', '导读中')}
            running={runningExplain}
            onStart={() => void runExplain({})}
            onForce={() => void runExplain({ force: true })}
            onCancel={() => cancelTask(runningExplain)}
          />
          <AiTaskButton
            icon={<SearchCode className="h-3.5 w-3.5" />}
            label={tr('AI Code Review', 'AI 代码检视')}
            runningLabel={tr('Reviewing', '检视中')}
            running={runningReview}
            onStart={() => void runReview({})}
            onForce={() => void runReview({ clearPreviousAi: true })}
            onCancel={() => cancelTask(runningReview)}
            extraMenuItems={[
              {
                icon: <Layers className="h-3.5 w-3.5 text-[#8db2ff]" />,
                label: tr('Smart Tiered Review', '智能分层检视（推荐）'),
                description: tr('Auto-triage core, fast-scan peripheral, skip noise', '自动分诊：核心深审 · 外围极速 · 低风险跳过'),
                onClick: () => void runReview({ mode: 'smart' }),
              },
              {
                icon: <Zap className="h-3.5 w-3.5 text-amber-400" />,
                label: tr('Focused Review (Fast)', '聚焦检视（大 PR 极速）'),
                description: tr('On-demand exploration for P0/P1 bugs in 1–3 min', '全局按需拉 Diff，1–3 分钟直抓高危缺陷'),
                onClick: () => void runReview({ mode: 'focused' }),
              },
              {
                icon: <ShieldCheck className="h-3.5 w-3.5 text-emerald-400" />,
                label: tr('Thorough Full Review', '彻底全量检视（不跳过）'),
                description: tr('Cover every non-ignored file including skipped ones', '逐文件全覆盖，补审已跳过文件'),
                onClick: () => void runReview({ mode: 'thorough' }),
              },
            ]}
          />
        </div>
      </div>

      {/* 运行中 AI 任务进度与跨文件工具调用轨迹条（独立占行，宽敞展示，不挤压导航栏） */}
      {(runningSync || runningExplain || runningReview) && (
        <div className="shrink-0 space-y-1 border-b border-[#1e2536] bg-[#121928] px-4 py-2 text-xs">
          {runningSync && (
            <RunningTaskBanner
              label={tr('Sync Repo', '同步仓库')}
              running={runningSync}
              onCancel={() => cancelTask(runningSync)}
            />
          )}
          {runningExplain && (
            <RunningTaskBanner
              label={tr('AI Code Walkthrough', 'AI 代码导读')}
              running={runningExplain}
              onCancel={() => cancelTask(runningExplain)}
            />
          )}
          {runningReview && (
            <RunningTaskBanner
              label={tr('AI Code Review', 'AI 代码检视')}
              running={runningReview}
              onCancel={() => cancelTask(runningReview)}
            />
          )}
        </div>
      )}

      {/* 最近一次完成的导读/检视结果摘要条（刷新后仍可确认是否全部跑完或中途报错） */}
      {visibleOutcomes.length > 0 && (
        <div className="shrink-0 space-y-1 border-b border-[#1e2536] bg-[#101624] px-4 py-1.5 text-xs">
          {visibleOutcomes.map((o) => {
            const label =
              o.kind === 'review'
                ? tr('AI Code Review', 'AI 代码检视')
                : tr('AI Code Walkthrough', 'AI 代码导读');
            const sec = Math.round(o.durationMs / 1000);
            const dur = sec >= 60 ? `${Math.floor(sec / 60)}m${sec % 60}s` : `${sec}s`;
            const badgeCls =
              o.status === 'done'
                ? 'bg-emerald-500/15 text-emerald-400'
                : o.status === 'error'
                  ? 'bg-red-500/15 text-red-400'
                  : 'bg-slate-500/20 text-slate-400';
            const statusText =
              o.status === 'done'
                ? tr('Completed', '已完成')
                : o.status === 'error'
                  ? tr('Failed', '执行失败')
                  : tr('Cancelled', '已取消');
            return (
              <div key={o.taskId} className="flex items-center gap-2">
                <span className={cn('shrink-0 rounded px-1.5 py-0.5 text-[11px] font-medium', badgeCls)}>
                  {label} · {statusText}
                </span>
                <span className="mono shrink-0 text-[11px] text-slate-500">
                  {tr('Elapsed {dur}', '耗时 {dur}', { dur })}
                </span>
                <span
                  className={cn(
                    'min-w-0 truncate',
                    o.status === 'error' ? 'text-red-300' : 'text-slate-300',
                  )}
                >
                  {o.message}
                </span>
                <button
                  title={tr('Dismiss notice', '关闭提示')}
                  onClick={async () => {
                    await apiDelete(`/api/prs/${repoId}/${prNumber}/task-outcomes/${o.kind}`).catch(() => {});
                    void outcomesQuery.refetch();
                  }}
                  className="ml-auto shrink-0 rounded p-0.5 text-slate-500 hover:bg-[#1b2334] hover:text-slate-300"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            );
          })}
        </div>
      )}

      {pageError && (
        <div className="flex items-center justify-between bg-red-500/10 px-4 py-1.5 text-xs text-red-400">
          <span>{pageError}</span>
          <button onClick={() => setPageError(null)}>
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {/* 文件目录抽屉 */}
      {fileDrawerOpen && (
        <FileDrawer
          files={orderedFiles}
          explanations={diff.explanations}
          fileReviews={diff.fileReviews ?? []}
          comments={diff.comments}
          readingOrderMode={fileOrderMode === 'reading_order'}
          onToggleMode={() => setFileOrderMode(fileOrderMode === 'reading_order' ? 'file_tree' : 'reading_order')}
          onSelectFile={(path) => {
            setCollapsedFiles((prev) => {
              const next = new Set(prev);
              next.delete(path);
              return next;
            });
            setActiveAnchor({ filePath: path, side: 'RIGHT', startLine: null, endLine: null });
            setFileDrawerOpen(false);
            document
              .getElementById(`file-section-${CSS.escape(path)}`)
              ?.scrollIntoView({ behavior: 'smooth', block: 'start' });
          }}
          onClose={() => setFileDrawerOpen(false)}
          initialFile={initialFile}
        />
      )}

      {/* 主内容区：双栏画布（滚动容器不设 padding-top，避免 WKWebView 下 sticky 文件头顶部漏缝） */}
      <div className="min-h-0 flex-1 overflow-y-auto px-5 pb-8">
        {visibleFiles.length === 0 && isFiltered && (
          <div className="flex flex-col items-center justify-center gap-3 py-20 text-center">
            <p className="text-sm text-slate-400">
              {tr('No files match the current filters', '当前筛选条件下没有匹配的文件')}
              {viewFilter === 'explanations'
                ? tr(' (no files have a generated walkthrough yet)', '（尚无已生成导读的文件）')
                : viewFilter === 'reviews'
                  ? tr(' (no review comments match the selected severity)', '（尚无符合级别的检视意见）')
                  : viewFilter === 'selected'
                    ? tr(' (no comments selected for publishing yet)', '（尚无已勾选待发布的意见）')
                    : ''}
            </p>
            <button
              onClick={() => {
                setViewFilter('all');
                setSeverityFilter('all');
              }}
              className="rounded-md border border-[#2a3247] bg-[#141926] px-3 py-1.5 text-xs text-slate-200 hover:border-[#3b62d9]"
            >
              {tr('Reset filters and show all {n} files', '重置筛选，显示全部 {n} 个文件', {
                n: orderedFiles.length,
              })}
            </button>
          </div>
        )}
        <div className="space-y-8">
          {visibleFiles.map((file) => (
            <FileSection
              key={file.path}
              repoId={repoId ?? ''}
              prNumber={prNumber}
              file={file}
              collapsed={collapsedFiles.has(file.path)}
              onToggleCollapse={() =>
                setCollapsedFiles((prev) => {
                  const next = new Set(prev);
                  if (next.has(file.path)) next.delete(file.path);
                  else next.add(file.path);
                  return next;
                })
              }
              diffLayout={diffLayout}
              remoteComments={remoteComments}
              explanations={diff.explanations.filter((e) => e.filePath === file.path)}
              fileReview={(diff.fileReviews ?? []).find((r) => r.filePath === file.path)}
              comments={diff.comments.filter((c) => c.filePath === file.path)}
              onLineSelect={(sel) =>
                setDraftLineSelection({ filePath: file.path, ...sel } as DraftLineSelection)
              }
              onUpdateComment={updateCommentInCache}
              onDeleteComment={(id) => void deleteComment(id)}
              onRerunExplain={() => void runExplain({ force: true, filePaths: [file.path] })}
              onReviewFile={() => void runReview({ filePaths: [file.path], force: true })}
            />
          ))}
        </div>

        {/* 已忽略文件折叠区 */}
        {ignoredFiles.length > 0 && (
          <div className="mt-6">
            <button
              onClick={() => setIgnoredExpanded(!ignoredExpanded)}
              className="flex items-center gap-1 text-xs text-slate-500 hover:text-slate-300"
            >
              {ignoredExpanded ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
              {ignoredExpanded
                ? tr(
                    'Ignored {n} generated/lock files (click to collapse)',
                    '已忽略 {n} 个生成/锁文件，点击收起',
                    { n: ignoredFiles.length },
                  )
                : tr(
                    'Ignored {n} generated/lock files (click to expand)',
                    '已忽略 {n} 个生成/锁文件，点击展开',
                    { n: ignoredFiles.length },
                  )}
            </button>
            {ignoredExpanded && (
              <div className="mt-2 space-y-1">
                {ignoredFiles.map((f) => (
                  <p key={f.path} className="mono rounded bg-[#0f1420] px-3 py-1.5 text-xs text-slate-600">
                    {f.path} <span className="text-slate-700">(+{f.additions}/-{f.deletions})</span>
                  </p>
                ))}
              </div>
            )}
          </div>
        )}
      </div>

      {/* 人工划行新建意见内联表单 */}
      {draftLineSelection && (
        <div className="fixed bottom-24 left-1/2 z-40 w-[520px] -translate-x-1/2 rounded-lg border border-[#3b62d9] bg-[#141926] p-4 shadow-2xl">
          <div className="mb-2 flex items-center justify-between">
            <p className="mono text-xs text-[#8db2ff]">
              {draftLineSelection.filePath} · {draftLineSelection.side}
              {draftLineSelection.startLine === draftLineSelection.endLine
                ? `:${draftLineSelection.endLine}`
                : `:${draftLineSelection.startLine}-${draftLineSelection.endLine}`}
            </p>
            <button onClick={() => setDraftLineSelection(null)} className="text-slate-500 hover:text-slate-300">
              <X className="h-4 w-4" />
            </button>
          </div>
          <div className="mb-2 flex gap-1.5">
            {(Object.entries(SEVERITY_META) as Array<[CommentSeverity, { label: string; className: string }]>).map(
              ([key, sm]) => (
                <button
                  key={key}
                  onClick={() => setCommentForm({ ...commentForm, severity: key })}
                  className={cn(
                    'rounded px-2 py-0.5 text-[11px]',
                    commentForm.severity === key ? sm.className : 'bg-slate-500/10 text-slate-500',
                  )}
                >
                  {severityLabel(key, lang)}
                </button>
              ),
            )}
          </div>
          <input
            value={commentForm.title}
            onChange={(e) => setCommentForm({ ...commentForm, title: e.target.value })}
            placeholder={tr('One-line summary (required)', '一句话结论（必填）')}
            className="mb-2 w-full rounded-md border border-[#2a3247] bg-[#0f1420] px-3 py-2 text-[13px] text-slate-200 outline-none focus:border-[#4a6dd6]"
          />
          <textarea
            value={commentForm.body}
            onChange={(e) => setCommentForm({ ...commentForm, body: e.target.value })}
            rows={3}
            placeholder={tr('Detailed description (Markdown supported)', '详细描述（支持 Markdown）')}
            className="mono w-full resize-none rounded-md border border-[#2a3247] bg-[#0f1420] px-3 py-2 text-[12.5px] text-slate-200 outline-none focus:border-[#4a6dd6]"
          />
          <div className="mt-2 flex justify-end gap-2">
            <button
              onClick={() => setDraftLineSelection(null)}
              className="rounded-md px-3 py-1.5 text-[13px] text-slate-400 hover:text-slate-200"
            >
              {tr('Cancel', '取消')}
            </button>
            <button
              onClick={() => void submitManualComment()}
              disabled={!commentForm.title.trim()}
              className="rounded-md bg-[#3b62d9] px-3 py-1.5 text-[13px] text-white hover:bg-[#4a72e8] disabled:opacity-50"
            >
              {tr('Add Review Comment', '新建检视意见')}
            </button>
          </div>
        </div>
      )}

      {/* 右下角悬浮双按钮 */}
      <div className="fixed bottom-6 right-6 z-30 flex items-center gap-2">
        <button
          onClick={() => setSummaryModalOpen(true)}
          className="flex items-center gap-1.5 rounded-full border border-[#2a3247] bg-[#141926] px-4 py-2.5 text-[13px] text-slate-200 shadow-xl hover:border-[#3d4a6b]"
        >
          <FileText className="h-4 w-4 text-[#8db2ff]" />
          {tr('Summarize Comments ({n})', '总结所有意见 ({n})', { n: selectedComments.length })}
        </button>
        <button
          onClick={() => setPublishModalOpen(true)}
          className="flex items-center gap-1.5 rounded-full bg-[#3b62d9] px-5 py-2.5 text-[13px] font-medium text-white shadow-xl hover:bg-[#4a72e8]"
        >
          {tr('Publish Review', '发布检视意见')}
        </button>
      </div>

      {/* 弹窗与抽屉 */}
      {summaryModalOpen && (
        <ReviewSummaryModal
          repoId={repoId!}
          prNumber={prNumber}
          selectedCount={selectedComments.length}
          draftSummary={currentDraftSummary}
          draftEventType={currentDraftEventType}
          onClose={() => setSummaryModalOpen(false)}
          onSummaryChanged={(body, ev) => {
            setDraftSummary(body);
            setDraftEventType(ev);
            void queryClient.invalidateQueries({ queryKey: qk.prOverview(repoId ?? '', prNumber) });
          }}
          onProceedToPublish={() => {
            setSummaryModalOpen(false);
            setPublishModalOpen(true);
          }}
        />
      )}
      {publishModalOpen && (
        <PublishReviewModal
          repoId={repoId!}
          prNumber={prNumber}
          comments={diff.comments}
          draftSummary={currentDraftSummary}
          draftEventType={currentDraftEventType}
          onClose={() => setPublishModalOpen(false)}
          onPublished={() => {
            void queryClient.invalidateQueries({ queryKey: qk.prDiff(repoId ?? '', prNumber) });
            void queryClient.invalidateQueries({ queryKey: qk.prOverview(repoId ?? '', prNumber) });
          }}
        />
      )}
      {discussedComment && (
        <CommentDiscussionDrawer
          repoId={repoId!}
          prNumber={prNumber}
          comment={discussedComment}
          onClose={() => setActiveDiscussionCommentId(null)}
          onCommentUpdated={updateCommentInCache}
        />
      )}
      {activeContextDiscussion && (
        <ContextDiscussionDrawer
          repoId={repoId!}
          prNumber={prNumber}
          target={activeContextDiscussion}
          onClose={() => setActiveContextDiscussion(null)}
          onCommentCreated={(created) => {
            updateDiffCache((old) =>
              old.comments.some((c) => c.id === created.id)
                ? old
                : { ...old, comments: [...old.comments, created] },
            );
          }}
        />
      )}
    </div>
  );
}

// ---------- AI 任务按钮（运行中保持紧凑固定宽度，进度在下方专用条展示） ----------

function RunningTaskBanner({
  label,
  running,
  onCancel,
}: {
  label: string;
  running: RunningTask;
  onCancel: () => void;
}) {
  const { tr } = useI18n();
  const [traceOpen, setTraceOpen] = useState(false);
  const [elapsedSec, setElapsedSec] = useState(() =>
    running.startedAt ? Math.max(0, Math.floor((Date.now() - running.startedAt) / 1000)) : 0,
  );
  useEffect(() => {
    const start = running.startedAt ?? Date.now();
    const tick = () => setElapsedSec(Math.max(0, Math.floor((Date.now() - start) / 1000)));
    tick();
    const timer = setInterval(tick, 1000);
    return () => clearInterval(timer);
  }, [running.startedAt]);

  const elapsedLabel =
    elapsedSec >= 60 ? `${Math.floor(elapsedSec / 60)}m${elapsedSec % 60}s` : `${elapsedSec}s`;
  const traceCount = running.traces?.length ?? 0;

  return (
    <div>
      <div className="flex items-center gap-2.5">
        <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-[#8db2ff]" />
        <span className="shrink-0 rounded bg-[#1f2b45] px-1.5 py-0.5 text-[11px] font-medium text-[#8db2ff]">
          {label}
        </span>
        <span className="mono shrink-0 text-[11px] text-slate-500">{elapsedLabel}</span>
        <span className="min-w-0 truncate text-slate-300">
          {running.total > 0 ? `${running.message} (${running.current}/${running.total})` : running.message}
        </span>
        {running.lastToolCall && (
          <span className="mono min-w-0 max-w-[38%] truncate text-[11px] text-slate-500">
            🔍 {running.lastToolCall}
          </span>
        )}
        <button
          onClick={() => setTraceOpen((v) => !v)}
          className="ml-auto flex shrink-0 items-center gap-1 rounded border border-[#263552] bg-[#162036] px-2 py-0.5 text-[11px] text-slate-300 hover:border-[#3b62d9] hover:text-white"
        >
          {traceOpen ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
          {tr('Trace', '过程')}
          {traceCount > 0 ? ` (${traceCount})` : ''}
        </button>
        <button
          onClick={onCancel}
          className="flex shrink-0 items-center gap-1 rounded px-2 py-0.5 text-[11px] text-red-400 hover:bg-red-500/15 hover:text-red-300"
        >
          <X className="h-3 w-3" /> {tr('Cancel', '取消')}
        </button>
      </div>
      {traceOpen && <TaskTraceDrawer running={running} />}
    </div>
  );
}

function AiTaskButton({
  icon,
  label,
  runningLabel,
  running,
  onStart,
  onForce,
  onCancel,
  extraMenuItems,
}: {
  icon: ReactNode;
  label: string;
  runningLabel: string;
  running: { message: string; current: number; total: number; lastToolCall?: string; abortController: AbortController } | undefined;
  onStart: () => void;
  onForce: () => void;
  onCancel: () => void;
  extraMenuItems?: Array<{
    icon: ReactNode;
    label: string;
    description?: string;
    onClick: () => void;
  }>;
}) {
  const { tr } = useI18n();
  const [menuOpen, setMenuOpen] = useState(false);
  if (running) {
    return (
      <button
        onClick={onCancel}
        title={tr('Click to cancel task', '点击取消任务')}
        className="flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md border border-[#3b62d9]/60 bg-[#1a2338] px-3 py-1.5 text-[13px] text-[#93c5fd] hover:border-red-500/60 hover:text-red-300"
      >
        <Loader2 className="h-3.5 w-3.5 animate-spin" />
        <span>
          {runningLabel}
          {running.total > 0 ? ` ${running.current}/${running.total}` : ''}
        </span>
        <X className="h-3.5 w-3.5" />
      </button>
    );
  }
  return (
    <div className="relative flex shrink-0">
      <button
        onClick={onStart}
        className="flex items-center gap-1.5 whitespace-nowrap rounded-l-md border border-[#2a3247] bg-[#141926] px-3 py-1.5 text-[13px] text-slate-200 hover:border-[#3b62d9] hover:text-white"
      >
        {icon} {label}
      </button>
      <button
        title={tr('Run options', '更多执行选项')}
        onClick={() => setMenuOpen(!menuOpen)}
        className="rounded-r-md border border-l-0 border-[#2a3247] bg-[#141926] px-1 text-slate-500 hover:text-slate-300"
      >
        <ChevronDown className="h-3.5 w-3.5" />
      </button>
      {menuOpen && (
        <div
          className={cn(
            'absolute right-0 top-full z-20 mt-1 rounded-md border border-[#2a3247] bg-[#141926] py-1 shadow-xl',
            extraMenuItems && extraMenuItems.length > 0 ? 'w-64' : 'w-48',
          )}
        >
          {extraMenuItems && extraMenuItems.length > 0 ? (
            <>
              {extraMenuItems.map((item, i) => (
                <button
                  key={i}
                  onClick={() => {
                    setMenuOpen(false);
                    item.onClick();
                  }}
                  className="flex w-full items-start gap-2 px-3 py-2 text-left text-xs text-slate-200 hover:bg-[#1b2334]"
                >
                  <span className="mt-0.5 shrink-0">{item.icon}</span>
                  <span className="min-w-0">
                    <span className="block font-medium">{item.label}</span>
                    {item.description && (
                      <span className="mt-0.5 block text-[10px] text-slate-500">{item.description}</span>
                    )}
                  </span>
                </button>
              ))}
              <div className="my-1 border-t border-[#1e2536]" />
            </>
          ) : (
            <button
              onClick={() => {
                setMenuOpen(false);
                onStart();
              }}
              className="flex w-full items-center gap-1.5 px-3 py-1.5 text-xs text-slate-300 hover:bg-[#1b2334]"
            >
              <Sparkles className="h-3 w-3" /> {tr('Unfinished files only', '仅未完成文件')}
            </button>
          )}
          <button
            onClick={() => {
              setMenuOpen(false);
              onForce();
            }}
            className="flex w-full items-center gap-1.5 px-3 py-1.5 text-xs text-slate-300 hover:bg-[#1b2334]"
          >
            <RotateCcw className="h-3 w-3" /> {tr('Force rerun all files', '强制全量重新执行')}
          </button>
        </div>
      )}
    </div>
  );
}

// ---------- 文件目录抽屉 ----------

function FileDrawer({
  files,
  explanations,
  fileReviews,
  comments,
  readingOrderMode,
  onToggleMode,
  onSelectFile,
  onClose,
  initialFile,
}: {
  files: DiffFile[];
  explanations: FileExplanation[];
  fileReviews: FileReview[];
  comments: ReviewComment[];
  readingOrderMode: boolean;
  onToggleMode: () => void;
  onSelectFile: (path: string) => void;
  onClose: () => void;
  initialFile: string | null;
}) {
  void initialFile;
  const { tr } = useI18n();
  const width = useWorkbenchStore((s) => s.fileDrawerWidth);
  const setWidth = useWorkbenchStore((s) => s.setFileDrawerWidth);
  const [resizing, setResizing] = useState(false);

  const startResize = (e: React.MouseEvent) => {
    e.preventDefault();
    const startX = e.clientX;
    const startWidth = width;
    setResizing(true);
    const prevUserSelect = document.body.style.userSelect;
    const prevCursor = document.body.style.cursor;
    document.body.style.userSelect = 'none';
    document.body.style.cursor = 'col-resize';

    const onMove = (ev: MouseEvent) => {
      const maxWidth = Math.min(760, Math.max(360, window.innerWidth - 260));
      const next = Math.max(260, Math.min(maxWidth, startWidth + (ev.clientX - startX)));
      setWidth(next);
    };
    const onUp = () => {
      setResizing(false);
      document.body.style.userSelect = prevUserSelect;
      document.body.style.cursor = prevCursor;
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };

  return (
    <div
      style={{ width }}
      className="absolute bottom-0 left-0 top-14 z-30 flex flex-col border-r border-[#2a3247] bg-[#10141d] shadow-xl"
    >
      <div className="flex items-center justify-between border-b border-[#2a3247] px-4 py-2.5">
        <div className="flex rounded-md border border-[#2a3247] p-0.5 text-xs">
          <button
            onClick={() => {
              if (!readingOrderMode) onToggleMode();
            }}
            className={cn('rounded px-2 py-0.5', readingOrderMode ? 'bg-[#263145] text-white' : 'text-slate-400')}
          >
            {tr('Reading Order', '建议阅读顺序')}
          </button>
          <button
            onClick={() => {
              if (readingOrderMode) onToggleMode();
            }}
            className={cn('rounded px-2 py-0.5', !readingOrderMode ? 'bg-[#263145] text-white' : 'text-slate-400')}
          >
            {tr('File Tree', '文件树')}
          </button>
        </div>
        <button onClick={onClose} className="text-slate-500 hover:text-slate-200">
          <X className="h-4 w-4" />
        </button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto p-2">
        {files.map((file, idx) => {
          const exp = explanations.find((e) => e.filePath === file.path);
          const rev = fileReviews.find((r) => r.filePath === file.path);
          const fileComments = comments.filter((c) => c.filePath === file.path);
          const statusMeta = FILE_STATUS_META[file.status];
          return (
            <button
              key={file.path}
              title={file.path}
              onClick={() => onSelectFile(file.path)}
              className="flex w-full items-center gap-2 rounded-md px-2.5 py-2 text-left hover:bg-[#1a2132]"
            >
              {readingOrderMode && <span className="mono text-[11px] text-slate-600">{idx + 1}</span>}
              <span className={cn('text-[12px] font-medium', statusMeta?.className)}>{statusMeta?.label}</span>
              <span className="mono min-w-0 flex-1 truncate text-xs text-slate-300">{file.path}</span>
              <span className="text-[11px] text-emerald-500/80">+{file.additions}</span>
              <span className="text-[11px] text-red-500/80">-{file.deletions}</span>
              <span className="flex shrink-0 items-center gap-1.5">
                {/* 导读状态点 */}
                <span
                  title={
                    exp?.status === 'completed'
                      ? tr('Walkthrough: Completed', '导读：已完成')
                      : exp?.status === 'running'
                        ? tr('Walkthrough: Running', '导读：进行中')
                        : exp?.status === 'failed'
                          ? tr('Walkthrough: Failed', '导读：失败')
                          : tr('Walkthrough: Not generated', '导读：未生成')
                  }
                  className={cn(
                    'h-1.5 w-1.5 rounded-full',
                    exp?.status === 'completed'
                      ? 'bg-sky-400'
                      : exp?.status === 'failed'
                        ? 'bg-red-500'
                        : exp?.status === 'running'
                          ? 'animate-pulse bg-amber-400'
                          : 'bg-slate-700',
                  )}
                />
                {/* 检视状态标记 */}
                {fileComments.length > 0 ? (
                  <span
                    title={tr('Reviewed: {n} comments', '已检视：{n} 条意见', {
                      n: fileComments.length,
                    })}
                    className="rounded bg-[#3b62d9]/20 px-1 text-[10px] text-[#8db2ff]"
                  >
                    {fileComments.length}
                  </span>
                ) : rev?.status === 'completed' ? (
                  <span title={tr('AI Reviewed: No issues found', 'AI 已检视：无问题')} className="text-emerald-400">
                    <CheckCircle2 className="h-3 w-3" />
                  </span>
                ) : rev?.status === 'running' ? (
                  <span title={tr('AI Reviewing...', 'AI 检视中...')}>
                    <Loader2 className="h-3 w-3 animate-spin text-[#8db2ff]" />
                  </span>
                ) : rev?.status === 'skipped' ? (
                  <span
                    title={rev.triageReason ?? tr('Skipped (low risk)', '已跳过（低风险）')}
                    className="text-slate-500"
                  >
                    <SkipForward className="h-3 w-3" />
                  </span>
                ) : rev?.status === 'failed' ? (
                  <span
                    title={tr('Review failed: {msg}', '检视失败：{msg}', {
                      msg: rev.errorMessage ?? '',
                    })}
                    className="h-1.5 w-1.5 rounded-full bg-red-500"
                  />
                ) : null}
              </span>
            </button>
          );
        })}
      </div>
      {/* 右边缘拖动条（支持拖动调整宽度，双击恢复默认 340px） */}
      <div
        role="separator"
        aria-orientation="vertical"
        title={tr('Drag to resize file list width (double-click to reset)', '拖动调整文件列表宽度（双击恢复默认）')}
        onMouseDown={startResize}
        onDoubleClick={() => setWidth(340)}
        className={cn(
          'absolute bottom-0 right-0 top-0 w-1.5 cursor-col-resize transition-colors',
          resizing ? 'bg-[#3b62d9]' : 'hover:bg-[#3b62d9]/60',
        )}
      />
    </div>
  );
}

// ---------- 单文件区块（左 Diff + 右卡片堆叠） ----------

function FileSection({
  repoId,
  prNumber,
  file,
  collapsed,
  onToggleCollapse,
  diffLayout,
  remoteComments,
  explanations,
  fileReview,
  comments,
  onLineSelect,
  onUpdateComment,
  onDeleteComment,
  onRerunExplain,
  onReviewFile,
}: {
  repoId: string;
  prNumber: number;
  file: DiffFile;
  collapsed: boolean;
  onToggleCollapse: () => void;
  diffLayout: 'unified' | 'split';
  remoteComments: RemotePrComment[];
  explanations: FileExplanation[];
  fileReview?: FileReview;
  comments: ReviewComment[];
  onLineSelect: (sel: { side: 'LEFT' | 'RIGHT'; startLine: number; endLine: number }) => void;
  onUpdateComment: (c: ReviewComment) => void;
  onDeleteComment: (id: string) => void;
  onRerunExplain: () => void;
  onReviewFile: () => void;
}) {
  const { lang, tr } = useI18n();
  const activeAnchor = useWorkbenchStore((s) => s.activeAnchor);
  const setActiveAnchor = useWorkbenchStore((s) => s.setActiveAnchor);
  const diffSplitRatio = useWorkbenchStore((s) => s.diffSplitRatio);
  const setDiffSplitRatio = useWorkbenchStore((s) => s.setDiffSplitRatio);
  const splitRef = useRef<HTMLDivElement>(null);
  const splitResizeCleanupRef = useRef<(() => void) | null>(null);
  const [splitResizing, setSplitResizing] = useState(false);
  const statusMeta = FILE_STATUS_META[file.status];
  const [fullLines, setFullLines] = useState<string[] | null>(null);
  const [loadingFullLines, setLoadingFullLines] = useState(false);
  const [fullLinesError, setFullLinesError] = useState<string | null>(null);
  const [expandAll, setExpandAll] = useState(false);
  const [hasPartialExpansion, setHasPartialExpansion] = useState(false);
  const [resetToken, setResetToken] = useState(0);

  useEffect(() => () => {
    splitResizeCleanupRef.current?.();
  }, []);

  const startSplitResize = (e: React.MouseEvent) => {
    e.preventDefault();
    const container = splitRef.current;
    if (!container) return;
    const rect = container.getBoundingClientRect();
    const handleWidth = 16;
    const available = rect.width - handleWidth;
    if (available <= 0) return;

    splitResizeCleanupRef.current?.();
    setSplitResizing(true);
    const prevUserSelect = document.body.style.userSelect;
    const prevCursor = document.body.style.cursor;
    document.body.style.userSelect = 'none';
    document.body.style.cursor = 'col-resize';

    const onMove = (ev: MouseEvent) => {
      const minLeftPx = 280;
      const minRightPx = 260;
      const minRatio = Math.min(0.5, Math.max(MIN_DIFF_SPLIT_RATIO, minLeftPx / available));
      const maxRatio = Math.max(0.5, Math.min(MAX_DIFF_SPLIT_RATIO, 1 - minRightPx / available));
      const rawRatio = (ev.clientX - rect.left - handleWidth / 2) / available;
      setDiffSplitRatio(Math.max(minRatio, Math.min(maxRatio, rawRatio)));
    };
    const cleanup = () => {
      setSplitResizing(false);
      document.body.style.userSelect = prevUserSelect;
      document.body.style.cursor = prevCursor;
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', cleanup);
      splitResizeCleanupRef.current = null;
    };
    splitResizeCleanupRef.current = cleanup;
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', cleanup);
  };

  useEffect(() => {
    setFullLines(null);
    setFullLinesError(null);
    setExpandAll(false);
    setHasPartialExpansion(false);
    setResetToken((n) => n + 1);
  }, [file.path, file.fileBlobSha]);

  const ensureFullLines = async () => {
    if (fullLines !== null || loadingFullLines || file.isBinary) return;
    setLoadingFullLines(true);
    setFullLinesError(null);
    try {
      const side = file.status === 'deleted' ? 'LEFT' : 'RIGHT';
      const targetPath = file.status === 'deleted' ? (file.oldPath ?? file.path) : file.path;
      const res = await api<{ lines: string[]; isBinary: boolean }>(
        `/api/prs/${repoId}/${prNumber}/file-content?path=${encodeURIComponent(targetPath)}&side=${side}`,
      );
      setFullLines(res.isBinary ? [] : res.lines);
    } catch (err) {
      setFullLinesError((err as Error).message || tr('Failed to load full file content', '加载文件全文失败'));
      setExpandAll(false);
    } finally {
      setLoadingFullLines(false);
    }
  };

  const handleToggleExpandAll = () => {
    if (expandAll) {
      setExpandAll(false);
      setResetToken((n) => n + 1);
    } else {
      setExpandAll(true);
      void ensureFullLines();
    }
  };

  const handleCollapseContext = () => {
    setExpandAll(false);
    setResetToken((n) => n + 1);
  };

  const handleCodeLineClick = (side: 'LEFT' | 'RIGHT', lineNo: number) => {
    // 反向锚定：点击左侧代码行，优先匹配对应检视意见，其次匹配分块导读卡片
    const matchedComment = comments.find(
      (c) =>
        c.anchorType === 'line' &&
        c.side === side &&
        c.startLine !== null &&
        c.endLine !== null &&
        lineNo >= c.startLine &&
        lineNo <= c.endLine,
    );
    if (matchedComment) {
      setActiveAnchor({
        filePath: file.path,
        side: matchedComment.side,
        startLine: matchedComment.startLine,
        endLine: matchedComment.endLine,
        cardId: `cmt-${matchedComment.id}`,
      });
      return;
    }
    const blocks = explanations.flatMap((e) => (e.status === 'completed' ? e.blocks : []));
    const matchedBlock = blocks.find(
      (b) =>
        b.granularity === 'chunk' &&
        b.side === side &&
        b.startLine !== null &&
        b.endLine !== null &&
        lineNo >= b.startLine &&
        lineNo <= b.endLine,
    );
    if (matchedBlock) {
      setActiveAnchor({
        filePath: file.path,
        side: matchedBlock.side,
        startLine: matchedBlock.startLine,
        endLine: matchedBlock.endLine,
        cardId: `exp-${matchedBlock.id}`,
      });
    }
  };
  return (
    <section id={`file-section-${CSS.escape(file.path)}`}>
      {/* 文件头 Sticky Bar（全宽贴顶不透明，彻底消除顶部滚出代码漏缝） */}
      <div className="sticky top-0 z-10 -mx-5 mb-3 flex items-center gap-2 border-b border-[#1e2536] bg-[#0d1017] px-6 py-2.5">
        <button onClick={onToggleCollapse} className="text-slate-500 hover:text-slate-200">
          {collapsed ? <ChevronRight className="h-4 w-4" /> : <ChevronDown className="h-4 w-4" />}
        </button>
        <span className={cn('text-[13px] font-semibold', statusMeta?.className)}>{statusMeta?.label}</span>
        <span className="mono min-w-0 flex-1 truncate text-[13px] text-slate-200">{file.path}</span>
        {file.isNonBusiness && (
          <span className="rounded bg-slate-500/15 px-1.5 py-0.5 text-[11px] text-slate-400">
            {tr('Non-business · File-level walkthrough', '非业务 · 文件级导读')}
          </span>
        )}
        {fileReview?.status === 'running' && (
          <span className="flex shrink-0 items-center gap-1 rounded bg-[#3b62d9]/15 px-1.5 py-0.5 text-[11px] text-[#93c5fd]">
            <Loader2 className="h-3 w-3 animate-spin" /> {tr('Reviewing', '检视中')}
          </span>
        )}
        {fileReview?.status === 'completed' && comments.length === 0 && (
          <span
            title={tr(
              'AI reviewed at {time}{model}, no confirmed issues found',
              'AI 已于 {time} 检视{model}，未发现确凿问题',
              {
                time: formatDateTime(fileReview.updatedAt, lang),
                model: fileReview.model
                  ? lang === 'zh'
                    ? `（${fileReview.model}）`
                    : ` (${fileReview.model})`
                  : '',
              },
            )}
            className="flex shrink-0 items-center gap-1 rounded bg-emerald-500/12 px-1.5 py-0.5 text-[11px] text-emerald-400"
          >
            <CheckCircle2 className="h-3 w-3" />{' '}
            {fileReview.tier === 'fast'
              ? tr('Fast-scanned · Clean', '极速已扫 · 无问题')
              : tr('Reviewed · No issues found', '已检视 · 无问题')}
          </span>
        )}
        {fileReview?.status === 'completed' && comments.length > 0 && (
          <span
            title={tr('AI reviewed at {time}{model}', 'AI 已于 {time} 检视{model}', {
              time: formatDateTime(fileReview.updatedAt, lang),
              model: fileReview.model
                ? lang === 'zh'
                  ? `（${fileReview.model}）`
                  : ` (${fileReview.model})`
                : '',
            })}
            className="flex shrink-0 items-center gap-1 rounded bg-[#3b62d9]/15 px-1.5 py-0.5 text-[11px] text-[#8db2ff]"
          >
            <CheckCircle2 className="h-3 w-3" />{' '}
            {tr('Reviewed · {n} comments', '已检视 · {n} 条', { n: comments.length })}
          </span>
        )}
        {fileReview?.status === 'skipped' && (
          <span
            title={fileReview.triageReason ?? tr('Skipped during triage (low risk)', '分诊已跳过（低风险）')}
            className="flex shrink-0 items-center gap-1 rounded bg-slate-500/15 px-1.5 py-0.5 text-[11px] text-slate-400"
          >
            <SkipForward className="h-3 w-3" /> {tr('Skipped', '已跳过')}
          </span>
        )}
        {fileReview?.status === 'failed' && (
          <span
            title={fileReview.errorMessage ?? tr('Review failed', '检视失败')}
            className="shrink-0 rounded bg-red-500/15 px-1.5 py-0.5 text-[11px] text-red-400"
          >
            {tr('Review Failed', '检视失败')}
          </span>
        )}
        <span className="text-xs text-emerald-500">+{file.additions}</span>
        <span className="text-xs text-red-500">-{file.deletions}</span>
        {!file.isBinary && (
          <>
            {!expandAll && hasPartialExpansion && (
              <button
                title={tr('Collapse all expanded context lines', '收起全部已展开的上下文行')}
                onClick={handleCollapseContext}
                className="flex shrink-0 items-center gap-1 rounded border border-[#25314a] bg-[#141c2d] px-1.5 py-0.5 text-[11px] text-slate-300 hover:border-[#3b62d9] hover:text-white"
              >
                <Minimize2 className="h-3 w-3" /> {tr('Collapse Context', '收起上下文')}
              </button>
            )}
            <button
              title={
                expandAll
                  ? tr('Collapse unchanged context and show diff hunks only', '收起未改动上下文，仅保留 Diff 片段')
                  : tr('Expand full source context for this file', '展开该文件全部源码上下文')
              }
              onClick={handleToggleExpandAll}
              disabled={loadingFullLines}
              className={cn(
                'flex shrink-0 items-center gap-1 rounded border px-1.5 py-0.5 text-[11px] transition-colors',
                expandAll
                  ? 'border-[#3b62d9]/60 bg-[#1a2640] text-[#93c5fd] hover:text-white'
                  : 'border-[#25314a] bg-[#121826] text-slate-400 hover:border-[#3b62d9] hover:text-slate-200',
              )}
            >
              {loadingFullLines ? (
                <Loader2 className="h-3 w-3 animate-spin" />
              ) : expandAll ? (
                <Minimize2 className="h-3 w-3" />
              ) : (
                <ChevronsUpDown className="h-3 w-3" />
              )}
              {expandAll ? tr('Collapse Context', '收起上下文') : tr('Expand All', '展开全文')}
            </button>
          </>
        )}
        <button
          title={tr('Rerun walkthrough for this file', '单文件重新导读')}
          onClick={onRerunExplain}
          className="rounded p-1 text-slate-500 hover:bg-[#1b2334] hover:text-[#8db2ff]"
        >
          <BookOpen className="h-3.5 w-3.5" />
        </button>
        <button
          title={tr('Review this file', '单文件检视')}
          onClick={onReviewFile}
          className="rounded p-1 text-slate-500 hover:bg-[#1b2334] hover:text-[#8db2ff]"
        >
          <SearchCode className="h-3.5 w-3.5" />
        </button>
      </div>

      {!collapsed && (
        <div
          ref={splitRef}
          className="grid"
          style={{
            gridTemplateColumns: `minmax(280px, ${(diffSplitRatio * 100).toFixed(2)}fr) 16px minmax(260px, ${((1 - diffSplitRatio) * 100).toFixed(2)}fr)`,
          }}
        >
          {/* 左：代码 Diff */}
          <div className="min-w-0">
            <DiffViewer
              file={file}
              layout={diffLayout}
              activeAnchor={activeAnchor}
              remoteComments={remoteComments}
              onLineSelect={onLineSelect}
              onCodeLineClick={handleCodeLineClick}
              fullLines={fullLines}
              loadingFullLines={loadingFullLines}
              fullLinesError={fullLinesError}
              expandAll={expandAll}
              resetToken={resetToken}
              onRequestFullLines={() => void ensureFullLines()}
              onHasPartialExpansionChange={setHasPartialExpansion}
            />
          </div>
          {/* 中间竖直拖动分隔条（双击恢复默认比例） */}
          <div
            role="separator"
            aria-orientation="vertical"
            title={tr(
              'Drag to resize Diff and cards width (double-click to reset)',
              '拖动调整代码 Diff 与右侧卡片宽度比例（双击恢复默认）',
            )}
            onMouseDown={startSplitResize}
            onDoubleClick={() => setDiffSplitRatio(DEFAULT_DIFF_SPLIT_RATIO)}
            className="group relative flex h-full min-h-[48px] cursor-col-resize select-none justify-center self-stretch"
          >
            <div
              className={cn(
                'h-full w-0.5 rounded-full transition-colors',
                splitResizing
                  ? 'w-1 bg-[#3b62d9]'
                  : 'bg-[#1e2536] group-hover:w-1 group-hover:bg-[#3b62d9]/70',
              )}
            />
          </div>
          {/* 右：导读与检视堆叠 */}
          <div className="min-w-0">
            <FileCardsColumn
              filePath={file.path}
              explanations={explanations}
              fileReview={fileReview}
              comments={comments}
              onUpdateComment={onUpdateComment}
              onDeleteComment={onDeleteComment}
              onReviewFile={onReviewFile}
            />
          </div>
        </div>
      )}
    </section>
  );
}
