import type { DiffFile, SuggestedComment } from '@deepviewer/shared';
import { SuggestedCommentSchema } from '@deepviewer/shared';
import type { AgentInternalEvent, AgentTaskInput, ResolvedProviderConfig } from '../types.js';
import { runStreamingToolLoop, createLlmClientFor } from '../builtin.provider.js';
import { runCliStreamingTask } from '../cli/cli-executor.js';
import { createToolExecutor, describeLegalLines } from '../tools.js';
import { buildLanguagePolicyBlock, composeSystemPrompt, resolveAiLanguages } from '../prompt-composer.js';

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
  isZh: boolean,
  lineRange?: { startLine: number | null; endLine: number | null },
): string {
  if (!file || file.hunks.length === 0) {
    return isZh ? '（该文件无内容级 Diff）' : '(No content-level diff for this file)';
  }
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
  const joined =
    parts.join('\n\n') ||
    (isZh
      ? '（指定区间无直接 Diff，请用工具读取完整代码）'
      : '(No direct diff in the specified range; use tools to read the full code)');
  return joined.length > maxChars
    ? `${joined.slice(0, maxChars)}\n${isZh ? '...（Diff 过长已截断，可用 read_file 查看其余部分）' : '...(Diff truncated due to length; use read_file to inspect the rest)'}`
    : joined;
}

export async function runContextDiscussTask(
  providerConfig: ResolvedProviderConfig,
  input: Extract<AgentTaskInput, { kind: 'context_discuss' }>,
  signal: AbortSignal,
  emit: (event: AgentInternalEvent) => void | Promise<void>,
): Promise<void> {
  const { ctx, targetType, filePath, explanationBlock, fileReview, history, userMessage } = input;
  const uiLang = ctx.uiLang ?? 'en';
  const aiLanguages = resolveAiLanguages(ctx);
  const executor = createToolExecutor({
    worktreeDir: ctx.worktreeDir,
    bareDir: ctx.bareDir,
    mergeBaseSha: ctx.mergeBaseSha,
  });

  const file = ctx.diffFiles.find((f) => f.path === filePath);
  const diffSnippet =
    targetType === 'explanation' && explanationBlock && explanationBlock.granularity === 'chunk'
      ? renderFileDiffSnippet(file, false, {
          startLine: explanationBlock.startLine,
          endLine: explanationBlock.endLine,
        })
      : renderFileDiffSnippet(file, false);
  const legalLinesHint = file ? describeLegalLines(file) : '';

  const isFileReview = targetType === 'file_review';
  const system = composeSystemPrompt({
    roleAndRules: isFileReview
      ? 'You are a senior engineer participating in a follow-up code review check. AI previously reviewed this file and found no concrete issues, and the reviewer is questioning or probing specific details. Answer based on actual repository code (use read-only tools to verify callers, type definitions, edge cases, and commit history), and be willing to admit missed defects with concrete evidence. Be direct, concise, and evidence-based (cite filePath:lineNumber).'
      : 'You are a senior architect helping an engineer deeply understand a PR\'s code changes. The reviewer is asking follow-up questions about the AI code walkthrough card below, upstream/downstream impact, or potential risks. Answer using actual repository code (use read-only tools to inspect callers, interfaces, base code, and commit history). Be clear, structured, and evidence-based (cite filePath:lineNumber).',
    languagePolicy: buildLanguagePolicyBlock({
      taskKind: isFileReview ? 'context_discuss_review' : 'context_discuss_explanation',
      aiLanguages,
    }),
    outputContract: isFileReview
      ? `Respond in normal Markdown (do not wrap the entire reply in JSON).
If the discussion confirms a real defect or worthwhile improvement for the PR author, append this optional tag block at the very end of your reply (omit otherwise):
<suggested_comment>
{"side":"RIGHT","startLine":42,"endLine":48,"severity":"bug","title":"One-sentence finding","body":"Full comment with root cause and fix suggestion"}
</suggested_comment>
Keep startLine/endLine within legal diff lines when possible (use null for file-level), and set severity to blocker|bug|suggestion|nitpick|question.`
      : `Respond in normal Markdown (do not wrap the entire reply in JSON).
If the follow-up uncovers a concrete defect or risk that should be reported to the PR author, append this optional tag block at the very end of your reply (omit for normal Q&A):
<suggested_comment>
{"side":"RIGHT","startLine":42,"endLine":48,"severity":"bug","title":"One-sentence finding","body":"Full comment with root cause and fix suggestion"}
</suggested_comment>`,
  });

  const targetContext = isFileReview
    ? `## Target: File Reviewed by AI (No Issues Found)
PR: #${ctx.prMeta.prNumber} ${ctx.prMeta.title}
File: ${filePath}
${fileReview?.model ? `Review model: ${fileReview.model}` : ''}
${fileReview?.trace ? `Prior verification trace: ${fileReview.trace.steps} steps, ${fileReview.trace.toolCalls.length} tool calls${fileReview.trace.toolCalls.length > 0 ? ` (${fileReview.trace.toolCalls.slice(0, 8).join('; ')})` : ''}` : ''}`
    : `## Target: AI Code Walkthrough Card
PR: #${ctx.prMeta.prNumber} ${ctx.prMeta.title}
File: ${filePath}
Scope: ${explanationBlock?.granularity === 'chunk' ? `${explanationBlock.side}:${explanationBlock.startLine}-${explanationBlock.endLine}` : 'File-level'}
Walkthrough title: ${explanationBlock?.title ?? 'File walkthrough'}
Explanation:
${explanationBlock?.content ?? '(None)'}
Purpose & impact:
${explanationBlock?.meaning ?? '(None)'}`;

  const user = `${targetContext}

## Relevant Diff Snippet
${diffSnippet}
${legalLinesHint ? `\n## Legal Comment Line Reference\n${legalLinesHint}\n` : ''}
## User Question
${userMessage}`;

  const messages = history.map((m) => ({ role: m.role, content: m.content }));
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
