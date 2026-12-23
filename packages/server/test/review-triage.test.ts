import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import type { DiffFile } from '@deepviewer/shared';
import {
  buildHeuristicTriagePlan,
  normalizeTriagePlan,
  prefilterDeterministicSkips,
  shouldRunGlobalTriage,
} from '../src/agent/tasks/review-triage.task.js';
import {
  buildTieredReviewJobs,
  runPrReviewTask,
} from '../src/agent/tasks/pr-review.task.js';
import { loadRepoReviewGuidelines } from '../src/agent/context-builder.js';
import { createToolExecutor } from '../src/agent/tools.js';
import type { ResolvedProviderConfig } from '../src/agent/types.js';

function makeDiffFile(overrides: Partial<DiffFile> & { path: string }): DiffFile {
  const lineCount = overrides.additions ?? 10;
  return {
    oldPath: null,
    status: 'modified',
    isBinary: false,
    isIgnored: false,
    isNonBusiness: false,
    fileBlobSha: `sha_${overrides.path}`,
    fileHunkHash: `hash_${overrides.path}`,
    additions: lineCount,
    deletions: 0,
    hunks: [
      {
        index: 0,
        header: `@@ -1,2 +1,${lineCount} @@ function handle${overrides.path.replace(/[^a-zA-Z0-9]/g, '')}()`,
        oldStart: 1,
        oldLines: 2,
        newStart: 1,
        newLines: lineCount,
        hunkHash: `h_${overrides.path}`,
        lines: Array.from({ length: Math.min(lineCount, 40) }, (_, i) => ({
          type: 'add' as const,
          content: `const line_${i} = "${overrides.path}";`,
          oldLine: null,
          newLine: i + 1,
        })),
      },
    ],
    legalLeftLines: [],
    legalRightLines: Array.from({ length: Math.min(lineCount, 40) }, (_, i) => i + 1),
    ...overrides,
  };
}

