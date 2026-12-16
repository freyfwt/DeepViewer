import { Hono } from 'hono';
import { z } from 'zod';
import {
  ContextDiscussionTargetTypeSchema,
  CreateManualCommentInputSchema,
  ExplanationBlockSchema,
  PatchCommentInputSchema,
  PublishReviewInputSchema,
  type SuggestedComment,
} from '@deepviewer/shared';
import { getRepo } from '../db/repositories/repos.repo.js';
import { requirePrByNumber } from '../db/repositories/prs.repo.js';
import {
  createComment,
  getCommentById,
  updateComment,
  deleteComment,
  listComments,
  listThreads,
  addThreadMsg,
  saveDraftSummary,
} from '../db/repositories/comments.repo.js';
import { listContextThreads, addContextThreadMsg } from '../db/repositories/context-threads.repo.js';
import { getFileReview } from '../db/repositories/file-reviews.repo.js';
import { getByFile as getExplanationByFile } from '../db/repositories/explanations.repo.js';
import { getSettings } from '../db/repositories/settings.repo.js';
import { listProviders, resolveProviderWithKey } from '../db/repositories/providers.repo.js';
import { validateAndClampAnchor } from '../git/line-validator.js';
import { computeMergeBase } from '../services/pr-sync.service.js';
import { parseGitDiff } from '../git/diff-parser.js';
import { publishPrReview } from '../services/review-publish.service.js';
import { runSseTask } from '../services/task-registry.js';
import { getAgentProvider } from '../agent/registry.js';
import type { ResolvedProviderConfig } from '../agent/types.js';
import { validationError, notFoundError, AppError } from '../errors.js';

export const commentsRoutes = new Hono();

function loadRepo(repoId: string) {
  const repo = getRepo(repoId);
  if (!repo) throw notFoundError('Repository not found');
  return repo;
}

// ---------- 人工划行新建意见 ----------

commentsRoutes.post('/api/prs/:repoId/:prNumber/comments', async (c) => {
  const repo = loadRepo(c.req.param('repoId'));
  const prNumber = Number(c.req.param('prNumber'));
  const prRow = requirePrByNumber(repo.id, prNumber);
  const body = await c.req.json().catch(() => null);
  const parsed = CreateManualCommentInputSchema.safeParse(body);
  if (!parsed.success) {
    throw validationError('Invalid review comment format', parsed.error.issues);
  }
  const input = parsed.data;

  // 人工意见同样过行号校验
  const diffFiles = await loadDiffFiles(repo, prRow);
  const anchor = validateAndClampAnchor(diffFiles, {
    filePath: input.filePath,
    side: input.side,
    startLine: input.startLine,
    endLine: input.endLine,
  });

  const comment = createComment({
    prId: prRow.id,
    headSha: prRow.headSha,
    filePath: input.filePath,
    anchorType: anchor.anchorType,
    side: anchor.side,
    startLine: anchor.startLine,
    endLine: anchor.endLine,
    severity: input.severity,
    source: 'manual',
    title: input.title,
    body: input.body,
    lineAdjustedNote: anchor.lineAdjustedNote,
  });
  return c.json(comment, 201);
});

// ---------- 编辑 / 勾选 / 删除 ----------

commentsRoutes.patch('/api/comments/:id', async (c) => {
  const id = c.req.param('id');
  const body = await c.req.json().catch(() => null);
  const parsed = PatchCommentInputSchema.safeParse(body);
  if (!parsed.success) {
    throw validationError('Invalid comment update payload', parsed.error.issues);
  }
  const existing = getCommentById(id);
  if (!existing) throw notFoundError('Review comment not found');
  return c.json(updateComment(id, parsed.data));
});

