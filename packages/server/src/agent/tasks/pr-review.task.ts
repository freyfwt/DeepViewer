import pLimit from 'p-limit';
import { nanoid } from 'nanoid';
import type { DiffFile } from '@deepviewer/shared';
import type { AgentInternalEvent, AgentTaskInput, ResolvedProviderConfig } from '../types.js';
import { runStructuredAgentLoop, createLlmClientFor } from '../builtin.provider.js';
import { createToolExecutor, describeLegalLines } from '../tools.js';
import { buildExpandedFileContext, buildRepoTreeSummary } from '../context-builder.js';
import { PrReviewOutputSchema } from '../registry.js';
import { validateAndClampAnchor } from '../../git/line-validator.js';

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
  for (const file of files) {
    if (used >= BATCH_CONTEXT_BUDGET) break;
    const remain = Math.min(6_000, BATCH_CONTEXT_BUDGET - used);
    if (remain < 600) break;
    const snippet = buildExpandedFileContext(worktreeDir, file, {
      maxFullLines: 180,
      contextRadius: 15,
      maxChars: remain,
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

  const repoTree = buildRepoTreeSummary(ctx.worktreeDir, 50);
  const system = `${customPrompt}

高信噪比评审纪律：
- 仅报告具备明确代码因果证据的真实缺陷（逻辑 Bug、回归、安全漏洞、契约/类型破坏、并发或资源泄漏、缺失错误处理）；
- 忽略纯格式/命名风格偏好；不要发表缺乏明确触发条件的“万一/可能”猜测；
- 每个独立问题只发 1 条精炼评论；若使用 \`\`\`suggestion 块，仅放最小可替换代码，不要在块内写注释废话；
- 下方已预加载本批文件周边上下文：若已足够定性请直接一步输出 JSON；如需跨文件核查调用方/定义，请在一轮内并行调用多个只读工具。

输出 JSON Schema（仅输出纯 JSON）：
{
  "comments": [
    {
      "filePath": "string（必须取自本批文件清单）",
      "side": "RIGHT | LEFT",
      "startLine": 42 | null,
      "endLine": 48 | null,
      "severity": "blocker | bug | suggestion | nitpick | question",
      "title": "一句话结论",
      "body": "Markdown 正文：包含问题因果、跨文件证据与最小修改建议"
    }
  ]
}
硬性行号要求：startLine/endLine 必须严格取自本批给出的合法行号集合内（R<n> 为 RIGHT 侧，L<n> 为 LEFT 侧），不得跨 Hunk。无问题返回 {"comments": []}。`;

  const remoteCommentText =
    remoteComments.length > 0
      ? remoteComments
          .slice(0, 30)
          .map(
            (c) =>
              `- [${c.author}] ${c.filePath ? `${c.filePath}${c.line ? `:${c.line}` : ''}` : '(PR 顶层)'}: ${c.body.slice(0, 180).replace(/\n/g, ' ')}`,
          )
          .join('\n')
      : '（暂无）';

  const batches = batchTargetFiles(targetFiles);
  const totalBatches = batches.length;
  const maxSteps = Math.min(providerConfig.maxToolSteps, 10);
  let completedBatches = 0;

  await emit({
    type: 'progress',
    stage: 'review',
    current: 0,
    total: totalBatches,
    message: `启动并发检视：共 ${targetFiles.length} 个文件，分为 ${totalBatches} 批（并发 ${Math.min(REVIEW_BATCH_CONCURRENCY, totalBatches)}）`,
  });

  const limit = pLimit(REVIEW_BATCH_CONCURRENCY);
  await Promise.all(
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

        const user = `## PR 上下文
#${ctx.prMeta.prNumber} ${ctx.prMeta.title}（${ctx.prMeta.headRef} -> ${ctx.prMeta.baseRef}）
${repoTree ? `\n## 仓库顶层目录\n${repoTree}\n` : ''}
## 本批待审查文件 Diff（第 ${batchIndex + 1}/${totalBatches} 批，共 ${batch.length} 个文件，含合法行号）
${renderBatchDiff(batch)}
${batchContext ? `\n## 本地预加载周边上下文（减少重复 read_file）\n${batchContext}\n` : ''}
## 本批文件 GitHub 合法评论行集合
${legalLinesHint}

## GitHub 上已有的评论（勿重复提出）
${remoteCommentText}`;

        const batchFilePaths = batch.map((f) => f.path);
        const result = await runStructuredAgentLoop({
          client: createLlmClientFor(providerConfig.protocol),
          provider: providerConfig,
          systemPrompt: system,
          userPrompt: user,
          tools: scopedTools,
          maxSteps,
          taskLabel: totalBatches > 1 ? `批次 ${batchIndex + 1}/${totalBatches}` : batch[0]!.path.split('/').pop(),
          filePaths: batchFilePaths,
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
          message: `已完成 ${completedBatches}/${totalBatches} 批审查（本批 ${batch.length} 个文件，检出 ${result.data.comments.length} 条）`,
        });
        await emit({
          type: 'usage',
          inputTokens: result.usage.inputTokens,
          outputTokens: result.usage.outputTokens,
        });
      }),
    ),
  );
}
