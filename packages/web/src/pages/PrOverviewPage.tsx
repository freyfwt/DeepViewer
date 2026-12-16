import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { ArrowRight, ExternalLink, FileText, RefreshCw, Sparkles } from 'lucide-react';
import type {
  AppSettings,
  PrDetailMeta,
  PrSummary,
  ReadingOrderItem,
  RemotePrComment,
  SummaryLang,
} from '@deepviewer/shared';
import { api, cancelTask, consumeSseGet, consumeSsePost } from '../lib/api.js';
import { qk } from '../lib/query-keys.js';
import { useWorkbenchStore, applyTaskEvent } from '../stores/workbench.store.js';
import { useI18n } from '../i18n';

interface OverviewResponse {
  meta: PrDetailMeta;
  summaries: Partial<Record<SummaryLang, PrSummary>>;
  remoteComments: RemotePrComment[];
  draftSummary: string;
}

export function PrOverviewPage() {
  const { repoId, prNumber } = useParams<{ repoId: string; prNumber: string }>();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { lang: uiLang, tr } = useI18n();
  const [summaryLang, setSummaryLang] = useState<SummaryLang>('en');
  const userPickedLangRef = useRef(false);
  const [syncError, setSyncError] = useState<{ code?: string; message: string } | null>(null);
  const [syncNotice, setSyncNotice] = useState<string | null>(null);
  const [summaryError, setSummaryError] = useState<{ code?: string; message: string } | null>(null);
  const setRunningTask = useWorkbenchStore((s) => s.setRunningTask);
  const updateRunningTask = useWorkbenchStore((s) => s.updateRunningTask);
  const abortRef = useRef<AbortController | null>(null);

  const settingsQuery = useQuery({
    queryKey: qk.settings,
    queryFn: () => api<AppSettings>('/api/settings'),
  });

  useEffect(() => {
    const preferred = settingsQuery.data?.aiLanguages?.answerLang ?? settingsQuery.data?.defaultSummaryLang;
    if (!userPickedLangRef.current && preferred) {
      setSummaryLang(preferred);
    }
  }, [settingsQuery.data?.aiLanguages?.answerLang, settingsQuery.data?.defaultSummaryLang]);

  const overviewQuery = useQuery({
    queryKey: qk.prOverview(repoId ?? '', Number(prNumber)),
    queryFn: () => api<OverviewResponse>(`/api/prs/${repoId}/${prNumber}`),
    enabled: Boolean(repoId && prNumber),
  });

  const meta = overviewQuery.data?.meta;
  const summary = overviewQuery.data?.summaries?.[summaryLang] ?? null;
  const summaries = overviewQuery.data?.summaries ?? {};

  const categoryLabel = (category: ReadingOrderItem['category']) => {
    switch (category) {
      case 'core':
        return tr('Core', '核心');
      case 'adapter':
        return tr('Adapter', '适配');
      case 'config':
        return tr('Config', '配置');
      case 'test':
        return tr('Test', '测试');
      case 'docs':
        return tr('Docs', '文档');
      default:
        return category;
    }
  };

  // !worktreeReady 时自动触发同步并展示进度
  const syncMutation = useMutation({
    mutationFn: async (opts?: { force?: boolean }) => {
      setSyncError(null);
      setSyncNotice(null);
      const controller = new AbortController();
      abortRef.current = controller;
      let lastMessage = '';
      setRunningTask('sync', {
        message: tr(
          'Checking and syncing latest commits from remote...',
          '正在从远端检查并同步最新提交...',
        ),
        current: 0,
        total: 3,
        abortController: controller,
      });
      await consumeSsePost(
        `/api/prs/${repoId}/${prNumber}/sync`,
        { force: Boolean(opts?.force) },
        {
          onEvent: (event) => {
            applyTaskEvent('sync', event, { setRunningTask, updateRunningTask }, controller);
            if (event.type === 'progress' && event.message) {
              lastMessage = event.message;
            } else if (event.type === 'error') {
              setSyncError({ code: event.code, message: event.message });
            }
          },
          onError: (err) => setSyncError({ message: err.message }),
        },
        controller.signal,
      );
      setRunningTask('sync', null);
      if (lastMessage) setSyncNotice(lastMessage);
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: qk.prOverview(repoId ?? '', Number(prNumber)) });
      void queryClient.invalidateQueries({ queryKey: qk.prDiff(repoId ?? '', Number(prNumber)) });
    },
  });

  useEffect(() => {
    if (meta && !meta.worktreeReady && !syncMutation.isPending) {
      syncMutation.mutate(undefined);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [meta?.worktreeReady, meta?.id]);

  // 生成摘要（SSE 流式）
  const generateSummary = useMutation({
    mutationFn: async ({ lang: targetLang, force }: { lang: SummaryLang; force?: boolean }) => {
      setSummaryError(null);
      const controller = new AbortController();
      abortRef.current = controller;
      setRunningTask('summary', {
        message: tr('Preparing to generate summary...', '准备生成摘要...'),
        current: 0,
        total: 0,
        abortController: controller,
      });
      await consumeSsePost(
        `/api/prs/${repoId}/${prNumber}/summary`,
        { lang: targetLang, force: Boolean(force) },
        {
          onEvent: (event) => {
            applyTaskEvent('summary', event, { setRunningTask, updateRunningTask }, controller);
            if (event.type === 'pr_summary') {
              // 原地热更新缓存，避免闪烁
              queryClient.setQueryData<OverviewResponse>(
                qk.prOverview(repoId ?? '', Number(prNumber)),
                (old) => {
                  if (!old) return old;
                  return { ...old, summaries: { ...old.summaries, [targetLang]: event.summary } };
                },
              );
            } else if (event.type === 'error') {
              setSummaryError({ code: event.code, message: event.message });
            }
          },
          onError: (err) => setSummaryError({ message: err.message }),
        },
        controller.signal,
      );
      setRunningTask('summary', null);
    },
  });

  // 页面刷新或切回时，自动重连正在后台运行的 sync / summary 任务
  useEffect(() => {
    if (!repoId || !prNumber) return;
    let unmounted = false;
    const controllers: AbortController[] = [];

    void api<
      Array<{
        taskId: string;
        kind: string;
        message: string;
        current: number;
        total: number;
        lastToolCall?: string;
      }>
    >(`/api/prs/${repoId}/${prNumber}/tasks`)
      .then((activeTasks) => {
        if (unmounted) return;
        for (const t of activeTasks) {
          if (t.kind !== 'sync' && t.kind !== 'summary') continue;
          const kind = t.kind;
          if (useWorkbenchStore.getState().runningTasks[kind]?.taskId === t.taskId) continue;
          const controller = new AbortController();
          controllers.push(controller);
          setRunningTask(kind, {
            taskId: t.taskId,
            message: t.message,
            current: t.current,
            total: t.total,
            lastToolCall: t.lastToolCall,
            abortController: controller,
          });
          void consumeSseGet(
            `/api/tasks/${encodeURIComponent(t.taskId)}/stream`,
            {
              onEvent: (event) => {
                if (unmounted) return;
                applyTaskEvent(kind, event, { setRunningTask, updateRunningTask }, controller);
                if (event.type === 'pr_summary') {
                  queryClient.setQueryData<OverviewResponse>(
                    qk.prOverview(repoId, Number(prNumber)),
                    (old) =>
                      old ? { ...old, summaries: { ...old.summaries, [event.summary.lang]: event.summary } } : old,
                  );
                } else if (event.type === 'error') {
                  if (kind === 'sync') setSyncError({ code: event.code, message: event.message });
                  else setSummaryError({ code: event.code, message: event.message });
                }
              },
            },
            controller.signal,
          ).finally(() => {
            if (unmounted) return;
            if (useWorkbenchStore.getState().runningTasks[kind]?.taskId === t.taskId) {
              setRunningTask(kind, null);
            }
            void queryClient.invalidateQueries({ queryKey: qk.prOverview(repoId, Number(prNumber)) });
          });
        }
      })
      .catch(() => {});

    return () => {
      unmounted = true;
      for (const c of controllers) c.abort();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [repoId, prNumber]);

  const runningSummary = useWorkbenchStore((s) => s.runningTasks['summary']);
  const runningSync = useWorkbenchStore((s) => s.runningTasks['sync']);

  if (overviewQuery.isLoading) {
    return (
      <div className="flex h-full items-center justify-center text-sm text-slate-500">
        {tr('Loading...', '加载中...')}
      </div>
    );
  }
  if (overviewQuery.isError || !meta) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3">
        <p className="text-sm text-red-400">
          {(overviewQuery.error as Error)?.message ?? tr('Failed to load', '加载失败')}
        </p>
        <button
          className="rounded-md border border-[#2a3247] px-3 py-1.5 text-sm text-slate-300"
          onClick={() => overviewQuery.refetch()}
        >
          {tr('Retry', '重试')}
        </button>
      </div>
    );
  }

  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto max-w-4xl px-6 py-6">
        {/* 头部信息卡 */}
        <div className="rounded-lg border border-[#1e2536] bg-[#121826] p-5">
          <div className="flex items-start justify-between gap-4">
            <div>
              <h1 className="text-lg font-semibold text-slate-100">
                <span className="mono mr-2 text-slate-400">#{meta.prNumber}</span>
                {meta.title}
              </h1>
              <div className="mt-2 flex flex-wrap items-center gap-2 text-xs text-slate-500">
                <span
                  className={`rounded px-1.5 py-0.5 ${
                    meta.state === 'open' && meta.isDraft
                      ? 'bg-slate-500/20 text-slate-300'
                      : meta.state === 'open'
                        ? 'bg-emerald-500/15 text-emerald-400'
                        : meta.state === 'merged'
                          ? 'bg-purple-500/15 text-purple-400'
                          : 'bg-red-500/15 text-red-400'
                  }`}
                >
                  {meta.state === 'open' && meta.isDraft
                    ? 'Draft'
                    : meta.state === 'open'
                      ? 'Open'
                      : meta.state === 'merged'
                        ? 'Merged'
                        : 'Closed'}
                </span>
                <span className="mono">
                  {meta.headRef} → {meta.baseRef}
                </span>
                <span>{tr('{n} commits', '{n} 次提交', { n: meta.commitsCount })}</span>
                <span>{tr('{n} files', '{n} 个文件', { n: meta.changedFilesCount })}</span>
                <span className="text-emerald-500">+{meta.additions}</span>
                <span className="text-red-500">-{meta.deletions}</span>
                <span>{tr('Author {author}', '作者 {author}', { author: meta.author })}</span>
                <a
                  href={meta.url}
                  target="_blank"
                  rel="noreferrer"
                  className="flex items-center gap-1 text-[#6ea8fe] hover:underline"
                >
                  {tr('Open on GitHub', '在 GitHub 打开')} <ExternalLink className="h-3 w-3" />
                </a>
              </div>
            </div>
            <button
              onClick={() => navigate(`/repos/${repoId}/pr/${prNumber}/detail`)}
              className="flex shrink-0 items-center gap-2 rounded-lg bg-[#3b62d9] px-4 py-2.5 text-sm font-medium text-white hover:bg-[#4a72e8]"
            >
              {tr('Open Workbench', '进入详情分析')} <ArrowRight className="h-4 w-4" />
            </button>
          </div>

          {/* 缓存与同步状态条 */}
          <div className="mt-4 border-t border-[#1e2536] pt-3 text-xs">
            {!meta.worktreeReady && !runningSync && (
              <div className="flex items-center justify-between rounded-md bg-amber-500/10 px-3 py-2 text-amber-400">
                <span>
                  {meta.worktreeHeadSha
                    ? tr(
                        'Local code is on an older commit ({local}), while remote latest is {remote}',
                        '本地代码为旧提交（{local}），远端最新为 {remote}',
                        { local: meta.worktreeHeadSha.slice(0, 8), remote: meta.headSha.slice(0, 8) },
                      )
                    : tr(
                        'Local code cache is not ready yet; sync required (Clone → Fetch → Checkout)',
                        '本地代码缓存尚未就绪，需要同步（Clone → Fetch → Checkout）',
                      )}
                </span>
                <button
                  onClick={() => syncMutation.mutate({ force: true })}
                  className="flex shrink-0 items-center gap-1.5 rounded bg-amber-500/20 px-2.5 py-1 text-amber-300 hover:bg-amber-500/30"
                >
                  <RefreshCw className="h-3 w-3" /> {tr('Sync to Latest Commit', '同步到最新提交')}
                </button>
              </div>
            )}
            {runningSync && (
              <div className="text-slate-400">
                <div className="flex items-center gap-2">
                  <RefreshCw className="h-3.5 w-3.5 animate-spin" />
                  {runningSync.message || tr('Syncing...', '同步中...')} ({runningSync.current}/{runningSync.total})
                  <button
                    className="text-red-400 hover:text-red-300"
                    onClick={() => cancelTask(runningSync)}
                  >
                    {tr('Cancel', '取消')}
                  </button>
                </div>
                {runningSync.lastToolCall && (
                  <p className="mono mt-1 text-[11px] text-slate-600">{runningSync.lastToolCall}</p>
                )}
              </div>
            )}
            {meta.worktreeReady && !runningSync && meta.localStatus.hasNewCommits && (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-md bg-amber-500/10 px-3 py-2 text-amber-400">
                <span>
                  {uiLang === 'zh' ? (
                    <>
                      本地代码已同步到最新提交（<span className="mono">{meta.headSha.slice(0, 8)}</span>），当前 AI
                      摘要/分析仍基于旧提交（
                      <span className="mono">{meta.localStatus.cachedHeadSha?.slice(0, 8)}</span>）
                    </>
                  ) : (
                    <>
                      Local code is synced to latest commit (<span className="mono">{meta.headSha.slice(0, 8)}</span>),
                      while existing AI summary/analysis is based on an older commit (
                      <span className="mono">{meta.localStatus.cachedHeadSha?.slice(0, 8)}</span>)
                    </>
                  )}
                </span>
                <div className="flex items-center gap-2">
                  <button
                    disabled={Boolean(runningSummary)}
                    onClick={() => generateSummary.mutate({ lang: summaryLang, force: true })}
                    className="rounded bg-amber-500/25 px-2.5 py-1 text-amber-200 hover:bg-amber-500/35 disabled:opacity-50"
                  >
                    {runningSummary
                      ? tr('Generating summary...', '摘要生成中...')
                      : tr('Regenerate Summary on Latest Code', '按最新代码重新生成摘要')}
                  </button>
                  <button
                    onClick={() => syncMutation.mutate({ force: true })}
                    className="rounded border border-amber-500/30 px-2 py-1 text-amber-300/90 hover:bg-amber-500/15"
                  >
                    {tr('Recheck Remote', '重新检查远端')}
                  </button>
                </div>
              </div>
            )}
            {meta.worktreeReady && !runningSync && !meta.localStatus.hasNewCommits && (
              <div className="flex items-center justify-between text-slate-500">
                <span>
                  {uiLang === 'zh' ? (
                    <>
                      本地代码已就绪（<span className="mono">{meta.worktreeHeadSha?.slice(0, 8)}</span>）
                    </>
                  ) : (
                    <>
                      Local code ready (<span className="mono">{meta.worktreeHeadSha?.slice(0, 8)}</span>)
                    </>
                  )}
                </span>
                <button
                  onClick={() => syncMutation.mutate({ force: false })}
                  className="flex items-center gap-1 text-slate-500 hover:text-slate-300"
                >
                  <RefreshCw className="h-3 w-3" /> {tr('Check Remote Updates', '检查远端新提交')}
                </button>
              </div>
            )}
            {syncNotice && !runningSync && !syncError && (
              <div className="mt-2 flex items-center justify-between rounded-md bg-emerald-500/10 px-3 py-1.5 text-xs text-emerald-400">
                <span>{syncNotice}</span>
                <button
                  onClick={() => setSyncNotice(null)}
                  className="ml-3 text-emerald-300/70 hover:text-emerald-200"
                >
                  {tr('Dismiss', '关闭')}
                </button>
              </div>
            )}
            {syncError && (
              <div className="mt-2 flex items-center justify-between rounded-md bg-red-500/10 px-3 py-2 text-xs text-red-400">
                <span>{syncError.message}</span>
                {syncError.code === 'CACHE_DIR_NOT_CONFIGURED' && (
                  <Link
                    to="/settings?tab=cache"
                    className="ml-3 shrink-0 rounded bg-red-500/20 px-2 py-0.5 text-red-200 hover:bg-red-500/30"
                  >
                    {tr('Configure Cache Directory →', '去设置缓存目录 →')}
                  </Link>
                )}
              </div>
            )}
          </div>
        </div>

        {/* AI 概括栏 */}
        <div className="mt-4 rounded-lg border border-[#1e2536] bg-[#121826] p-5">
          <div className="mb-4 flex items-center justify-between">
            <h2 className="flex items-center gap-2 text-[15px] font-medium text-slate-200">
              <Sparkles className="h-4 w-4 text-[#8db2ff]" /> {tr('AI Summary', 'AI 概括')}
            </h2>
            <div className="flex items-center gap-2">
              <div className="flex rounded-md border border-[#2a3247] p-0.5 text-xs">
                {(
                  [
                    ['en', 'English'],
                    ['zh', '中文'],
                  ] as Array<[SummaryLang, string]>
                ).map(([value, label]) => (
                  <button
                    key={value}
                    onClick={() => {
                      userPickedLangRef.current = true;
                      setSummaryLang(value);
                      setSummaryError(null);
                    }}
                    className={`rounded px-2 py-1 ${
                      summaryLang === value ? 'bg-[#263145] text-white' : 'text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    {label}
                    {summaries[value] && <span className="ml-1 text-emerald-500">✓</span>}
                  </button>
                ))}
              </div>
              <button
                onClick={() => generateSummary.mutate({ lang: summaryLang, force: Boolean(summaries[summaryLang]) })}
                disabled={Boolean(runningSummary)}
                className="flex items-center gap-1 rounded-md border border-[#2a3247] px-2.5 py-1 text-xs text-slate-300 hover:border-[#3d4a6b] disabled:opacity-50"
              >
                <RefreshCw className={`h-3 w-3 ${runningSummary ? 'animate-spin' : ''}`} />
                {summaries[summaryLang] ? tr('Regenerate', '重新生成') : tr('Generate Summary', '生成摘要')}
              </button>
            </div>
          </div>

          {summaryError && (
            <div className="mb-3 flex items-center justify-between rounded-md bg-red-500/10 px-3 py-2 text-xs text-red-400">
              <span>{summaryError.message}</span>
              {summaryError.code === 'LLM_PROVIDER_NOT_CONFIGURED' && (
                <Link
                  to="/settings?tab=providers"
                  className="ml-3 shrink-0 rounded bg-red-500/20 px-2 py-0.5 text-red-200 hover:bg-red-500/30"
                >
                  {tr('Configure AI Provider →', '去配置 AI 模型 →')}
                </Link>
              )}
              {summaryError.code === 'CACHE_DIR_NOT_CONFIGURED' && (
                <Link
                  to="/settings?tab=cache"
                  className="ml-3 shrink-0 rounded bg-red-500/20 px-2 py-0.5 text-red-200 hover:bg-red-500/30"
                >
                  {tr('Configure Cache Directory →', '去设置缓存目录 →')}
                </Link>
              )}
            </div>
          )}

          {runningSummary && (
            <div className="mb-3 rounded-md bg-[#161c2a] px-3 py-2 text-xs text-slate-400">
              <div className="flex items-center gap-2">
                <RefreshCw className="h-3 w-3 animate-spin" />
                {runningSummary.message}
                <button
                  className="text-red-400 hover:text-red-300"
                  onClick={() => cancelTask(runningSummary)}
                >
                  {tr('Cancel', '取消')}
                </button>
              </div>
              {runningSummary.lastToolCall && (
                <p className="mono mt-1 text-[11px] text-slate-600">🔍 {runningSummary.lastToolCall}</p>
              )}
            </div>
          )}

          {summary ? (
            <div className="space-y-4 text-sm">
              <section>
                <h3 className="mb-1 text-xs font-medium uppercase tracking-wide text-slate-500">
                  {tr('Motivation · Why', 'PR 动机 · Why')}
                </h3>
                <div className="md-body whitespace-pre-wrap text-slate-200">{summary.motivation}</div>
              </section>
              <section>
                <h3 className="mb-1 text-xs font-medium uppercase tracking-wide text-slate-500">
                  {tr('Key Changes · What', '核心修改点 · What')}
                </h3>
                <ul className="list-disc space-y-1 pl-5 text-slate-200">
                  {summary.keyChanges.map((change, i) => (
                    <li key={i}>{change}</li>
                  ))}
                </ul>
              </section>
              <section>
                <h3 className="mb-1 text-xs font-medium uppercase tracking-wide text-slate-500">
                  {tr('Impact & Risks · Impact', '影响与风险 · Impact')}
                </h3>
                <div className="md-body whitespace-pre-wrap text-slate-200">{summary.impact}</div>
              </section>
            </div>
          ) : (
            !runningSummary && (
              <p className="py-4 text-center text-sm text-slate-500">
                {tr(
                  'No summary generated for this language yet. Click "Generate Summary" to let AI analyze the entire PR.',
                  '该语言尚未生成摘要，点击「生成摘要」让 AI 阅读整个 PR 后总结',
                )}
              </p>
            )
          )}
        </div>

        {/* 建议阅读顺序 */}
        {summary && summary.readingOrder.length > 0 && (
          <div className="mt-4 rounded-lg border border-[#1e2536] bg-[#121826] p-5">
            <h2 className="mb-3 flex items-center gap-2 text-[15px] font-medium text-slate-200">
              <FileText className="h-4 w-4 text-[#8db2ff]" /> {tr('Suggested Reading Order', '建议阅读顺序')}
            </h2>
            <ol className="space-y-1.5">
              {summary.readingOrder.map((item, idx) => {
                const diffFile = meta;
                void diffFile;
                return (
                  <li key={item.filePath}>
                    <Link
                      to={`/repos/${repoId}/pr/${prNumber}/detail?file=${encodeURIComponent(item.filePath)}`}
                      className="group flex items-start gap-2.5 rounded-md p-2 hover:bg-[#1a2132]"
                    >
                      <span className="mono mt-0.5 text-xs text-slate-600">{idx + 1}.</span>
                      <span
                        className={`mt-0.5 rounded px-1.5 py-0.5 text-[11px] ${
                          item.category === 'core'
                            ? 'bg-[#3b62d9]/20 text-[#8db2ff]'
                            : item.category === 'test'
                              ? 'bg-emerald-500/15 text-emerald-400'
                              : item.category === 'docs'
                                ? 'bg-slate-500/20 text-slate-400'
                                : 'bg-amber-500/15 text-amber-400'
                        }`}
                      >
                        {categoryLabel(item.category)}
                      </span>
                      <div className="min-w-0">
                        <p className="mono truncate text-[13px] text-slate-200 group-hover:text-white">
                          {item.filePath}
                        </p>
                        <p className="text-xs text-slate-500">{item.reason}</p>
                      </div>
                    </Link>
                  </li>
                );
              })}
            </ol>
          </div>
        )}
      </div>
    </div>
  );
}