commentsRoutes.post('/api/prs/:repoId/:prNumber/comments/batch-select', async (c) => {
  const repo = loadRepo(c.req.param('repoId'));
  const prNumber = Number(c.req.param('prNumber'));
  const prRow = requirePrByNumber(repo.id, prNumber);
  const body = (await c.req.json().catch(() => ({}))) as {
    selected?: boolean;
    onlyValid?: boolean;
  };
  const selected = body.selected === true;
  const all = listComments(prRow.id, prRow.headSha);
  let updatedCount = 0;
  for (const comment of all) {
    if (comment.publishedReviewId) continue; // 已发布不可再改勾选
    if (body.onlyValid && (comment.isOutdated || comment.anchorType === 'file')) {
      // onlyValid：跳过过期意见（文件级意见可参与全选，此处仅排除过期）
      if (comment.isOutdated) continue;
    }
    if (comment.selectedForPublish !== selected) {
      updateComment(comment.id, { selectedForPublish: selected });
      updatedCount += 1;
    }
  }
  return c.json({ updatedCount });
});

commentsRoutes.delete('/api/comments/:id', (c) => {
  const id = c.req.param('id');
  const existing = getCommentById(id);
  if (!existing) throw notFoundError('Review comment not found');
  deleteComment(id);
  return c.json({ deleted: true });
});

// ---------- AI 讨论抽屉 ----------

commentsRoutes.get('/api/comments/:id/threads', (c) => {
  const id = c.req.param('id');
  const existing = getCommentById(id);
  if (!existing) throw notFoundError('Review comment not found');
  return c.json(listThreads(id));
});

const discussBodySchema = z.object({
  message: z.string().min(1),
  providerId: z.string().optional(),
});

commentsRoutes.post('/api/comments/:id/discuss', async (c) => {
  const id = c.req.param('id');
  const comment = getCommentById(id);
  if (!comment) throw notFoundError('Review comment not found');
  const body = await c.req.json().catch(() => null);
  const parsed = discussBodySchema.safeParse(body);
  if (!parsed.success) throw validationError('message must not be empty', parsed.error.issues);

  return runSseTask(
    c,
    'discuss',
    async ({ signal, emit, taskId }) => {
    const settings = getSettings();
    const isZh = settings.uiLang === 'zh';
    const fallbackId = parsed.data.providerId ?? settings.defaultReviewProviderId ?? listProviders()[0]?.id ?? '';
    const providerResolved = resolveProviderWithKey(fallbackId);
    if (!providerResolved) {
      throw new AppError(400, 'LLM_PROVIDER_NOT_CONFIGURED', 'No review/discussion AI model is configured yet');
    }
    const providerConfig: ResolvedProviderConfig = {
      ...providerResolved.config,
      apiKey: providerResolved.apiKey,
    };
    const { ctx, history } = await buildDiscussContext(comment);
    // 1. 落库用户消息
    addThreadMsg({ commentId: comment.id, role: 'user', content: parsed.data.message });
    // 2. 调 Agent（带只读工具），流式推送
    const agent = getAgentProvider(providerConfig.kind);
    const events = agent.runTask(
      providerConfig,
      { kind: 'comment_discuss', ctx, comment, history, userMessage: parsed.data.message },
      signal,
    );
    let content = '';
    let suggestedRevision: { title: string; body: string } | null = null;
    const toolTraces: Array<{ tool: string; summary: string }> = [];
    try {
      for await (const event of events) {
        if (event.type === 'text_delta') {
          content += event.delta;
          await emit({ type: 'text_delta', taskId, delta: event.delta });
        } else if (event.type === 'reasoning_delta') {
          await emit({
            type: 'reasoning_delta',
            taskId,
            delta: event.delta,
            ...(event.step !== undefined ? { step: event.step } : {}),
            ...(event.reset ? { reset: true } : {}),
          });
        } else if (event.type === 'tool_call') {
          toolTraces.push({ tool: event.tool, summary: event.summary });
          await emit({ type: 'tool_call', taskId, tool: event.tool, summary: event.summary });
        } else if (event.type === 'result') {
          const payload = event.payload as {
            content: string;
            suggestedRevision: { title: string; body: string } | null;
            toolTraces?: Array<{ tool: string; summary: string }>;
          };
          content = payload.content || content;
          suggestedRevision = payload.suggestedRevision;
          if (payload.toolTraces) toolTraces.push(...payload.toolTraces);
        }
      }
    } catch (err) {
      if (signal.aborted && content.trim().length > 0) {
        const partial = addThreadMsg({
          commentId: comment.id,
          role: 'assistant',
          content: `${content.trim()}\n\n_${isZh ? '（已手动中断）' : '(Interrupted by user)'}_`,
          suggestedRevision: null,
          toolTraces,
        });
        await emit({ type: 'discussion_message', taskId, message: partial });
      }
      throw err;
    }
    // 3. 完整回复落库并推送
    const assistantMsg = addThreadMsg({
      commentId: comment.id,
      role: 'assistant',
      content,
      suggestedRevision,
      toolTraces,
    });
    await emit({ type: 'discussion_message', taskId, message: assistantMsg });
    },
    { scopeKey: `comment:${comment.id}`, detachOnDisconnect: true },
  );
});

