import { nanoid } from 'nanoid';
import type { AgentInternalEvent, AgentTaskInput, ResolvedProviderConfig } from '../types.js';
import { runStructuredAgentLoop, createLlmClientFor } from '../builtin.provider.js';
import { createToolExecutor, describeLegalLines } from '../tools.js';
import { PrReviewOutputSchema } from '../registry.js';
import { validateAndClampAnchor } from '../../git/line-validator.js';

const BATCH_DIFF_BUDGET = 35_000;

/** 按目录分组并控制每批 Diff 字符量（单文件过多时自动分批） */
export function batchTargetFiles(
  targetFiles: Array<{ path: string; hunks: Array<{ header: string; lines: Array<{ type: string; content: string }> }> }>,
): Array<Array<{ path: string; hunks: Array<{ header: string; lines: Array<{ type: string; content: string }> }> }>> {
  const batches: Array<typeof targetFiles> = [];
  let current: typeof targetFiles = [];
  let size = 0;
  for (const file of targetFiles) {
    let fileSize = file.path.length;
    for (const hunk of file.hunks) {
      fileSize += hunk.header.length;
      for (const line of hunk.lines) fileSize += line.content.length + 2;
    }
    if (size + fileSize > BATCH_DIFF_BUDGET && current.length > 0) {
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

function renderBatchDiff(files: Array<{ path: string; hunks: Array<{ header: string; lines: Array<{ type: string; content: string; oldLine: number | null; newLine: number | null }> }> }>): string {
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

export async function runPrReviewTask(
  providerConfig: ResolvedProviderConfig,
  input: Extract<AgentTaskInput, { kind: 'pr_review' }>,
  signal: AbortSignal,
  emit: (event: AgentInternalEvent) => void | Promise<void>,
): Promise<void> {
  const { ctx, targetFiles, remoteComments, customPrompt } = input;
  const executor = createToolExecutor({
    worktreeDir: ctx.worktreeDir,
    bareDir: ctx.bareDir,
    mergeBaseSha: ctx.mergeBaseSha,
  });

  const system = `${customPrompt}

输出 JSON Schema：
{
  "comments": [
    {
      "filePath": "string（必须取自给定文件清单中的路径）",
      "side": "RIGHT | LEFT",
      "startLine": 42 | null,
      "endLine": 48 | null,
      "severity": "blocker | bug | suggestion | nitpick | question",
      "title": "一句话结论",
      "body": "Markdown 正文：包含问题描述、跨文件证据与具体修改建议（可用 \\\`\\\`\\\`suggestion 代码块）"
    }
  ]
}

硬性行号要求：startLine/endLine 必须严格取自每个文件给出的合法行号集合内的行（R<n> 为 RIGHT 侧合法行，L<n> 为 LEFT 侧合法行）；跨 Hunk 多行评论会被拒绝。
宁缺毋滥：没有把握的问题不要输出。仅输出纯 JSON。`;

  const remoteCommentText =
    remoteComments.length > 0
      ? remoteComments
          .map(
            (c) =>
              `- [${c.author}] ${c.filePath ? `${c.filePath}${c.line ? `:${c.line}` : ''}` : '(PR 顶层)'}: ${c.body.slice(0, 200).replace(/\n/g, ' ')}`,
          )
          .join('\n')
      : '（暂无）';

  const legalLinesHint = targetFiles.map((f) => `- ${describeLegalLines(f)}`).join('\n');

  const batches = batchTargetFiles(targetFiles as never);
  for (let batchIndex = 0; batchIndex < batches.length; batchIndex += 1) {
    if (signal.aborted) break;
    const batch = batches[batchIndex]!;
    await emit({
      type: 'progress',
      stage: 'review',
      message: `正在审查第 ${batchIndex + 1}/${batches.length} 批（${batch.length} 个文件）`,
    });

    const user = `## PR 上下文
#${ctx.prMeta.prNumber} ${ctx.prMeta.title}（${ctx.prMeta.headRef} -> ${ctx.prMeta.baseRef}）

## 本批待审查文件的 Diff（含合法行号标注）
${renderBatchDiff(batch as never)}

## 各文件 GitHub 合法评论行集合（行号必须取自其中）
${legalLinesHint}

## GitHub 上已有的评论（以下问题已在 PR 中讨论过，除非有全新发现否则不要重复提出）
${remoteCommentText}

（请使用 read_file / search_code / git_show_base / git_blame 跨文件核查后再输出结论。）`;

    const result = await runStructuredAgentLoop({
      client: createLlmClientFor(providerConfig.protocol),
      provider: providerConfig,
      systemPrompt: system,
      userPrompt: user,
      tools: executor.specs,
      executeTool: (name, argsJson, sig) => executor.execute(name, argsJson, sig),
      schema: PrReviewOutputSchema,
      signal,
      onEvent: async (event) => {
        if (event.type === 'tool_call') {
          await emit({ type: 'tool_call', tool: event.tool, summary: event.summary });
        }
      },
    });

    // 每批结束后立即经行号纠偏器校验并逐条推送
    for (const c of result.data.comments) {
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
    await emit({
      type: 'usage',
      inputTokens: result.usage.inputTokens,
      outputTokens: result.usage.outputTokens,
    });
  }
}
