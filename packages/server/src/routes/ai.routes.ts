import { Hono } from 'hono';
import pLimit from 'p-limit';
import { z } from 'zod';
import { ReviewModeSchema, SummaryLangSchema } from '@deepviewer/shared';
import type { DiffFile, ExplanationBlock, FileExplanation, ReviewTier, SseEvent } from '@deepviewer/shared';
import { getSettings } from '../db/repositories/settings.repo.js';
import { listProviders, resolveProviderWithKey } from '../db/repositories/providers.repo.js';
import { getRepo } from '../db/repositories/repos.repo.js';
import {
  requirePrByNumber,
  rowToDetailMeta,
  saveSummary,
  getSummary,
  listSummaries,
} from '../db/repositories/prs.repo.js';
import { upsertExplanation, getByFile, markStatus } from '../db/repositories/explanations.repo.js';
import {
  upsertFileReview,
  getFileReview,
  deleteFileReviewsByPrHead,
  deleteFileReview,
} from '../db/repositories/file-reviews.repo.js';
import { deleteUnpublishedAiComments, createComment } from '../db/repositories/comments.repo.js';
import { attachSseToTask, runSseTask, taskRegistry } from '../services/task-registry.js';
import { syncPrWorktree, computeMergeBase } from '../services/pr-sync.service.js';
import { parseGitDiff } from '../git/diff-parser.js';
import { requireCacheDir, getBareRepoDir, getWorktreeDir } from '../git/cache-manager.js';
import { getAgentProvider } from '../agent/registry.js';
import { extractErrorReviewTrace } from '../agent/builtin.provider.js';
import { sortFilesByReadingOrder } from '../agent/context-builder.js';
import { chunkNonBusinessFiles } from '../agent/tasks/file-explain.task.js';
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
  if (!repo) throw notFoundError('Repository not found');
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

/** Auto-sync worktree if not ready yet */
async function ensureSynced(
  loaded: LoadedPr,
  signal: AbortSignal,
  onMessage: (msg: string) => Promise<void>,
) {
  if (loaded.prRow.worktreeHeadSha === loaded.prRow.headSha) return;
  const isZh = getSettings().uiLang === 'zh';
  await onMessage(
    isZh
      ? '本地 Worktree 尚未就绪，正在自动同步...'
      : 'Local worktree is not ready yet; syncing automatically...',
  );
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
  const settings = getSettings();
  const { worktreeDir, bareDir } = paths(loaded.repo, loaded.prNumber);
  return {
    prMeta: rowToDetailMeta(loaded.prRow, loaded.repo.id),
    worktreeDir,
    bareDir,
    baseSha: loaded.prRow.baseSha,
    mergeBaseSha,
    headSha: loaded.prRow.headSha,
    diffFiles,
    uiLang: settings.uiLang,
    aiLanguages: settings.aiLanguages,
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
      'No AI model provider is configured yet. Please add a provider in Settings.',
    );
  }
  const resolved = resolveProviderWithKey(id);
  if (!resolved) throw notFoundError('Provider not found');
  return { ...resolved.config, apiKey: resolved.apiKey };
}

function getCachedReadingOrder(prId: string, headSha: string): Array<{ filePath: string }> | undefined {
  const summaries = Object.values(listSummaries(prId)).filter(Boolean);
  const exact = summaries.find((s) => s!.headSha === headSha);
  return (exact ?? summaries[0])?.readingOrder;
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
    } else if (event.type === 'progress') {
      await sseEmit({
        type: 'progress',
        taskId,
        stage: event.stage,
        current: event.current ?? 0,
        total: event.total ?? 0,
        message: event.message,
        ...(event.filePaths ? { filePaths: event.filePaths } : {}),
      });
    } else {
      await sseEmit({ ...event, taskId } as SseEvent);
    }
  }
  return { results, usage };
}

// ---------- PR 概览摘要（SSE） ----------

const summaryBodySchema = z.object({
  lang: SummaryLangSchema.optional(),
  providerId: z.string().optional(),
  force: z.boolean().optional(),
});

