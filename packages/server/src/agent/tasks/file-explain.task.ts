import { nanoid } from 'nanoid';
import type { DiffFile, ExplanationBlock } from '@deepviewer/shared';
import type { AgentInternalEvent, AgentTaskInput, ResolvedProviderConfig } from '../types.js';
import { runStructuredAgentLoop, createLlmClientFor } from '../builtin.provider.js';
import { createToolExecutor } from '../tools.js';
import { buildExpandedFileContext } from '../context-builder.js';
import { BatchFileExplainOutputSchema, FileExplainOutputSchema } from '../registry.js';

function renderFileDiff(file: DiffFile, maxChars?: number): string {
  const parts: string[] = [`### FILE: ${file.path} (${file.status} +${file.additions}/-${file.deletions})`];
  let used = parts[0]!.length;
  for (const hunk of file.hunks) {
    parts.push(hunk.header);
    used += hunk.header.length + 1;
    for (const line of hunk.lines) {
      const prefix = line.type === 'add' ? '+' : line.type === 'delete' ? '-' : ' ';
      const lineNo =
        line.type === 'context'
          ? `L${line.oldLine}/L${line.newLine}`
          : line.type === 'add'
            ? `R${line.newLine}`
            : `L${line.oldLine}`;
      const row = `${prefix} [${lineNo}] ${line.content}`;
      if (maxChars && used + row.length + 1 > maxChars) {
        parts.push('... (Diff 超预算已截略)');
        return parts.join('\n');
      }
      parts.push(row);
      used += row.length + 1;
    }
  }
  return parts.join('\n');
}

