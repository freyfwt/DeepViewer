import type { ReviewComment } from '@deepviewer/shared';
import type { AgentInternalEvent, AgentTaskInput, LlmMessage, ResolvedProviderConfig } from '../types.js';
import { runStreamingToolLoop, createLlmClientFor } from '../builtin.provider.js';
import { runCliStreamingTask } from '../cli/cli-executor.js';
import { buildLanguagePolicyBlock, composeSystemPrompt, resolveAiLanguages } from '../prompt-composer.js';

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
  const uiLang = ctx.uiLang ?? 'en';
  const aiLanguages = resolveAiLanguages(ctx);
  const recommendedEvent = eventType ?? inferRecommendedReviewEvent(selectedComments);

  const commentList =
    selectedComments
      .map(
        (c) =>
          `### ${c.title}\n- File: ${c.filePath}${c.anchorType === 'line' ? `:${c.startLine}-${c.endLine}` : ' (file-level)'}\n- Severity: ${c.severity}\n${c.body}`,
      )
      .join('\n\n') || '(No inline comments selected)';

  // Mode A: discuss / revise the review summary or verdict with AI
  if (instruction && instruction.trim().length > 0) {
    const system = composeSystemPrompt({
      roleAndRules:
        'You are a senior code review expert helping a reviewer refine the top-level GitHub Pull Request review summary and verdict (COMMENT / REQUEST_CHANGES / APPROVE). Respond directly and clearly to the reviewer\'s discussion or revision request.',
      languagePolicy: buildLanguagePolicyBlock({
        taskKind: 'review_summary_discuss',
        aiLanguages,
      }),
      outputContract: `Respond in normal Markdown (do not wrap the entire reply in JSON).
If you propose a revised summary body or a different review verdict, append this optional tag block (valid JSON) at the very end of your reply:
<suggested_revision>
{"eventType": "COMMENT | APPROVE | REQUEST_CHANGES", "summaryBody": "Complete revised Markdown review summary"}
</suggested_revision>`,
    });

    const contextHeader = `## PR
#${ctx.prMeta.prNumber} ${ctx.prMeta.title} (${ctx.prMeta.headRef} -> ${ctx.prMeta.baseRef})

## Current Selected Review Verdict
${recommendedEvent}

## Current Summary Draft
${currentSummary?.trim() || '(No draft yet)'}

## Selected Review Comments (${selectedComments.length})
${commentList}`;

    const instructionHeader = '## User Instruction';
    const messages: LlmMessage[] = [];
    if (history && history.length > 0) {
      messages.push({ role: 'user', content: `${contextHeader}\n\n${instructionHeader}\n${history[0]!.content}` });
      for (let i = 1; i < history.length; i += 1) {
        messages.push({ role: history[i]!.role, content: history[i]!.content });
      }
      messages.push({ role: 'user', content: instruction.trim() });
    } else {
      messages.push({ role: 'user', content: `${contextHeader}\n\n${instructionHeader}\n${instruction.trim()}` });
    }

    const result =
      providerConfig.kind === 'cli_agent'
        ? await runCliStreamingTask({
            provider: providerConfig,
            ctx,
            systemPrompt: system,
            messages,
            uiLang,
            signal,
            onEvent: async (event) => {
              if (event.type === 'text_delta') await emit(event);
            },
          })
        : await runStreamingToolLoop({
            client: createLlmClientFor(providerConfig.protocol),
            provider: providerConfig,
            systemPrompt: system,
            messages,
            tools: [],
            executeTool: async () => '',
            signal,
            maxToolSteps: 1,
            uiLang,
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

  // Mode B: generate / regenerate top-level review summary draft
  const verdictHintMap: Record<ReviewEventType, string> = {
    APPROVE: 'APPROVE (Approve to merge: concise, affirmative LGTM; mention any non-blocking suggestions as optional)',
    REQUEST_CHANGES: 'REQUEST_CHANGES (Request changes: clearly list blocking issues and priorities to fix before merging)',
    COMMENT: 'COMMENT (General comment: objectively summarize findings and open questions without blocking merge)',
    PENDING_DRAFT: 'PENDING_DRAFT (GitHub pending draft review: write a standard top-level review summary)',
  };

  const systemPrompt = composeSystemPrompt({
    roleAndRules: customPrompt,
    languagePolicy: buildLanguagePolicyBlock({
      taskKind: 'review_summary_generate',
      aiLanguages,
    }),
    outputContract: 'Output the Markdown top-level review summary body directly—do not output JSON.',
  });

  const user = `## PR
#${ctx.prMeta.prNumber} ${ctx.prMeta.title} (${ctx.prMeta.headRef} -> ${ctx.prMeta.baseRef})

## Intended Review Verdict
${verdictHintMap[recommendedEvent]}

## Selected Review Comments (${selectedComments.length})
${commentList}

Based on the intended review verdict above, output the Markdown review summary body directly following the Language Policy.`;

  const result =
    providerConfig.kind === 'cli_agent'
      ? await runCliStreamingTask({
          provider: providerConfig,
          ctx,
          systemPrompt: systemPrompt,
          messages: [{ role: 'user', content: user }],
          uiLang,
          signal,
          onEvent: async (event) => {
            if (event.type === 'text_delta') await emit(event);
          },
        })
      : await runStreamingToolLoop({
          client: createLlmClientFor(providerConfig.protocol),
          provider: providerConfig,
          systemPrompt,
          messages: [{ role: 'user', content: user }],
          tools: [],
          executeTool: async () => '',
          signal,
          maxToolSteps: 1,
          uiLang,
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
