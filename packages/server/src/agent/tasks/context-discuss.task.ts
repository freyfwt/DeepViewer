import type { DiffFile, SuggestedComment } from '@deepviewer/shared';
import { SuggestedCommentSchema } from '@deepviewer/shared';
import type { AgentInternalEvent, AgentTaskInput, ResolvedProviderConfig } from '../types.js';
import { runStreamingToolLoop, createLlmClientFor } from '../builtin.provider.js';
import { createToolExecutor, describeLegalLines } from '../tools.js';

/** 解析助手回复末尾的可选 <suggested_comment> 标记块（当讨论发现新问题时一键转为检视意见） */
export function parseSuggestedComment(text: string): SuggestedComment | null {
  const match = text.match(/<suggested_comment>\s*([\s\S]*?)\s*<\/suggested_comment>/);
  if (!match) return null;
  try {
    const raw = JSON.parse(match[1]!) as Record<string, unknown>;
    const normalized = {
      side: raw['side'] === 'LEFT' ? 'LEFT' : 'RIGHT',
      startLine: typeof raw['startLine'] === 'number' ? raw['startLine'] : null,
      endLine: typeof raw['endLine'] === 'number' ? raw['endLine'] : null,
      severity: raw['severity'] ?? 'suggestion',
      title: raw['title'],
      body: typeof raw['body'] === 'string' ? raw['body'] : '',
    };
    const parsed = SuggestedCommentSchema.safeParse(normalized);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export function stripSuggestedComment(text: string): string {
  return text.replace(/<suggested_comment>[\s\S]*?<\/suggested_comment>/g, '').trim();
}

function renderFileDiffSnippet(
  file: DiffFile | undefined,
  lineRange?: { startLine: number | null; endLine: number | null },
): string {
  if (!file || file.hunks.length === 0) return '（该文件无内容级 Diff）';
  const maxChars = 14_000;
  const parts: string[] = [];
  for (const hunk of file.hunks) {
    const lines =
      lineRange && lineRange.startLine !== null && lineRange.endLine !== null
        ? hunk.lines.filter((l) => {
            const n = l.newLine ?? l.oldLine;
            return n !== null && n >= lineRange.startLine! - 8 && n <= lineRange.endLine! + 8;
          })
        : hunk.lines;
    if (lines.length === 0) continue;
    const body = lines
      .map((l) => {
        const prefix = l.type === 'add' ? '+' : l.type === 'delete' ? '-' : ' ';
        const lineNo =
          l.type === 'context'
            ? `L${l.oldLine}/R${l.newLine}`
            : l.type === 'add'
              ? `R${l.newLine}`
              : `L${l.oldLine}`;
        return `${prefix} [${lineNo}] ${l.content}`;
      })
      .join('\n');
    parts.push(`${hunk.header}\n${body}`);
  }
  const joined = parts.join('\n\n') || '（指定区间无直接 Diff，请用工具读取完整代码）';
  return joined.length > maxChars ? `${joined.slice(0, maxChars)}\n...（Diff 过长已截断，可用 read_file 查看其余部分）` : joined;
}

export async function runContextDiscussTask(
  providerConfig: ResolvedProviderConfig,
  input: Extract<AgentTaskInput, { kind: 'context_discuss' }>,
  signal: AbortSignal,
  emit: (event: AgentInternalEvent) => void | Promise<void>,
): Promise<void> {
  const { ctx, targetType, filePath, explanationBlock, fileReview, history, userMessage } = input;
  const executor = createToolExecutor({
    worktreeDir: ctx.worktreeDir,
    bareDir: ctx.bareDir,
    mergeBaseSha: ctx.mergeBaseSha,
  });

  const file = ctx.diffFiles.find((f) => f.path === filePath);
  const diffSnippet =
    targetType === 'explanation' && explanationBlock && explanationBlock.granularity === 'chunk'
      ? renderFileDiffSnippet(file, {
          startLine: explanationBlock.startLine,
          endLine: explanationBlock.endLine,
        })
      : renderFileDiffSnippet(file);
  const legalLinesHint = file ? describeLegalLines(file) : '';

  const isFileReview = targetType === 'file_review';
  const system = isFileReview
    ? `你是参与代码评审复核的资深工程师。此前 AI 对该文件检视后结论为「未发现确凿问题」，用户正在追问或质疑某些细节。请基于仓库真实代码回答（可现场调用只读工具核实调用方、类型定义、边界条件与历史提交），敢于承认漏检并举证。

回复要求：
1. 直接、简洁、有代码证据（引用 文件路径:行号）。
2. 如果讨论后确认确实存在值得提给 PR 作者的真实缺陷/改进点，可在回复末尾附带可选标记块（否则不要输出）：
<suggested_comment>
{"side":"RIGHT","startLine":42,"endLine":48,"severity":"bug","title":"一句话结论","body":"包含因果与修改建议的完整意见"}
</suggested_comment>
其中 startLine/endLine 须尽量落在合法 Diff 行号内（文件级可填 null），severity 取 blocker|bug|suggestion|nitpick|question。`
    : `你是帮助工程师深入理解 PR 代码改动的资深架构师。用户正在围绕下方「AI 代码导读」卡片进一步追问细节、上下游影响或潜在风险，请结合仓库真实代码回答（可调用只读工具查阅调用方、接口定义、基线代码与历史提交）。

回复要求：
1. 清晰、有条理、有代码证据（引用 文件路径:行号）。
2. 若在深入追问过程中意外发现了确实需要反馈给 PR 作者的缺陷或风险，可在回复末尾附带可选标记块（常规答疑无需输出）：
<suggested_comment>
{"side":"RIGHT","startLine":42,"endLine":48,"severity":"bug","title":"一句话结论","body":"包含因果与修改建议的完整意见"}
</suggested_comment>`;

  const targetContext = isFileReview
    ? `## 讨论对象：AI 已检视（未发现问题）的文件
PR：#${ctx.prMeta.prNumber} ${ctx.prMeta.title}
文件：${filePath}
${fileReview?.model ? `检视模型：${fileReview.model}` : ''}
${fileReview?.trace ? `此前查证摘要：共 ${fileReview.trace.steps} 轮，工具调用 ${fileReview.trace.toolCalls.length} 次${fileReview.trace.toolCalls.length > 0 ? `（${fileReview.trace.toolCalls.slice(0, 8).join('；')}）` : ''}` : ''}`
    : `## 讨论对象：AI 代码导读卡片
PR：#${ctx.prMeta.prNumber} ${ctx.prMeta.title}
文件：${filePath}
范围：${explanationBlock?.granularity === 'chunk' ? `${explanationBlock.side}:${explanationBlock.startLine}-${explanationBlock.endLine}` : '文件级'}
导读标题：${explanationBlock?.title ?? '文件导读'}
导读说明：
${explanationBlock?.content ?? '（无）'}
业务意义：
${explanationBlock?.meaning ?? '（无）'}`;

  const user = `${targetContext}

## 对应 Diff 片段
${diffSnippet}
${legalLinesHint ? `\n## 合法评论行号参考\n${legalLinesHint}\n` : ''}
## 用户提问
${userMessage}`;

  const messages = history.map((m) => ({ role: m.role, content: m.content }));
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
      if (
        event.type === 'tool_call' ||
        event.type === 'text_delta' ||
        event.type === 'reasoning_delta'
      ) {
        await emit(event);
      }
    },
  });

  const suggestedComment = parseSuggestedComment(result.content);
  await emit({
    type: 'result',
    payload: {
      content: stripSuggestedComment(result.content),
      suggestedComment,
    },
  });
  await emit({
    type: 'usage',
    inputTokens: result.usage.inputTokens,
    outputTokens: result.usage.outputTokens,
  });
}
