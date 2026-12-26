import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

// ---------- 环境准备（必须在 import server 模块之前） ----------
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'deepviewer-api-test-'));
process.env['DEEPVIEWER_DATA_DIR'] = tmpRoot;

const cacheDir = path.join(tmpRoot, 'cache');

// 构造本地 origin 仓库 + bare clone，模拟 GitHub 托管缓存
const originDir = path.join(tmpRoot, 'origin');
const OWNER = 'apiowner';
const REPO = 'apirepo';
let baseSha = '';
let headSha = '';

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 't',
      GIT_AUTHOR_EMAIL: 't@t',
      GIT_COMMITTER_NAME: 't',
      GIT_COMMITTER_EMAIL: 't@t',
    },
  });
}

beforeAll(() => {
  fs.mkdirSync(originDir, { recursive: true });
  git(originDir, ['init', '-b', 'main']);
  fs.writeFileSync(path.join(originDir, 'app.ts'), 'const a = 1;\nconst b = 2;\n');
  git(originDir, ['add', '-A']);
  git(originDir, ['commit', '-m', 'init']);
  baseSha = git(originDir, ['rev-parse', 'HEAD']).trim();

  git(originDir, ['checkout', '-b', 'feature']);
  fs.writeFileSync(path.join(originDir, 'app.ts'), 'const a = 1;\nconst b = 20;\nconst c = 3;\n');
  git(originDir, ['add', '-A']);
  git(originDir, ['commit', '-m', 'feature']);
  headSha = git(originDir, ['rev-parse', 'HEAD']).trim();

  fs.mkdirSync(cacheDir, { recursive: true });
  // 注意：host 存储值为 'github'，目录布局 repos/github/<owner>/<repo>.git
  const bareDir = path.join(cacheDir, 'repos', 'github', OWNER, `${REPO}.git`);
  execFileSync('git', ['clone', '--bare', originDir, bareDir], { encoding: 'utf8' });
  // 模拟 GitHub refs/pull/5/head
  git(bareDir, ['fetch', 'origin', `+refs/heads/feature:refs/pull/5/head`]);
});

