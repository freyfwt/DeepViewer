import { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import { ArrowRight, GitPullRequest, History, Search } from 'lucide-react';
import type { AnalyzedPrItem } from '@deepviewer/shared';
import { api } from '../lib/api.js';
import { qk } from '../lib/query-keys.js';

type ArtifactFilter = 'all' | 'summary' | 'explanation' | 'comment';

export function AnalyzedPrsPage() {
  const navigate = useNavigate();
  const [artifactFilter, setArtifactFilter] = useState<ArtifactFilter>('all');
  const [repoFilter, setRepoFilter] = useState<string>('all');
  const [search, setSearch] = useState('');

  const query = useQuery({
    queryKey: qk.analyzedPrs(),
    queryFn: () => api<{ items: AnalyzedPrItem[] }>('/api/prs/analyzed'),
  });

  const allItems = query.data?.items ?? [];

  const repoOptions = useMemo(() => {
    const map = new Map<string, string>();
    for (const item of allItems) {
      map.set(item.repoId, `${item.repoOwner}/${item.repoName}`);
    }
    return [...map.entries()];
  }, [allItems]);

  const items = useMemo(() => {
    const q = search.trim().toLowerCase();
    return allItems.filter((item) => {
      if (repoFilter !== 'all' && item.repoId !== repoFilter) return false;
      if (artifactFilter === 'summary' && !item.localStatus.hasSummary) return false;
      if (artifactFilter === 'explanation' && !item.localStatus.hasExplanation) return false;
      if (artifactFilter === 'comment' && item.commentCount === 0 && item.reviewedFileCount === 0) return false;
      if (!q) return true;
      return (
        item.title.toLowerCase().includes(q) ||
        String(item.prNumber) === q.replace('#', '') ||
        item.author.toLowerCase().includes(q) ||
        `${item.repoOwner}/${item.repoName}`.toLowerCase().includes(q)
      );
    });
  }, [allItems, artifactFilter, repoFilter, search]);

  return (
    <div className="flex h-full flex-col overflow-hidden">
      <div className="flex shrink-0 flex-wrap items-center gap-3 border-b border-[#1e2536] px-5 py-3">
        <h1 className="flex items-center gap-2 text-[15px] font-semibold text-slate-100">
          <History className="h-4 w-4 text-[#8db2ff]" />
          已分析 PR
          <span className="rounded bg-[#1b2334] px-1.5 py-0.5 text-xs font-normal text-slate-400">
            {allItems.length}
          </span>
        </h1>
        <div className="flex rounded-md border border-[#2a3247] p-0.5 text-[13px]">
          {(
            [
              ['all', '全部'],
              ['summary', '已摘要'],
              ['explanation', '已导读'],
              ['comment', '已检视'],
            ] as Array<[ArtifactFilter, string]>
          ).map(([val, label]) => (
            <button
              key={val}
              onClick={() => setArtifactFilter(val)}
              className={`rounded px-2.5 py-1 ${
                artifactFilter === val ? 'bg-[#263145] text-white' : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              {label}
            </button>
          ))}
        </div>
        {repoOptions.length > 1 && (
          <select
            value={repoFilter}
            onChange={(e) => setRepoFilter(e.target.value)}
            className="rounded-md border border-[#2a3247] bg-[#0f1420] px-2.5 py-1.5 text-xs text-slate-300 outline-none"
          >
            <option value="all">全部仓库</option>
            {repoOptions.map(([id, slug]) => (
              <option key={id} value={id}>
                {slug}
              </option>
            ))}
          </select>
        )}
        <div className="relative ml-auto w-64">
          <Search className="absolute left-2.5 top-2 h-4 w-4 text-slate-600" />
          <input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="搜索仓库 / PR 号 / 标题 / 作者"
            className="w-full rounded-md border border-[#2a3247] bg-[#0f1420] py-1.5 pl-8 pr-3 text-[13px] outline-none placeholder:text-slate-600 focus:border-[#4a6dd6]"
          />
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto p-4">
        {query.isLoading && <p className="py-10 text-center text-sm text-slate-500">加载中...</p>}
        {!query.isLoading && items.length === 0 && (
          <p className="py-16 text-center text-sm text-slate-500">
            {allItems.length === 0
              ? '还没有分析过的 PR。打开任意 PR 生成摘要、代码导读或代码检视后会自动收录在这里。'
              : '没有符合当前筛选条件的 PR'}
          </p>
        )}
        <div className="space-y-2">
          {items.map((item) => (
            <div
              key={item.id}
              onClick={() => navigate(`/repos/${item.repoId}/pr/${item.prNumber}`)}
              className="group flex cursor-pointer items-start gap-3 rounded-lg border border-[#1e2536] bg-[#121826] p-4 transition-colors hover:border-[#3d4a6b]"
            >
              <GitPullRequest
                className={`mt-0.5 h-4 w-4 shrink-0 ${
                  item.state === 'merged'
                    ? 'text-purple-400'
                    : item.state === 'closed'
                      ? 'text-red-400'
                      : 'text-emerald-500'
                }`}
              />
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="mono rounded bg-[#1b2334] px-1.5 py-0.5 text-[11px] text-slate-400">
                    {item.repoOwner}/{item.repoName}
                  </span>
                  <span className="mono text-sm text-slate-300">#{item.prNumber}</span>
                  <span className="text-sm font-medium text-slate-100">{item.title}</span>
                  {item.isDraft && (
                    <span className="rounded border border-[#3d4a6b] px-1.5 py-0.5 text-[11px] text-slate-400">
                      Draft
                    </span>
                  )}
                </div>
                <div className="mt-1.5 flex flex-wrap items-center gap-2 text-xs text-slate-500">
                  <span>{item.author}</span>
                  <span className="mono">
                    {item.headRef} → {item.baseRef}
                  </span>
                  <span>最近分析 {new Date(item.lastAnalyzedAt).toLocaleString()}</span>
                  {item.localStatus.hasSummary && (
                    <span className="rounded bg-sky-500/15 px-1.5 py-0.5 text-sky-400">已摘要</span>
                  )}
                  {item.explanationCount > 0 && (
                    <span className="rounded bg-emerald-500/15 px-1.5 py-0.5 text-emerald-400">
                      已导读 {item.explanationCount} 文件
                    </span>
                  )}
                  {item.reviewedFileCount > 0 && item.commentCount === 0 && (
                    <span className="rounded bg-emerald-500/12 px-1.5 py-0.5 text-emerald-400">
                      已检视 {item.reviewedFileCount} 文件 · 无问题
                    </span>
                  )}
                  {item.commentCount > 0 && (
                    <span className="rounded bg-violet-500/15 px-1.5 py-0.5 text-violet-300">
                      意见 {item.commentCount} 条
                    </span>
                  )}
                  {item.localStatus.selectedCommentCount > 0 && (
                    <span className="rounded bg-[#3b62d9]/20 px-1.5 py-0.5 text-[#8db2ff]">
                      待发布 {item.localStatus.selectedCommentCount} 条
                    </span>
                  )}
                  {item.localStatus.hasNewCommits && (
                    <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-amber-400">有新提交</span>
                  )}
                </div>
              </div>
              <button
                onClick={(e) => {
                  e.stopPropagation();
                  navigate(`/repos/${item.repoId}/pr/${item.prNumber}/detail`);
                }}
                className="flex shrink-0 items-center gap-1 self-center rounded-md border border-[#2a3247] bg-[#161c2a] px-2.5 py-1.5 text-xs text-slate-300 hover:border-[#3b62d9] hover:text-white"
              >
                详情 <ArrowRight className="h-3 w-3" />
              </button>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
