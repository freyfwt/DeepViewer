import { Hono } from 'hono';
import pLimit from 'p-limit';
import { z } from 'zod';
import { SummaryLangSchema } from '@deepviewer/shared';
import type { DiffFile, ExplanationBlock, FileExplanation, SseEvent } from '@deepviewer/shared';
import { getSettings } from '../db/repositories/settings.repo.js';
import { listProviders, resolveProviderWithKey } from '../db/repositories/providers.repo.js';
import { getRepo } from '../db/repositories/repos.repo.js';
import {
  requirePrByNumber,
  rowToDetailMeta,
  saveSummary,
  getSummary,
} from '../db/repositories/prs.repo.js';
import { upsertExplanation, getByFile, markStatus } from '../db/repositories/explanations.repo.js';
import { deleteUnpublishedAiComments, createComment } from '../db/repositories/comments.repo.js';
import { attachSseToTask, runSseTask, taskRegistry } from '../services/task-registry.js';
import { syncPrWorktree, computeMergeBase } from '../services/pr-sync.service.js';
import { parseGitDiff } from '../git/diff-parser.js';
import { requireCacheDir, getBareRepoDir, getWorktreeDir } from '../git/cache-manager.js';
import { getAgentProvider } from '../agent/registry.js';
import { githubProvider } from '../host/provider-instance.js';
import type { AgentInternalEvent, PrContext, ResolvedProviderConfig } from '../agent/types.js';
import { validationError, notFoundError, AppError } from '../errors.js';

export const aiRoutes = new Hono();

interface LoadedPr {
  repo: NonNullable<ReturnType<typeof getRepo>>;
  prNumber: number;
  prRow: ReturnType<typeof requirePrByNumber>;
}

function loadPr(repoId: string, prNumber: number): LoadedPr {
  const repo = getRepo(repoId);
  if (!repo) throw notFoundError('仓库不存在');
  const prRow = requirePrByNumber(repo.id, prNumber);
  return { repo, prNumber, prRow };
}

function paths(repo: LoadedPr['repo'], prNumber: number) {
  const settings = getSettings();
  const cacheDir = requireCacheDir(settings.cacheDir);
  return {
    bareDir: getBareRepoDir(cacheDir, repo.host, repo.owner, repo.repo),
    worktreeDir: getWorktreeDir(cacheDir, repo.host, repo.owner, repo.repo, prNumber),
  };
}

/** Worktree 未就绪时先自动同步 */
async function ensureSynced(
  loaded: LoadedPr,
  signal: AbortSignal,
  onMessage: (msg: string) => Promise<void>,
) {
  if (loaded.prRow.worktreeHeadSha === loaded.prRow.headSha) return;
  await onMessage('本地 Worktree 尚未就绪，正在自动同步...');
  await syncPrWorktree({ repoId: loaded.repo.id, prNumber: loaded.prNumber, signal });
  loaded.prRow = requirePrByNumber(loaded.repo.id, loaded.prNumber);
}

async function loadDiffFiles(loaded: LoadedPr): Promise<{ files: DiffFile[]; mergeBaseSha: string }> {
  const settings = getSettings();
  const { bareDir } = paths(loaded.repo, loaded.prNumber);
  const mergeBaseSha = await computeMergeBase(bareDir, loaded.prRow.baseSha, loaded.prRow.headSha);
  const files = await parseGitDiff(bareDir, mergeBaseSha, loaded.prRow.headSha, {
    ignorePatterns: settings.ignorePatterns,
    nonBusinessPatterns: settings.nonBusinessPatterns,
  });
  return { files, mergeBaseSha };
}

function buildContext(loaded: LoadedPr, diffFiles: DiffFile[], mergeBaseSha: string): PrContext {
  const { worktreeDir, bareDir } = paths(loaded.repo, loaded.prNumber);
  return {
    prMeta: rowToDetailMeta(loaded.prRow, loaded.repo.id),
    worktreeDir,
    bareDir,
    baseSha: loaded.prRow.baseSha,
    mergeBaseSha,
    headSha: loaded.prRow.headSha,
    diffFiles,
  };
}

function resolveProvider(
  providerId: string | undefined,
  defaultId: string | null,
): ResolvedProviderConfig {
  const id = providerId ?? defaultId ?? listProviders()[0]?.id ?? null;
  if (!id) {
    throw new AppError(
      400,
      'LLM_PROVIDER_NOT_CONFIGURED',
      '尚未配置 AI 模型，请先在设置页添加 Provider',
    );
  }
  const resolved = resolveProviderWithKey(id);
  if (!resolved) throw notFoundError('Provider 不存在');
  return { ...resolved.config, apiKey: resolved.apiKey };
}

