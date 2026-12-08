import { nanoid } from 'nanoid';
import type { DiffFile, ExplanationBlock, ExplanationBlock as ExplanationBlockType } from '@deepviewer/shared';
import type { AgentInternalEvent, AgentTaskInput, ResolvedProviderConfig } from '../types.js';
import { runStructuredAgentLoop, createLlmClientFor } from '../builtin.provider.js';
import { createToolExecutor } from '../tools.js';
import { FileExplainOutputSchema } from '../registry.js';

function renderFileDiff(file: DiffFile): string {
  const parts: string[] = [`### FILE: ${file.path} (${file.status})`];
  for (const hunk of file.hunks) {
    parts.push(hunk.header);
    for (const line of hunk.lines) {
      const prefix = line.type === 'add' ? '+' : line.type === 'delete' ? '-' : ' ';
      const lineNo =
        line.type === 'context'
          ? `L${line.oldLine}/L${line.newLine}`
          : line.type === 'add'
            ? `R${line.newLine}`
            : `L${line.oldLine}`;
      parts.push(`${prefix} [${lineNo}] ${line.content}`);
    }
  }
  return parts.join('\n');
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
仅输出纯 JSON。`;

  const nonBusinessNote = file.isNonBusiness
    ? '【该文件被标记为非业务代码（测试/文档/配置/构建脚本），请采用文件级粒度】'
    : '【该文件为业务代码，请按语义修改块粒度拆解】';

  const user = `${nonBusinessNote}

## 文件 Diff（含行号标注）
${renderFileDiff(file)}

## PR 上下文
PR #${ctx.prMeta.prNumber}：${ctx.prMeta.title}
分支：${ctx.prMeta.headRef} -> ${ctx.prMeta.baseRef}

（如需理解调用方或数据结构定义，请用 read_file / search_code 查证后再解释，禁止猜测。）`;

  const result = await runStructuredAgentLoop({
    client: createLlmClientFor(providerConfig.protocol),
    provider: providerConfig,
    systemPrompt: system,
    userPrompt: user,
    tools: executor.specs,
    executeTool: (name, argsJson, sig) => executor.execute(name, argsJson, sig),
    schema: FileExplainOutputSchema,
    signal,
    onEvent: async (event) => {
      if (event.type === 'tool_call') {
        await emit({ type: 'tool_call', tool: event.tool, summary: event.summary });
      }
    },
  });

  const granularityMode = result.data.granularityMode;
  const blocks: ExplanationBlockType[] = result.data.blocks.map((b) => {
    const block: ExplanationBlock = {
      id: nanoid(),
      granularity: granularityMode === 'file' ? 'file' : b.granularity,
      side: b.side,
      startLine: granularityMode === 'file' ? null : b.startLine,
      endLine: granularityMode === 'file' ? null : b.endLine,
      title: b.title,
      content: b.content,
      meaning: b.meaning,
    };
    return block;
  });

  await emit({ type: 'result', payload: { granularityMode, blocks } });
  await emit({
    type: 'usage',
    inputTokens: result.usage.inputTokens,
    outputTokens: result.usage.outputTokens,
  });
}