aiRoutes.post('/api/prs/:repoId/:prNumber/summary', async (c) => {
  const repoId = c.req.param('repoId');
  const prNumber = Number(c.req.param('prNumber'));
  const parsed = summaryBodySchema.safeParse(await c.req.json().catch(() => ({})));
  if (!parsed.success) throw validationError('Invalid request parameters', parsed.error.issues);
  const { lang: requestedLang, providerId, force } = parsed.data;

  return runSseTask(
    c,
    'summary',
    async ({ signal, emit, taskId }) => {
    const settings = getSettings();
    const isZh = settings.uiLang === 'zh';
    const lang = requestedLang ?? settings.defaultSummaryLang ?? 'en';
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
    if (!output) throw new AppError(502, 'LLM_API_ERROR', 'Model did not return a summary result');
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
    return {
      stats: usage,
      summary: isZh
        ? `摘要已生成（覆盖 ${output.readingOrder.length} 个文件）`
        : `Summary generated (covering ${output.readingOrder.length} files)`,
    };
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
  if (!parsed.success) throw validationError('Invalid request parameters', parsed.error.issues);
  const { filePaths, providerId, force } = parsed.data;

  return runSseTask(
    c,
    'explain',
    async ({ signal, emit, taskId }) => {
    const settings = getSettings();
    const isZh = settings.uiLang === 'zh';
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

    // 按已缓存阅读顺序排序（核心业务优先），已缓存完成的文件直接推送
    const orderedTargets = sortFilesByReadingOrder(
      targets,
      getCachedReadingOrder(loaded.prRow.id, loaded.prRow.headSha),
    );
    const pending: DiffFile[] = [];
    for (const file of orderedTargets) {
      if (!force) {
        const existing = getByFile(loaded.prRow.id, loaded.prRow.headSha, file.path);
        if (existing && existing.status === 'completed') {
          await emit({ type: 'file_explanation', taskId, explanation: existing });
          continue;
        }
      }
      pending.push(file);
    }

    const businessPending = pending.filter((f) => !f.isNonBusiness);
    const nonBusinessPending = pending.filter((f) => f.isNonBusiness);
    const nonBusinessBatches =
      nonBusinessPending.length >= 2 ? chunkNonBusinessFiles(nonBusinessPending) : [];
    const singleFileQueue =
      nonBusinessPending.length >= 2 ? businessPending : pending;

    await emit({
      type: 'progress',
      taskId,
      stage: 'explain',
      current: 0,
      total: pending.length,
      message:
        nonBusinessBatches.length > 0
          ? isZh
            ? `待导读 ${pending.length} 个文件（${businessPending.length} 业务并发 + ${nonBusinessPending.length} 非业务批量）`
            : `${pending.length} files to explain (${businessPending.length} business in parallel + ${nonBusinessPending.length} non-business batched)`
          : isZh
            ? `待导读文件数：${pending.length}`
            : `Files to explain: ${pending.length}`,
    });

    const limit = pLimit(providerConfig.kind === 'cli_agent' ? 2 : 4);
    let completed = 0;
    const totalUsage = { inputTokens: 0, outputTokens: 0 };
    const failures: string[] = [];

    const jobs: Array<Promise<void>> = [
      // 非业务文件（测试/文档/配置）打包成极速 0-tool 批任务
      ...nonBusinessBatches.map((batch) =>
        limit(async () => {
          if (signal.aborted) return;
          for (const f of batch) markStatusRunning(loaded.prRow.id, loaded.prRow.headSha, f);
          try {
            const events = agent.runTask(
              providerConfig,
              {
                kind: 'file_explanation_batch',
                ctx,
                files: batch,
                customPrompt: settings.prompts.explainGranularityPrompt,
              },
              signal,
            );
            const { results, usage } = await consumeTaskEvents(events, taskId, emit);
            totalUsage.inputTokens += usage.inputTokens ?? 0;
            totalUsage.outputTokens += usage.outputTokens ?? 0;
            const byPath = new Map(batch.map((f) => [f.path, f]));
            for (const item of results as Array<{
              filePath: string;
              granularityMode: 'file' | 'chunk';
              blocks: ExplanationBlock[];
            }>) {
              const targetFile = byPath.get(item.filePath);
              if (!targetFile) continue;
              const explanation = upsertExplanation({
                prId: loaded.prRow.id,
                headSha: loaded.prRow.headSha,
                filePath: targetFile.path,
                fileBlobSha: targetFile.fileBlobSha,
                fileHunkHash: targetFile.fileHunkHash,
                granularityMode: item.granularityMode,
                blocks: item.blocks,
                status: 'completed',
              });
              completed += 1;
              await emit({ type: 'file_explanation', taskId, explanation });
            }
            await emit({
              type: 'progress',
              taskId,
              stage: 'explain',
              current: completed,
              total: pending.length,
              message: isZh
                ? `已完成 ${batch.length} 个非业务文件批量导读`
                : `Completed batch explanation for ${batch.length} non-business files`,
            });
          } catch (err) {
            if (signal.aborted) return;
            const msg = (err as Error).message;
            for (const f of batch) {
              failures.push(`${f.path}: ${msg}`);
              const failed = markFailed(loaded.prRow.id, loaded.prRow.headSha, f, msg);
              await emit({ type: 'file_explanation', taskId, explanation: failed });
            }
          }
        }),
      ),
      // 业务文件按阅读顺序 4 并发导读
      ...singleFileQueue.map((file) =>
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
            const { results, usage } = await consumeTaskEvents(events, taskId, emit);
            totalUsage.inputTokens += usage.inputTokens ?? 0;
            totalUsage.outputTokens += usage.outputTokens ?? 0;
            const output = results[0] as {
              granularityMode: 'file' | 'chunk';
              blocks: ExplanationBlock[];
            };
            if (!output) throw new Error('Model did not return an explanation result');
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
              message: isZh ? `${file.path} 导读完成` : `Explained ${file.path}`,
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
    ];

    await Promise.all(jobs);
    if (failures.length > 0 && !signal.aborted) {
      await emit({
        type: 'progress',
        taskId,
        stage: 'explain-failed',
        current: completed,
        total: pending.length,
        message: isZh
          ? `${failures.length} 个文件导读失败：${failures.join('；').slice(0, 300)}`
          : `${failures.length} file(s) failed to explain: ${failures.join('; ').slice(0, 300)}`,
      });
    }
    const summaryText =
      pending.length === 0
        ? isZh
          ? `全部 ${targets.length} 个文件均已命中导读缓存`
          : `All ${targets.length} files served from explanation cache`
        : failures.length > 0
          ? isZh
            ? `导读完成 ${completed}/${pending.length} 个文件，${failures.length} 个失败`
            : `Explained ${completed}/${pending.length} files (${failures.length} failed)`
          : isZh
            ? `全部 ${completed} 个待导读文件已完成`
            : `Completed explanation for all ${completed} files`;
    return { stats: totalUsage, summary: summaryText };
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
  mode: ReviewModeSchema.optional(),
  clearPreviousAi: z.boolean().optional(),
  force: z.boolean().optional(),
});

aiRoutes.post('/api/prs/:repoId/:prNumber/review', async (c) => {
  const repoId = c.req.param('repoId');
  const prNumber = Number(c.req.param('prNumber'));
  const parsed = reviewBodySchema.safeParse(await c.req.json().catch(() => ({})));
  if (!parsed.success) throw validationError('Invalid request parameters', parsed.error.issues);
  const { filePaths, providerId, mode, clearPreviousAi, force } = parsed.data;

  return runSseTask(
    c,
    'review',
    async ({ signal, emit, taskId }) => {
    const settings = getSettings();
    const isZh = settings.uiLang === 'zh';
    const effectiveMode = mode ?? settings.defaultReviewMode ?? 'smart';
    const loaded = loadPr(repoId, prNumber);
    const providerConfig = resolveProvider(providerId, settings.defaultReviewProviderId);

    if (clearPreviousAi) {
      const removed = deleteUnpublishedAiComments(loaded.prRow.id, loaded.prRow.headSha);
      deleteFileReviewsByPrHead(loaded.prRow.id, loaded.prRow.headSha);
      await emit({
        type: 'progress',
        taskId,
        stage: 'clear',
        current: 0,
        total: 1,
        message: isZh
          ? `已清除 ${removed} 条未发布的旧 AI 意见与旧检视标记`
          : `Cleared ${removed} unpublished AI comment(s) and previous review records`,
      });
    }

    await ensureSynced(loaded, signal, async (msg) => {
      await emit({ type: 'progress', taskId, stage: 'sync', current: 0, total: 3, message: msg });
    });
    // 并行解析本地 Diff 与拉取远端评论（互不阻塞）
    const [{ files, mergeBaseSha }, remoteComments] = await Promise.all([
      loadDiffFiles(loaded),
      githubProvider
        .listPullRequestComments(loaded.repo.owner, loaded.repo.repo, prNumber)
        .catch(() => [] as Awaited<ReturnType<typeof githubProvider.listPullRequestComments>>),
    ]);
    const ctx = buildContext(loaded, files, mergeBaseSha);
    const agent = getAgentProvider(providerConfig.kind);

    let targets = files.filter((f) => !f.isIgnored && !f.isBinary && f.hunks.length > 0);
    const explicitSubset = Boolean(filePaths && filePaths.length > 0);
    if (explicitSubset) {
      targets = targets.filter((f) => filePaths!.includes(f.path));
    }
    targets = sortFilesByReadingOrder(
      targets,
      getCachedReadingOrder(loaded.prRow.id, loaded.prRow.headSha),
    );

    // 非强制且非指定单文件重跑时：跳过已检视完成的文件；thorough 模式下不跳过之前被分诊 skip 的文件
    const shouldSkipCompleted = !force && !clearPreviousAi && !explicitSubset;
    const pendingTargets: DiffFile[] = [];
    let skippedCount = 0;
    for (const file of targets) {
      if (shouldSkipCompleted) {
        const existing = getFileReview(loaded.prRow.id, loaded.prRow.headSha, file.path);
        const alreadyDone =
          existing &&
          (existing.status === 'completed' ||
            (existing.status === 'skipped' && effectiveMode !== 'thorough'));
        if (alreadyDone) {
          skippedCount += 1;
          await emit({ type: 'file_review', taskId, review: existing });
          continue;
        }
      }
      pendingTargets.push(file);
    }

    if (pendingTargets.length === 0) {
      const msg =
        targets.length === 0
          ? isZh
            ? '无需要检视的文本改动文件'
            : 'No modified text files to review'
          : isZh
            ? `全部 ${targets.length} 个文件均已检视过（如需重跑请选择「强制全量重新执行」）`
            : `All ${targets.length} files have already been reviewed (select "Force full re-run" to run again)`;
      await emit({ type: 'progress', taskId, stage: 'review', current: targets.length, total: targets.length, message: msg });
      return { stats: {}, summary: msg };
    }

    // 标记本轮待检视文件为 running 并实时推送
    const providerModelLabel =
      providerConfig.model ||
      (providerConfig.cliConfig ? `${providerConfig.cliConfig.engine}-cli` : providerConfig.name);
    const remainingRunning = new Map<string, DiffFile>();
    for (const file of pendingTargets) {
      remainingRunning.set(file.path, file);
      const runningRow = upsertFileReview({
        prId: loaded.prRow.id,
        headSha: loaded.prRow.headSha,
        filePath: file.path,
        fileBlobSha: file.fileBlobSha,
        fileHunkHash: file.fileHunkHash,
        status: 'running',
        model: providerModelLabel,
        errorMessage: null,
      });
      await emit({ type: 'file_review', taskId, review: runningRow });
    }

    const cachedSummary =
      getSummary(loaded.prRow.id, settings.defaultSummaryLang, loaded.prRow.headSha) ??
      getSummary(
        loaded.prRow.id,
        settings.defaultSummaryLang === 'zh' ? 'en' : 'zh',
        loaded.prRow.headSha,
      ) ??
      null;

    const events = agent.runTask(
      providerConfig,
      {
        kind: 'pr_review',
        ctx,
        targetFiles: pendingTargets,
        remoteComments,
        customPrompt: settings.prompts.reviewPrompt,
        mode: effectiveMode,
        explicitSubset,
        reviewConcurrency: settings.reviewConcurrency,
        enableRepoGuidelines: settings.enableRepoGuidelines,
        cachedSummary,
      },
      signal,
    );
    // 边消费边按批实时落库并推送 review_comment 与 file_review（中途取消或单批失败均不丢失已完成批次）
    const usage: { inputTokens?: number; outputTokens?: number } = {};
    let emittedComments = 0;
    let failedFilesCount = 0;
    let triageSkippedCount = 0;
    let firstBatchErrorMsg = '';
    try {
      for await (const event of events) {
        if (event.type === 'result') {
          const payload = event.payload as {
            candidate?: Record<string, unknown>;
            batchCompleted?: {
              filePaths: string[];
              countsByFile: Record<string, number>;
              tier?: ReviewTier;
              reasonsByFile?: Record<string, string>;
              trace?: import('@deepviewer/shared').FileReviewTrace;
            };
            batchSkipped?: {
              filePaths: string[];
              tier?: ReviewTier;
              reasonsByFile?: Record<string, string>;
            };
            batchFailed?: {
              filePaths: string[];
              errorMessage: string;
              tier?: ReviewTier;
              trace?: import('@deepviewer/shared').FileReviewTrace;
            };
          };
          if (payload.batchCompleted) {
            for (const fp of payload.batchCompleted.filePaths) {
              const targetFile = remainingRunning.get(fp) ?? pendingTargets.find((f) => f.path === fp);
              remainingRunning.delete(fp);
              if (!targetFile) continue;
              const completedRow = upsertFileReview({
                prId: loaded.prRow.id,
                headSha: loaded.prRow.headSha,
                filePath: targetFile.path,
                fileBlobSha: targetFile.fileBlobSha,
                fileHunkHash: targetFile.fileHunkHash,
                status: 'completed',
                commentCount: payload.batchCompleted.countsByFile[fp] ?? 0,
                model: providerModelLabel,
                errorMessage: null,
                trace: payload.batchCompleted.trace ?? null,
                tier: payload.batchCompleted.tier ?? 'deep',
                triageReason: payload.batchCompleted.reasonsByFile?.[fp] ?? null,
              });
              await emit({ type: 'file_review', taskId, review: completedRow });
            }
          } else if (payload.batchSkipped) {
            for (const fp of payload.batchSkipped.filePaths) {
              const targetFile = remainingRunning.get(fp) ?? pendingTargets.find((f) => f.path === fp);
              remainingRunning.delete(fp);
              if (!targetFile) continue;
              triageSkippedCount += 1;
              const skippedRow = upsertFileReview({
                prId: loaded.prRow.id,
                headSha: loaded.prRow.headSha,
                filePath: targetFile.path,
                fileBlobSha: targetFile.fileBlobSha,
                fileHunkHash: targetFile.fileHunkHash,
                status: 'skipped',
                commentCount: 0,
                model: providerModelLabel,
                errorMessage: null,
                trace: null,
                tier: payload.batchSkipped.tier ?? 'skip',
                triageReason: payload.batchSkipped.reasonsByFile?.[fp] ?? null,
              });
              await emit({ type: 'file_review', taskId, review: skippedRow });
            }
          } else if (payload.batchFailed) {
            if (!firstBatchErrorMsg) firstBatchErrorMsg = payload.batchFailed.errorMessage;
            for (const fp of payload.batchFailed.filePaths) {
              const targetFile = remainingRunning.get(fp) ?? pendingTargets.find((f) => f.path === fp);
              remainingRunning.delete(fp);
              if (!targetFile) continue;
              failedFilesCount += 1;
              const failedRow = upsertFileReview({
                prId: loaded.prRow.id,
                headSha: loaded.prRow.headSha,
                filePath: targetFile.path,
                fileBlobSha: targetFile.fileBlobSha,
                fileHunkHash: targetFile.fileHunkHash,
                status: 'failed',
                model: providerModelLabel,
                errorMessage: payload.batchFailed.errorMessage.slice(0, 300),
                trace: payload.batchFailed.trace ?? null,
                tier: payload.batchFailed.tier ?? 'deep',
              });
              await emit({ type: 'file_review', taskId, review: failedRow });
            }
          } else if (payload.candidate) {
            const candidate = payload.candidate;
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
            emittedComments += 1;
            await emit({ type: 'review_comment', taskId, comment });
          }
        } else if (event.type === 'usage') {
          usage.inputTokens = (usage.inputTokens ?? 0) + event.inputTokens;
          usage.outputTokens = (usage.outputTokens ?? 0) + event.outputTokens;
        } else if (event.type === 'progress') {
          await emit({
            type: 'progress',
            taskId,
            stage: event.stage,
            current: event.current ?? 0,
            total: event.total ?? 0,
            message: event.message,
            ...(event.filePaths ? { filePaths: event.filePaths } : {}),
          });
        } else {
          await emit({ ...event, taskId } as SseEvent);
        }
      }
      // 兜底：若任务被取消，清理尚未完成的 running 标记
      if (signal.aborted && remainingRunning.size > 0) {
        for (const fp of remainingRunning.keys()) {
          deleteFileReview(loaded.prRow.id, loaded.prRow.headSha, fp);
        }
      }
    } catch (err) {
      const errMsg = (err as Error)?.message ?? 'Review failed';
      const errTrace = extractErrorReviewTrace(err);
      for (const [fp, file] of remainingRunning.entries()) {
        if (signal.aborted) {
          deleteFileReview(loaded.prRow.id, loaded.prRow.headSha, fp);
        } else {
          const failedRow = upsertFileReview({
            prId: loaded.prRow.id,
            headSha: loaded.prRow.headSha,
            filePath: file.path,
            fileBlobSha: file.fileBlobSha,
            fileHunkHash: file.fileHunkHash,
            status: 'failed',
            model: providerConfig.model,
            errorMessage: errMsg.slice(0, 300),
            trace: errTrace,
          });
          await emit({ type: 'file_review', taskId, review: failedRow });
        }
      }
      throw err;
    }

    if (failedFilesCount > 0) {
      const succeededCount = Math.max(0, pendingTargets.length - failedFilesCount);
      throw new AppError(
        502,
        'REVIEW_PARTIAL_FAILED',
        isZh
          ? `${failedFilesCount}/${pendingTargets.length} 个文件检视失败（其余 ${succeededCount} 个已完成并保留）：${firstBatchErrorMsg}`
          : `${failedFilesCount}/${pendingTargets.length} file(s) failed review (${succeededCount} succeeded and saved): ${firstBatchErrorMsg}`,
      );
    }

    const reviewedCount = Math.max(0, pendingTargets.length - triageSkippedCount);
    const skipParts: string[] = [];
    if (triageSkippedCount > 0) {
      skipParts.push(isZh ? `低风险跳过 ${triageSkippedCount} 个` : `${triageSkippedCount} low-risk skipped`);
    }
    if (skippedCount > 0) {
      skipParts.push(isZh ? `已缓存跳过 ${skippedCount} 个` : `${skippedCount} cached skipped`);
    }
    const skipSuffix = skipParts.length > 0 ? (isZh ? `（${skipParts.join('，')}）` : ` (${skipParts.join(', ')})`) : '';
    const reviewSummary =
      emittedComments === 0
        ? isZh
          ? `已审查 ${reviewedCount} 个文件${skipSuffix}，未发现确凿问题`
          : `Reviewed ${reviewedCount} file(s)${skipSuffix}; no confirmed issues found`
        : isZh
          ? `已审查 ${reviewedCount} 个文件${skipSuffix}，共检出 ${emittedComments} 条意见`
          : `Reviewed ${reviewedCount} file(s)${skipSuffix}; found ${emittedComments} comment(s)`;
    return { stats: usage, summary: reviewSummary };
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

aiRoutes.get('/api/prs/:repoId/:prNumber/task-outcomes', (c) => {
  const repoId = c.req.param('repoId');
  const prNumber = Number(c.req.param('prNumber'));
  return c.json(taskRegistry.listOutcomesByScope(`${repoId}:${prNumber}`));
});

aiRoutes.delete('/api/prs/:repoId/:prNumber/task-outcomes/:kind', (c) => {
  const repoId = c.req.param('repoId');
  const prNumber = Number(c.req.param('prNumber'));
  const kind = c.req.param('kind');
  return c.json({ cleared: taskRegistry.clearOutcome(`${repoId}:${prNumber}`, kind) });
});

aiRoutes.get('/api/tasks/active', (c) => {
  const scopeKey = (c.req.query('scopeKey') ?? '').trim();
  if (!scopeKey) return c.json([]);
  return c.json(taskRegistry.listByScope(scopeKey));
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
