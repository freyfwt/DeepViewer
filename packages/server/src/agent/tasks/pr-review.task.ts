import pLimit from 'p-limit';
import { nanoid } from 'nanoid';
import type { DiffFile, ReviewMode, ReviewTier, UiLang } from '@deepviewer/shared';
import type { AgentInternalEvent, AgentTaskInput, ResolvedProviderConfig } from '../types.js';
import {
  runStructuredAgentLoop,
  createLlmClientFor,
  extractErrorReviewTrace,
} from '../builtin.provider.js';
import { createToolExecutor, describeLegalLines, formatSingleHunk } from '../tools.js';
import {
  buildExpandedFileContext,
  buildFileHunkDirectory,
  buildRepoTreeSummary,
  estimateFileDiffChars,
  loadRepoReviewGuidelines,
} from '../context-builder.js';
import { PrReviewOutputSchema } from '../registry.js';
import { validateAndClampAnchor } from '../../git/line-validator.js';
import { buildLanguagePolicyBlock, composeSystemPrompt, resolveAiLanguages } from '../prompt-composer.js';
import { LlmStreamTimeoutError } from '../llm-clients/http.js';
import {
  buildHeuristicTriagePlan,
  prefilterDeterministicSkips,
  renderCompactStatList,
  runReviewTriage,
  shouldRunGlobalTriage,
  type TriageFileDecision,
} from './review-triage.task.js';

export const DEEP_BATCH_DIFF_BUDGET = 18_000;
export const DEEP_BATCH_MAX_FILES = 4;
export const DEEP_BATCH_CONTEXT_BUDGET = 12_000;
export const LARGE_FILE_DIFF_THRESHOLD = 20_000;
export const LARGE_FILE_PREVIEW_CHARS = 6_000;

export const FAST_BATCH_DIFF_BUDGET = 28_000;
export const FAST_BATCH_MAX_FILES = 8;
export const FAST_STEP_TIMEOUT_MS = 150_000;
export const FAST_REASONING_MAX_CHARS = 32_000;
export const SINGLE_FILE_HUNK_FALLBACK_THRESHOLD = 8_000;

export const DEEP_REASONING_MAX_CHARS = 48_000;
export const FOCUSED_STAT_BUDGET_CHARS = 20_000;
export const FOCUSED_REASONING_MAX_CHARS = 16_000;
export const DEFAULT_REVIEW_CONCURRENCY = 5;

export interface BatchingOptions {
  diffBudget?: number;
  maxFiles?: number;
}

/** 按文件数与 Diff 字符预算自动分批，便于高信噪比并发检视 */
export function batchTargetFiles<
  T extends { path: string; hunks: Array<{ header: string; lines: Array<{ type: string; content: string }> }> },