/** 消费 Agent 事件流：result/usage 聚合，其余转发为 SSE 帧 */
async function consumeTaskEvents(
  events: AsyncIterable<AgentInternalEvent>,
  taskId: string,
  sseEmit: (event: SseEvent) => Promise<void>,
): Promise<{ results: unknown[]; usage: { inputTokens?: number; outputTokens?: number } }> {
  const results: unknown[] = [];
  const usage: { inputTokens?: number; outputTokens?: number } = {};
  for await (const event of events) {
    if (event.type === 'result') {
      results.push(event.payload);
    } else if (event.type === 'usage') {
      usage.inputTokens = (usage.inputTokens ?? 0) + event.inputTokens;
      usage.outputTokens = (usage.outputTokens ?? 0) + event.outputTokens;
    } else {
      await sseEmit({ ...event, taskId } as SseEvent);
    }
  }
  return { results, usage };
}

// ---------- PR 概览摘要（SSE） ----------

const summaryBodySchema = z.object({
  lang: SummaryLangSchema.default('zh'),
  providerId: z.string().optional(),
  force: z.boolean().optional(),
});

aiRoutes.post('/api/prs/:repoId/:prNumber/summary', async (c) => {
  const repoId = c.req.param('repoId');
  const prNumber = Number(c.req.param('prNumber'));
  const parsed = summaryBodySchema.safeParse(await c.req.json().catch(() => ({})));
  if (!parsed.success) throw validationError('参数不正确', parsed.error.issues);
  const { lang, providerId, force } = parsed.data;

  return runSseTask(
    c,
    'summary',
    async ({ signal, emit, taskId }) => {
    const settings = getSettings();
    const loaded = loadPr(repoId, prNumber);

    // 缓存命中（同 headSha + lang）
    const cached = force ? null : getSummary(loaded.prRow.id, lang, loaded.prRow.headSha);
    if (cached) {
      await emit({ type: 'pr_summary', taskId, summary: cached });
      return;
    }

    const providerConfig = resolveProvider(providerId, settings.defaultExplainProviderId);
    await ensureSynced(loaded, signal, async (msg) => {
      await emit({ type: 'progress', taskId, stage: 'sync', current: 0, total: 3, message: msg });
    });
    const { files, mergeBaseSha } = await loadDiffFiles(loaded);
    const ctx = buildContext(loaded, files, mergeBaseSha);
    const agent = getAgentProvider(providerConfig.kind);
    const events = agent.runTask(
      providerConfig,
      { kind: 'pr_summary', ctx, lang, customPrompt: settings.prompts.summaryPrompt },
      signal,
    );
    const { results, usage } = await consumeTaskEvents(events, taskId, emit);
    const output = results[0] as {
      motivation: string;
      keyChanges: string[];
      impact: string;
      readingOrder: Array<{
        filePath: string;
        category: 'core' | 'adapter' | 'config' | 'test' | 'docs';
        reason: string;
      }>;
    };
    if (!output) throw new AppError(502, 'LLM_API_ERROR', '模型未返回摘要结果');
    const summary = saveSummary({
      prId: loaded.prRow.id,
      headSha: loaded.prRow.headSha,
      lang,
      motivation: output.motivation,
      keyChanges: output.keyChanges,
      impact: output.impact,
      readingOrder: output.readingOrder,
    });
    await emit({ type: 'pr_summary', taskId, summary });
    return { stats: usage };
    },
    { scopeKey: `${repoId}:${prNumber}`, detachOnDisconnect: true },
  );
});

// ---------- 逐文件代码导读（SSE，并发 2） ----------

const explainBodySchema = z.object({
  filePaths: z.array(z.string()).optional(),
  providerId: z.string().optional(),
  force: z.boolean().optional(),
});