// ---------- 导读卡片 & 无问题检视文件的 AI 深度讨论 ----------

commentsRoutes.get('/api/prs/:repoId/:prNumber/context-threads', (c) => {
  const repo = loadRepo(c.req.param('repoId'));
  const prNumber = Number(c.req.param('prNumber'));
  const prRow = requirePrByNumber(repo.id, prNumber);
  const targetTypeParsed = ContextDiscussionTargetTypeSchema.safeParse(c.req.query('targetType'));
  const targetKey = (c.req.query('targetKey') ?? '').trim();
  if (!targetTypeParsed.success || !targetKey) {
    throw validationError('Missing valid targetType or targetKey');
  }
  const activeSha = prRow.worktreeHeadSha ?? prRow.headSha;
  return c.json(listContextThreads(prRow.id, activeSha, targetTypeParsed.data, targetKey));
});

const contextDiscussBodySchema = z.object({
  targetType: ContextDiscussionTargetTypeSchema,
  targetKey: z.string().min(1),
  filePath: z.string().min(1),
  blockId: z.string().optional(),
  block: ExplanationBlockSchema.optional(),
  message: z.string().min(1),
  providerId: z.string().optional(),
});

commentsRoutes.post('/api/prs/:repoId/:prNumber/context-discuss', async (c) => {
  const repo = loadRepo(c.req.param('repoId'));
  const prNumber = Number(c.req.param('prNumber'));
  const prRow = requirePrByNumber(repo.id, prNumber);
  const body = await c.req.json().catch(() => null);
  const parsed = contextDiscussBodySchema.safeParse(body);
  if (!parsed.success) throw validationError('Invalid discussion request parameters', parsed.error.issues);

  const { targetType, targetKey, filePath, blockId, block, message, providerId } = parsed.data;
  const activeSha = prRow.worktreeHeadSha ?? prRow.headSha;

  return runSseTask(
    c,
    'discuss',
    async ({ signal, emit, taskId }) => {
    const settings = getSettings();
    const isZh = settings.uiLang === 'zh';
    const fallbackId =
      providerId ??
      (targetType === 'explanation'
        ? settings.defaultExplainProviderId ?? settings.defaultReviewProviderId
        : settings.defaultReviewProviderId ?? settings.defaultExplainProviderId) ??
      listProviders()[0]?.id ??
      '';
    const providerResolved = resolveProviderWithKey(fallbackId);
    if (!providerResolved) {
      throw new AppError(400, 'LLM_PROVIDER_NOT_CONFIGURED', 'No AI model provider is configured yet');
    }
    const providerConfig: ResolvedProviderConfig = {
      ...providerResolved.config,
      apiKey: providerResolved.apiKey,
    };

    const ctx = await buildPrCtx(repo, prRow);
    const history = listContextThreads(prRow.id, activeSha, targetType, targetKey);
    const fileReview = targetType === 'file_review' ? getFileReview(prRow.id, activeSha, filePath) : null;
    let explanationBlock = block ?? null;
    if (targetType === 'explanation' && !explanationBlock) {
      const exp = getExplanationByFile(prRow.id, activeSha, filePath);
      if (exp) {
        explanationBlock =
          (blockId ? exp.blocks.find((b) => b.id === blockId) : exp.blocks[0]) ?? null;
      }
    }

    addContextThreadMsg({
      prId: prRow.id,
      headSha: activeSha,
      targetType,
      targetKey,
      role: 'user',
      content: message,
    });

    const agent = getAgentProvider(providerConfig.kind);
    const events = agent.runTask(
      providerConfig,
      {
        kind: 'context_discuss',
        ctx,
        targetType,
        filePath,
        explanationBlock,
        fileReview,
        history,
        userMessage: message,
      },
      signal,
    );

    let content = '';
    let suggestedComment: SuggestedComment | null = null;
    const toolTraces: Array<{ tool: string; summary: string }> = [];
    try {
      for await (const event of events) {
        if (event.type === 'text_delta') {
          content += event.delta;
          await emit({ type: 'text_delta', taskId, delta: event.delta });
        } else if (event.type === 'reasoning_delta') {
          await emit({
            type: 'reasoning_delta',
            taskId,
            delta: event.delta,
            ...(event.step !== undefined ? { step: event.step } : {}),
            ...(event.reset ? { reset: true } : {}),
          });
        } else if (event.type === 'tool_call') {
          toolTraces.push({ tool: event.tool, summary: event.summary });
          await emit({ type: 'tool_call', taskId, tool: event.tool, summary: event.summary });
        } else if (event.type === 'result') {
          const payload = event.payload as {
            content: string;
            suggestedComment?: SuggestedComment | null;
          };
          content = payload.content || content;
          suggestedComment = payload.suggestedComment ?? null;
        }
      }
    } catch (err) {
      if (signal.aborted && content.trim().length > 0) {
        const partial = addContextThreadMsg({
          prId: prRow.id,
          headSha: activeSha,
          targetType,
          targetKey,
          role: 'assistant',
          content: `${content.trim()}\n\n_${isZh ? '（已手动中断）' : '(Interrupted by user)'}_`,
          suggestedComment: null,
          toolTraces,
        });
        await emit({ type: 'context_discussion_message', taskId, message: partial });
      }
      throw err;
    }

    const assistantMsg = addContextThreadMsg({
      prId: prRow.id,
      headSha: activeSha,
      targetType,
      targetKey,
      role: 'assistant',
      content,
      suggestedComment,
      toolTraces,
    });
    await emit({ type: 'context_discussion_message', taskId, message: assistantMsg });
    },
    { scopeKey: `ctx:${repo.id}:${prNumber}:${targetType}:${targetKey}`, detachOnDisconnect: true },
  );
});

