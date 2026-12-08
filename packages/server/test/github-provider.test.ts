import { describe, it, expect, vi } from 'vitest';
import type { OctokitLike } from '../src/host/github.provider.js';

const { createGithubProvider } = await import('../src/host/github.provider.js');

function makeFakeOctokit(): { client: OctokitLike; calls: Array<Record<string, unknown>> } {
  const calls: Array<Record<string, unknown>> = [];
  const client: OctokitLike = {
    rest: {
      pulls: {
        list: vi.fn(async () => ({ data: [] })),
        get: vi.fn(async () => ({ data: {} as never })),
        listReviewComments: vi.fn(async () => ({ data: [] })),
        createReview: vi.fn(async (params: Record<string, unknown>) => {
          calls.push(params);
          return { data: { id: 42, html_url: 'https://github.com/x/y/pull/1#review-42' } };
        }),
      },
      issues: {
        listComments: vi.fn(async () => ({ data: [] })),
      },
      users: {
        getAuthenticated: vi.fn(async () => ({
          data: { login: 'octocat' },
          headers: { 'x-oauth-scopes': 'repo, read:org' },
        })),
      },
      repos: {
        get: vi.fn(async () => ({
          data: { default_branch: 'main', private: false, clone_url: 'https://github.com/x/y.git' },
        })),
      },
    },
  };
  return { client, calls };
}

const okAuth = { token: 'ghp_fake', mode: 'pat' as const };