afterAll(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

const appModule = await import('../src/app.js');
const { setGithubProviderForTest, resetGithubProvider } = await import(
  '../src/host/provider-instance.js'
);
const { startServer } = await import('../src/index.js');
const settingsRepo = await import('../src/db/repositories/settings.repo.js');
const reposRepo = await import('../src/db/repositories/repos.repo.js');
const prsRepo = await import('../src/db/repositories/prs.repo.js');
const commentsRepo = await import('../src/db/repositories/comments.repo.js');
const { closeDb } = await import('../src/db/client.js');
const { taskRegistry } = await import('../src/services/task-registry.js');

// ---------- GitHub mock ----------
const publishCalls: Array<Record<string, unknown>> = [];
const fakeProvider = {
  host: 'github' as const,
  async getAuthStatus() {
    return { authenticated: true, mode: 'pat' as const, username: 'apitester' };
  },
  async getRepoMeta() {
    return { defaultBranch: 'main', isPrivate: false, cloneUrl: `https://github.com/${OWNER}/${REPO}.git` };
  },
  async listPullRequests(_owner: string, _repo: string, opts: { page?: number; perPage?: number }) {
    const page = opts.page ?? 1;
    const all = [
      {
        prNumber: 5,
        title: 'Feature PR',
        state: 'open' as const,
        isDraft: false,
        author: 'alice',
        authorAvatarUrl: null,
        headRef: 'feature',
        baseRef: 'main',
        headSha,
        baseSha,
        url: `https://github.com/${OWNER}/${REPO}/pull/5`,
        createdAt: '2026-01-01T00:00:00Z',
        updatedAt: '2026-01-02T00:00:00Z',
      },
      {
        prNumber: 6,
        title: 'Another PR',
        state: 'open' as const,
        isDraft: true,
        author: 'bob',
        authorAvatarUrl: null,
        headRef: 'b2',
        baseRef: 'main',
        headSha,
        baseSha,
        url: `https://github.com/${OWNER}/${REPO}/pull/6`,
        createdAt: '2026-01-03T00:00:00Z',
        updatedAt: '2026-01-04T00:00:00Z',
      },
    ];
    const perPage = opts.perPage ?? 30;
    return all.slice((page - 1) * perPage, page * perPage);
  },
  async getPullRequest(_owner: string, _repo: string, prNumber: number) {
    return {
      prNumber,
      title: `Feature PR ${prNumber}`,
      state: 'open' as const,
      isDraft: false,
      author: 'alice',
      authorAvatarUrl: null,
      headRef: 'feature',
      baseRef: 'main',
      headSha,
      baseSha,
      url: `https://github.com/${OWNER}/${REPO}/pull/${prNumber}`,
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-02T00:00:00Z',
      body: 'PR body',
      commitsCount: 1,
      changedFilesCount: 1,
      additions: 1,
      deletions: 1,
    };
  },
  async listPullRequestComments() {
    return [];
  },
  async publishReview(input: Record<string, unknown>) {
    publishCalls.push(input);
    return { reviewId: 'gh-review-777', htmlUrl: 'https://github.com/x/y/pull/5#review-777' };
  },
};

let app: import('hono').Hono;
let repoId: string;

async function api(method: string, url: string, body?: unknown) {
  const res = await app.request(url, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  return res;
}

async function apiJson(method: string, url: string, body?: unknown) {
  const res = await api(method, url, body);
  const json = (await res.json().catch(() => null)) as unknown;
  return { status: res.status, json };
}

beforeAll(async () => {
  setGithubProviderForTest(fakeProvider);
  app = appModule.createApp();
  // 配置缓存目录指向本地 fixture
  settingsRepo.updateSettings({ cacheDir, githubAuthMode: 'pat', githubPat: 'fake-token' });
  const repo = reposRepo.addRepo({
    host: 'github',
    owner: OWNER,
    repo: REPO,
    defaultBranch: 'main',
    isPrivate: false,
  });
  repoId = repo.id;
});

afterAll(async () => {
  closeDb();
});

describe('health & settings', () => {
  it('GET /api/health', async () => {
    const { status, json } = await apiJson('GET', '/api/health');
    expect(status).toBe(200);
    expect(json).toMatchObject({ ok: true, version: '0.2.0' });
  });

  it('PUT /api/settings validates cache dir writability', async () => {
    const { status, json } = await apiJson('PUT', '/api/settings', {
      cacheDir: '/nonexistent-root-dir/xyz/abc',
    });
    expect([400, 403]).toContain(status);
    expect((json as { error: { code: string } }).error.code).toBe('VALIDATION_ERROR');
  });

  it('PUT /api/settings persists and never echoes plaintext PAT', async () => {
    const { status, json } = await apiJson('PUT', '/api/settings', {
      cacheRetentionDays: 30,
      githubPat: 'ghp_secret_value',
    });
    expect(status).toBe(200);
    expect((json as { cacheRetentionDays: number }).cacheRetentionDays).toBe(30);
    expect(JSON.stringify(json)).not.toContain('ghp_secret_value');
    expect((json as { hasGithubPat: boolean }).hasGithubPat).toBe(true);
  });

  it('error responses follow the unified format', async () => {
    const res = await api('GET', '/api/repos/not-exist/prs');
    expect(res.status).toBe(404);
    const json = (await res.json()) as { error: { code: string; message: string } };
    expect(json.error.code).toBe('NOT_FOUND');
    expect(json.error.message).toBeTruthy();
  });
});

describe('providers CRUD', () => {
  it('creates provider without leaking apiKey, updates, deletes', async () => {
    const created = await apiJson('POST', '/api/providers', {
      name: 'Test LLM',
      baseUrl: 'https://api.example.com/v1',
      model: 'test-model',
      apiKey: 'sk_test_123',
    });
    expect(created.status).toBe(201);
    const config = created.json as { id: string; hasApiKey: boolean };
    expect(config.hasApiKey).toBe(true);
    expect(JSON.stringify(created.json)).not.toContain('sk_test_123');

    // 缺 apiKey 新建被拒绝
    const noKey = await apiJson('POST', '/api/providers', {
      name: 'NoKey',
      baseUrl: 'https://api.example.com/v1',
      model: 'm',
    });
    expect(noKey.status).toBe(400);

    // 更新不回传明文
    const updated = await apiJson('PUT', `/api/providers/${config.id}`, { model: 'new-model' });
    expect((updated.json as { model: string }).model).toBe('new-model');

    // 连通性测试（假地址 → ok:false 但 200 返回）
    const tested = await apiJson('POST', `/api/providers/${config.id}/test`);
    expect(tested.status).toBe(200);
    expect((tested.json as { ok: boolean }).ok).toBe(false);

    const deleted = await apiJson('DELETE', `/api/providers/${config.id}`);
    expect(deleted.json).toEqual({ deleted: true });
  });
});

describe('repos & PR list', () => {
  it('adds repo via mock GitHub meta', async () => {
    const res = await apiJson('POST', '/api/repos', { input: `${OWNER}/${REPO}` });
    expect(res.status).toBe(201);
  });

  it('lists PRs with local status overlay', async () => {
    const res = await apiJson('GET', `/api/repos/${repoId}/prs?state=open`);
    expect(res.status).toBe(200);
    const body = res.json as {
      items: Array<{ prNumber: number; localStatus: { hasSummary: boolean } }>;
      hasNextPage: boolean;
    };
    expect(body.items.map((i) => i.prNumber).sort()).toEqual([5, 6]);
    expect(body.items[0]!.localStatus.hasSummary).toBe(false);
  });

  it('resolve parses PR reference and auto-adds repo', async () => {
    const res = await apiJson('POST', '/api/prs/resolve', {
      input: `https://github.com/${OWNER}/${REPO}/pull/5`,
    });
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ repoId, prNumber: 5 });
  });

  it('returns PR detail with summaries/remoteComments/draftSummary', async () => {
    const res = await apiJson('GET', `/api/prs/${repoId}/5`);
    expect(res.status).toBe(200);
    const body = res.json as { meta: { prNumber: number; worktreeReady: boolean }; summaries: unknown; remoteComments: unknown[]; draftSummary: string };
    expect(body.meta.prNumber).toBe(5);
    expect(body.meta.worktreeReady).toBe(false);
    expect(Array.isArray(body.remoteComments)).toBe(true);
    expect(body.draftSummary).toBe('');
  });
});