function makeTempGitWorkspace(files: Record<string, string>) {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dv-review-opt-'));
  const wtDir = path.join(tmpRoot, 'wt');
  const bareDir = path.join(tmpRoot, 'bare.git');
  fs.mkdirSync(wtDir, { recursive: true });
  execFileSync('git', ['init', '--bare', bareDir], { stdio: 'ignore' });
  execFileSync('git', ['init', wtDir], { stdio: 'ignore' });
  execFileSync('git', ['-C', wtDir, 'config', 'user.email', 'test@example.com'], { stdio: 'ignore' });
  execFileSync('git', ['-C', wtDir, 'config', 'user.name', 'Test'], { stdio: 'ignore' });
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(wtDir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
  execFileSync('git', ['-C', wtDir, 'add', '.'], { stdio: 'ignore' });
  execFileSync('git', ['-C', wtDir, 'commit', '-m', 'init'], { stdio: 'ignore' });
  const headSha = execFileSync('git', ['-C', wtDir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  return { tmpRoot, wtDir, bareDir, headSha };
}

function makeProviderConfig(): ResolvedProviderConfig {
  return {
    id: 'prov-1',
    name: 'Mock',
    kind: 'builtin_llm',
    protocol: 'openai',
    baseUrl: 'https://mock.local/v1',
    model: 'mock-model',
    hasApiKey: true,
    apiKey: 'sk-test',
    temperature: 0.2,
    maxToolSteps: 20,
    maxTokens: 32768,
    reasoningEffort: null,
    extraHeaders: {},
    createdAt: '',
    updatedAt: '',
  };
}

function sseJson(json: unknown): Response {
  const text = JSON.stringify(json);
  const sse = [
    `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`,
    `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`,
    'data: [DONE]\n\n',
  ].join('');
  return new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
}

function sseToolCalls(calls: Array<{ id: string; name: string; args: Record<string, unknown> }>): Response {
  const sse = [
    `data: ${JSON.stringify({
      choices: [
        {
          delta: {
            tool_calls: calls.map((c, idx) => ({
              index: idx,
              id: c.id,
              type: 'function',
              function: { name: c.name, arguments: JSON.stringify(c.args) },
            })),
          },
        },
      ],
    })}\n\n`,
    `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] })}\n\n`,
    'data: [DONE]\n\n',
  ].join('');
  return new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
}

describe('Full PR Review Optimization (Triage, Tiered Execution, Focused Mode)', () => {
  it('prefilters pure renames and triggers global triage only on medium/large PRs', () => {
    const pureRename = makeDiffFile({
      path: 'src/new-name.ts',
      oldPath: 'src/old-name.ts',
      status: 'renamed',
      additions: 0,
      deletions: 0,
      hunks: [],
      legalRightLines: [],
    });
    const modified = makeDiffFile({ path: 'src/core.ts', additions: 15 });

    const { deterministicSkips, remaining } = prefilterDeterministicSkips([pureRename, modified], 'en');
    expect(deterministicSkips).toHaveLength(1);
    expect(deterministicSkips[0]!.file.path).toBe('src/new-name.ts');
    expect(remaining.map((f) => f.path)).toEqual(['src/core.ts']);

    // Small PR (3 files) does not trigger triage
    expect(shouldRunGlobalTriage([modified, makeDiffFile({ path: 'src/b.ts' }), makeDiffFile({ path: 'src/c.ts' })])).toBe(
      false,
    );
    // >= 8 files triggers triage
    const eightFiles = Array.from({ length: 8 }, (_, i) => makeDiffFile({ path: `src/f${i}.ts` }));
    expect(shouldRunGlobalTriage(eightFiles)).toBe(true);
  });

  it('normalizes triage output, fills missing files, and upgrades skip to fast in thorough mode', () => {
    const files = [
      makeDiffFile({ path: 'src/auth.ts' }),
      makeDiffFile({ path: 'docs/guide.md', isNonBusiness: true }),
      makeDiffFile({ path: 'src/missed.ts' }),
    ];
    const raw = {
      prIntent: 'Refactor auth',
      crossCuttingRisks: ['Token expiry check'],
      files: [
        { filePath: 'src/auth.ts', tier: 'deep' as const, groupId: 'auth', reason: 'Core auth logic' },
        { filePath: 'docs/guide.md', tier: 'skip' as const, groupId: 'docs', reason: 'Docs only' },
      ],
    };

    const smartPlan = normalizeTriagePlan(raw, files, 'smart', 'en');
    expect(smartPlan.decisions.find((d) => d.file.path === 'docs/guide.md')?.tier).toBe('skip');
    expect(smartPlan.decisions.find((d) => d.file.path === 'src/missed.ts')?.tier).toBe('deep');

    const thoroughPlan = normalizeTriagePlan(raw, files, 'thorough', 'en');
    expect(thoroughPlan.decisions.find((d) => d.file.path === 'docs/guide.md')?.tier).toBe('fast');
  });

  it('groups deep jobs semantically and enables on-demand diff mode for >20k single files', () => {
    const bigLine = 'z'.repeat(600);
    const hugeFile = makeDiffFile({
      path: 'src/huge.ts',
      additions: 50,
      hunks: [
        {
          index: 0,
          header: '@@ -1,1 +1,50 @@ function hugeFn()',
          oldStart: 1,
          oldLines: 1,
          newStart: 1,
          newLines: 50,
          hunkHash: 'huge0',
          lines: Array.from({ length: 50 }, (_, i) => ({
            type: 'add' as const,
            content: `${bigLine}_${i}`,
            oldLine: null,
            newLine: i + 1,
          })),
        },
      ],
    });
    const smallA = makeDiffFile({ path: 'src/a.ts' });
    const smallB = makeDiffFile({ path: 'src/b.ts' });
    const testFile = makeDiffFile({ path: 'test/a.test.ts', isNonBusiness: true });

    const plan = buildHeuristicTriagePlan([hugeFile, smallA, smallB, testFile], 'smart', 'en');
    const { fastJobs, deepJobs, skipDecisions } = buildTieredReviewJobs(plan.decisions);
    expect(skipDecisions).toHaveLength(0);
    expect(fastJobs).toHaveLength(1);
    expect(fastJobs[0]!.files.map((f) => f.path)).toEqual(['test/a.test.ts']);
    const hugeJob = deepJobs.find((j) => j.files.some((f) => f.path === 'src/huge.ts'));
    expect(hugeJob).toBeDefined();
    expect(hugeJob!.useOnDemandDiff).toBe(true);
    expect(hugeJob!.files).toHaveLength(1);
  });

  it('loads repo review guidelines with priority REVIEW.md > AGENTS.md and supports get_pr_diff_stat / read_diff_hunks', async () => {
    const { tmpRoot, wtDir, bareDir, headSha } = makeTempGitWorkspace({
      'AGENTS.md': '# Agents\nAlways check nullability.',
      'REVIEW.md': '# Review Rules\nNever swallow errors in catch blocks.',
      'src/app.ts': 'export const x = 1;\nexport const y = 2;\n',
    });
    try {
      const guidelines = loadRepoReviewGuidelines(wtDir, 4000);
      expect(guidelines?.filePath).toBe('REVIEW.md');
      expect(guidelines?.content).toContain('Never swallow errors');

      const inspected: string[] = [];
      const diffFile = makeDiffFile({ path: 'src/app.ts', additions: 5 });
      const executor = createToolExecutor({
        worktreeDir: wtDir,
        bareDir,
        mergeBaseSha: headSha,
        diffFiles: [diffFile],
        onInspectFile: (fp) => inspected.push(fp),
      });

      const stat = await executor.execute('get_pr_diff_stat', '{}', new AbortController().signal);
      expect(stat).toContain('src/app.ts');

      const hunkOut = await executor.execute(
        'read_diff_hunks',
        JSON.stringify({ path: 'src/app.ts', hunkIndices: [0] }),
        new AbortController().signal,
      );
      expect(hunkOut).toContain('### DIFF: src/app.ts');
      expect(hunkOut).toContain('[R1]');
      expect(inspected).toContain('src/app.ts');
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('bisects failed deep batches once and recursively isolates failing fast files', async () => {
    const { tmpRoot, wtDir, bareDir, headSha } = makeTempGitWorkspace({
      'src/core1.ts': 'export const a = 1;\n',
      'src/core2.ts': 'export const b = 2;\n',
      'src/test1.test.ts': 'export const t1 = 1;\n',
      'docs/note.md': '# Note\n',
      'src/extra1.ts': 'export const e1 = 1;\n',
      'src/extra2.ts': 'export const e2 = 2;\n',
      'src/extra3.ts': 'export const e3 = 3;\n',
      'src/extra4.ts': 'export const e4 = 4;\n',
    });
    const files = [
      makeDiffFile({ path: 'src/core1.ts' }),
      makeDiffFile({ path: 'src/core2.ts' }),
      makeDiffFile({ path: 'src/test1.test.ts', isNonBusiness: true }),
      makeDiffFile({ path: 'docs/note.md', isNonBusiness: true }),
      makeDiffFile({ path: 'src/extra1.ts' }),
      makeDiffFile({ path: 'src/extra2.ts' }),
      makeDiffFile({ path: 'src/extra3.ts' }),
      makeDiffFile({ path: 'src/extra4.ts' }),
    ];

    const origFetch = globalThis.fetch;
    let bisectedTriggered = false;
    const fastSizes: number[] = [];
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      const bodyStr = String(init?.body ?? '');
      // 1) Triage request
      if (bodyStr.includes('Changed Files (8)')) {
        return sseJson({
          prIntent: 'Test tiered execution',
          crossCuttingRisks: ['Verify core1 & core2 contract'],
          files: [
            { filePath: 'src/core1.ts', tier: 'deep', groupId: 'core-pair', reason: 'Core 1' },
            { filePath: 'src/core2.ts', tier: 'deep', groupId: 'core-pair', reason: 'Core 2' },
            { filePath: 'src/test1.test.ts', tier: 'fast', groupId: 'tests', reason: 'Unit test' },
            { filePath: 'docs/note.md', tier: 'skip', groupId: 'docs', reason: 'Markdown only' },
            { filePath: 'src/extra1.ts', tier: 'fast', groupId: 'extras', reason: 'Minor helper' },
            { filePath: 'src/extra2.ts', tier: 'fast', groupId: 'extras', reason: 'Minor helper' },
            { filePath: 'src/extra3.ts', tier: 'fast', groupId: 'extras', reason: 'Minor helper' },
            { filePath: 'src/extra4.ts', tier: 'fast', groupId: 'extras', reason: 'Minor helper' },
          ],
        });
      }
      const deepPair = bodyStr.includes('### FILE: src/core1.ts') && bodyStr.includes('### FILE: src/core2.ts');
      const fastSize = files.filter(f => f.path !== 'docs/note.md' && !f.path.startsWith('src/core') &&
        bodyStr.includes(`### FILE: ${f.path}`)).length;
      if (fastSize) fastSizes.push(fastSize);
      if (deepPair || fastSize > 1) {
        if (deepPair) bisectedTriggered = true;
        const hugeThinking = 'Thinking forever... '.repeat(2500);
        const sse = [
          `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: hugeThinking } }] })}\n\n`,
          'data: [DONE]\n\n',
        ].join('');
        return new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
      }
      return sseJson({ comments: [] });
    }) as typeof fetch;

    const emitted: Array<Record<string, unknown>> = [];
    try {
      await runPrReviewTask(
        makeProviderConfig(),
        {
          kind: 'pr_review',
          ctx: {
            prMeta: {
              id: 'pr-smart',
              repoId: 'r1',
              prNumber: 99,
              title: 'Large PR',
              body: '',
              state: 'open',
              isDraft: false,
              author: 'alice',
              authorAvatarUrl: null,
              headRef: 'feat',
              baseRef: 'main',
              headSha,
              baseSha: headSha,
              worktreeHeadSha: headSha,
              commitsCount: 1,
              changedFilesCount: files.length,
              additions: 80,
              deletions: 0,
              url: 'https://example.com/pr/99',
              createdAt: '',
              updatedAt: '',
              owner: 'o',
              repo: 'r',
            },
            worktreeDir: wtDir,
            bareDir,
            baseSha: headSha,
            mergeBaseSha: headSha,
            headSha,
            diffFiles: files,
          },
          targetFiles: files,
          remoteComments: [],
          customPrompt: 'Review carefully.',
          mode: 'smart',
          reviewConcurrency: 5,
        },
        new AbortController().signal,
        (ev) => {
          emitted.push(ev as unknown as Record<string, unknown>);
        },
      );
    } finally {
      globalThis.fetch = origFetch;
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }

    expect(bisectedTriggered).toBe(true);
    expect(fastSizes).toContain(5);
    expect(fastSizes).toContain(3);
    expect(fastSizes.filter(size => size === 1)).toHaveLength(5);
    const payloads = emitted
      .filter((e) => e['type'] === 'result')
      .map((e) => e['payload'] as Record<string, unknown>);

    const skipped = payloads.flatMap((p) =>
      p['batchSkipped'] ? (p['batchSkipped'] as { filePaths: string[] }).filePaths : [],
    );
    const completed = payloads.flatMap((p) =>
      p['batchCompleted'] ? (p['batchCompleted'] as { filePaths: string[] }).filePaths : [],
    );
    const failed = payloads.flatMap((p) =>
      p['batchFailed'] ? (p['batchFailed'] as { filePaths: string[] }).filePaths : [],
    );

    expect(skipped).toEqual(['docs/note.md']);
    expect(failed).toHaveLength(0);
    expect(completed.sort()).toEqual([
      'src/core1.ts',
      'src/core2.ts',
      'src/extra1.ts',
      'src/extra2.ts',
      'src/extra3.ts',
      'src/extra4.ts',
      'src/test1.test.ts',
    ]);
  });

  it('runs focused mode inspecting core files on demand and marking untouched files skipped', async () => {
    const { tmpRoot, wtDir, bareDir, headSha } = makeTempGitWorkspace({
      'src/core.ts': 'export function danger() { return null; }\n',
      'src/ui.ts': 'export const label = "hi";\n',
      'docs/readme.md': '# Doc\n',
    });
    const files = [
      makeDiffFile({ path: 'src/core.ts' }),
      makeDiffFile({ path: 'src/ui.ts' }),
      makeDiffFile({ path: 'docs/readme.md', isNonBusiness: true }),
    ];

    const origFetch = globalThis.fetch;
    let callCount = 0;
    globalThis.fetch = (async () => {
      callCount += 1;
      if (callCount === 1) {
        return sseToolCalls([{ id: 'tc1', name: 'read_diff_hunks', args: { path: 'src/core.ts', hunkIndices: [0] } }]);
      }
      return sseJson({
        comments: [
          {
            filePath: 'src/core.ts',
            side: 'RIGHT',
            startLine: 1,
            endLine: 1,
            severity: 'bug',
            title: 'Null dereference risk',
            body: 'Return value can be null.',
          },
        ],
      });
    }) as typeof fetch;

    const emitted: Array<Record<string, unknown>> = [];
    try {
      await runPrReviewTask(
        makeProviderConfig(),
        {
          kind: 'pr_review',
          ctx: {
            prMeta: {
              id: 'pr-focus',
              repoId: 'r1',
              prNumber: 100,
              title: 'Big feature',
              body: '',
              state: 'open',
              isDraft: false,
              author: 'bob',
              authorAvatarUrl: null,
              headRef: 'feat',
              baseRef: 'main',
              headSha,
              baseSha: headSha,
              worktreeHeadSha: headSha,
              commitsCount: 1,
              changedFilesCount: files.length,
              additions: 30,
              deletions: 0,
              url: 'https://example.com/pr/100',
              createdAt: '',
              updatedAt: '',
              owner: 'o',
              repo: 'r',
            },
            worktreeDir: wtDir,
            bareDir,
            baseSha: headSha,
            mergeBaseSha: headSha,
            headSha,
            diffFiles: files,
          },
          targetFiles: files,
          remoteComments: [],
          customPrompt: 'Review carefully.',
          mode: 'focused',
        },
        new AbortController().signal,
        (ev) => {
          emitted.push(ev as unknown as Record<string, unknown>);
        },
      );
    } finally {
      globalThis.fetch = origFetch;
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }

    const payloads = emitted
      .filter((e) => e['type'] === 'result')
      .map((e) => e['payload'] as Record<string, unknown>);
    const completed = payloads.flatMap((p) =>
      p['batchCompleted'] ? (p['batchCompleted'] as { filePaths: string[] }).filePaths : [],
    );
    const skipped = payloads.flatMap((p) =>
      p['batchSkipped'] ? (p['batchSkipped'] as { filePaths: string[] }).filePaths : [],
    );
    const candidates = payloads.filter((p) => p['candidate']);

    expect(completed).toEqual(['src/core.ts']);
    expect(skipped.sort()).toEqual(['docs/readme.md', 'src/ui.ts']);
    expect(candidates).toHaveLength(1);
  });

  it('persists new settings, provider reasoningEffort, and file_reviews tier/triageReason across idempotent migrations', async () => {
    const Database = (await import('better-sqlite3')).default;
    const { closeDb } = await import('../src/db/client.js');
    const { getSettings, updateSettings } = await import('../src/db/repositories/settings.repo.js');
    const { createProvider, updateProvider } = await import('../src/db/repositories/providers.repo.js');
    const { upsertFileReview, getFileReview } = await import('../src/db/repositories/file-reviews.repo.js');
    const { addRepo } = await import('../src/db/repositories/repos.repo.js');
    const { upsertPr } = await import('../src/db/repositories/prs.repo.js');

    const tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dv-db-mig-'));
    const prevDataDir = process.env['DEEPVIEWER_DATA_DIR'];
    // Seed a legacy DB lacking tier, triage_reason, reasoning_effort columns
    const legacyDb = new Database(path.join(tmpDataDir, 'deepviewer.db'));
    legacyDb.exec(`
      CREATE TABLE agent_providers (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL, protocol TEXT NOT NULL,
        base_url TEXT NOT NULL, model TEXT NOT NULL, api_key_enc TEXT,
        temperature REAL NOT NULL DEFAULT 0.2, max_tool_steps INTEGER NOT NULL DEFAULT 25,
        max_tokens INTEGER NOT NULL DEFAULT 65536, extra_headers_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE file_reviews (
        id TEXT PRIMARY KEY, pr_id TEXT NOT NULL, head_sha TEXT NOT NULL,
        file_path TEXT NOT NULL, file_blob_sha TEXT NOT NULL, file_hunk_hash TEXT NOT NULL,
        status TEXT NOT NULL, comment_count INTEGER NOT NULL DEFAULT 0, model TEXT,
        error_message TEXT, trace_json TEXT, updated_at TEXT NOT NULL,
        UNIQUE(pr_id, head_sha, file_path)
      );
    `);
    legacyDb.close();

    closeDb();
    process.env['DEEPVIEWER_DATA_DIR'] = tmpDataDir;
    try {
      const defaults = getSettings();
      expect(defaults.defaultReviewMode).toBe('smart');
      expect(defaults.reviewConcurrency).toBe(5);
      expect(defaults.enableRepoGuidelines).toBe(true);

      const updated = updateSettings({
        defaultReviewMode: 'focused',
        reviewConcurrency: 7,
        enableRepoGuidelines: false,
      });
      expect(updated.defaultReviewMode).toBe('focused');
      expect(updated.reviewConcurrency).toBe(7);
      expect(updated.enableRepoGuidelines).toBe(false);

      const prov = createProvider({
        name: 'Test',
        kind: 'builtin_llm',
        protocol: 'openai',
        baseUrl: 'https://api.example.com/v1',
        model: 'gpt-5',
        apiKey: 'sk-123',
        temperature: 0.2,
        maxToolSteps: 25,
        maxTokens: 65536,
        reasoningEffort: 'medium',
        extraHeaders: {},
      });
      expect(prov.reasoningEffort).toBe('medium');
      const provCleared = updateProvider(prov.id, { reasoningEffort: null });
      expect(provCleared.reasoningEffort).toBeNull();

      const repo = addRepo({ owner: 'o', repo: 'r', defaultBranch: 'main', isPrivate: false });
      const pr = upsertPr(repo.id, {
        prNumber: 7,
        title: 'T',
        body: '',
        state: 'open',
        isDraft: false,
        author: 'u',
        authorAvatarUrl: null,
        headRef: 'f',
        baseRef: 'main',
        headSha: 'abc',
        baseSha: '000',
        commitsCount: 1,
        changedFilesCount: 1,
        additions: 1,
        deletions: 0,
        url: 'https://example.com',
        createdAt: '',
        updatedAt: '',
      });
      const saved = upsertFileReview({
        prId: pr.id,
        headSha: 'abc',
        filePath: 'docs/notes.md',
        fileBlobSha: 'b1',
        fileHunkHash: 'h1',
        status: 'skipped',
        tier: 'skip',
        triageReason: 'Pure docs update',
        model: 'gpt-5',
      });
      expect(saved.status).toBe('skipped');
      expect(saved.tier).toBe('skip');
      expect(saved.triageReason).toBe('Pure docs update');
      expect(getFileReview(pr.id, 'abc', 'docs/notes.md')?.triageReason).toBe('Pure docs update');
    } finally {
      closeDb();
      if (prevDataDir === undefined) delete process.env['DEEPVIEWER_DATA_DIR'];
      else process.env['DEEPVIEWER_DATA_DIR'] = prevDataDir;
      fs.rmSync(tmpDataDir, { recursive: true, force: true });
    }
  });

  it('escalates a failed large single-file fast batch to on-demand hunk mode and sends reasoning_effort=low on fast/salvage', async () => {
    const bigLine = 'assert validate_plan(cur, plan, experts, nodes) is None  # ' + 'x'.repeat(160);
    const { tmpRoot, wtDir, bareDir, headSha } = makeTempGitWorkspace({
      'tests/ut/test_stair.py': Array.from({ length: 80 }, (_, i) => `${bigLine}_${i}`).join('\n') + '\n',
    });
    const bigTestFile = makeDiffFile({
      path: 'tests/ut/test_stair.py',
      isNonBusiness: true,
      additions: 80,
      hunks: [
        {
          index: 0,
          header: '@@ -1,2 +1,80 @@ def test_vectorized_validate_plan():',
          oldStart: 1,
          oldLines: 2,
          newStart: 1,
          newLines: 80,
          hunkHash: 'h_big_test',
          lines: Array.from({ length: 80 }, (_, i) => ({
            type: 'add' as const,
            content: `${bigLine}_${i}`,
            oldLine: null,
            newLine: i + 1,
          })),
        },
      ],
      legalRightLines: Array.from({ length: 80 }, (_, i) => i + 1),
    });

    const origFetch = globalThis.fetch;
    const recordedBodies: Array<Record<string, unknown>> = [];
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      recordedBodies.push(body);
      const bodyStr = JSON.stringify(body);
      // 1) fast 首次与 fast salvage 都模拟长思考撞上限失败
      if (!bodyStr.includes('HUNK INDEX')) {
        const hugeThinking = 'Checking every single assertion in detail. '.repeat(1200);
        const sse = [
          `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: hugeThinking } }] })}\n\n`,
          'data: [DONE]\n\n',
        ].join('');
        return new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
      }
      // 2) 降级进入 Hunk 按需模式后正常收敛输出 JSON
      return sseJson({ comments: [] });
    }) as typeof fetch;

    const emitted: Array<Record<string, unknown>> = [];
    try {
      await runPrReviewTask(
        makeProviderConfig(),
        {
          kind: 'pr_review',
          ctx: {
            prMeta: {
              id: 'pr-fast-hunk',
              repoId: 'r1',
              prNumber: 27421,
              title: 'Vectorize validate_plan',
              body: '',
              state: 'open',
              isDraft: false,
              author: 'alice',
              authorAvatarUrl: null,
              headRef: 'feat',
              baseRef: 'main',
              headSha,
              baseSha: headSha,
              worktreeHeadSha: headSha,
              commitsCount: 1,
              changedFilesCount: 1,
              additions: 80,
              deletions: 0,
              url: 'https://example.com/pr/27421',
              createdAt: '',
              updatedAt: '',
              owner: 'o',
              repo: 'r',
            },
            worktreeDir: wtDir,
            bareDir,
            baseSha: headSha,
            mergeBaseSha: headSha,
            headSha,
            diffFiles: [bigTestFile],
          },
          targetFiles: [bigTestFile],
          remoteComments: [],
          customPrompt: 'Review carefully.',
          mode: 'smart',
        },
        new AbortController().signal,
        (ev) => {
          emitted.push(ev as unknown as Record<string, unknown>);
        },
      );
    } finally {
      globalThis.fetch = origFetch;
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }

    // 首次 fast 与 salvage 均携带 reasoning_effort: 'low'；第 3 次成功切入 Hunk 按需深审模式
    expect(recordedBodies.length).toBeGreaterThanOrEqual(3);
    expect(recordedBodies[0]!['reasoning_effort']).toBe('low');
    expect(recordedBodies[1]!['reasoning_effort']).toBe('low');
    const hunkCall = recordedBodies.find((b) => JSON.stringify(b).includes('HUNK INDEX'));
    expect(hunkCall).toBeDefined();
    expect(Array.isArray(hunkCall!['tools'])).toBe(true);
    const payloads = emitted
      .filter((e) => e['type'] === 'result')
      .map((e) => e['payload'] as Record<string, unknown>);
    expect(payloads.some((p) => p['batchFailed'])).toBe(false);
    const completed = payloads.find((p) => p['batchCompleted']);
    expect((completed!['batchCompleted'] as { filePaths: string[] }).filePaths).toEqual([
      'tests/ut/test_stair.py',
    ]);
  });
});
