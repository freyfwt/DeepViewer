import { Octokit } from '@octokit/rest';
import type { RemotePrComment } from '@deepviewer/shared';
import { AppError } from '../errors.js';
import type { ResolvedGithubAuth } from './github-auth.js';
import type {
  GitHostAuthStatus,
  GitHostProvider,
  PublishReviewCommentInput,
  RemotePrListItem,
  RemotePrMeta,
} from './types.js';

// ---------- GitHub REST 响应的最小结构（仅取所需字段） ----------

interface GhUser {
  login: string;
  avatar_url: string | null;
}

interface GhPullBase {
  number: number;
  title: string;
  state: string;
  draft?: boolean;
  merged_at?: string | null;
  html_url: string;
  created_at: string;
  updated_at: string;
  user: GhUser | null;
  head: { ref: string; sha: string; repo: { private?: boolean } | null };
  base: { ref: string; sha: string; repo: { default_branch?: string } };
  body?: string | null;
  requested_reviewers?: GhUser[];
  commits?: number;
  changed_files?: number;
  additions?: number;
  deletions?: number;
}

interface GhReviewComment {
  id: number;
  body: string;
  path?: string;
  side?: string;
  line?: number | null;
  original_line?: number | null;
  user: GhUser | null;
  created_at: string;
  html_url: string;
  in_reply_to_id?: number | null;
}

interface GhIssueComment {
  id: number;
  body: string;
  user: GhUser | null;
  created_at: string;
  html_url: string;
}

export interface OctokitLike {
  rest: {
    pulls: {
      list(params: Record<string, unknown>): Promise<{ data: GhPullBase[] }>;
      get(params: Record<string, unknown>): Promise<{ data: GhPullBase }>;
      listReviewComments(params: Record<string, unknown>): Promise<{ data: GhReviewComment[] }>;
      createReview(params: Record<string, unknown>): Promise<{
        data: { id: number; html_url: string };
      }>;
    };
    issues: {
      listComments(params: Record<string, unknown>): Promise<{ data: GhIssueComment[] }>;
    };
    users: {
      getAuthenticated(): Promise<{
        data: { login: string };
        headers: Record<string, unknown>;
      }>;
    };
    repos: {
      get(params: Record<string, unknown>): Promise<{
        data: { default_branch: string; private: boolean; clone_url: string };
      }>;
    };
  };
}

export type OctokitFactory = (token: string) => OctokitLike;

const defaultOctokitFactory: OctokitFactory = (token) => {
  return new Octokit({ auth: token }) as unknown as OctokitLike;
};

function mapState(pr: GhPullBase): 'open' | 'closed' | 'merged' {
  if (pr.state === 'open') return 'open';
  if (pr.merged_at) return 'merged';
  return 'closed';
}

function toListItem(pr: GhPullBase): RemotePrListItem {
  return {
    prNumber: pr.number,
    title: pr.title,
    state: mapState(pr),
    isDraft: Boolean(pr.draft),
    author: pr.user?.login ?? 'unknown',
    authorAvatarUrl: pr.user?.avatar_url ?? null,
    headRef: pr.head?.ref ?? '',
    baseRef: pr.base?.ref ?? '',
    headSha: pr.head?.sha ?? '',
    baseSha: pr.base?.sha ?? '',
    url: pr.html_url,
    createdAt: pr.created_at,
    updatedAt: pr.updated_at,
  };
}

