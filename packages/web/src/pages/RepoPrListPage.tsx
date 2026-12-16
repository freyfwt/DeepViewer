import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useNavigate, useParams } from 'react-router-dom';
import { GitPullRequest, Lock, Search } from 'lucide-react';
import type { AnalyzedPrItem, PrListItem } from '@deepviewer/shared';
import { api } from '../lib/api.js';
import { qk } from '../lib/query-keys.js';
import { formatDateTime, useI18n } from '../i18n/index.js';

type StateFilter = 'open' | 'closed' | 'all' | 'analyzed';

export function RepoPrListPage() {
  const { lang, tr } = useI18n();
  const { repoId } = useParams<{ repoId: string }>();
  const navigate = useNavigate();
  const [state, setState] = useState<StateFilter>('open');
  const [reviewRequested, setReviewRequested] = useState(false);
  const [search, setSearch] = useState('');
  const [prJump, setPrJump] = useState('');

  const prsQuery = useQuery({
    queryKey: qk.repoPrs(repoId ?? '', state, { reviewRequested }),
    queryFn: () =>
      api<{ items: PrListItem[]; hasNextPage: boolean }>(
        `/api/repos/${repoId}/prs?state=${state}&reviewRequested=${reviewRequested}`,
      ),
    enabled: Boolean(repoId) && state !== 'analyzed',
  });

  const analyzedQuery = useQuery({
    queryKey: qk.analyzedPrs(repoId),
    queryFn: () => api<{ items: AnalyzedPrItem[] }>(`/api/prs/analyzed?repoId=${encodeURIComponent(repoId ?? '')}`),
    enabled: Boolean(repoId),
  });

  const rawItems: Array<
    PrListItem &
      Partial<Pick<AnalyzedPrItem, 'explanationCount' | 'reviewedFileCount' | 'commentCount' | 'lastAnalyzedAt'>>
  > = state === 'analyzed' ? (analyzedQuery.data?.items ?? []) : (prsQuery.data?.items ?? []);
  const activeLoading = state === 'analyzed' ? analyzedQuery.isLoading : prsQuery.isLoading;
  const activeError = state === 'analyzed' ? analyzedQuery.error : prsQuery.error;

  const items = rawItems.filter((item) => {
    if (!search.trim()) return true;
    const q = search.trim().toLowerCase();
    return (
      item.title.toLowerCase().includes(q) ||
      String(item.prNumber) === q.replace('#', '') ||
      item.author.toLowerCase().includes(q)
    );
  });

  const jumpToPr = () => {
    const n = Number(prJump.replace('#', '').trim());
    if (repoId && Number.isInteger(n) && n > 0) {
      navigate(`/repos/${repoId}/pr/${n}`);
    }
  };

  return (
    <div className="flex h-full flex-col overflow-hidden">
      {/* 顶部工具栏 */}
      <div className="flex shrink-0 flex-wrap items-center gap-3 border-b border-[#1e2536] px-5 py-3">
        <h1 className="text-[15px] font-semibold text-slate-100">{repoId ? '' : ''}Pull Requests</h1>
        <div className="flex rounded-md border border-[#2a3247] p-0.5 text-[13px]">
          {(['open', 'closed', 'all', 'analyzed'] as StateFilter[]).map((s) => (
            <button
              key={s}
              onClick={() => setState(s)}
              className={`rounded px-2.5 py-1 ${
                state === s ? 'bg-[#263145] text-white' : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              {s === 'open'
                ? 'Open'
                : s === 'closed'
                  ? 'Closed'
                  : s === 'all'
                    ? 'All'
                    : `${tr('Analyzed', '已分析')}${(analyzedQuery.data?.items.length ?? 0) > 0 ? ` (${analyzedQuery.data!.items.length})` : ''}`}
            </button>
          ))}
        </div>
        {state !== 'analyzed' && (
          <label className="flex cursor-pointer items-center gap-1.5 text-[13px] text-slate-400">
            <input
              type="checkbox"
              checked={reviewRequested}
              onChange={(e) => setReviewRequested(e.target.checked)}
              className="accent-[#3b62d9]"
            />
            {tr('Review requested', '仅看请求我 Review')}
          </label>
        )}
        <div className="relative ml-auto w-64">
          <Search className="absolute left-2.5 top-2 h-4 w-4 text-slate-600" />
          <input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder={tr('Search PR # / title / author', '搜索 PR 号 / 标题 / 作者')}
            className="w-full rounded-md border border-[#2a3247] bg-[#0f1420] py-1.5 pl-8 pr-3 text-[13px] outline-none placeholder:text-slate-600 focus:border-[#4a6dd6]"
          />
        </div>
        <div className="flex items-center gap-1.5">
          <input
            value={prJump}
            onChange={(e) => setPrJump(e.target.value)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
              if (e.key === 'Enter') jumpToPr();
            }}
            placeholder={tr('Jump to PR #', 'PR 号直达')}
            className="w-28 rounded-md border border-[#2a3247] bg-[#0f1420] px-2.5 py-1.5 text-[13px] outline-none placeholder:text-slate-600 focus:border-[#4a6dd6]"
          />
          <button
            onClick={jumpToPr}
            className="rounded-md bg-[#3b62d9] px-3 py-1.5 text-[13px] text-white hover:bg-[#4a72e8]"
          >
            {tr('Go', '跳转')}
          </button>
        </div>
      </div>

      {/* PR List */}
      <div className="min-h-0 flex-1 overflow-y-auto p-4">
        {activeLoading && <p className="py-10 text-center text-sm text-slate-500">{tr('Loading...', '加载中...')}</p>}
        {Boolean(activeError) && (
          <p className="py-10 text-center text-sm text-red-400">
            {tr('Failed to load: {message}', '加载失败：{message}', { message: (activeError as Error).message })}
          </p>
        )}
        {items.length === 0 && !activeLoading && (
          <p className="py-10 text-center text-sm text-slate-500">
            {state === 'analyzed'
              ? tr('No analyzed PRs in this repository yet', '该仓库下暂无已分析的 PR')
              : tr('No pull requests found', '暂无 PR')}
          </p>
        )}
        <div className="space-y-2">
          {items.map((item) => (
            <button
              key={item.prNumber}
              onClick={() => navigate(`/repos/${repoId}/pr/${item.prNumber}`)}
              className="block w-full rounded-lg border border-[#1e2536] bg-[#121826] p-4 text-left transition-colors hover:border-[#3d4a6b]"
            >
              <div className="flex items-start gap-3">
                <GitPullRequest
                  className={`mt-0.5 h-4 w-4 shrink-0 ${
                    item.state === 'merged'
                      ? 'text-purple-400'
                      : item.state === 'closed'
                        ? 'text-red-400'
                        : item.isDraft
                          ? 'text-slate-400'
                          : 'text-emerald-500'
                  }`}
                />
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="mono text-sm text-slate-300">#{item.prNumber}</span>
                    <span className="text-sm font-medium text-slate-100">{item.title}</span>
                    {item.isDraft && (
                      <span className="rounded border border-[#3d4a6b] px-1.5 py-0.5 text-[11px] text-slate-400">
                        Draft
                      </span>
                    )}
                  </div>
                  <div className="mt-1.5 flex flex-wrap items-center gap-2 text-xs text-slate-500">
                    <span className="flex items-center gap-1">
                      {item.author}
                      {item.authorAvatarUrl && (
                        <img src={item.authorAvatarUrl} alt="" className="ml-1 h-3.5 w-3.5 rounded-full" />
                      )}
                    </span>
                    <span className="mono">
                      {item.headRef} → {item.baseRef}
                    </span>
                    <span>
                      {item.lastAnalyzedAt
                        ? tr('Last analyzed {time}', '最近分析 {time}', {
                            time: formatDateTime(item.lastAnalyzedAt, lang),
                          })
                        : tr('Updated {time}', '更新于 {time}', {
                            time: formatDateTime(item.updatedAt, lang),
                          })}
                    </span>
                    {/* Local status badges */}
                    {item.localStatus.hasSummary && (
                      <span className="rounded bg-sky-500/15 px-1.5 py-0.5 text-sky-400">
                        {tr('Summarized', '已摘要')}
                      </span>
                    )}
                    {item.localStatus.hasExplanation && (
                      <span className="rounded bg-emerald-500/15 px-1.5 py-0.5 text-emerald-400">
                        {item.explanationCount
                          ? tr('Walkthrough ({count} files)', '已导读 {count} 文件', { count: item.explanationCount })
                          : tr('Walkthrough', '已导读')}
                      </span>
                    )}
                    {item.localStatus.hasReview && (item.commentCount ?? item.localStatus.pendingCommentCount) === 0 && (
                      <span className="rounded bg-emerald-500/12 px-1.5 py-0.5 text-emerald-400">
                        {item.reviewedFileCount
                          ? tr('Reviewed ({count} files · Clean)', '已检视 {count} 文件 · 无问题', {
                              count: item.reviewedFileCount,
                            })
                          : tr('Reviewed · Clean', '已检视 · 无问题')}
                      </span>
                    )}
                    {(item.commentCount ?? item.localStatus.pendingCommentCount) > 0 && (
                      <span className="rounded bg-violet-500/15 px-1.5 py-0.5 text-violet-300">
                        {tr('{count} comments', '意见 {count} 条', {
                          count: item.commentCount ?? item.localStatus.pendingCommentCount,
                        })}
                      </span>
                    )}
                    {item.localStatus.selectedCommentCount > 0 && (
                      <span className="rounded bg-[#3b62d9]/20 px-1.5 py-0.5 text-[#8db2ff]">
                        {tr('{count} selected', '待发布 {count} 条', {
                          count: item.localStatus.selectedCommentCount,
                        })}
                      </span>
                    )}
                    {item.localStatus.hasNewCommits && (
                      <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-amber-400">
                        {tr('New commits', '有新提交')}
                      </span>
                    )}
                  </div>
                </div>
              </div>
            </button>
          ))}
        </div>
        <div className="mt-3 flex items-center justify-center gap-3 text-xs text-slate-600">
          <Lock className="h-3 w-3" />
          {tr(
            'List data is fetched live from GitHub; badges come from local SQLite analysis state',
            '列表数据实时来自 GitHub；徽章来自本地 SQLite 分析状态',
          )}
        </div>
      </div>
    </div>
  );
}