aiRoutes.post('/api/prs/:repoId/:prNumber/explain', async (c) => {
  const repoId = c.req.param('repoId');
  const prNumber = Number(c.req.param('prNumber'));
  const parsed = explainBodySchema.safeParse(await c.req.json().catch(() => ({})));
  if (!parsed.success) throw validationError('参数不正确', parsed.error.issues);
  const { filePaths, providerId, force } = parsed.data;

  return runSseTask(
    c,
    'explain',
    async ({ signal, emit, taskId }) => {
    const settings = getSettings();
    const loaded = loadPr(repoId, prNumber);
    const providerConfig = resolveProvider(providerId, settings.defaultExplainProviderId);
    await ensureSynced(loaded, signal, async (msg) => {
      await emit({ type: 'progress', taskId, stage: 'sync', current: 0, total: 3, message: msg });
    });
    const { files, mergeBaseSha } = await loadDiffFiles(loaded);
    const ctx = buildContext(loaded, files, mergeBaseSha);
    const agent = getAgentProvider(providerConfig.kind);

    let targets = files.filter((f) => !f.isIgnored && !f.isBinary);
    if (filePaths && filePaths.length > 0) {
      targets = targets.filter((f) => filePaths.includes(f.path));
    }

    // 已缓存完成的文件直接推送（不 force 时跳过生成）
    const pending: DiffFile[] = [];
    for (const file of targets) {
      if (!force) {
        const existing = getByFile(loaded.prRow.id, loaded.prRow.headSha, file.path);
        if (existing && existing.status === 'completed') {
          await emit({ type: 'file_explanation', taskId, explanation: existing });
          continue;
        }
      }
      pending.push(file);
    }

    await emit({
      type: 'progress',
      taskId,
      stage: 'explain',
      current: 0,
      total: pending.length,
      message: `待导读文件数：${pending.length}`,
    });

    const limit = pLimit(2);
    let completed = 0;
    const failures: string[] = [];
    await Promise.all(
      pending.map((file) =>
        limit(async () => {
          if (signal.aborted) return;
          markStatusRunning(loaded.prRow.id, loaded.prRow.headSha, file);
          try {
            const events = agent.runTask(
              providerConfig,
              {
                kind: 'file_explanation',
                ctx,
                file,
                customPrompt: settings.prompts.explainGranularityPrompt,
              },
              signal,
            );
            const { results } = await consumeTaskEvents(events, taskId, emit);
            const output = results[0] as {
              granularityMode: 'file' | 'chunk';
              blocks: ExplanationBlock[];
            };
            if (!output) throw new Error('模型未返回导读结果');
            const explanation = upsertExplanation({
              prId: loaded.prRow.id,
              headSha: loaded.prRow.headSha,
              filePath: file.path,
              fileBlobSha: file.fileBlobSha,
              fileHunkHash: file.fileHunkHash,
              granularityMode: output.granularityMode,
              blocks: output.blocks,
              status: 'completed',
            });
            completed += 1;
            await emit({ type: 'file_explanation', taskId, explanation });
            await emit({
              type: 'progress',
              taskId,
              stage: 'explain',
              current: completed,
              total: pending.length,
              message: `${file.path} 导读完成`,
            });
          } catch (err) {
            if (signal.aborted) return;
            failures.push(`${file.path}: ${(err as Error).message}`);
            const failed = markFailed(
              loaded.prRow.id,
              loaded.prRow.headSha,
              file,
              (err as Error).message,
            );
            await emit({ type: 'file_explanation', taskId, explanation: failed });
          }
        }),
      ),
    );
    if (failures.length > 0 && !signal.aborted) {
      await emit({
        type: 'progress',
        taskId,
        stage: 'explain-failed',
        current: completed,
        total: pending.length,
        message: `${failures.length} 个文件导读失败：${failures.join('；').slice(0, 300)}`,
      });
    }
    },
    { scopeKey: `${repoId}:${prNumber}`, detachOnDisconnect: true },
  );
});

function markStatusRunning(prId: string, headSha: string, file: DiffFile): void {
  const existing = getByFile(prId, headSha, file.path);
  if (existing) {
    markStatus(existing.id, 'running');
  } else {
    upsertExplanation({
      prId,
      headSha,
      filePath: file.path,
      fileBlobSha: file.fileBlobSha,
      fileHunkHash: file.fileHunkHash,
      granularityMode: 'chunk',
      blocks: [],
      status: 'running',
    });
  }
}

function markFailed(
  prId: string,
  headSha: string,
  file: DiffFile,
  message: string,
): FileExplanation {
  const existing = getByFile(prId, headSha, file.path);
  if (existing) {
    markStatus(existing.id, 'failed', message.slice(0, 300));
    return getByFile(prId, headSha, file.path)!;
  }
  return upsertExplanation({
    prId,
    headSha,
    filePath: file.path,
    fileBlobSha: file.fileBlobSha,
    fileHunkHash: file.fileHunkHash,
    granularityMode: 'chunk',
    blocks: [],
    status: 'failed',
    errorMessage: message.slice(0, 300),
  });
}

// ---------- 全仓上下文深度检视（SSE） ----------

const reviewBodySchema = z.object({
  filePaths: z.array(z.string()).optional(),
  providerId: z.string().optional(),
  clearPreviousAi: z.boolean().optional(),
});

