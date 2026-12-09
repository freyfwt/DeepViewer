import type { ReviewComment } from '@deepviewer/shared';
import type { AgentInternalEvent, AgentTaskInput, LlmMessage, ResolvedProviderConfig } from '../types.js';
import { runStreamingToolLoop, createLlmClientFor } from '../builtin.provider.js';

export type ReviewEventType = 'COMMENT' | 'APPROVE' | 'REQUEST_CHANGES' | 'PENDING_DRAFT';

const VALID_EVENTS = new Set<ReviewEventType>(['COMMENT', 'APPROVE', 'REQUEST_CHANGES', 'PENDING_DRAFT']);

/** 根据勾选意见严重级别推断推荐的 GitHub Review 结论 */
export function inferRecommendedReviewEvent(selectedComments: ReviewComment[]): ReviewEventType {
  if (selectedComments.length === 0) return 'APPROVE';
  if (selectedComments.some((c) => c.severity === 'blocker' || c.severity === 'bug')) {
    return 'REQUEST_CHANGES';
  }
  return 'COMMENT';
}

/** 解析总评讨论回复末尾的可选 <suggested_revision> 标记块 */
export function parseSummarySuggestedRevision(
  text: string,
): { summaryBody: string; eventType?: ReviewEventType } | null {
  const match = text.match(/<suggested_revision>\s*([\s\S]*?)\s*<\/suggested_revision>/);
  if (!match) return null;
  try {
    const parsed = JSON.parse(match[1]!) as { summaryBody?: string; body?: string; eventType?: string };
    const summaryBody = typeof parsed.summaryBody === 'string' ? parsed.summaryBody : parsed.body;
    if (typeof summaryBody !== 'string') return null;
    const eventType =
      typeof parsed.eventType === 'string' && VALID_EVENTS.has(parsed.eventType as ReviewEventType)
        ? (parsed.eventType as ReviewEventType)
        : undefined;
    return { summaryBody, eventType };
  } catch {
    return null;
  }
}

export function stripSummarySuggestedRevision(text: string): string {
  return text.replace(/<suggested_revision>[\s\S]*?<\/suggested_revision>/g, '').trim();
}

export async function runReviewSummaryTask(
  providerConfig: ResolvedProviderConfig,
  input: Extract<AgentTaskInput, { kind: 'review_summary' }>,
  signal: AbortSignal,
  emit: (event: AgentInternalEvent) => void | Promise<void>,
): Promise<void> {
  const { ctx, selectedComments, customPrompt, eventType, instruction, currentSummary, history } = input;
  const recommendedEvent = eventType ?? inferRecommendedReviewEvent(selectedComments);

  const commentList =
    selectedComments
      .map(
        (c) =>
          `### ${c.title}\n- 文件：${c.filePath}${c.anchorType === 'line' ? `:${c.startLine}-${c.endLine}` : '（文件级）'}\n- 严重级别：${c.severity}\n${c.body}`,
      )
      .join('\n\n') || '（当前未勾选具体行内意见）';

  // 模式 A：与 AI 讨论 / 按要求修订总评或结论
  if (instruction && instruction.trim().length > 0) {
    const system = `你是资深代码评审专家，正在协助审阅者打磨 GitHub Pull Request 的顶层 Review 总评与评审结论（COMMENT / REQUEST_CHANGES / APPROVE）。

回复要求：
1. 直接、清晰地回应用户的讨论或修改要求。
2. 若你给出了修改后的总评正文或建议调整 Review 结论，请在回复末尾附带如下标记块（合法 JSON）：
<suggested_revision>
{"eventType": "COMMENT | APPROVE | REQUEST_CHANGES", "summaryBody": "修订后的完整 Markdown 总评正文"}
</suggested_revision>
3. 除上述标记块外，正常使用 Markdown 回答即可，不要把整条回复包成 JSON。`;

    const contextHeader = `## PR
#${ctx.prMeta.prNumber} ${ctx.prMeta.title}（${ctx.prMeta.headRef} -> ${ctx.prMeta.baseRef}）

## 当前选定的 Review 结论
${recommendedEvent}

## 当前总评草稿
${currentSummary?.trim() || '（暂无草稿）'}

## 已勾选的检视意见（共 ${selectedComments.length} 条）
${commentList}`;

    const messages: LlmMessage[] = [];
    if (history && history.length > 0) {
      messages.push({ role: 'user', content: `${contextHeader}\n\n## 用户指令\n${history[0]!.content}` });
      for (let i = 1; i < history.length; i += 1) {
        messages.push({ role: history[i]!.role, content: history[i]!.content });
      }
      messages.push({ role: 'user', content: instruction.trim() });
    } else {
      messages.push({ role: 'user', content: `${contextHeader}\n\n## 用户指令\n${instruction.trim()}` });
    }

    const result = await runStreamingToolLoop({
      client: createLlmClientFor(providerConfig.protocol),
      provider: providerConfig,
      systemPrompt: system,
      messages,
      tools: [],
      executeTool: async () => '',
      signal,
      maxToolSteps: 1,
      onEvent: async (event) => {
        if (event.type === 'text_delta') await emit(event);
      },
    });

    const suggestedRevision = parseSummarySuggestedRevision(result.content);
    await emit({
      type: 'result',
      payload: {
        mode: 'discuss',
        replyContent: stripSummarySuggestedRevision(result.content),
        suggestedRevision,
        recommendedEvent: suggestedRevision?.eventType ?? recommendedEvent,
        usage: result.usage,
      },
    });
    return;
  }

  // 模式 B：首次 / 重新生成总评草稿
  const verdictHintMap: Record<ReviewEventType, string> = {
    APPROVE: 'APPROVE（批准合入：语气肯定、简洁 LGTM，若有非阻塞建议仅作可选提示）',
    REQUEST_CHANGES: 'REQUEST_CHANGES（要求修改：清晰列出合入前必须修复的关键问题与优先级）',
    COMMENT: 'COMMENT（普通评论：客观总结发现与待确认问题，不强行阻塞合入）',
    PENDING_DRAFT: 'PENDING_DRAFT（GitHub 草稿评论：按常规 Review 总评撰写）',
  };

  const user = `## PR
#${ctx.prMeta.prNumber} ${ctx.prMeta.title}（${ctx.prMeta.headRef} -> ${ctx.prMeta.baseRef}）

## 拟采用的 Review 结论
${verdictHintMap[recommendedEvent]}

## 已勾选的检视意见（共 ${selectedComments.length} 条）
${commentList}

请结合上述 Review 结论，直接输出 Markdown 总评正文。`;

  const result = await runStreamingToolLoop({
    client: createLlmClientFor(providerConfig.protocol),
    provider: providerConfig,
    systemPrompt: customPrompt,
    messages: [{ role: 'user', content: user }],
    tools: [],
    executeTool: async () => '',
    signal,
    maxToolSteps: 1,
    onEvent: async (event) => {
      if (event.type === 'text_delta') await emit(event);
    },
  });

  await emit({
    type: 'result',
    payload: {
      mode: 'generate',
      content: result.content,
      recommendedEvent,
      usage: result.usage,
    },
  });
}
