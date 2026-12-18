import pLimit from 'p-limit';
import { nanoid } from 'nanoid';
import type { DiffFile } from '@deepviewer/shared';
import type { AgentInternalEvent, AgentTaskInput, ResolvedProviderConfig } from '../types.js';
import {
  runStructuredAgentLoop,
  createLlmClientFor,
  extractErrorReviewTrace,
} from '../builtin.provider.js';
import { createToolExecutor, describeLegalLines } from '../tools.js';
import { buildExpandedFileContext, buildRepoTreeSummary } from '../context-builder.js';
import { PrReviewOutputSchema } from '../registry.js';
import { validateAndClampAnchor } from '../../git/line-validator.js';
import { buildLanguagePolicyBlock, composeSystemPrompt, resolveAiLanguages } from '../prompt-composer.js';

const BATCH_DIFF_BUDGET = 26_000;
const BATCH_MAX_FILES = 6;
const BATCH_CONTEXT_BUDGET = 22_000;
const REVIEW_BATCH_CONCURRENCY = 3;

/** 按文件数与 Diff 字符预算自动分批，便于高信噪比并发检视 */
export function batchTargetFiles<
  T extends { path: string; hunks: Array<{ header: string; lines: Array<{ type: string; content: string }> }> },
>(targetFiles: T[]): T[][] {
  const batches: T[][] = [];
  let current: T[] = [];
  let size = 0;
  for (const file of targetFiles) {
    let fileSize = file.path.length;
    for (const hunk of file.hunks) {
      fileSize += hunk.header.length;
      for (const line of hunk.lines) fileSize += line.content.length + 2;
    }
    if (current.length > 0 && (size + fileSize > BATCH_DIFF_BUDGET || current.length >= BATCH_MAX_FILES)) {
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

function renderBatchDiff(files: DiffFile[]): string {
  const parts: string[] = [];
  for (const file of files) {
    parts.push(`### FILE: ${file.path}`);
    for (const hunk of file.hunks) {
      parts.push(hunk.header);
      for (const line of hunk.lines) {
        const prefix = line.type === 'add' ? '+' : line.type === 'delete' ? '-' : ' ';
        const lineNo =
          line.type === 'context'
            ? `L${line.oldLine}/R${line.newLine}`
            : line.type === 'add'
              ? `R${line.newLine}`
              : `L${line.oldLine}`;
        parts.push(`${prefix} [${lineNo}] ${line.content}`);
      }
    }
  }
  return parts.join('\n');
}

function renderBatchContext(worktreeDir: string, files: DiffFile[]): string {
  const parts: string[] = [];
  let used = 0;
  for (let i = 0; i < files.length; i += 1) {
    const file = files[i]!;
    if (used >= BATCH_CONTEXT_BUDGET) break;
    const filesLeft = files.length - i;
    const fairShare = Math.floor((BATCH_CONTEXT_BUDGET - used) / filesLeft);
    const perFileCap = files.length === 1 ? BATCH_CONTEXT_BUDGET : Math.max(6_000, fairShare);
    const remain = Math.min(perFileCap, BATCH_CONTEXT_BUDGET - used);
    if (remain < 600) break;
    const snippet = buildExpandedFileContext(worktreeDir, file, {
      maxFullLines: 180,
      contextRadius: files.length === 1 ? 30 : 18,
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

export async function runPrReviewTask(
  providerConfig: ResolvedProviderConfig,
  input: Extract<AgentTaskInput, { kind: 'pr_review' }>,
  signal: AbortSignal,
  emit: (event: AgentInternalEvent) => void | Promise<void>,
): Promise<void> {
  const { ctx, targetFiles, remoteComments, customPrompt } = input;
  if (targetFiles.length === 0) return;
  const uiLang = ctx.uiLang ?? 'en';
  const isZh = uiLang === 'zh';
  const aiLanguages = resolveAiLanguages(ctx);

  const repoTree = buildRepoTreeSummary(ctx.worktreeDir, 50);
  const system = composeSystemPrompt({
    roleAndRules: customPrompt,
    languagePolicy: buildLanguagePolicyBlock({
      taskKind: 'pr_review',
      aiLanguages,
    }),
    executionPolicy: `High-signal review discipline:
- Report only real defects backed by concrete code evidence (logic bugs, regressions, security vulnerabilities, contract/type breaks, concurrency or resource leaks, missing error handling).
- Ignore pure formatting or naming style preferences; avoid speculative "what if" claims without a concrete trigger.
- Emit at most 1 concise comment per distinct issue; if using a \`\`\`suggestion block, include only the minimal replacement code without explanatory comments inside the block.
- Surrounding context for this batch is preloaded below: if it is sufficient, output raw JSON directly in one step; if you need cross-file verification of callers or definitions, call read-only tools in parallel within one round.`,
    outputContract: `Output raw JSON only matching this schema:
{
  "comments": [
    {
      "filePath": "string (must match a file path from this batch)",
      "side": "RIGHT | LEFT",
      "startLine": 42 | null,
      "endLine": 48 | null,
      "severity": "blocker | bug | suggestion | nitpick | question",
      "title": "One-sentence finding",
      "body": "Markdown body: root cause, cross-file evidence, and minimal fix suggestion"
    }
  ]
}
Strict line number rule: startLine/endLine must fall strictly within the legal line sets listed for this batch (R<n> for RIGHT, L<n> for LEFT) and must not cross diff hunks. Return {"comments": []} if no issues are found.`,
  });

  const remoteCommentText =
    remoteComments.length > 0
      ? remoteComments
          .slice(0, 30)
          .map(
            (c) =>
              `- [${c.author}] ${c.filePath ? `${c.filePath}${c.line ? `:${c.line}` : ''}` : isZh ? '(PR 顶层)' : '(PR top-level)'}: ${c.body.slice(0, 180).replace(/\n/g, ' ')}`,
          )
          .join('\n')
      : isZh
        ? '（暂无）'
        : '(None)';

  const batches = batchTargetFiles(targetFiles);
  const totalBatches = batches.length;
  const maxSteps = Math.min(providerConfig.maxToolSteps, 10);
  let completedBatches = 0;

  await emit({
    type: 'progress',
    stage: 'review',
    current: 0,
    total: totalBatches,
    message: isZh
      ? `启动并发检视：共 ${targetFiles.length} 个文件，分为 ${totalBatches} 批（并发 ${Math.min(REVIEW_BATCH_CONCURRENCY, totalBatches)}）`
      : `Starting concurrent review: ${targetFiles.length} files in ${totalBatches} batches (concurrency ${Math.min(REVIEW_BATCH_CONCURRENCY, totalBatches)})`,
  });

  const limit = pLimit(REVIEW_BATCH_CONCURRENCY);
  const batchErrors: Error[] = [];
  await Promise.allSettled(
    batches.map((batch, batchIndex) =>
      limit(async () => {
        if (signal.aborted) return;
        const executor = createToolExecutor({
          worktreeDir: ctx.worktreeDir,
          bareDir: ctx.bareDir,
          mergeBaseSha: ctx.mergeBaseSha,
        });
        const scopedTools = executor.selectSpecs(['read_file', 'search_code', 'git_show_base', 'git_blame']);
        const batchContext = renderBatchContext(ctx.worktreeDir, batch);
        const legalLinesHint = batch.map((f) => `- ${describeLegalLines(f)}`).join('\n');

        const user = isZh
          ? `## PR 上下文
#${ctx.prMeta.prNumber} ${ctx.prMeta.title}（${ctx.prMeta.headRef} -> ${ctx.prMeta.baseRef}）
${repoTree ? `\n## 仓库顶层目录\n${repoTree}\n` : ''}
## 本批待审查文件 Diff（第 ${batchIndex + 1}/${totalBatches} 批，共 ${batch.length} 个文件，含合法行号）
${renderBatchDiff(batch)}
${batchContext ? `\n## 本地预加载周边上下文（减少重复 read_file）\n${batchContext}\n` : ''}
## 本批文件 GitHub 合法评论行集合
${legalLinesHint}

## GitHub 上已有的评论（勿重复提出）
${remoteCommentText}`
          : `## PR Context
#${ctx.prMeta.prNumber} ${ctx.prMeta.title} (${ctx.prMeta.headRef} -> ${ctx.prMeta.baseRef})
${repoTree ? `\n## Top-Level Repository Structure\n${repoTree}\n` : ''}
## Files to Review in This Batch (Batch ${batchIndex + 1}/${totalBatches}, ${batch.length} files, with legal line numbers)
${renderBatchDiff(batch)}
${batchContext ? `\n## Preloaded Local Context (avoids redundant read_file)\n${batchContext}\n` : ''}
## Legal GitHub Comment Line Sets for This Batch
${legalLinesHint}

## Existing Comments on GitHub (do not duplicate)
${remoteCommentText}`;

        const batchFilePaths = batch.map((f) => f.path);
        let result;
        try {
          result = await runStructuredAgentLoop({
            client: createLlmClientFor(providerConfig.protocol),
            provider: providerConfig,
            systemPrompt: system,
            userPrompt: user,
            tools: scopedTools,
            maxSteps,
            taskLabel:
              totalBatches > 1
                ? isZh
                  ? `批次 ${batchIndex + 1}/${totalBatches}`
                  : `Batch ${batchIndex + 1}/${totalBatches}`
                : batch[0]!.path.split('/').pop(),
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
          const errorObj = err instanceof Error ? err : new Error(String(err));
          batchErrors.push(errorObj);
          const failureTrace = extractErrorReviewTrace(errorObj);
          await emit({
            type: 'result',
            payload: {
              batchFailed: {
                filePaths: batchFilePaths,
                errorMessage: errorObj.message,
                ...(failureTrace ? { trace: failureTrace } : {}),
              },
            },
          });
          completedBatches += 1;
          await emit({
            type: 'progress',
            stage: 'review',
            current: completedBatches,
            total: totalBatches,
            message: isZh
              ? `第 ${batchIndex + 1}/${totalBatches} 批检视失败（${errorObj.message.slice(0, 120)}），其余批次不受影响`
              : `Batch ${batchIndex + 1}/${totalBatches} failed (${errorObj.message.slice(0, 120)}); other batches unaffected`,
            filePaths: batchFilePaths,
          });
          return;
        }

        const countsByFile: Record<string, number> = {};
        for (const f of batch) countsByFile[f.path] = 0;

        for (const c of result.data.comments) {
          countsByFile[c.filePath] = (countsByFile[c.filePath] ?? 0) + 1;
          const anchor = validateAndClampAnchor(ctx.diffFiles, {
            filePath: c.filePath,
            side: c.side,
            startLine: c.startLine,
            endLine: c.endLine,
          });
          await emit({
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

        // 通知外层本批所有文件均已检视完毕（包含 0 条意见的干净文件及查证过程摘要）
        await emit({
          type: 'result',
          payload: {
            batchCompleted: {
              filePaths: batchFilePaths,
              countsByFile,
              trace: result.trace,
            },
          },
        });

        completedBatches += 1;
        await emit({
          type: 'progress',
          stage: 'review',
          current: completedBatches,
          total: totalBatches,
          message: isZh
            ? `已完成 ${completedBatches}/${totalBatches} 批审查（本批 ${batch.length} 个文件，检出 ${result.data.comments.length} 条）`
            : `Completed batch ${completedBatches}/${totalBatches} (${batch.length} files, ${result.data.comments.length} comments found)`,
        });
        await emit({
          type: 'usage',
          inputTokens: result.usage.inputTokens,
          outputTokens: result.usage.outputTokens,
        });
      }),
    ),
  );
  if (!signal.aborted && batchErrors.length > 0 && batchErrors.length === totalBatches) {
    throw batchErrors[0];
  }
}