>(targetFiles: T[], opts: BatchingOptions = {}): T[][] {
  const diffBudget = opts.diffBudget ?? DEEP_BATCH_DIFF_BUDGET;
  const maxFiles = opts.maxFiles ?? DEEP_BATCH_MAX_FILES;
  const batches: T[][] = [];
  let current: T[] = [];
  let size = 0;
  for (const file of targetFiles) {
    let fileSize = file.path.length;
    for (const hunk of file.hunks) {
      fileSize += hunk.header.length;
      for (const line of hunk.lines) fileSize += line.content.length + 2;
    }
    if (current.length > 0 && (size + fileSize > diffBudget || current.length >= maxFiles)) {
      batches.push(current);
      current = [];
      size = 0;
    }
    current.push(file);
    size += fileSize;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

export interface ReviewBatchJob {
  tier: 'deep' | 'fast';
  groupId: string;
  files: DiffFile[];
  reasonsByFile: Record<string, string>;
  /** 当批内为超大单文件（>20k Diff）或自动降级重试时，采用 Hunk 目录 + 按需 read_diff_hunks */
  useOnDemandDiff: boolean;
}

/** 按语义 groupId 聚合并拆分为高内聚的 deep / fast 批次 */
export function buildTieredReviewJobs(decisions: TriageFileDecision[]): {
  skipDecisions: TriageFileDecision[];
  fastJobs: ReviewBatchJob[];
  deepJobs: ReviewBatchJob[];
} {
  const skipDecisions: TriageFileDecision[] = [];
  const fastFiles: TriageFileDecision[] = [];
  const deepGroups = new Map<string, TriageFileDecision[]>();

  for (const d of decisions) {
    if (d.tier === 'skip') {
      skipDecisions.push(d);
    } else if (d.tier === 'fast') {
      fastFiles.push(d);
    } else {
      const key = d.groupId || 'default';
      const arr = deepGroups.get(key) ?? [];
      arr.push(d);
      deepGroups.set(key, arr);
    }
  }

  // fast 轨道按目录就近排序后高密度打包（最多 8 文件 / 28k Diff）
  const fastSorted = fastFiles.slice().sort((a, b) => a.file.path.localeCompare(b.file.path));
  const fastReasonMap = new Map(fastSorted.map((d) => [d.file.path, d.reason]));
  const fastJobs: ReviewBatchJob[] = batchTargetFiles(
    fastSorted.map((d) => d.file),
    { diffBudget: FAST_BATCH_DIFF_BUDGET, maxFiles: FAST_BATCH_MAX_FILES },
  ).map((files, idx) => {
    const reasonsByFile: Record<string, string> = {};
    for (const f of files) reasonsByFile[f.path] = fastReasonMap.get(f.path) ?? '';
    return {
      tier: 'fast',
      groupId: `fast-${idx + 1}`,
      files,
      reasonsByFile,
      useOnDemandDiff: false,
    };
  });

  // deep 轨道按语义 groupId 内聚拆批；单个超大文件（>20k Diff）独立成批走按需 Hunk 拉取
  const deepJobs: ReviewBatchJob[] = [];
  for (const [groupId, groupItems] of deepGroups.entries()) {
    const reasonMap = new Map(groupItems.map((d) => [d.file.path, d.reason]));
    const normalFiles: DiffFile[] = [];
    for (const item of groupItems) {
      if (estimateFileDiffChars(item.file) > LARGE_FILE_DIFF_THRESHOLD) {
        deepJobs.push({
          tier: 'deep',
          groupId,
          files: [item.file],
          reasonsByFile: { [item.file.path]: item.reason },
          useOnDemandDiff: true,
        });
      } else {
        normalFiles.push(item.file);
      }
    }
    if (normalFiles.length > 0) {
      const subBatches = batchTargetFiles(normalFiles, {
        diffBudget: DEEP_BATCH_DIFF_BUDGET,
        maxFiles: DEEP_BATCH_MAX_FILES,
      });
      for (const files of subBatches) {
        const reasonsByFile: Record<string, string> = {};
        for (const f of files) reasonsByFile[f.path] = reasonMap.get(f.path) ?? '';
        deepJobs.push({
          tier: 'deep',
          groupId,
          files,
          reasonsByFile,
          useOnDemandDiff: false,
        });
      }
    }
  }

  return { skipDecisions, fastJobs, deepJobs };
}

function renderBatchDiff(files: DiffFile[], maxCharsPerFile?: number): string {
  const parts: string[] = [];
  for (const file of files) {
    parts.push(`### FILE: ${file.path}`);
    let fileChars = 0;
    let truncated = false;
    for (const hunk of file.hunks) {
      const hunkLines: string[] = [hunk.header];
      for (const line of hunk.lines) {
        const prefix = line.type === 'add' ? '+' : line.type === 'delete' ? '-' : ' ';
        const lineNo =
          line.type === 'context'
            ? `L${line.oldLine}/R${line.newLine}`
            : line.type === 'add'
              ? `R${line.newLine}`
              : `L${line.oldLine}`;
        hunkLines.push(`${prefix} [${lineNo}] ${line.content}`);
      }
      const block = hunkLines.join('\n');
      if (maxCharsPerFile && fileChars > 0 && fileChars + block.length > maxCharsPerFile) {
        truncated = true;
        break;
      }
      parts.push(block);
      fileChars += block.length;
    }
    if (truncated) {
      parts.push(`... (diff preview capped at ${maxCharsPerFile} chars) ...`);
    }
  }
  return parts.join('\n');
}

function renderOnDemandLargeFilePrompt(file: DiffFile): string {
  const directory = buildFileHunkDirectory(file);
  const previewParts: string[] = [];
  let used = 0;
  let shownCount = 0;
  for (let i = 0; i < file.hunks.length; i += 1) {
    const hunk = file.hunks[i]!;
    const block = formatSingleHunk(hunk, i);
    if (previewParts.length > 0 && used + block.length > LARGE_FILE_PREVIEW_CHARS) break;
    if (block.length > LARGE_FILE_PREVIEW_CHARS && previewParts.length === 0) {
      previewParts.push(`${block.slice(0, LARGE_FILE_PREVIEW_CHARS)}\n... (hunk #${i} truncated in preview; use read_diff_hunks to inspect more) ...`);
      shownCount += 1;
      break;
    }
    previewParts.push(block);
    used += block.length + 1;
    shownCount += 1;
  }
  const omitted = file.hunks.length - shownCount;
  return [
    directory,
    '',
    `#### Initial Preview (${shownCount}/${file.hunks.length} hunks shown${omitted > 0 ? `; ${omitted} remaining — call read_diff_hunks(path="${file.path}", hunkIndices=[...]) for high-risk hunks` : ''})`,
    previewParts.join('\n'),
  ].join('\n');
}

function renderBatchContext(worktreeDir: string, files: DiffFile[]): string {
  const parts: string[] = [];
  let used = 0;
  for (let i = 0; i < files.length; i += 1) {
    const file = files[i]!;
    if (used >= DEEP_BATCH_CONTEXT_BUDGET) break;
    const filesLeft = files.length - i;
    const fairShare = Math.floor((DEEP_BATCH_CONTEXT_BUDGET - used) / filesLeft);
    const perFileCap = files.length === 1 ? DEEP_BATCH_CONTEXT_BUDGET : Math.max(4_500, fairShare);
    const remain = Math.min(perFileCap, DEEP_BATCH_CONTEXT_BUDGET - used);
    if (remain < 600) break;
    const snippet = buildExpandedFileContext(worktreeDir, file, {
      maxFullLines: 160,
      contextRadius: files.length === 1 ? 24 : 14,
      maxChars: remain,
      excludeDiffLines: true,
    });
    if (!snippet) continue;
    const block = `### CONTEXT: ${file.path}\n${snippet}`;
    parts.push(block);
    used += block.length;
  }
  return parts.join('\n\n');
}

function isBisectableFailure(err: unknown): boolean {
  if (err instanceof LlmStreamTimeoutError) return true;
  const msg = err instanceof Error ? err.message : String(err);
  return /runaway reasoning|timed out|max_tokens|LLM_FORMAT_ERROR|truncated|did not produce final JSON/i.test(msg);
}

export function formatRemoteComments(
  remoteComments: Extract<AgentTaskInput, { kind: 'pr_review' }>['remoteComments'],
  isZh: boolean,
): string {
  if (remoteComments.length === 0) return isZh ? '（暂无）' : '(None)';
  return remoteComments
    .slice(0, 30)
    .map(
      (c) =>
        `- [${c.author}] ${c.filePath ? `${c.filePath}${c.line ? `:${c.line}` : ''}` : isZh ? '(PR 顶层)' : '(PR top-level)'}: ${c.body.slice(0, 180).replace(/\n/g, ' ')}`,
    )
    .join('\n');
}

function buildReviewSystemPrompt(opts: {
  customPrompt: string;
  aiLanguages: ReturnType<typeof resolveAiLanguages>;
  mode: 'deep' | 'fast' | 'focused';
  repoGuidelines?: { filePath: string; content: string } | null;
}): string {
  const { customPrompt, aiLanguages, mode, repoGuidelines } = opts;
  const guidelineSection = repoGuidelines
    ? `\n\nRepository-specific guidelines (${repoGuidelines.filePath}) — honor these local rules:\n${repoGuidelines.content}`
    : '';
  const executionPolicy =
    mode === 'fast'
      ? `Fast single-pass review discipline:
- Report only clear, high-confidence defects visible in the provided diff (logic bugs, broken references, inverted assertions, invalid config/schema, security flaws, resource leaks).
- Ignore pure formatting, naming preferences, or speculative claims.
- Do NOT ask for tools. Output concise raw JSON directly in one step. Return {"comments": []} if no clear issues exist.`
      : mode === 'focused'
        ? `Focused PR review discipline:
- You are reviewing the entire PR via on-demand read-only tools. Start from the PR diff stat below, prioritize high-risk logic, API/type contracts, security, concurrency, and cross-file regressions.
- Use read_diff_hunks (in parallel) to inspect the highest-risk files, and read_file / search_code to verify cross-file callers and invariants. Do NOT waste steps reading every boilerplate or documentation file.
- Report only concrete, evidence-backed P0/P1/P2 defects; emit at most 1 concise comment per distinct issue.
- Converge decisively once key high-risk modules are verified and output raw JSON.`
        : `High-signal review discipline:
- Report only real defects backed by concrete code evidence (logic bugs, regressions, security vulnerabilities, contract/type breaks, concurrency or resource leaks, missing error handling).
- Ignore pure formatting or naming style preferences; avoid speculative "what if" claims without a concrete trigger.
- Emit at most 1 concise comment per distinct issue; if using a \`\`\`suggestion block, include only the minimal replacement code without explanatory comments inside the block.
- Surrounding context or hunk index is provided below: if sufficient, output raw JSON directly in one step; if you need to inspect large-file hunks or cross-file callers/definitions, call read-only tools in parallel within one round instead of speculating at length in a single turn.
- Keep reasoning focused and decisive: verify invariants concisely and emit tool calls or final JSON promptly rather than exhaustively re-deriving every line.`;

  return composeSystemPrompt({
    roleAndRules: `${customPrompt}${guidelineSection}`,
    languagePolicy: buildLanguagePolicyBlock({
      taskKind: 'pr_review',
      aiLanguages,
    }),
    executionPolicy,
    outputContract: `Output raw JSON only matching this schema:
{
  "comments": [
    {
      "filePath": "string (must match a changed file path in this PR)",
      "side": "RIGHT | LEFT",
      "startLine": 42 | null,
      "endLine": 48 | null,
      "severity": "blocker | bug | suggestion | nitpick | question",
      "title": "One-sentence finding",
      "body": "Markdown body: root cause, cross-file evidence, and minimal fix suggestion"
    }
  ]
}
Strict line number rule: startLine/endLine must fall strictly within the legal line sets (R<n> for RIGHT, L<n> for LEFT) and must not cross diff hunks. Return {"comments": []} if no issues are found.`,
  });
}

export async function emitValidatedComments(opts: {
  ctx: Extract<AgentTaskInput, { kind: 'pr_review' }>['ctx'];
  allowedFilePaths?: Set<string>;
  comments: Array<{
    filePath: string;
    side: 'RIGHT' | 'LEFT';
    startLine: number | null;
    endLine: number | null;
    severity: 'blocker' | 'bug' | 'suggestion' | 'nitpick' | 'question';
    title: string;
    body: string;
  }>;
  emit: (event: AgentInternalEvent) => void | Promise<void>;
}): Promise<Record<string, number>> {
  const countsByFile: Record<string, number> = {};
  for (const c of opts.comments) {
    if (opts.allowedFilePaths && !opts.allowedFilePaths.has(c.filePath)) continue;
    countsByFile[c.filePath] = (countsByFile[c.filePath] ?? 0) + 1;
    const anchor = validateAndClampAnchor(opts.ctx.diffFiles, {
      filePath: c.filePath,
      side: c.side,
      startLine: c.startLine,
      endLine: c.endLine,
    });
    await opts.emit({
      type: 'result',
      payload: {
        candidate: {
          filePath: c.filePath,
          anchorType: anchor.anchorType,
          side: anchor.side,
          startLine: anchor.startLine,
          endLine: anchor.endLine,
          severity: c.severity,
          title: c.title,
          body: c.body,
          lineAdjustedNote: anchor.lineAdjustedNote,
        },
        id: nanoid(),
      },
    });
  }
  return countsByFile;
}

/** 全局聚焦检视（按需拉取 Diff，极速抓取超大 PR 的 P0/P1 跨文件问题） */
async function runFocusedPrReview(opts: {
  providerConfig: ResolvedProviderConfig;
  input: Extract<AgentTaskInput, { kind: 'pr_review' }>;
  remainingFiles: DiffFile[];
  repoGuidelines: { filePath: string; content: string } | null;
  sharedToolCache: Map<string, Promise<string>>;
  signal: AbortSignal;
  emit: (event: AgentInternalEvent) => void | Promise<void>;
}): Promise<void> {
  const { providerConfig, input, remainingFiles, repoGuidelines, sharedToolCache, signal, emit } = opts;
  const { ctx, remoteComments, customPrompt } = input;
  const uiLang: UiLang = ctx.uiLang ?? 'en';
  const isZh = uiLang === 'zh';
  const aiLanguages = resolveAiLanguages(ctx);

  const inspectedFiles = new Set<string>();
  const targetPathSet = new Set(remainingFiles.map((f) => f.path));

  const executor = createToolExecutor({
    worktreeDir: ctx.worktreeDir,
    bareDir: ctx.bareDir,
    mergeBaseSha: ctx.mergeBaseSha,
    diffFiles: remainingFiles,
    onInspectFile: (fp) => {
      if (targetPathSet.has(fp)) inspectedFiles.add(fp);
    },
  });
  const scopedTools = executor.selectSpecs([
    'get_pr_diff_stat',
    'read_diff_hunks',
    'read_file',
    'search_code',
    'git_show_base',
    'git_blame',
  ]);

  const repoTree = buildRepoTreeSummary(ctx.worktreeDir, 45);
  const statText = renderCompactStatList(remainingFiles, FOCUSED_STAT_BUDGET_CHARS);
  const remoteCommentText = formatRemoteComments(remoteComments, isZh);
  const system = buildReviewSystemPrompt({
    customPrompt,
    aiLanguages,
    mode: 'focused',
    repoGuidelines,
  });

  const user = isZh
    ? `## PR 上下文（聚焦检视模式）
#${ctx.prMeta.prNumber} ${ctx.prMeta.title}（${ctx.prMeta.headRef} -> ${ctx.prMeta.baseRef}）
改动文件：${remainingFiles.length} 个（+${ctx.prMeta.additions}/-${ctx.prMeta.deletions}）

## PR 描述
${(ctx.prMeta.body || '（无描述）').slice(0, 2_000)}
${repoTree ? `\n## 仓库顶层目录\n${repoTree}\n` : ''}
## 待检视文件变更统计（请先挑出最高风险的核心文件，并行调用 read_diff_hunks 拉取 Diff 深审）
${statText}

## GitHub 上已有的评论（勿重复提出）
${remoteCommentText}`
    : `## PR Context (Focused Review)
#${ctx.prMeta.prNumber} ${ctx.prMeta.title} (${ctx.prMeta.headRef} -> ${ctx.prMeta.baseRef})
Changed files: ${remainingFiles.length} (+${ctx.prMeta.additions}/-${ctx.prMeta.deletions})

## PR Description
${(ctx.prMeta.body || '(No description)').slice(0, 2_000)}
${repoTree ? `\n## Top-Level Repository Structure\n${repoTree}\n` : ''}
## Changed File Stat (pick the highest-risk core files first and call read_diff_hunks in parallel)
${statText}

## Existing Comments on GitHub (do not duplicate)
${remoteCommentText}`;

  const maxSteps = Math.min(providerConfig.maxToolSteps, 14);
  const allFilePaths = remainingFiles.map((f) => f.path);

  await emit({
    type: 'progress',
    stage: 'review',
    current: 0,
    total: 1,
    message: isZh
      ? `启动聚焦检视：共 ${remainingFiles.length} 个文件，Agent 将自主挑选高风险模块按需拉取 Diff 深审`
      : `Starting focused review: ${remainingFiles.length} files; agent will prioritize high-risk modules on demand`,
  });

  const result = await runStructuredAgentLoop({
    client: createLlmClientFor(providerConfig.protocol),
    provider: providerConfig,
    systemPrompt: system,
    userPrompt: user,
    tools: scopedTools,
    maxSteps,
    reasoningMaxChars: FOCUSED_REASONING_MAX_CHARS,
    sharedToolCache,
    taskLabel: isZh ? '聚焦检视' : 'Focused Review',
    filePaths: allFilePaths,
    uiLang,
    executeTool: (name, argsJson, sig) => executor.execute(name, argsJson, sig),
    schema: PrReviewOutputSchema,
    signal,
    onEvent: async (event) => {
      if (event.type === 'tool_call' || event.type === 'progress' || event.type === 'reasoning_delta') {
        await emit(event);
      }
    },
  });

  const countsByFile = await emitValidatedComments({
    ctx,
    allowedFilePaths: targetPathSet,
    comments: result.data.comments,
    emit,
  });

  // 凡是调用过 read_diff_hunks/read_file 或产出了评论的文件记为 completed(deep)，其余记为 skipped
  for (const fp of Object.keys(countsByFile)) inspectedFiles.add(fp);

  const completedPaths = remainingFiles.map((f) => f.path).filter((fp) => inspectedFiles.has(fp));
  const skippedPaths = remainingFiles.map((f) => f.path).filter((fp) => !inspectedFiles.has(fp));

  if (completedPaths.length > 0) {
    const completedCounts: Record<string, number> = {};
    for (const fp of completedPaths) completedCounts[fp] = countsByFile[fp] ?? 0;
    await emit({
      type: 'result',
      payload: {
        batchCompleted: {
          filePaths: completedPaths,
          countsByFile: completedCounts,
          tier: 'deep' as ReviewTier,
          trace: result.trace,
        },
      },
    });
  }

  if (skippedPaths.length > 0) {
    const skipReason = isZh
      ? '聚焦模式优先深审了更高风险模块（可点击单文件检视随时补审）'
      : 'Focused mode prioritized higher-risk modules (click single-file review anytime to inspect)';
    const reasonsByFile: Record<string, string> = {};
    for (const fp of skippedPaths) reasonsByFile[fp] = skipReason;
    await emit({
      type: 'result',
      payload: {
        batchSkipped: {
          filePaths: skippedPaths,
          tier: 'skip' as ReviewTier,
          reasonsByFile,
        },
      },
    });
  }

  await emit({
    type: 'progress',
    stage: 'review',
    current: 1,
    total: 1,
    message: isZh
      ? `聚焦检视完成：深审 ${completedPaths.length} 个核心文件，跳过 ${skippedPaths.length} 个低优先文件`
      : `Focused review complete: deeply inspected ${completedPaths.length} core file(s), skipped ${skippedPaths.length} lower-priority file(s)`,
  });
  await emit({
    type: 'usage',
    inputTokens: result.usage.inputTokens,
    outputTokens: result.usage.outputTokens,
  });
}

export async function runPrReviewTask(
  providerConfig: ResolvedProviderConfig,
  input: Extract<AgentTaskInput, { kind: 'pr_review' }>,
  signal: AbortSignal,
  emit: (event: AgentInternalEvent) => void | Promise<void>,
): Promise<void> {
  const { ctx, targetFiles, remoteComments, customPrompt } = input;
  if (targetFiles.length === 0) return;
  const uiLang: UiLang = ctx.uiLang ?? 'en';
  const isZh = uiLang === 'zh';
  const aiLanguages = resolveAiLanguages(ctx);
  const mode: ReviewMode = input.mode ?? 'smart';
  const explicitSubset = Boolean(input.explicitSubset);
  const concurrency = Math.min(10, Math.max(1, input.reviewConcurrency ?? DEFAULT_REVIEW_CONCURRENCY));
  const enableRepoGuidelines = input.enableRepoGuidelines !== false;

  const repoGuidelines = enableRepoGuidelines ? loadRepoReviewGuidelines(ctx.worktreeDir, 4_000) : null;
  const sharedToolCache = new Map<string, Promise<string>>();

  // Stage 0: 确定性预过滤（仅全量非 thorough 模式下跳过纯重命名零增删文件）
  let remainingFiles = targetFiles;
  if (!explicitSubset && mode !== 'thorough') {
    const { deterministicSkips, remaining } = prefilterDeterministicSkips(targetFiles, uiLang);
    remainingFiles = remaining;
    if (deterministicSkips.length > 0) {
      const reasonsByFile: Record<string, string> = {};
      for (const s of deterministicSkips) reasonsByFile[s.file.path] = s.reason;
      await emit({
        type: 'result',
        payload: {
          batchSkipped: {
            filePaths: deterministicSkips.map((s) => s.file.path),
            tier: 'skip' as ReviewTier,
            reasonsByFile,
          },
        },
      });
    }
    if (remainingFiles.length === 0) return;
  }

  // 聚焦模式（仅全量模式下生效；显式单文件重跑始终走单文件深审）
  if (!explicitSubset && mode === 'focused') {
    await runFocusedPrReview({
      providerConfig,
      input,
      remainingFiles,
      repoGuidelines,
      sharedToolCache,
      signal,
      emit,
    });
    return;
  }

  // Stage 1: 全局分诊（单文件显式子集跳过分诊直走 deep；小 PR 零开销启发式直通；中大 PR 执行 0-tool LLM Triage）
  let prIntent = input.cachedSummary?.motivation?.slice(0, 400) ?? '';
  let crossCuttingRisks: string[] = input.cachedSummary?.impact ? [input.cachedSummary.impact.slice(0, 300)] : [];
  let decisions: TriageFileDecision[];

  if (explicitSubset) {
    decisions = remainingFiles.map((file) => ({
      file,
      tier: 'deep' as ReviewTier,
      groupId: 'explicit',
      reason: isZh ? '用户指定深度检视' : 'Explicitly requested deep review',
    }));
  } else if (shouldRunGlobalTriage(remainingFiles)) {
    const plan = await runReviewTriage({
      providerConfig,
      ctx,
      files: remainingFiles,
      mode,
      repoGuidelines,
      cachedSummary: input.cachedSummary,
      signal,
      emit,
    });
    prIntent = plan.prIntent;
    crossCuttingRisks = plan.crossCuttingRisks;
    decisions = plan.decisions;
    if (plan.usage.inputTokens > 0 || plan.usage.outputTokens > 0) {
      await emit({
        type: 'usage',
        inputTokens: plan.usage.inputTokens,
        outputTokens: plan.usage.outputTokens,
      });
    }
  } else {
    const plan = buildHeuristicTriagePlan(remainingFiles, mode, uiLang, input.cachedSummary);
    decisions = plan.decisions;
  }

  const { skipDecisions, fastJobs, deepJobs } = buildTieredReviewJobs(decisions);

  // 轨道 A：skip 文件瞬时落库并通知前端
  if (skipDecisions.length > 0) {
    const reasonsByFile: Record<string, string> = {};
    for (const s of skipDecisions) reasonsByFile[s.file.path] = s.reason;
    await emit({
      type: 'result',
      payload: {
        batchSkipped: {
          filePaths: skipDecisions.map((s) => s.file.path),
          tier: 'skip' as ReviewTier,
          reasonsByFile,
        },
      },
    });
  }

  const allJobs: ReviewBatchJob[] = [...fastJobs, ...deepJobs];
  const totalBatches = allJobs.length;
  const deepFileCount = deepJobs.reduce((sum, j) => sum + j.files.length, 0);
  const fastFileCount = fastJobs.reduce((sum, j) => sum + j.files.length, 0);

  if (totalBatches === 0) {
    await emit({
      type: 'progress',
      stage: 'review',
      current: 1,
      total: 1,
      message: isZh
        ? `分诊完成：全部 ${skipDecisions.length} 个低风险文件已跳过`
        : `Triage complete: all ${skipDecisions.length} low-risk file(s) skipped`,
    });
    return;
  }

  const triageSummaryMsg =
    skipDecisions.length > 0 || fastFileCount > 0
      ? isZh
        ? `分诊完成：${deepFileCount} 个核心文件深审（${deepJobs.length} 组） · ${fastFileCount} 个外围文件极速扫描（${fastJobs.length} 批） · ${skipDecisions.length} 个低风险跳过（并发 ${Math.min(concurrency, totalBatches)}）`
        : `Triaged: ${deepFileCount} core deep (${deepJobs.length} groups) · ${fastFileCount} fast scan (${fastJobs.length} batches) · ${skipDecisions.length} skipped (concurrency ${Math.min(concurrency, totalBatches)})`
      : isZh
        ? `启动并发检视：共 ${deepFileCount} 个文件，分为 ${totalBatches} 批（并发 ${Math.min(concurrency, totalBatches)}）`
        : `Starting concurrent review: ${deepFileCount} files in ${totalBatches} batches (concurrency ${Math.min(concurrency, totalBatches)})`;

  await emit({
    type: 'progress',
    stage: 'review',
    current: 0,
    total: totalBatches,
    message: triageSummaryMsg,
  });

  const repoTree = buildRepoTreeSummary(ctx.worktreeDir, 45);
  const remoteCommentText = formatRemoteComments(remoteComments, isZh);
  const deepSystem = buildReviewSystemPrompt({
    customPrompt,
    aiLanguages,
    mode: 'deep',
    repoGuidelines,
  });
  const fastSystem = buildReviewSystemPrompt({
    customPrompt,
    aiLanguages,
    mode: 'fast',
    repoGuidelines,
  });

  const globalContextBlock =
    prIntent || crossCuttingRisks.length > 0
      ? isZh
        ? `\n## 全局 PR 意图与跨文件风险提示\n${prIntent ? `意图：${prIntent}\n` : ''}${crossCuttingRisks.length > 0 ? `重点核对：\n${crossCuttingRisks.map((r) => `- ${r}`).join('\n')}\n` : ''}`
        : `\n## Global PR Intent & Cross-Cutting Risks\n${prIntent ? `Intent: ${prIntent}\n` : ''}${crossCuttingRisks.length > 0 ? `Focus checks:\n${crossCuttingRisks.map((r) => `- ${r}`).join('\n')}\n` : ''}`
      : '';

  const limit = pLimit(concurrency);
  let completedBatches = 0;
  let succeededUnits = skipDecisions.length > 0 ? 1 : 0;
  const batchErrors: Error[] = [];

  const executeSingleJob = async (
    job: ReviewBatchJob,
    batchLabel: string,
    retryDepth: number,
  ): Promise<void> => {
    if (signal.aborted) return;
    const isFast = job.tier === 'fast';
    const batchFilePaths = job.files.map((f) => f.path);
    const legalLinesHint = job.files.map((f) => `- ${describeLegalLines(f)}`).join('\n');

    const executor = createToolExecutor({
      worktreeDir: ctx.worktreeDir,
      bareDir: ctx.bareDir,
      mergeBaseSha: ctx.mergeBaseSha,
      diffFiles: job.files,
    });
    const scopedTools = isFast
      ? []
      : executor.selectSpecs(
          job.useOnDemandDiff
            ? ['read_diff_hunks', 'read_file', 'search_code', 'git_show_base', 'git_blame']
            : ['read_file', 'search_code', 'git_show_base', 'git_blame'],
        );

    const diffBody =
      job.useOnDemandDiff && job.files.length === 1
        ? renderOnDemandLargeFilePrompt(job.files[0]!)
        : renderBatchDiff(job.files, isFast ? FAST_BATCH_DIFF_BUDGET : undefined);
    const batchContext = isFast || job.useOnDemandDiff ? '' : renderBatchContext(ctx.worktreeDir, job.files);

    const user = isZh
      ? `## PR 上下文
#${ctx.prMeta.prNumber} ${ctx.prMeta.title}（${ctx.prMeta.headRef} -> ${ctx.prMeta.baseRef}）${globalContextBlock}${!isFast && repoTree ? `\n## 仓库顶层目录\n${repoTree}\n` : ''}
## 本批待审查文件 Diff（${batchLabel}，共 ${job.files.length} 个文件，含合法行号）
${diffBody}
${batchContext ? `\n## 本地预加载周边上下文（减少重复 read_file）\n${batchContext}\n` : ''}
## 本批文件 GitHub 合法评论行集合
${legalLinesHint}

## GitHub 上已有的评论（勿重复提出）
${remoteCommentText}`
      : `## PR Context
#${ctx.prMeta.prNumber} ${ctx.prMeta.title} (${ctx.prMeta.headRef} -> ${ctx.prMeta.baseRef})${globalContextBlock}${!isFast && repoTree ? `\n## Top-Level Repository Structure\n${repoTree}\n` : ''}
## Files to Review in This Batch (${batchLabel}, ${job.files.length} files, with legal line numbers)
${diffBody}
${batchContext ? `\n## Preloaded Local Context (avoids redundant read_file)\n${batchContext}\n` : ''}
## Legal GitHub Comment Line Sets for This Batch
${legalLinesHint}

## Existing Comments on GitHub (do not duplicate)
${remoteCommentText}`;

    const maxSteps = isFast
      ? 1
      : job.files.length === 1
        ? Math.min(providerConfig.maxToolSteps, job.useOnDemandDiff ? 6 : 5)
        : Math.min(providerConfig.maxToolSteps, 7);

    let result;
    try {
      result = await runStructuredAgentLoop({
        client: createLlmClientFor(providerConfig.protocol),
        provider: providerConfig,
        systemPrompt: isFast ? fastSystem : deepSystem,
        userPrompt: user,
        tools: scopedTools,
        maxSteps,
        stepTimeoutMs: isFast ? FAST_STEP_TIMEOUT_MS : undefined,
        reasoningMaxChars: isFast ? FAST_REASONING_MAX_CHARS : DEEP_REASONING_MAX_CHARS,
        reasoningEffort: isFast ? 'low' : undefined,
        salvageReasoningEffort: 'low',
        sharedToolCache: isFast ? undefined : sharedToolCache,
        taskLabel: batchLabel,
        filePaths: batchFilePaths,
        uiLang,
        executeTool: (name, argsJson, sig) => executor.execute(name, argsJson, sig),
        schema: PrReviewOutputSchema,
        signal,
        onEvent: async (event) => {
          if (
            event.type === 'tool_call' ||
            event.type === 'progress' ||
            event.type === 'reasoning_delta'
          ) {
            await emit(event);
          }
        },
      });
    } catch (err) {
      if (signal.aborted) return;

      // 自动二分重试（Auto-Bisect）：避免 1 个复杂文件拖死同批其他正常文件
      // 极速批最多 8 个文件，失败时只拆分仍失败的子批，直到单文件；大体积单文件（含极速批）失败时降级到 Hunk 按需深审模式。
      const canBisect = isFast ? job.files.length > 1 : retryDepth === 0 && job.files.length >= 2;
      const canHunkFallback =
        job.files.length === 1 &&
        !job.useOnDemandDiff &&
        estimateFileDiffChars(job.files[0]!) > SINGLE_FILE_HUNK_FALLBACK_THRESHOLD &&
        (isFast || retryDepth === 0);
      if ((canBisect || canHunkFallback) && isBisectableFailure(err)) {
        if (canBisect && job.files.length >= 2) {
          const mid = Math.ceil(job.files.length / 2);
          const leftFiles = job.files.slice(0, mid);
          const rightFiles = job.files.slice(mid);
          await emit({
            type: 'progress',
            stage: 'review',
            current: completedBatches,
            total: totalBatches,
            message: isZh
              ? `${batchLabel} 触发超时/长思考，自动拆分为 ${leftFiles.length}+${rightFiles.length} 个文件重试…`
              : `${batchLabel} hit timeout/runaway reasoning; auto-splitting into ${leftFiles.length}+${rightFiles.length} files to retry...`,
            filePaths: batchFilePaths,
          });
          await executeSingleJob(
            { ...job, files: leftFiles, useOnDemandDiff: false },
            `${batchLabel}-a`,
            retryDepth + 1,
          );
          await executeSingleJob(
            { ...job, files: rightFiles, useOnDemandDiff: false },
            `${batchLabel}-b`,
            retryDepth + 1,
          );
          return;
        }
        if (canHunkFallback) {
          await emit({
            type: 'progress',
            stage: 'review',
            current: completedBatches,
            total: totalBatches,
            message: isZh
              ? `${batchLabel} 单文件 Diff 较长，切换为 Hunk 按需拉取模式重试…`
              : `${batchLabel} large single-file diff failed; retrying in on-demand hunk mode...`,
            filePaths: batchFilePaths,
          });
          await executeSingleJob({ ...job, tier: 'deep', useOnDemandDiff: true }, `${batchLabel}-hunk`, 1);
          return;
        }
      }

      const errorObj = err instanceof Error ? err : new Error(String(err));
      batchErrors.push(errorObj);
      const failureTrace = extractErrorReviewTrace(errorObj);
      await emit({
        type: 'result',
        payload: {
          batchFailed: {
            filePaths: batchFilePaths,
            errorMessage: errorObj.message,
            tier: job.tier,
            ...(failureTrace ? { trace: failureTrace } : {}),
          },
        },
      });
      return;
    }

    const countsByFile: Record<string, number> = {};
    for (const f of job.files) countsByFile[f.path] = 0;
    const emittedCounts = await emitValidatedComments({
      ctx,
      allowedFilePaths: new Set(batchFilePaths),
      comments: result.data.comments,
      emit,
    });
    for (const [fp, cnt] of Object.entries(emittedCounts)) {
      countsByFile[fp] = cnt;
    }

    succeededUnits += 1;
    await emit({
      type: 'result',
      payload: {
        batchCompleted: {
          filePaths: batchFilePaths,
          countsByFile,
          tier: job.tier,
          reasonsByFile: job.reasonsByFile,
          trace: result.trace,
        },
      },
    });
    await emit({
      type: 'usage',
      inputTokens: result.usage.inputTokens,
      outputTokens: result.usage.outputTokens,
    });
  };

  await Promise.allSettled(
    allJobs.map((job, idx) =>
      limit(async () => {
        if (signal.aborted) return;
        const batchLabel =
          totalBatches > 1
            ? job.tier === 'fast'
              ? isZh
                ? `极速批 ${idx + 1}/${totalBatches}`
                : `Fast ${idx + 1}/${totalBatches}`
              : isZh
                ? `深审批 ${idx + 1}/${totalBatches}`
                : `Deep ${idx + 1}/${totalBatches}`
            : job.files[0]!.path.split('/').pop() ?? 'Review';
        const batchFilePaths = job.files.map((f) => f.path);
        const beforeErrCount = batchErrors.length;
        await executeSingleJob(job, batchLabel, 0);
        if (signal.aborted) return;
        completedBatches += 1;
        const hadErr = batchErrors.length > beforeErrCount;
        await emit({
          type: 'progress',
          stage: 'review',
          current: completedBatches,
          total: totalBatches,
          message: hadErr
            ? isZh
              ? `${batchLabel} 检视失败，其余批次不受影响`
              : `${batchLabel} failed; other batches unaffected`
            : isZh
              ? `已完成 ${completedBatches}/${totalBatches} 批检视`
              : `Completed ${completedBatches}/${totalBatches} review batches`,
          filePaths: batchFilePaths,
        });
      }),
    ),
  );

  // 仅当无任何成功结果且存在失败且用户未取消时向上抛错；部分成功则保留已落库结果
  if (succeededUnits === 0 && batchErrors.length > 0 && !signal.aborted) {
    throw batchErrors[0]!;
  }
}