// ---------- 总结所有意见（SSE） ----------

const reviewEventSchema = z.enum(['COMMENT', 'APPROVE', 'REQUEST_CHANGES', 'PENDING_DRAFT']);

const summarizeBodySchema = z.object({
  commentIds: z.array(z.string()).optional(),
  providerId: z.string().optional(),
  eventType: reviewEventSchema.optional(),
  instruction: z.string().optional(),
  currentSummary: z.string().optional(),
  history: z
    .array(z.object({ role: z.enum(['user', 'assistant']), content: z.string() }))
    .optional(),
});

commentsRoutes.post('/api/prs/:repoId/:prNumber/summarize-review', async (c) => {
  const repo = loadRepo(c.req.param('repoId'));
  const prNumber = Number(c.req.param('prNumber'));
  const prRow = requirePrByNumber(repo.id, prNumber);
  const body = await c.req.json().catch(() => ({}));
  const parsed = summarizeBodySchema.safeParse(body);
  if (!parsed.success) throw validationError('Invalid request parameters', parsed.error.issues);

  return runSseTask(c, 'reviewSummary', async ({ signal, emit, taskId }) => {
    const settings = getSettings();
    const fallbackId = parsed.data.providerId ?? settings.defaultReviewProviderId ?? listProviders()[0]?.id ?? '';
    const providerResolved = resolveProviderWithKey(fallbackId);
    if (!providerResolved) {
      throw new AppError(400, 'LLM_PROVIDER_NOT_CONFIGURED', 'No review/discussion AI model is configured yet');
    }
    const providerConfig: ResolvedProviderConfig = {
      ...providerResolved.config,
      apiKey: providerResolved.apiKey,
    };

    const all = listComments(prRow.id, prRow.headSha);
    let selected = all.filter((cm) => cm.selectedForPublish && !cm.isOutdated && !cm.publishedReviewId);
    if (parsed.data.commentIds && parsed.data.commentIds.length > 0) {
      const idSet = new Set(parsed.data.commentIds);
      selected = all.filter((cm) => idSet.has(cm.id));
    }
    const isDiscuss = Boolean(parsed.data.instruction?.trim());
    if (!isDiscuss && selected.length === 0 && parsed.data.eventType !== 'APPROVE') {
      throw new AppError(
        400,
        'VALIDATION_ERROR',
        'No review comments are selected for publishing (to approve without inline comments, switch the verdict to Approve first)',
      );
    }

    const ctx = await buildPrCtx(repo, prRow);
    const agent = getAgentProvider(providerConfig.kind);
    const events = agent.runTask(
      providerConfig,
      {
        kind: 'review_summary',
        ctx,
        selectedComments: selected,
        customPrompt: settings.prompts.reviewSummaryPrompt,
        eventType: parsed.data.eventType,
        instruction: parsed.data.instruction,
        currentSummary: parsed.data.currentSummary,
        history: parsed.data.history,
      },
      signal,
    );
    let summaryBody = '';
    let replyContent: string | undefined;
    let recommendedEvent = parsed.data.eventType;
    let suggestedRevision: {
      summaryBody: string;
      eventType?: 'COMMENT' | 'APPROVE' | 'REQUEST_CHANGES' | 'PENDING_DRAFT';
    } | null = null;

    for await (const event of events) {
      if (event.type === 'text_delta') {
        summaryBody += event.delta;
        await emit({ type: 'text_delta', taskId, delta: event.delta });
      } else if (event.type === 'result') {
        const payload = event.payload as {
          mode?: 'generate' | 'discuss';
          content?: string;
          replyContent?: string;
          recommendedEvent?: 'COMMENT' | 'APPROVE' | 'REQUEST_CHANGES' | 'PENDING_DRAFT';
          suggestedRevision?: {
            summaryBody: string;
            eventType?: 'COMMENT' | 'APPROVE' | 'REQUEST_CHANGES' | 'PENDING_DRAFT';
          } | null;
        };
        if (payload.recommendedEvent) recommendedEvent = payload.recommendedEvent;
        if (payload.mode === 'discuss') {
          replyContent = payload.replyContent ?? summaryBody;
          suggestedRevision = payload.suggestedRevision ?? null;
        } else {
          summaryBody = payload.content || summaryBody;
        }
      }
    }

    if (isDiscuss) {
      await emit({
        type: 'review_summary',
        taskId,
        summaryBody: parsed.data.currentSummary ?? '',
        recommendedEvent,
        replyContent: replyContent ?? summaryBody,
        suggestedRevision,
      });
    } else {
      saveDraftSummary(prRow.id, prRow.headSha, summaryBody, recommendedEvent);
      await emit({ type: 'review_summary', taskId, summaryBody, recommendedEvent });
    }
  });
});