export function createGithubProvider(
  getAuth: () => Promise<ResolvedGithubAuth>,
  octokitFactory: OctokitFactory = defaultOctokitFactory,
): GitHostProvider {
  async function withOctokit<T>(fn: (client: OctokitLike) => Promise<T>): Promise<T> {
    const auth = await getAuth();
    if (!auth.token) {
      throw new AppError(
        401,
        'GITHUB_AUTH_REQUIRED',
        'Please configure a GitHub Token in Settings or sign in with gh CLI first',
      );
    }
    const client = octokitFactory(auth.token);
    try {
      return await fn(client);
    } catch (err) {
      throw mapGithubError(err);
    }
  }

  return {
    host: 'github',

    async getAuthStatus(): Promise<GitHostAuthStatus> {
      const auth = await getAuth();
      if (!auth.token) {
        return { authenticated: false, mode: 'none' };
      }
      try {
        const client = octokitFactory(auth.token);
        const res = await client.rest.users.getAuthenticated();
        const scopes = (res.headers?.['x-oauth-scopes'] as string | undefined)?.split(', ') ?? [];
        return {
          authenticated: true,
          mode: auth.mode,
          username: res.data.login,
          scopes: scopes.filter(Boolean),
        };
      } catch (err) {
        void mapGithubError(err);
        return { authenticated: false, mode: auth.mode };
      }
    },

    async getRepoMeta(owner, repo) {
      return withOctokit(async (client) => {
        const res = await client.rest.repos.get({ owner, repo });
        return {
          defaultBranch: res.data.default_branch,
          isPrivate: res.data.private,
          cloneUrl: res.data.clone_url,
        };
      });
    },

    async listPullRequests(owner, repo, opts) {
      const state = opts.state === 'all' ? 'all' : opts.state;
      const perPage = Math.min(opts.perPage ?? 30, 100);
      const page = Math.max(opts.page ?? 1, 1);

      let login: string | undefined;
      if (opts.reviewRequested) {
        login = await withOctokit(async (client) => {
          const me = await client.rest.users.getAuthenticated();
          return me.data.login;
        });
      }

      return withOctokit(async (client) => {
        // 为了支持 author / reviewRequested 客户端过滤，预取前 N 页
        const maxPages = 10;
        const need = page * perPage;
        const filtered: RemotePrListItem[] = [];
        let hasMoreUpstream = false;
        for (let p = 1; p <= maxPages; p += 1) {
          const res = await client.rest.pulls.list({
            owner,
            repo,
            state,
            per_page: 100,
            page: p,
            sort: 'updated',
            direction: 'desc',
          });
          for (const pr of res.data) {
            if (pr.state === 'open' || pr.state === 'closed') {
              if (opts.author && pr.user?.login !== opts.author) continue;
              if (opts.reviewRequested && !(pr.requested_reviewers ?? []).some((u) => u.login === login)) {
                continue;
              }
              filtered.push(toListItem(pr));
            }
          }
          if (res.data.length < 100) {
            hasMoreUpstream = false;
            break;
          }
          hasMoreUpstream = true;
          if (filtered.length >= need + perPage) break;
        }
        const start = (page - 1) * perPage;
        const items = filtered.slice(start, start + perPage);
        void hasMoreUpstream;
        return items;
      });
    },

    async getPullRequest(owner, repo, prNumber) {
      return withOctokit(async (client) => {
        const res = await client.rest.pulls.get({ owner, repo, pull_number: prNumber });
        const pr = res.data;
        return {
          ...toListItem(pr),
          body: pr.body ?? '',
          commitsCount: pr.commits ?? 0,
          changedFilesCount: pr.changed_files ?? 0,
          additions: pr.additions ?? 0,
          deletions: pr.deletions ?? 0,
        } satisfies RemotePrMeta;
      });
    },

    async listPullRequestComments(owner, repo, prNumber) {
      return withOctokit(async (client) => {
        const reviewRes = await client.rest.pulls.listReviewComments({
          owner,
          repo,
          pull_number: prNumber,
          per_page: 100,
        });
        const issueRes = await client.rest.issues.listComments({
          owner,
          repo,
          issue_number: prNumber,
          per_page: 100,
        });
        const out: RemotePrComment[] = [];
        for (const c of reviewRes.data) {
          out.push({
            id: c.id,
            author: c.user?.login ?? 'unknown',
            authorAvatarUrl: c.user?.avatar_url ?? null,
            filePath: c.path ?? null,
            side: c.side === 'LEFT' ? 'LEFT' : 'RIGHT',
            line: c.line ?? c.original_line ?? null,
            body: c.body,
            createdAt: c.created_at,
            htmlUrl: c.html_url,
          });
        }
        for (const c of issueRes.data) {
          out.push({
            id: c.id,
            author: c.user?.login ?? 'unknown',
            authorAvatarUrl: c.user?.avatar_url ?? null,
            filePath: null,
            side: null,
            line: null,
            body: c.body,
            createdAt: c.created_at,
            htmlUrl: c.html_url,
          });
        }
        return out;
      });
    },

    async publishReview(input) {
      return withOctokit(async (client) => {
        const { owner, repo, prNumber, commitId, event, body, comments } = input;

        // REQUEST_CHANGES pre-check: at least body or one inline comment is required
        if (event === 'REQUEST_CHANGES' && !(body ?? '').trim() && comments.length === 0) {
          throw new AppError(
            400,
            'VALIDATION_ERROR',
            'Request Changes requires a summary body or at least one inline comment',
          );
        }

        const mapped = comments.map((c: PublishReviewCommentInput) => {
          if (c.subjectType === 'file') {
            // 文件级降级评论：不传 line / side
            return { path: c.path, subject_type: 'file' as const, body: c.body };
          }
          if (c.startLine !== undefined && c.line !== undefined && c.startLine < c.line) {
            // 行级多行评论
            return {
              path: c.path,
              side: c.side,
              line: c.line,
              start_line: c.startLine,
              start_side: c.startSide ?? c.side,
              body: c.body,
            };
          }
          // 行级单行评论：不能传 start_line === line（GitHub 会报 422）
          return { path: c.path, side: c.side, line: c.line, body: c.body };
        });

        const params: Record<string, unknown> = {
          owner,
          repo,
          pull_number: prNumber,
          commit_id: commitId,
          comments: mapped,
        };
        if (event !== 'PENDING_DRAFT') {
          // PENDING_DRAFT 必须完全省略 event 字段（省略即创建 Pending Review 草稿）
          params['event'] = event;
        }
        const trimmedBody = body?.trim();
        if (trimmedBody) {
          params['body'] = trimmedBody;
        }

        const res = await client.rest.pulls.createReview(params);
        return { reviewId: String(res.data.id), htmlUrl: res.data.html_url };
      });
    },
  };
}

function mapGithubError(err: unknown): AppError {
  if (err instanceof AppError) return err;
  const status = (err as { status?: number; response?: { status?: number } })?.status
    ?? (err as { response?: { status?: number } })?.response?.status;
  const message = ((err as Error)?.message ?? 'GitHub API request failed').slice(0, 500);
  if (status === 401 || status === 403 || status === 404) {
    return new AppError(
      status === 404 ? 404 : 401,
      status === 404 ? 'NOT_FOUND' : 'GITHUB_AUTH_REQUIRED',
      status === 404
        ? 'Repository or resource not found (or access denied)'
        : 'GitHub authentication failed or insufficient permissions; please check your token',
      undefined,
    );
  }
  if (status === 422) {
    const ghErrors = (
      err as { response?: { data?: { errors?: Array<{ message?: string }> } } }
    )?.response?.data?.errors;
    const detail = Array.isArray(ghErrors)
      ? ghErrors.map((e) => e?.message ?? JSON.stringify(e)).join('; ')
      : message;
    return new AppError(502, 'GITHUB_API_ERROR', `GitHub rejected the request (422): ${detail}`);
  }
  return new AppError(502, 'GITHUB_API_ERROR', `GitHub API error: ${message}`);
}