describe('github provider publishReview (防 422 铁律)', () => {
  it('PENDING_DRAFT omits the event field entirely', async () => {
    const { client, calls } = makeFakeOctokit();
    const provider = createGithubProvider(async () => okAuth, () => client);
    await provider.publishReview({
      owner: 'x',
      repo: 'y',
      prNumber: 1,
      commitId: 'abc',
      event: 'PENDING_DRAFT',
      body: 'summary',
      comments: [],
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]).not.toHaveProperty('event');
  });

  it('COMMENT/APPROVE/REQUEST_CHANGES pass the event field', async () => {
    const { client, calls } = makeFakeOctokit();
    const provider = createGithubProvider(async () => okAuth, () => client);
    await provider.publishReview({
      owner: 'x',
      repo: 'y',
      prNumber: 1,
      commitId: 'abc',
      event: 'REQUEST_CHANGES',
      body: 'needs work',
      comments: [],
    });
    expect(calls[0]!['event']).toBe('REQUEST_CHANGES');
  });

  it('single-line comments never send start_line', async () => {
    const { client, calls } = makeFakeOctokit();
    const provider = createGithubProvider(async () => okAuth, () => client);
    await provider.publishReview({
      owner: 'x',
      repo: 'y',
      prNumber: 1,
      commitId: 'abc',
      event: 'COMMENT',
      comments: [
        { path: 'a.ts', side: 'RIGHT', line: 5, body: 'b1' },
        { path: 'a.ts', side: 'RIGHT', line: 7, startLine: 7, body: 'b2' }, // startLine === line
      ],
    });
    const comments = calls[0]!['comments'] as Array<Record<string, unknown>>;
    expect(comments[0]).toEqual({ path: 'a.ts', side: 'RIGHT', line: 5, body: 'b1' });
    expect(comments[1]).not.toHaveProperty('start_line');
  });

  it('multi-line comments send start_line + start_side', async () => {
    const { client, calls } = makeFakeOctokit();
    const provider = createGithubProvider(async () => okAuth, () => client);
    await provider.publishReview({
      owner: 'x',
      repo: 'y',
      prNumber: 1,
      commitId: 'abc',
      event: 'COMMENT',
      comments: [{ path: 'a.ts', side: 'RIGHT', line: 12, startLine: 9, body: 'range' }],
    });
    const comments = calls[0]!['comments'] as Array<Record<string, unknown>>;
    expect(comments[0]).toEqual({
      path: 'a.ts',
      side: 'RIGHT',
      line: 12,
      start_line: 9,
      start_side: 'RIGHT',
      body: 'range',
    });
  });

  it('file-level comments send subject_type file without line/side', async () => {
    const { client, calls } = makeFakeOctokit();
    const provider = createGithubProvider(async () => okAuth, () => client);
    await provider.publishReview({
      owner: 'x',
      repo: 'y',
      prNumber: 1,
      commitId: 'abc',
      event: 'COMMENT',
      comments: [{ path: 'a.ts', side: 'RIGHT', body: 'file level', subjectType: 'file' }],
    });
    const comments = calls[0]!['comments'] as Array<Record<string, unknown>>;
    expect(comments[0]).toEqual({ path: 'a.ts', subject_type: 'file', body: 'file level' });
    expect(comments[0]).not.toHaveProperty('line');
    expect(comments[0]).not.toHaveProperty('side');
  });

  it('empty body is omitted (GitHub allows comment-only reviews)', async () => {
    const { client, calls } = makeFakeOctokit();
    const provider = createGithubProvider(async () => okAuth, () => client);
    await provider.publishReview({
      owner: 'x',
      repo: 'y',
      prNumber: 1,
      commitId: 'abc',
      event: 'COMMENT',
      body: '   ',
      comments: [{ path: 'a.ts', side: 'RIGHT', line: 1, body: 'c' }],
    });
    expect(calls[0]).not.toHaveProperty('body');
  });

  it('rejects REQUEST_CHANGES without body or comments', async () => {
    const { client } = makeFakeOctokit();
    const provider = createGithubProvider(async () => okAuth, () => client);
    await expect(
      provider.publishReview({
        owner: 'x',
        repo: 'y',
        prNumber: 1,
        commitId: 'abc',
        event: 'REQUEST_CHANGES',
        comments: [],
      }),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
  });

  it('wraps 422 responses with the failing message', async () => {
    const { client } = makeFakeOctokit();
    client.rest.pulls.createReview = vi.fn(() => {
      const err = new Error('Validation Failed') as Error & {
        status?: number;
        response?: { data?: { errors?: Array<{ message?: string }> } };
      };
      err.status = 422;
      err.response = { data: { errors: [{ message: 'pull_request_review_thread.target too far' }] } };
      throw err;
    });
    const provider = createGithubProvider(async () => okAuth, () => client);
    await expect(
      provider.publishReview({
        owner: 'x',
        repo: 'y',
        prNumber: 1,
        commitId: 'abc',
        event: 'COMMENT',
        comments: [{ path: 'a.ts', side: 'RIGHT', line: 1, body: 'c' }],
      }),
    ).rejects.toMatchObject({ code: 'GITHUB_API_ERROR', status: 502 });
  });
});

describe('github provider other endpoints', () => {
  it('listPullRequestComments merges review comments and issue comments', async () => {
    const { client } = makeFakeOctokit();
    client.rest.pulls.listReviewComments = vi.fn(async () => ({
      data: [
        {
          id: 1,
          body: 'line comment',
          path: 'src/a.ts',
          side: 'RIGHT',
          line: 10,
          original_line: null,
          user: { login: 'alice', avatar_url: 'https://avatar' },
          created_at: '2026-01-01T00:00:00Z',
          html_url: 'https://github.com/x/y/pull/1#discussion_r1',
        },
        {
          id: 2,
          body: 'outdated line comment',
          path: 'src/b.ts',
          line: null,
          original_line: 5,
          user: { login: 'bob', avatar_url: null },
          created_at: '2026-01-01T00:00:00Z',
          html_url: 'https://github.com/x/y/pull/1#discussion_r2',
        },
      ],
    }));
    client.rest.issues.listComments = vi.fn(async () => ({
      data: [
        {
          id: 99,
          body: 'top-level comment',
          user: { login: 'carol', avatar_url: null },
          created_at: '2026-01-02T00:00:00Z',
          html_url: 'https://github.com/x/y/pull/1#issuecomment-99',
        },
      ],
    }));
    const provider = createGithubProvider(async () => okAuth, () => client);
    const comments = await provider.listPullRequestComments('x', 'y', 1);
    expect(comments).toHaveLength(3);
    expect(comments[0]).toMatchObject({ filePath: 'src/a.ts', side: 'RIGHT', line: 10 });
    expect(comments[1]).toMatchObject({ filePath: 'src/b.ts', line: 5 });
    expect(comments[2]).toMatchObject({ filePath: null, line: null });
  });

  it('getAuthStatus returns username and scopes when authenticated', async () => {
    const { client } = makeFakeOctokit();
    const provider = createGithubProvider(async () => okAuth, () => client);
    const status = await provider.getAuthStatus();
    expect(status).toMatchObject({ authenticated: true, mode: 'pat', username: 'octocat' });
  });

  it('getAuthStatus reports unauthenticated when no token', async () => {
    const { client } = makeFakeOctokit();
    const provider = createGithubProvider(async () => ({ token: null, mode: 'none' }), () => client);
    const status = await provider.getAuthStatus();
    expect(status).toEqual({ authenticated: false, mode: 'none' });
  });

  it('throws GITHUB_AUTH_REQUIRED without token on API calls', async () => {
    const { client } = makeFakeOctokit();
    const provider = createGithubProvider(async () => ({ token: null, mode: 'none' }), () => client);
    await expect(provider.getRepoMeta('x', 'y')).rejects.toMatchObject({
      code: 'GITHUB_AUTH_REQUIRED',
      status: 401,
    });
  });

  it('getPullRequest maps detail fields', async () => {
    const { client } = makeFakeOctokit();
    client.rest.pulls.get = vi.fn(async () => ({
      data: {
        number: 7,
        title: 'T',
        state: 'open',
        draft: false,
        html_url: 'https://github.com/x/y/pull/7',
        created_at: '2026-01-01T00:00:00Z',
        updated_at: '2026-01-02T00:00:00Z',
        user: { login: 'alice', avatar_url: null },
        head: { ref: 'feat', sha: 'h1', repo: null },
        base: { ref: 'main', sha: 'b1' },
        body: 'desc',
        commits: 3,
        changed_files: 4,
        additions: 10,
        deletions: 2,
      },
    }));
    const provider = createGithubProvider(async () => okAuth, () => client);
    const pr = await provider.getPullRequest('x', 'y', 7);
    expect(pr).toMatchObject({
      prNumber: 7,
      commitsCount: 3,
      changedFilesCount: 4,
      additions: 10,
      deletions: 2,
      headSha: 'h1',
      baseSha: 'b1',
    });
  });
});