// ---------- 手动编辑顶层总结与评审结论 ----------

const draftSummaryBodySchema = z.object({
  summaryBody: z.string(),
  eventType: reviewEventSchema.optional(),
});

commentsRoutes.put('/api/prs/:repoId/:prNumber/draft-summary', async (c) => {
  const repo = loadRepo(c.req.param('repoId'));
  const prNumber = Number(c.req.param('prNumber'));
  const prRow = requirePrByNumber(repo.id, prNumber);
  const body = await c.req.json().catch(() => null);
  const parsed = draftSummaryBodySchema.safeParse(body);
  if (!parsed.success) {
    throw validationError('summaryBody must be a string', parsed.error.issues);
  }
  saveDraftSummary(prRow.id, prRow.headSha, parsed.data.summaryBody, parsed.data.eventType);
  return c.json({ summaryBody: parsed.data.summaryBody, eventType: parsed.data.eventType ?? null });
});

// ---------- 发布 Review ----------

commentsRoutes.post('/api/prs/:repoId/:prNumber/publish-review', async (c) => {
  const repoId = c.req.param('repoId');
  const prNumber = Number(c.req.param('prNumber'));
  const body = await c.req.json().catch(() => null);
  const parsed = PublishReviewInputSchema.safeParse(body);
  if (!parsed.success) {
    throw validationError('Invalid publish review parameters', parsed.error.issues);
  }
  const result = await publishPrReview(repoId, prNumber, parsed.data);
  return c.json(result);
});

