import type { AgentInternalEvent, AgentTaskInput, ResolvedProviderConfig } from '../types.js';
import { runStreamingToolLoop, createLlmClientFor } from '../builtin.provider.js';
import { createToolExecutor } from '../tools.js';

/** 解析助手回复末尾的可选 <suggested_revision> 标记块 */
export function parseSuggestedRevision(text: string): { title: string; body: string } | null {
  const match = text.match(/<suggested_revision>\s*([\s\S]*?)\s*<\/suggested_revision>/);
  if (!match) return null;
  try {
    const parsed = JSON.parse(match[1]!) as { title?: string; body?: string };
    if (typeof parsed.title === 'string' && typeof parsed.body === 'string') {
      return { title: parsed.title, body: parsed.body };
    }
    return null;
  } catch {
    return null;
  }
}

export function stripSuggestedRevision(text: string): string {
  return text.replace(/<suggested_revision>[\s\S]*?<\/suggested_revision>/g, '').trim();
}

export async function runCommentDiscussTask(
  providerConfig: ResolvedProviderConfig,
  input: Extract<AgentTaskInput, { kind: 'comment_discuss' }>,
  signal: AbortSignal,
  emit: (event: AgentInternalEvent) => void | Promise<void>,
): Promise<void> {
  const { ctx, comment, history, userMessage } = input;
  const executor = createToolExecutor({
    worktreeDir: ctx.worktreeDir,
    bareDir: ctx.bareDir,
    mergeBaseSha: ctx.mergeBaseSha,
  });

  const file = ctx.diffFiles.find((f) => f.path === comment.filePath);
  const diffSnippet =
    file?.hunks
      .map((hunk) => {
        const inRange = hunk.lines.filter(
          (l) =>
            l.newLine === comment.endLine ||
            l.newLine === comment.startLine ||
            l.oldLine === comment.startLine ||
            l.oldLine === comment.endLine ||
            (comment.startLine !== null &&
              comment.endLine !== null &&
              l.newLine !== null &&
              l.newLine >= comment.startLine &&
              l.newLine <= comment.endLine),
        );
        if (inRange.length === 0) return '';
        return `${hunk.header}\n${inRange
          .map((l) => {
            const prefix = l.type === 'add' ? '+' : l.type === 'delete' ? '-' : ' ';
            return `${prefix} ${l.content}`;
          })
          .join('\n')}`;
      })
      .filter(Boolean)
      .join('\n\n') || '（文件级评论，无特定行区间）';

  const system = `你是参与代码评审讨论的资深工程师。用户正在质疑或追问某条检视意见，请基于仓库事实回答（可现场使用只读工具查证调用方、类型定义与历史提交），敢于认错或举证。

回复要求：
1. 直接、简洁、有证据（引用 文件路径:行号）。
2. 若讨论得出修改该条意见的结论，在回复末尾附带可选标记块：
<suggested_revision>
{"title": "修订后的标题", "body": "修订后的完整意见正文"}
</suggested_revision>
3. 不要输出 JSON（除上述标记块外）。`;

  const user = `## 被讨论的检视意见
文件：${comment.filePath}
位置：${comment.anchorType === 'file' ? '文件级' : `${comment.side}:${comment.startLine}-${comment.endLine}`}
严重级别：${comment.severity}
标题：${comment.title}
正文：
${comment.body}

## 对应 Diff 片段
${diffSnippet}

## 用户提问
${userMessage}`;

  const messages = history.map((m) => ({
    role: m.role,
    content: m.content,
  }));
  messages.push({ role: 'user', content: user });

  const result = await runStreamingToolLoop({
    client: createLlmClientFor(providerConfig.protocol),
    provider: providerConfig,
    systemPrompt: system,
    messages,
    tools: executor.specs,
    executeTool: (name, argsJson, sig) => executor.execute(name, argsJson, sig),
    signal,
    maxToolSteps: providerConfig.maxToolSteps,
    onEvent: async (event) => {
      if (event.type === 'tool_call') {
        await emit({
          type: 'tool_call',
          tool: event.tool,
          summary: event.summary || executor.getLastSummary() || event.tool,
        });
      } else if (event.type === 'text_delta' || event.type === 'reasoning_delta') {
        await emit(event);
      }
    },
  });

  const suggestedRevision = parseSuggestedRevision(result.content);
  await emit({
    type: 'result',
    payload: {
      content: stripSuggestedRevision(result.content),
      suggestedRevision,
      toolTraces: [] as Array<{ tool: string; summary: string }>,
      usage: result.usage,
    },
  });
}