describe('SSE plumbing', () => {
  it('emits task_started then error frames for unconfigured LLM', async () => {
    settingsRepo.updateSettings({ defaultExplainProviderId: null });
    const res = await api('POST', `/api/prs/${repoId}/5/summary`, { lang: 'zh' });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    const text = await res.text();
    expect(text).toContain('task_started');
    expect(text).toContain('LLM_PROVIDER_NOT_CONFIGURED');
    expect(text).not.toContain('"type":"done"');
  });

  it('parses SSE frames with proper data: prefix', async () => {
    settingsRepo.updateSettings({ defaultExplainProviderId: null });
    const res = await api('POST', `/api/prs/${repoId}/5/sync`, {});
    const text = await res.text();
    expect(text).toMatch(/data: \{"type":"task_started"/);
    expect(text).toMatch(/data: \{"type":"error"/);
  });

  it('POST /api/tasks/:id/cancel cancels a registered task', async () => {
    const { taskId, controller } = taskRegistry.create('test');
    expect(controller.signal.aborted).toBe(false);
    const res = await apiJson('POST', `/api/tasks/${taskId}/cancel`, {});
    expect(res.json).toEqual({ cancelled: true });
    expect(controller.signal.aborted).toBe(true);
    const res2 = await apiJson('POST', '/api/tasks/tsk_nonexistent/cancel', {});
    expect(res2.json).toEqual({ cancelled: false });
  });
});

describe('PR file-content endpoint', () => {
  it('returns full file lines for RIGHT and LEFT sides and rejects path traversal', async () => {
    const prRow = prsRepo.requirePrByNumber(repoId, 5);
    prsRepo.setWorktreeHead(prRow.id, headSha);

    const rightRes = await apiJson('GET', `/api/prs/${repoId}/5/file-content?path=app.ts&side=RIGHT`);
    expect(rightRes.status).toBe(200);
    const rightBody = rightRes.json as { path: string; side: string; isBinary: boolean; totalLines: number; lines: string[] };
    expect(rightBody.path).toBe('app.ts');
    expect(rightBody.side).toBe('RIGHT');
    expect(rightBody.isBinary).toBe(false);
    expect(rightBody.totalLines).toBeGreaterThan(0);
    expect(rightBody.lines.length).toBe(rightBody.totalLines);

    const leftRes = await apiJson('GET', `/api/prs/${repoId}/5/file-content?path=app.ts&side=LEFT`);
    expect(leftRes.status).toBe(200);
    expect((leftRes.json as { side: string }).side).toBe('LEFT');

    // 路径穿越直接拒绝
    const badPath = await apiJson('GET', `/api/prs/${repoId}/5/file-content?path=../secret.txt`);
    expect(badPath.status).toBe(400);
  });
});

describe('publish-review flow', () => {
  it('intercepts outdated comments and publishes valid ones', async () => {
    // 手动准备 worktree 状态与本地 diff（绕过真实 sync）
    const prRow = prsRepo.requirePrByNumber(repoId, 5);
    prsRepo.setWorktreeHead(prRow.id, headSha);

    // 合法行评论：app.ts 新 diff 中 RIGHT 合法行包括 2、3 行
    const valid = commentsRepo.createComment({
      prId: prRow.id,
      headSha,
      filePath: 'app.ts',
      anchorType: 'line',
      side: 'RIGHT',
      startLine: 2,
      endLine: 3,
      severity: 'bug',
      source: 'ai',
      title: 'valid comment',
      body: 'check this',
    });
    // 过期行评论：行号远离 diff
    const outdated = commentsRepo.createComment({
      prId: prRow.id,
      headSha,
      filePath: 'app.ts',
      anchorType: 'line',
      side: 'RIGHT',
      startLine: 500,
      endLine: 501,
      severity: 'suggestion',
      source: 'ai',
      title: 'outdated comment',
      body: 'old line',
    });
    commentsRepo.saveDraftSummary(prRow.id, headSha, 'Overall summary body');

    // 模拟一次 PR 更新后的 reconcile：500 行远离 diff → 自动标记过期并取消勾选
    commentsRepo.reconcileCommentsOnNewCommit(prRow.id, headSha, headSha, [
      {
        path: 'app.ts',
        oldPath: null,
        status: 'modified',
        isBinary: false,
        isIgnored: false,
        isNonBusiness: false,
        fileBlobSha: 'x',
        fileHunkHash: 'y',
        additions: 1,
        deletions: 1,
        hunks: [],
        legalLeftLines: [1, 2],
        legalRightLines: [1, 2, 3],
      } as import('@deepviewer/shared').DiffFile,
    ]);
    expect(commentsRepo.getCommentById(outdated.id)!.isOutdated).toBe(true);
    expect(commentsRepo.getCommentById(valid.id)!.isOutdated).toBe(false);

    // 混合提交：过期意见被拦截
    const rejected = await apiJson('POST', `/api/prs/${repoId}/5/publish-review`, {
      event: 'COMMENT',
      summaryBody: 'Overall summary body',
      commentIds: [valid.id, outdated.id],
    });
    expect(rejected.status).toBe(400);
    expect((rejected.json as { error: { message: string } }).error.message).toContain('outdated');

    // 仅合法意见：发布成功并回写状态
    const ok = await apiJson('POST', `/api/prs/${repoId}/5/publish-review`, {
      event: 'COMMENT',
      summaryBody: 'Overall summary body',
      commentIds: [valid.id],
    });
    expect(ok.status).toBe(200);
    expect(ok.json).toMatchObject({ reviewId: 'gh-review-777', publishedCount: 1 });
    expect(commentsRepo.getCommentById(valid.id)!.publishedReviewId).toBe('gh-review-777');
    const draft = commentsRepo.getDraft(prRow.id, headSha)!;
    expect(draft.githubReviewId).toBe('gh-review-777');
    expect(draft.eventType).toBe('COMMENT');
    // mock 收到的载荷：多行行级评论带 startLine（真实 provider 再映射为 start_line）
    expect(publishCalls.length).toBe(1);
    const comments0 = publishCalls[0]!['comments'] as Array<Record<string, unknown>>;
    expect(comments0[0]).toMatchObject({ path: 'app.ts', side: 'RIGHT', line: 3, startLine: 2 });
    expect(publishCalls[0]!['body']).toBe('Overall summary body');
  });

  it('REQUEST_CHANGES requires body or comments (provider-level validation)', async () => {
    const res = await apiJson('POST', `/api/prs/${repoId}/5/publish-review`, {
      event: 'REQUEST_CHANGES',
      commentIds: [],
    });
    expect(res.status).toBe(400);
    expect((res.json as { error: { code: string } }).error.code).toBe('VALIDATION_ERROR');
  });
});

describe('manual comment creation', () => {
  it('creates manual comment with anchor clamping and forced unselected', async () => {
    const res = await apiJson('POST', `/api/prs/${repoId}/5/comments`, {
      filePath: 'app.ts',
      side: 'RIGHT',
      startLine: 9999,
      endLine: 9999,
      severity: 'nitpick',
      title: 'far comment',
      body: 'b',
    });
    expect(res.status).toBe(201);
    const comment = res.json as { id: string; anchorType: string; selectedForPublish: boolean; lineAdjustedNote: string | null };
    // 9999 远离 diff → 降级文件级
    expect(comment.anchorType).toBe('file');
    expect(comment.selectedForPublish).toBe(false);
    expect(comment.lineAdjustedNote).toContain('downgraded');

    // 行内合法意见
    const res2 = await apiJson('POST', `/api/prs/${repoId}/5/comments`, {
      filePath: 'app.ts',
      side: 'RIGHT',
      startLine: 3,
      endLine: 3,
      severity: 'question',
      title: 'inline',
      body: 'b',
    });
    expect((res2.json as { anchorType: string }).anchorType).toBe('line');
  });

  it('batch-select updates only unpublished comments', async () => {
    const res = await apiJson('POST', `/api/prs/${repoId}/5/comments/batch-select`, {
      selected: true,
    });
    expect(res.status).toBe(200);
    const { updatedCount } = res.json as { updatedCount: number };
    expect(updatedCount).toBeGreaterThan(0);
    const comments = commentsRepo.listComments(prsRepo.requirePrByNumber(repoId, 5).id, headSha);
    const published = comments.filter((c) => c.publishedReviewId);
    expect(published.every((c) => !c.selectedForPublish || c.publishedReviewId !== null)).toBe(true);
    // 全不选恢复
    await apiJson('POST', `/api/prs/${repoId}/5/comments/batch-select`, { selected: false });
  });
});

describe('static fallback', () => {
  it('serves index.html for SPA routes when web dist exists', async () => {
    const webDist = path.join(tmpRoot, 'web-dist');
    fs.mkdirSync(webDist, { recursive: true });
    fs.writeFileSync(
      path.join(webDist, 'index.html'),
      '<html><body>DeepViewer SPA</body></html>',
    );
    const assetsDir = path.join(webDist, 'assets');
    fs.mkdirSync(assetsDir);
    fs.writeFileSync(path.join(assetsDir, 'app.js'), 'console.log(1)');

    const appWithStatic = appModule.createApp();
    appModule.createStaticFallback(webDist)(appWithStatic);
    const res = await appWithStatic.request('/repos/abc/pr/1/detail');
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('DeepViewer SPA');
    const assetRes = await appWithStatic.request('/assets/app.js');
    expect(assetRes.status).toBe(200);
    expect(assetRes.headers.get('content-type')).toContain('javascript');
    const apiRes = await appWithStatic.request('/api/health');
    expect(apiRes.status).toBe(200);
  });
});

describe('CLI server startup', () => {
  it('startServer responds to /api/health and closes cleanly', async () => {
    resetGithubProvider();
    setGithubProviderForTest(fakeProvider);
    const server = await startServer({ port: 0 });
    const res = await fetch(`${server.url}/api/health`);
    expect(res.status).toBe(200);
    const json = (await res.json()) as { ok: boolean };
    expect(json.ok).toBe(true);
    await server.close();
  });
});