// ---------- 本地辅助 ----------

import { pullRequests } from '../db/schema.js';
import { eq } from 'drizzle-orm';
import { getDb } from '../db/client.js';
import {
  getWorktreeDir,
  requireCacheDir,
  getBareRepoDir,
} from '../git/cache-manager.js';
import { rowToDetailMeta, type PullRequestRow } from '../db/repositories/prs.repo.js';
import type { PrContext } from '../agent/types.js';
import type { ReviewComment, WatchedRepo } from '@deepviewer/shared';

function getRepoByPrId(prId: string): { repo: WatchedRepo; pr: PullRequestRow } {
  const pr = getDb().select().from(pullRequests).where(eq(pullRequests.id, prId)).get() as
    | PullRequestRow
    | undefined;
  if (!pr) throw notFoundError('Pull request not found');
  const repo = getRepo(pr.repoId);
  if (!repo) throw notFoundError('Repository not found');
  return { repo, pr };
}

async function loadDiffFiles(
  repo: WatchedRepo,
  prRow: { baseSha: string; headSha: string },
) {
  const settings = getSettings();
  const cacheDir = requireCacheDir(settings.cacheDir);
  const bareDir = getBareRepoDir(cacheDir, repo.host, repo.owner, repo.repo);
  const mergeBaseSha = await computeMergeBase(bareDir, prRow.baseSha, prRow.headSha);
  return parseGitDiff(bareDir, mergeBaseSha, prRow.headSha, {
    ignorePatterns: settings.ignorePatterns,
    nonBusinessPatterns: settings.nonBusinessPatterns,
  });
}

async function buildPrCtx(repo: WatchedRepo, pr: PullRequestRow): Promise<PrContext> {
  const settings = getSettings();
  const cacheDir = requireCacheDir(settings.cacheDir);
  const bareDir = getBareRepoDir(cacheDir, repo.host, repo.owner, repo.repo);
  const worktreeDir = getWorktreeDir(cacheDir, repo.host, repo.owner, repo.repo, pr.prNumber);
  const mergeBaseSha = await computeMergeBase(bareDir, pr.baseSha, pr.headSha);
  const diffFiles = await parseGitDiff(bareDir, mergeBaseSha, pr.headSha, {
    ignorePatterns: settings.ignorePatterns,
    nonBusinessPatterns: settings.nonBusinessPatterns,
  });
  return {
    prMeta: rowToDetailMeta(pr, repo.id),
    worktreeDir,
    bareDir,
    baseSha: pr.baseSha,
    mergeBaseSha,
    headSha: pr.headSha,
    diffFiles,
    uiLang: settings.uiLang,
    aiLanguages: settings.aiLanguages,
  };
}

async function buildDiscussContext(comment: ReviewComment) {
  const { repo, pr } = getRepoByPrId(comment.prId);
  const ctx = await buildPrCtx(repo, pr);
  return { ctx, history: listThreads(comment.id) };
}