/** 将多个非业务文件按数量与字符预算打包，便于单次 0-tool 请求批量导读 */
export function chunkNonBusinessFiles(
  files: DiffFile[],
  maxFilesPerBatch = 10,
  maxCharsPerBatch = 26_000,
): DiffFile[][] {
  const batches: DiffFile[][] = [];
  let current: DiffFile[] = [];
  let chars = 0;
  for (const file of files) {
    const est = Math.min(4_000, renderFileDiff(file, 4_000).length);
    if (current.length > 0 && (current.length >= maxFilesPerBatch || chars + est > maxCharsPerBatch)) {
      batches.push(current);
      current = [];
      chars = 0;
    }
    current.push(file);
    chars += est;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

export async function runFileExplainTask(
  providerConfig: ResolvedProviderConfig,
  input: Extract<AgentTaskInput, { kind: 'file_explanation' }>,
  signal: AbortSignal,
  emit: (event: AgentInternalEvent) => void | Promise<void>,
): Promise<void> {
  const { ctx, file, customPrompt } = input;
  const executor = createToolExecutor({
    worktreeDir: ctx.worktreeDir,
    bareDir: ctx.bareDir,
    mergeBaseSha: ctx.mergeBaseSha,
  });

  const expandedContext = file.isNonBusiness
    ? null
    : buildExpandedFileContext(ctx.worktreeDir, file, { maxFullLines: 220, contextRadius: 18, maxChars: 12_000 });

  const system = `你是资深代码导读专家。请针对给定的单个文件 Diff 产出结构化导读。

粒度策略（必须遵守）：
${customPrompt}

输出 JSON Schema：
{
  "granularityMode": "file | chunk",
  "blocks": [
    {
      "granularity": "file | chunk",
      "side": "RIGHT | LEFT",
      "startLine": 12 | null,
      "endLine": 20 | null,
      "title": "简短小标题（15字内）",
      "content": "修改内容的精确描述（Markdown）",
      "meaning": "该修改在业务/架构上的目的与意义（Markdown）"
    }
  ]
}

行号要求：startLine/endLine 必须取自 Diff 中标注的合法行号（R<n> 为 RIGHT 侧新行号，L<n> 为 LEFT 侧旧行号）；文件级块传 null。
执行效率：若下方预加载上下文已足以解释清楚，请直接一步输出纯 JSON；仅在确需查证跨文件调用方或外部类型定义时，在 1 轮内并行调用只读工具。仅输出纯 JSON。`;

  const nonBusinessNote = file.isNonBusiness
    ? '【非业务代码（测试/文档/配置/构建脚本）：请采用文件级粒度，仅输出 1 个块，直接一步返回 JSON】'
    : '【业务代码：请按语义修改块粒度拆解】';

  const user = `${nonBusinessNote}

## PR 上下文
PR #${ctx.prMeta.prNumber}：${ctx.prMeta.title}（${ctx.prMeta.headRef} -> ${ctx.prMeta.baseRef}）

## 文件 Diff（含行号标注）
${renderFileDiff(file)}
${expandedContext ? `\n## 本地预加载文件上下文（含行号，已免去重复 read_file）\n${expandedContext}` : ''}`;

  // 非业务文件强制 0-tool 单步直出；业务文件精简工具集并限步 <= 3
  const scopedTools = file.isNonBusiness ? [] : executor.selectSpecs(['read_file', 'search_code', 'git_show_base']);
  const maxSteps = file.isNonBusiness ? 1 : Math.min(providerConfig.maxToolSteps, 3);

  const result = await runStructuredAgentLoop({
    client: createLlmClientFor(providerConfig.protocol),
    provider: providerConfig,
    systemPrompt: system,
    userPrompt: user,
    tools: scopedTools,
    maxSteps,
    executeTool: (name, argsJson, sig) => executor.execute(name, argsJson, sig),
    schema: FileExplainOutputSchema,
    signal,
    onEvent: async (event) => {
      if (event.type === 'tool_call') await emit(event);
    },
  });

  const granularityMode = result.data.granularityMode;
  const blocks: ExplanationBlock[] = result.data.blocks.map((b) => ({
    id: nanoid(),
    granularity: granularityMode === 'file' ? 'file' : b.granularity,
    side: b.side,
    startLine: granularityMode === 'file' ? null : b.startLine,
    endLine: granularityMode === 'file' ? null : b.endLine,
    title: b.title,
    content: b.content,
    meaning: b.meaning,
  }));

  await emit({ type: 'result', payload: { filePath: file.path, granularityMode, blocks } });
  await emit({ type: 'usage', inputTokens: result.usage.inputTokens, outputTokens: result.usage.outputTokens });
}

/** 非业务文件（测试/文档/配置）批量 0-tool 一次直出导读，避免逐文件串行往返 */
export async function runBatchNonBusinessExplainTask(
  providerConfig: ResolvedProviderConfig,
  input: Extract<AgentTaskInput, { kind: 'file_explanation_batch' }>,
  signal: AbortSignal,
  emit: (event: AgentInternalEvent) => void | Promise<void>,
): Promise<void> {
  const { ctx, files } = input;
  if (files.length === 0) return;

  const system = `你是资深代码导读专家。以下均为本次 PR 的非业务文件（测试/文档/配置/构建脚本），请为清单中的**每一个文件**各生成 1 条简洁的文件级导读。

严格输出以下 JSON Schema（仅输出纯 JSON）：
{
  "files": [
    {
      "filePath": "string（必须与下方文件清单完全一致）",
      "title": "简短标题（15字内）",
      "content": "简明概括该文件修改了什么（Markdown，1-3 句）",
      "meaning": "说明该修改与本次 PR 目标的关系（Markdown，1-2 句）"
    }
  ]
}`;

  const diffs = files.map((f) => renderFileDiff(f, 3_500)).join('\n\n');
  const user = `## PR 上下文
PR #${ctx.prMeta.prNumber}：${ctx.prMeta.title}（${ctx.prMeta.headRef} -> ${ctx.prMeta.baseRef}）

## 本批非业务文件清单（共 ${files.length} 个，全部必须覆盖）
${files.map((f) => `- ${f.path} [${f.status}] +${f.additions}/-${f.deletions}`).join('\n')}

## 文件 Diff
${diffs}`;

  const result = await runStructuredAgentLoop({
    client: createLlmClientFor(providerConfig.protocol),
    provider: providerConfig,
    systemPrompt: system,
    userPrompt: user,
    tools: [],
    maxSteps: 1,
    executeTool: async () => '',
    schema: BatchFileExplainOutputSchema,
    signal,
  });

  const byPath = new Map(result.data.files.map((item) => [item.filePath, item]));
  for (const file of files) {
    const matched = byPath.get(file.path);
    const block: ExplanationBlock = {
      id: nanoid(),
      granularity: 'file',
      side: 'RIGHT',
      startLine: null,
      endLine: null,
      title: matched?.title || `${file.status === 'added' ? '新增' : file.status === 'deleted' ? '删除' : '更新'}非业务文件`,
      content: matched?.content || `变更统计：+${file.additions}/-${file.deletions}（非业务文件批量导读）。`,
      meaning: matched?.meaning || '配合本次 PR 变更同步更新的测试、文档或配置文件。',
    };
    await emit({
      type: 'result',
      payload: { filePath: file.path, granularityMode: 'file' as const, blocks: [block] },
    });
  }
  await emit({ type: 'usage', inputTokens: result.usage.inputTokens, outputTokens: result.usage.outputTokens });
}
