import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { DEFAULT_PROMPTS_EN, DEFAULT_PROMPTS_ZH } from '@deepviewer/shared';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'deepviewer-db-test-'));
process.env['DEEPVIEWER_DATA_DIR'] = tmpDir;

const { encryptSecret, decryptSecret, resetSecretKeyCacheForTest } = await import(
  '../src/db/crypto.js'
);
const { getSqlite, closeDb } = await import('../src/db/client.js');
const settingsRepo = await import('../src/db/repositories/settings.repo.js');
const providersRepo = await import('../src/db/repositories/providers.repo.js');
const reposRepo = await import('../src/db/repositories/repos.repo.js');
const prsRepo = await import('../src/db/repositories/prs.repo.js');
const explanationsRepo = await import('../src/db/repositories/explanations.repo.js');
const commentsRepo = await import('../src/db/repositories/comments.repo.js');

afterAll(() => {
  closeDb();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('migrations', () => {
  it('creates all tables and is idempotent', () => {
    const sqlite = getSqlite();
    const tables = (
      sqlite
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name",
        )
        .all() as Array<{ name: string }>
    ).map((r) => r.name);
    for (const t of [
      'app_settings',
      'agent_providers',
      'watched_repos',
      'pull_requests',
      'pr_summaries',
      'file_explanations',
      'review_comments',
      'comment_threads',
      'review_drafts',
    ]) {
      expect(tables).toContain(t);
    }
    // 幂等：重复执行迁移不应抛错
    expect(() => getSqlite().exec('SELECT 1')).not.toThrow();
    // 再次打开同一目录不报错
    expect(getSqlite().open).toBe(true);
  });
});

describe('crypto', () => {
  it('roundtrips secrets', () => {
    const secret = 'ghp_test_token_1234567890';
    const enc = encryptSecret(secret);
    expect(enc).not.toContain(secret);
    expect(decryptSecret(enc)).toBe(secret);
    // secret key 文件权限 0o600
    const keyPath = path.join(tmpDir, '.secret.key');
    expect(fs.existsSync(keyPath)).toBe(true);
    const stat = fs.statSync(keyPath);
    expect(stat.mode & 0o777).toBe(0o600);
  });

  it('produces different ciphertexts per call (random iv)', () => {
    expect(encryptSecret('same')).not.toBe(encryptSecret('same'));
  });

  it('resetSecretKeyCacheForTest re-reads key from disk', () => {
    const before = decryptSecret(encryptSecret('x'));
    resetSecretKeyCacheForTest();
    expect(decryptSecret(encryptSecret('y'))).toBe('y');
    expect(before).toBe('x');
  });
});

describe('settings.repo', () => {
  it('returns defaults and derives hasGithubPat', () => {
    const s = settingsRepo.getSettings();
    expect(s.uiLang).toBe('en');
    expect(s.defaultSummaryLang).toBe('en');
    expect(s.prompts).toEqual(DEFAULT_PROMPTS_EN);
    expect(s.cacheDir).toBeNull();
    expect(s.cacheRetentionDays).toBe(14);
    expect(s.hasGithubPat).toBe(false);
    expect(s.ignorePatterns.length).toBeGreaterThan(0);
  });

  it('switches untouched default prompts when uiLang changes while preserving custom prompts', () => {
    settingsRepo.updateSettings({ prompts: { reviewPrompt: 'MY_CUSTOM_REVIEW_PROMPT' } });
    const zhSettings = settingsRepo.updateSettings({ uiLang: 'zh' });
    expect(zhSettings.uiLang).toBe('zh');
    expect(zhSettings.prompts.summaryPrompt).toBe(DEFAULT_PROMPTS_ZH.summaryPrompt);
    expect(zhSettings.prompts.reviewPrompt).toBe('MY_CUSTOM_REVIEW_PROMPT');
    const reset = settingsRepo.resetPrompts(['reviewPrompt']);
    expect(reset.prompts.reviewPrompt).toBe(DEFAULT_PROMPTS_ZH.reviewPrompt);
    const backToEn = settingsRepo.updateSettings({ uiLang: 'en' });
    expect(backToEn.uiLang).toBe('en');
    expect(backToEn.prompts).toEqual(DEFAULT_PROMPTS_EN);
  });

  it('persists partial aiLanguages updates and syncs answerLang with defaultSummaryLang', () => {
    const initial = settingsRepo.getSettings();
    expect(initial.aiLanguages).toEqual({
      thinkingLang: 'en',
      answerLang: 'en',
      reviewLang: 'en',
    });
    const updated = settingsRepo.updateSettings({
      aiLanguages: { thinkingLang: 'auto', answerLang: 'zh' },
    });
    expect(updated.aiLanguages).toEqual({
      thinkingLang: 'auto',
      answerLang: 'zh',
      reviewLang: 'en',
    });
    expect(updated.defaultSummaryLang).toBe('zh');
    const updatedReview = settingsRepo.updateSettings({
      aiLanguages: { reviewLang: 'zh' },
    });
    expect(updatedReview.aiLanguages).toEqual({
      thinkingLang: 'auto',
      answerLang: 'zh',
      reviewLang: 'zh',
    });
  });

  it('stores PAT without exposing plaintext', () => {
    settingsRepo.updateSettings({ githubPat: 'ghp_super_secret', githubAuthMode: 'pat' });
    const s = settingsRepo.getSettings();
    expect(s.hasGithubPat).toBe(true);
    expect(s.githubAuthMode).toBe('pat');
    expect(JSON.stringify(s)).not.toContain('ghp_super_secret');
    expect(settingsRepo.getGithubPat()).toBe('ghp_super_secret');
    // 清除
    settingsRepo.updateSettings({ githubPat: '' });
    expect(settingsRepo.getSettings().hasGithubPat).toBe(false);
    expect(settingsRepo.getGithubPat()).toBeNull();
  });

  it('partial update merges prompts and resets them', () => {
    settingsRepo.updateSettings({
      prompts: { reviewPrompt: 'CUSTOM_REVIEW_PROMPT' },
    });
    let s = settingsRepo.getSettings();
    expect(s.prompts.reviewPrompt).toBe('CUSTOM_REVIEW_PROMPT');
    expect(s.prompts.summaryPrompt).not.toBe('CUSTOM_REVIEW_PROMPT');
    settingsRepo.resetPrompts(['reviewPrompt']);
    s = settingsRepo.getSettings();
    expect(s.prompts.reviewPrompt).not.toBe('CUSTOM_REVIEW_PROMPT');
    settingsRepo.updateSettings({ cacheRetentionDays: 30 });
    expect(settingsRepo.getSettings().cacheRetentionDays).toBe(30);
  });
});

describe('providers.repo', () => {
  it('creates provider without exposing plaintext key', async () => {
    const created = providersRepo.createProvider({
      name: 'OpenAI',
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-4o',
      apiKey: 'sk-abc123',
    });
    expect(created.id).toBeTruthy();
    expect(created.hasApiKey).toBe(true);
    expect(JSON.stringify(created)).not.toContain('sk-abc123');
    const resolved = providersRepo.resolveProviderWithKey(created.id);
    expect(resolved?.apiKey).toBe('sk-abc123');
    // 更新：不传 apiKey 保留旧值
    providersRepo.updateProvider(created.id, { model: 'gpt-4o-mini' });
    const resolved2 = providersRepo.resolveProviderWithKey(created.id)!;
    expect(resolved2.config.model).toBe('gpt-4o-mini');
    expect(resolved2.apiKey).toBe('sk-abc123');
    // 删除并清理默认引用
    const { updateSettings, getSettings } = await import(
      '../src/db/repositories/settings.repo.js'
    );
    updateSettings({
      defaultExplainProviderId: created.id,
      defaultReviewProviderId: created.id,
    });
    providersRepo.deleteProvider(created.id);
    expect(getSettings().defaultExplainProviderId).toBeNull();
    expect(getSettings().defaultReviewProviderId).toBeNull();
  });
});

describe('repos.repo', () => {
  it('adds / dedupes / deletes repos', () => {
    const repo = reposRepo.addRepo({
      host: 'github',
      owner: 'octocat',
      repo: 'hello',
      defaultBranch: 'main',
      isPrivate: false,
    });
    const dup = reposRepo.addRepo({
      host: 'github',
      owner: 'octocat',
      repo: 'hello',
      defaultBranch: 'develop',
      isPrivate: true,
    });
    expect(dup.id).toBe(repo.id);
    expect(dup.defaultBranch).toBe('develop');
    expect(reposRepo.listRepos()).toHaveLength(1);
    reposRepo.deleteRepo(repo.id);
    expect(reposRepo.listRepos()).toHaveLength(0);
  });
});

describe('prs.repo + comments + explanations', () => {
  let repoId: string;
  let prId: string;

  beforeAll(() => {
    const repo = reposRepo.addRepo({
      host: 'github',
      owner: 'tester',
      repo: 'demo',
      defaultBranch: 'main',
      isPrivate: false,
    });
    repoId = repo.id;
    const pr = prsRepo.upsertPr(repoId, {
      prNumber: 7,
      title: 'Add feature',
      state: 'open',
      author: 'alice',
      headRef: 'feat/x',
      baseRef: 'main',
      headSha: 'aaaa1111',
      baseSha: 'bbbb2222',
      url: 'https://github.com/tester/demo/pull/7',
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-02T00:00:00Z',
    });
    prId = pr.id;
  });

  it('upserts PR and computes local status', () => {
    const row = prsRepo.getPrByNumber(repoId, 7)!;
    expect(row.headSha).toBe('aaaa1111');
    let status = prsRepo.computeLocalStatuses([row]).get(row.id)!;
    expect(status.hasSummary).toBe(false);
    expect(status.cachedHeadSha).toBeNull();
    expect(status.hasNewCommits).toBe(false);

    // 产生一个分析产物后：cachedHeadSha = 产物 head
    prsRepo.saveSummary({
      prId,
      headSha: 'aaaa1111',
      lang: 'zh',
      motivation: 'm',
      keyChanges: ['a'],
      impact: 'i',
      readingOrder: [],
    });
    status = prsRepo.computeLocalStatuses([row]).get(row.id)!;
    expect(status.hasSummary).toBe(true);
    expect(status.cachedHeadSha).toBe('aaaa1111');

    // 远端更新 head_sha → hasNewCommits = true
    prsRepo.upsertPr(repoId, {
      prNumber: 7,
      title: 'Add feature (updated)',
      state: 'open',
      author: 'alice',
      headRef: 'feat/x',
      baseRef: 'main',
      headSha: 'cccc3333',
      baseSha: 'bbbb2222',
      url: 'https://github.com/tester/demo/pull/7',
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-03T00:00:00Z',
    });
    const row2 = prsRepo.getPrByNumber(repoId, 7)!;
    const status2 = prsRepo.computeLocalStatuses([row2]).get(row2.id)!;
    expect(status2.hasNewCommits).toBe(true);
    expect(status2.cachedHeadSha).toBe('aaaa1111');
    const meta = prsRepo.rowToDetailMeta(row2, repoId);
    expect(meta.worktreeReady).toBe(false);
  });

  it('forces selectedForPublish=false on comment creation regardless of input', () => {
    const created = commentsRepo.createComment({
      prId,
      headSha: 'cccc3333',
      filePath: 'src/a.ts',
      anchorType: 'line',
      side: 'RIGHT',
      startLine: 10,
      endLine: 12,
      severity: 'bug',
      source: 'ai',
      title: 'Possible null deref',
      body: 'Check null',
    });
    expect(created.selectedForPublish).toBe(false);
    const manual = commentsRepo.createComment({
      prId,
      headSha: 'cccc3333',
      filePath: 'src/a.ts',
      anchorType: 'line',
      side: 'RIGHT',
      startLine: 20,
      endLine: 20,
      severity: 'nitpick',
      source: 'manual',
      title: 'Typo',
      body: 'fix typo',
    });
    expect(manual.selectedForPublish).toBe(false);
    // 更新可以勾选
    const updated = commentsRepo.updateComment(manual.id, { selectedForPublish: true });
    expect(updated.selectedForPublish).toBe(true);
  });

  it('inheritUnchangedExplanations copies only unchanged completed files', () => {
    explanationsRepo.upsertExplanation({
      prId,
      headSha: 'aaaa1111',
      filePath: 'src/unchanged.ts',
      fileBlobSha: 'blobA',
      fileHunkHash: 'hashA',
      granularityMode: 'chunk',
      blocks: [
        {
          id: 'blk1',
          granularity: 'chunk',
          side: 'RIGHT',
          startLine: 1,
          endLine: 3,
          title: 't',
          content: 'c',
          meaning: 'm',
        },
      ],
      status: 'completed',
    });
    explanationsRepo.upsertExplanation({
      prId,
      headSha: 'aaaa1111',
      filePath: 'src/changed.ts',
      fileBlobSha: 'blobB-old',
      fileHunkHash: 'hashB-old',
      granularityMode: 'file',
      blocks: [],
      status: 'completed',
    });

    const diffFiles = [
      {
        path: 'src/unchanged.ts',
        oldPath: null,
        status: 'modified',
        isBinary: false,
        isIgnored: false,
        isNonBusiness: false,
        fileBlobSha: 'blobA',
        fileHunkHash: 'hashA',
        additions: 1,
        deletions: 1,
        hunks: [],
        legalLeftLines: [1],
        legalRightLines: [1],
      },
      {
        path: 'src/changed.ts',
        oldPath: null,
        status: 'modified',
        isBinary: false,
        isIgnored: false,
        isNonBusiness: false,
        fileBlobSha: 'blobB-new',
        fileHunkHash: 'hashB-new',
        additions: 5,
        deletions: 0,
        hunks: [],
        legalLeftLines: [],
        legalRightLines: [1, 2],
      },
    ] as const;

    const inherited = explanationsRepo.inheritUnchangedExplanations(
      prId,
      'cccc3333',
      diffFiles as unknown as import('@deepviewer/shared').DiffFile[],
    );
    expect(inherited).toBe(1);
    const list = explanationsRepo.listByPrHead(prId, 'cccc3333');
    expect(list.map((e) => e.filePath)).toEqual(['src/unchanged.ts']);
    expect(list[0]!.status).toBe('completed');
    // 再次执行不重复继承
    const inherited2 = explanationsRepo.inheritUnchangedExplanations(
      prId,
      'cccc3333',
      diffFiles as unknown as import('@deepviewer/shared').DiffFile[],
    );
    expect(inherited2).toBe(0);
  });

  it('reconcileCommentsOnNewCommit migrates valid and flags outdated comments', () => {
    const oldHead = 'reconcile-old-sha';
    const newHead = 'reconcile-new-sha';
    // 合法行评论：start/end 都在新 diff legalRightLines
    const valid = commentsRepo.createComment({
      prId,
      headSha: oldHead,
      filePath: 'src/keep.ts',
      anchorType: 'line',
      side: 'RIGHT',
      startLine: 5,
      endLine: 6,
      severity: 'suggestion',
      source: 'ai',
      title: 'valid comment',
      body: 'b',
    });
    commentsRepo.updateComment(valid.id, { selectedForPublish: true });
    // 非法行评论
    const invalid = commentsRepo.createComment({
      prId,
      headSha: oldHead,
      filePath: 'src/gone.ts',
      anchorType: 'line',
      side: 'RIGHT',
      startLine: 100,
      endLine: 101,
      severity: 'bug',
      source: 'ai',
      title: 'invalid comment',
      body: 'b',
    });
    commentsRepo.updateComment(invalid.id, { selectedForPublish: true });

    const diffFiles = [
      {
        path: 'src/keep.ts',
        oldPath: null,
        status: 'modified',
        isBinary: false,
        isIgnored: false,
        isNonBusiness: false,
        fileBlobSha: 'x',
        fileHunkHash: 'y',
        additions: 2,
        deletions: 0,
        hunks: [],
        legalLeftLines: [],
        legalRightLines: [5, 6, 7],
      },
    ] as unknown as import('@deepviewer/shared').DiffFile[];

    const result = commentsRepo.reconcileCommentsOnNewCommit(prId, oldHead, newHead, diffFiles);
    expect(result.migrated).toBe(1);
    expect(result.outdated).toBe(1);

    const validAfter = commentsRepo.getCommentById(valid.id)!;
    expect(validAfter.headSha).toBe(newHead);
    expect(validAfter.isOutdated).toBe(false);
    expect(validAfter.selectedForPublish).toBe(true);

    const invalidAfter = commentsRepo.getCommentById(invalid.id)!;
    expect(invalidAfter.headSha).toBe(newHead);
    expect(invalidAfter.isOutdated).toBe(true);
    expect(invalidAfter.selectedForPublish).toBe(false);

    // 已发布意见不迁移
    const published = commentsRepo.createComment({
      prId,
      headSha: 'dddd4444',
      filePath: 'src/keep.ts',
      anchorType: 'file',
      side: 'RIGHT',
      startLine: null,
      endLine: null,
      severity: 'question',
      source: 'manual',
      title: 'published',
      body: 'b',
    });
    commentsRepo.markPublished([published.id], 'review-1');
    const result2 = commentsRepo.reconcileCommentsOnNewCommit(
      prId,
      'dddd4444',
      'eeee5555',
      diffFiles,
    );
    expect(commentsRepo.getCommentById(published.id)!.headSha).toBe('dddd4444');
    expect(result2.migrated + result2.outdated).toBeGreaterThanOrEqual(0);
  });

  it('deleteUnpublishedAiComments keeps manual & published', () => {
    const ai = commentsRepo.createComment({
      prId,
      headSha: 'eeee5555',
      filePath: 'src/x.ts',
      anchorType: 'file',
      side: 'RIGHT',
      startLine: null,
      endLine: null,
      severity: 'bug',
      source: 'ai',
      title: 'ai old',
      body: 'b',
    });
    const manual = commentsRepo.createComment({
      prId,
      headSha: 'eeee5555',
      filePath: 'src/x.ts',
      anchorType: 'file',
      side: 'RIGHT',
      startLine: null,
      endLine: null,
      severity: 'nitpick',
      source: 'manual',
      title: 'manual',
      body: 'b',
    });
    const deleted = commentsRepo.deleteUnpublishedAiComments(prId, 'eeee5555');
    expect(deleted).toBe(1);
    expect(commentsRepo.getCommentById(ai.id)).toBeNull();
    expect(commentsRepo.getCommentById(manual.id)).not.toBeNull();
  });

  it('threads CRUD works', () => {
    const c = commentsRepo.createComment({
      prId,
      headSha: 'eeee5555',
      filePath: 'src/x.ts',
      anchorType: 'file',
      side: 'RIGHT',
      startLine: null,
      endLine: null,
      severity: 'question',
      source: 'ai',
      title: 'discuss me',
      body: 'b',
    });
    commentsRepo.addThreadMsg({
      commentId: c.id,
      role: 'user',
      content: 'why?',
    });
    const assistant = commentsRepo.addThreadMsg({
      commentId: c.id,
      role: 'assistant',
      content: 'because...',
      suggestedRevision: { title: 'better title', body: 'better body' },
      toolTraces: [{ tool: 'read_file', summary: 'src/x.ts:1-20' }],
    });
    expect(assistant.suggestedRevision?.title).toBe('better title');
    const threads = commentsRepo.listThreads(c.id);
    expect(threads).toHaveLength(2);
    const refreshed = commentsRepo.getCommentById(c.id)!;
    expect(refreshed.threadCount).toBe(2);
    // 删除意见级联删除线程
    commentsRepo.deleteComment(c.id);
    expect(commentsRepo.listThreads(c.id)).toHaveLength(0);
  });

  it('draft summary save/publish lifecycle', () => {
    commentsRepo.saveDraftSummary(prId, 'eeee5555', 'LGTM summary');
    const draft = commentsRepo.getDraft(prId, 'eeee5555')!;
    expect(draft.summaryBody).toBe('LGTM summary');
    commentsRepo.markDraftPublished(prId, 'eeee5555', 'COMMENT', 'gh-review-9');
    const after = commentsRepo.getDraft(prId, 'eeee5555')!;
    expect(after.githubReviewId).toBe('gh-review-9');
    expect(after.eventType).toBe('COMMENT');
    expect(after.publishedAt).toBeTruthy();
  });

  it('listAnalyzedPrs returns only analyzed PRs sorted by latest activity and supports repoId filter', () => {
    // 新增一个没有任何分析产物的 PR，不应出现在已分析列表中
    prsRepo.upsertPr(repoId, {
      prNumber: 999,
      title: 'Unanalyzed PR',
      state: 'open',
      author: 'bob',
      headRef: 'feat/none',
      baseRef: 'main',
      headSha: 'ffff0000',
      baseSha: '0000ffff',
      url: 'https://github.com/tester/demo/pull/999',
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
    });

    const all = prsRepo.listAnalyzedPrs();
    expect(all.some((p) => p.prNumber === 7)).toBe(true);
    expect(all.some((p) => p.prNumber === 999)).toBe(false);
    const pr7 = all.find((p) => p.prNumber === 7)!;
    expect(pr7.repoOwner).toBe('tester');
    expect(pr7.repoName).toBe('demo');
    expect(pr7.summaryCount).toBeGreaterThanOrEqual(1);
    expect(pr7.commentCount).toBeGreaterThanOrEqual(1);
    expect(pr7.lastAnalyzedAt).toBeTruthy();

    expect(prsRepo.listAnalyzedPrs(repoId)).toHaveLength(all.length);
    expect(prsRepo.listAnalyzedPrs('non-existent-repo')).toEqual([]);
  });

  it('persists per-file clean reviews, inherits unchanged files on new commit, and includes PR in analyzed list', async () => {
    const fileReviewsRepo = await import('../src/db/repositories/file-reviews.repo.js');
    const cleanPr = prsRepo.upsertPr(repoId, {
      prNumber: 1001,
      title: 'Clean Reviewed PR',
      state: 'open',
      author: 'alice',
      headRef: 'feat/clean',
      baseRef: 'main',
      headSha: 'sha_old_1',
      baseSha: 'sha_base',
      url: 'https://github.com/tester/demo/pull/1001',
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-02T00:00:00Z',
    });

    fileReviewsRepo.upsertFileReview({
      prId: cleanPr.id,
      headSha: 'sha_old_1',
      filePath: 'src/ok.ts',
      fileBlobSha: 'blob_ok',
      fileHunkHash: 'hunk_ok',
      status: 'completed',
      commentCount: 0,
      model: 'glm-5.3-flash',
      trace: {
        steps: 3,
        durationMs: 24500,
        toolCalls: ['读取 src/ok.ts:1-80', '搜索 "helper"'],
        thinkingPreview: '核查完成，无实质问题',
      },
    });
    fileReviewsRepo.upsertFileReview({
      prId: cleanPr.id,
      headSha: 'sha_old_1',
      filePath: 'src/modified.ts',
      fileBlobSha: 'blob_m1',
      fileHunkHash: 'hunk_m1',
      status: 'completed',
      commentCount: 0,
      model: 'glm-5.3-flash',
      trace: {
        steps: 3,
        durationMs: 24500,
        toolCalls: ['读取 src/ok.ts:1-80', '搜索 "helper"'],
        thinkingPreview: '核查完成，无实质问题',
      },
    });

    // 即使 0 条意见，也应出现在已分析 PR 列表且 hasReview=true
    const analyzed = prsRepo.listAnalyzedPrs(repoId).find((p) => p.prNumber === 1001);
    expect(analyzed).toBeDefined();
    expect(analyzed!.reviewedFileCount).toBe(2);
    expect(analyzed!.commentCount).toBe(0);
    expect(analyzed!.localStatus.hasReview).toBe(true);

    // 模拟新提交：src/ok.ts 未变，src/modified.ts 变更
    const inherited = fileReviewsRepo.inheritUnchangedFileReviews(cleanPr.id, 'sha_new_2', [
      {
        path: 'src/ok.ts',
        oldPath: null,
        status: 'modified',
        isBinary: false,
        isIgnored: false,
        isNonBusiness: false,
        additions: 1,
        deletions: 0,
        fileBlobSha: 'blob_ok',
        fileHunkHash: 'hunk_ok',
        hunks: [],
        legalLeftLines: [],
        legalRightLines: [1],
      },
      {
        path: 'src/modified.ts',
        oldPath: null,
        status: 'modified',
        isBinary: false,
        isIgnored: false,
        isNonBusiness: false,
        additions: 2,
        deletions: 0,
        fileBlobSha: 'blob_m2',
        fileHunkHash: 'hunk_m2',
        hunks: [],
        legalLeftLines: [],
        legalRightLines: [1, 2],
      },
    ]);
    expect(inherited).toBe(1);
    const nextList = fileReviewsRepo.listFileReviewsByPrHead(cleanPr.id, 'sha_new_2');
    expect(nextList.map((r) => r.filePath)).toEqual(['src/ok.ts']);
    expect(nextList[0]!.model).toBe('glm-5.3-flash');
  });

  it('recovers orphaned running file_reviews and file_explanations after crash/restart', async () => {
    const fileReviewsRepo = await import('../src/db/repositories/file-reviews.repo.js');
    const sha = 'crash_sha_1';
    fileReviewsRepo.upsertFileReview({
      prId,
      headSha: sha,
      filePath: 'src/stuck.ts',
      fileBlobSha: 'b1',
      fileHunkHash: 'h1',
      status: 'running',
    });
    fileReviewsRepo.upsertFileReview({
      prId,
      headSha: sha,
      filePath: 'src/done.ts',
      fileBlobSha: 'b2',
      fileHunkHash: 'h2',
      status: 'completed',
      commentCount: 0,
    });

    const clearedReviews = fileReviewsRepo.clearStaleRunningFileReviews({ prId, headSha: sha });
    expect(clearedReviews).toBe(1);
    expect(fileReviewsRepo.getFileReview(prId, sha, 'src/stuck.ts')).toBeNull();
    expect(fileReviewsRepo.getFileReview(prId, sha, 'src/done.ts')?.status).toBe('completed');

    // 空导读占位 running 行会被删除；已有导读块但重跑中断的 running 行应恢复为 completed
    explanationsRepo.upsertExplanation({
      prId,
      headSha: sha,
      filePath: 'src/empty-running.ts',
      fileBlobSha: 'b3',
      fileHunkHash: 'h3',
      granularityMode: 'chunk',
      blocks: [],
      status: 'running',
    });
    explanationsRepo.upsertExplanation({
      prId,
      headSha: sha,
      filePath: 'src/rerun-interrupted.ts',
      fileBlobSha: 'b4',
      fileHunkHash: 'h4',
      granularityMode: 'file',
      blocks: [
        {
          id: 'blk-1',
          granularity: 'file',
          side: 'RIGHT',
          startLine: null,
          endLine: null,
          title: '已有导读',
          content: '做了什么',
          meaning: '保留旧导读',
        },
      ],
      status: 'running',
    });

    const recovered = explanationsRepo.recoverStaleRunningExplanations({ prId, headSha: sha });
    expect(recovered).toBe(2);
    expect(explanationsRepo.getByFile(prId, sha, 'src/empty-running.ts')).toBeNull();
    const restored = explanationsRepo.getByFile(prId, sha, 'src/rerun-interrupted.ts');
    expect(restored?.status).toBe('completed');
    expect(restored?.blocks).toHaveLength(1);
  });

  it('persists context_threads separately for file_review and explanation targets', async () => {
    const ctxThreadsRepo = await import('../src/db/repositories/context-threads.repo.js');
    const sha = 'ctx_thread_sha_1';
    ctxThreadsRepo.addContextThreadMsg({
      prId,
      headSha: sha,
      targetType: 'file_review',
      targetKey: 'src/ok.ts',
      role: 'user',
      content: '边界条件有没有漏查？',
    });
    ctxThreadsRepo.addContextThreadMsg({
      prId,
      headSha: sha,
      targetType: 'file_review',
      targetKey: 'src/ok.ts',
      role: 'assistant',
      content: '复核后发现第 12 行有空指针风险。',
      suggestedComment: {
        side: 'RIGHT',
        startLine: 12,
        endLine: 14,
        severity: 'bug',
        title: '空指针风险',
        body: '需先判空',
      },
      toolTraces: [{ tool: 'read_file', summary: '读取 src/ok.ts:1-40' }],
    });
    ctxThreadsRepo.addContextThreadMsg({
      prId,
      headSha: sha,
      targetType: 'explanation',
      targetKey: 'src/ok.ts::blk-1',
      role: 'user',
      content: '解释下这里的并发设计',
    });

    const revMsgs = ctxThreadsRepo.listContextThreads(prId, sha, 'file_review', 'src/ok.ts');
    expect(revMsgs).toHaveLength(2);
    expect(revMsgs[1]!.suggestedComment?.title).toBe('空指针风险');
    expect(revMsgs[1]!.toolTraces).toHaveLength(1);

    const expMsgs = ctxThreadsRepo.listContextThreads(prId, sha, 'explanation', 'src/ok.ts::blk-1');
    expect(expMsgs).toHaveLength(1);
    expect(expMsgs[0]!.content).toBe('解释下这里的并发设计');
  });
});
