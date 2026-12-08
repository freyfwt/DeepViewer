import type { AgentInternalEvent, AgentTaskInput, ResolvedProviderConfig } from '../types.js';
import { runStreamingToolLoop, createLlmClientFor } from '../builtin.provider.js';

export async function runReviewSummaryTask(
  providerConfig: ResolvedProviderConfig,
  input: Extract<AgentTaskInput, { kind: 'review_summary' }>,
  signal: AbortSignal,
  emit: (event: AgentInternalEvent) => void | Promise<void>,
): Promise<void> {
  const { ctx, selectedComments, customPrompt } = input;

  const system = customPrompt;
  const commentList =
    selectedComments
      .map(
        (c) =>
          `### ${c.title}\n- 文件：${c.filePath}${c.anchorType === 'line' ? `:${c.startLine}-${c.endLine}` : '（文件级）'}\n- 严重级别：${c.severity}\n${c.body}`,
      )
      .join('\n\n') || '（无勾选意见）';

  const user = `## PR
#${ctx.prMeta.prNumber} ${ctx.prMeta.title}（${ctx.prMeta.headRef} -> ${ctx.prMeta.baseRef}）

## 已勾选的检视意见（共 ${selectedComments.length} 条）
${commentList}

请直接输出 Markdown 总评正文。`;

  const result = await runStreamingToolLoop({
    client: createLlmClientFor(providerConfig.protocol),
    provider: providerConfig,
    systemPrompt: system,
    messages: [{ role: 'user', content: user }],
    tools: [],
    executeTool: async () => '',
    signal,
    maxToolSteps: 1,
    onEvent: async (event) => {
      if (event.type === 'text_delta') await emit(event);
    },
  });

  await emit({ type: 'result', payload: { content: result.content, usage: result.usage } });
}
