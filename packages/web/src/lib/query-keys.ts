export const qk = {
  health: ['health'] as const,
  settings: ['settings'] as const,
  authStatus: ['auth-status'] as const,
  cacheStats: ['cache-stats'] as const,
  providers: ['providers'] as const,
  cliDetect: ['providers-cli-detect'] as const,
  repos: ['repos'] as const,
  analyzedPrs: (repoId?: string) => ['analyzed-prs', repoId ?? 'all'] as const,
  repoPrs: (repoId: string, state: string, filters: unknown) =>
    ['repo-prs', repoId, state, filters] as const,
  prDetail: (repoId: string, prNumber: number) => ['pr-detail', repoId, prNumber] as const,
  prOverview: (repoId: string, prNumber: number) => ['pr-overview', repoId, prNumber] as const,
  prDiff: (repoId: string, prNumber: number) => ['pr-diff', repoId, prNumber] as const,
  commentThreads: (commentId: string) => ['comment-threads', commentId] as const,
  contextThreads: (repoId: string, prNumber: number, targetType: string, targetKey: string) =>
    ['context-threads', repoId, prNumber, targetType, targetKey] as const,
};