aiRoutes.post('/api/prs/:repoId/:prNumber/review', async (c) => {
  const repoId = c.req.param('repoId');
  const prNumber = Number(c.req.param('prNumber'));
  const parsed = reviewBodySchema.safeParse(await c.req.json().catch(() => ({})));
  if (!parsed.success) throw validationError('参数不正确', parsed.error.issues);
  const { filePaths, providerId, clearPreviousAi } = parsed.data;

  return runSseTask(
    c,
    'review',
    async ({ signal, emit, taskId }) => {
    const settings = getSettings();
    const loaded = loadPr(repoId, prNumber);
    const providerConfig = resolveProvider(providerId, settings.defaultReviewProviderId);

    if (clearPreviousAi) {
      const removed = deleteUnpublishedAiComments(loaded.prRow.id, loaded.prRow.headSha);
      await emit({
        type: 'progress',
        taskId,
        stage: 'clear',
        current: 0,
        total: 1,
        message: `已清除 ${removed} 条未发布的旧 AI 意见`,
      });
    }

    await ensureSynced(loaded, signal, async (msg) => {
      await emit({ type: 'progress', taskId, stage: 'sync', current: 0, total: 3, message: msg });
    });
    const { files, mergeBaseSha } = await loadDiffFiles(loaded);
    const ctx = buildContext(loaded, files, mergeBaseSha);
    const agent = getAgentProvider(providerConfig.kind);

    let targets = files.filter((f) => !f.isIgnored && !f.isBinary && f.hunks.length > 0);
    if (filePaths && filePaths.length > 0) {
      targets = targets.filter((f) => filePaths.includes(f.path));
    }

    // 已有远程评论（防重复吐槽）
    let remoteComments: Awaited<ReturnType<typeof githubProvider.listPullRequestComments>> = [];
    try {
      remoteComments = await githubProvider.listPullRequestComments(
        loaded.repo.owner,
        loaded.repo.repo,
        prNumber,
      );
    } catch {
      remoteComments = [];
    }

    const events = agent.runTask(
      providerConfig,
      {
        kind: 'pr_review',
        ctx,
        targetFiles: targets,
        remoteComments,
        customPrompt: settings.prompts.reviewPrompt,
      },
      signal,
    );
    // 边消费边按批实时落库并推送 review_comment（中途取消也不丢失已完成批次）
    const usage: { inputTokens?: number; outputTokens?: number } = {};
    for await (const event of events) {
      if (event.type === 'result') {
        const { candidate } = event.payload as { candidate: Record<string, unknown>; id: string };
        // 铁律：AI 意见入库强制 selectedForPublish=false（createComment 内部保证）
        const comment = createComment({
          prId: loaded.prRow.id,
          headSha: loaded.prRow.headSha,
          filePath: String(candidate['filePath']),
          anchorType: candidate['anchorType'] as 'line' | 'file',
          side: candidate['side'] as 'LEFT' | 'RIGHT',
          startLine: (candidate['startLine'] as number | null) ?? null,
          endLine: (candidate['endLine'] as number | null) ?? null,
          severity: candidate['severity'] as
            | 'blocker'
            | 'bug'
            | 'suggestion'
            | 'nitpick'
            | 'question',
          source: 'ai',
          title: String(candidate['title']),
          body: String(candidate['body']),
          lineAdjustedNote: (candidate['lineAdjustedNote'] as string | null) ?? null,
        });
        await emit({ type: 'review_comment', taskId, comment });
      } else if (event.type === 'usage') {
        usage.inputTokens = (usage.inputTokens ?? 0) + event.inputTokens;
        usage.outputTokens = (usage.outputTokens ?? 0) + event.outputTokens;
      } else {
        await emit({ ...event, taskId } as SseEvent);
      }
    }
    return { stats: usage };
    },
    { scopeKey: `${repoId}:${prNumber}`, detachOnDisconnect: true },
  );
});

// ---------- 查询 PR 进行中任务 / 断线重连流 / 任务取消 ----------

aiRoutes.get('/api/prs/:repoId/:prNumber/tasks', (c) => {
  const repoId = c.req.param('repoId');
  const prNumber = Number(c.req.param('prNumber'));
  return c.json(taskRegistry.listByScope(`${repoId}:${prNumber}`));
});

aiRoutes.get('/api/tasks/:taskId/stream', (c) => {
  const taskId = c.req.param('taskId');
  return attachSseToTask(c, taskId);
});

aiRoutes.post('/api/tasks/:taskId/cancel', (c) => {
  const taskId = c.req.param('taskId');
  const cancelled = taskRegistry.cancel(taskId);
  return c.json({ cancelled });
});
