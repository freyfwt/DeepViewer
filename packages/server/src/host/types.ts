import type { RemotePrComment } from '@deepviewer/shared';

export interface GitHostAuthStatus {
  authenticated: boolean;
  mode: 'pat' | 'gh_cli' | 'none';
  username?: string;
  scopes?: string[];
}

export interface RemotePrListItem {
  prNumber: number;
  title: string;
  state: 'open' | 'closed' | 'merged';
  isDraft: boolean;
  author: string;
  authorAvatarUrl: string | null;
  headRef: string;
  baseRef: string;
  headSha: string;
  baseSha: string;
  url: string;
  createdAt: string;
  updatedAt: string;
}

export interface RemotePrMeta extends RemotePrListItem {
  body: string;
  commitsCount: number;
  changedFilesCount: number;
  additions: number;
  deletions: number;
}

export interface PublishReviewCommentInput {
  path: string;
  body: string;
  side: 'LEFT' | 'RIGHT';
  line?: number; // 行级评论必填；文件级评论不传 line/start_line
  startLine?: number; // 仅多行且 startLine < line 时传
  startSide?: 'LEFT' | 'RIGHT';
  subjectType?: 'line' | 'file';
}

export interface GitHostProvider {
  readonly host: 'github';
  getAuthStatus(): Promise<GitHostAuthStatus>;
  getRepoMeta(
    owner: string,
    repo: string,
  ): Promise<{ defaultBranch: string; isPrivate: boolean; cloneUrl: string }>;
  listPullRequests(
    owner: string,
    repo: string,
    opts: {
      state: 'open' | 'closed' | 'all';
      author?: string;
      reviewRequested?: boolean; // 为 true 时按当前登录用户过滤
      page?: number;
      perPage?: number;
    },
  ): Promise<RemotePrListItem[]>;
  getPullRequest(owner: string, repo: string, prNumber: number): Promise<RemotePrMeta>;
  listPullRequestComments(owner: string, repo: string, prNumber: number): Promise<RemotePrComment[]>;
  publishReview(input: {
    owner: string;
    repo: string;
    prNumber: number;
    commitId: string;
    event: 'COMMENT' | 'APPROVE' | 'REQUEST_CHANGES' | 'PENDING_DRAFT';
    body?: string;
    comments: PublishReviewCommentInput[];
  }): Promise<{ reviewId: string; htmlUrl: string }>;
}
