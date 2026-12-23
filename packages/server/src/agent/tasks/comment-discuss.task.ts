import type { AgentInternalEvent, AgentTaskInput, ResolvedProviderConfig } from '../types.js';
import { runStreamingToolLoop, createLlmClientFor } from '../builtin.provider.js';
import { runCliStreamingTask } from '../cli/cli-executor.js';
import { createToolExecutor } from '../tools.js';
import { buildLanguagePolicyBlock, composeSystemPrompt, resolveAiLanguages } from '../prompt-composer.js';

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
  const uiLang = ctx.uiLang ?? 'en';
  const aiLanguages = resolveAiLanguages(ctx);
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
      .join('\n\n') || '(File-level comment, no specific line range)';

  const system = composeSystemPrompt({
    roleAndRules:
      'You are a senior engineer participating in a code review discussion. The reviewer is questioning or following up on a review comment. Answer based on facts from the repository (use read-only tools to verify callers, type definitions, and commit history), and be willing to concede errors or provide concrete evidence. Be direct, concise, and evidence-based (cite filePath:lineNumber).',
    languagePolicy: buildLanguagePolicyBlock({
      taskKind: 'comment_discuss',
      aiLanguages,
    }),
    outputContract: `Respond in normal Markdown (do not wrap the entire reply in JSON).
If the discussion concludes that the review comment should be revised, append this optional tag block at the very end of your reply:
<suggested_revision>
{"title": "Revised title", "body": "Complete revised comment body"}
</suggested_revision>`,
  });

  const user = `## Review Comment Under Discussion
File: ${comment.filePath}
Location: ${comment.anchorType === 'file' ? 'File-level' : `${comment.side}:${comment.startLine}-${comment.endLine}`}
Severity: ${comment.severity}
Title: ${comment.title}
Body:
${comment.body}

## Relevant Diff Snippet
${diffSnippet}

## User Question
${userMessage}`;

  const messages = history.map((m) => ({
    role: m.role,
    content: m.content,
  }));
  messages.push({ role: 'user', content: user });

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
            if (event.type === 'tool_call' || event.type === 'text_delta' || event.type === 'reasoning_delta') {
              await emit(event);
            }
          },
        })
      : await runStreamingToolLoop({
          client: createLlmClientFor(providerConfig.protocol),
          provider: providerConfig,
          systemPrompt: system,
          messages,
          tools: executor.specs,
          executeTool: (name, argsJson, sig) => executor.execute(name, argsJson, sig),
          signal,
          maxToolSteps: providerConfig.maxToolSteps,
          uiLang,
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
