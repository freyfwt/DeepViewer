import type { UiLang } from '@deepviewer/shared';
import type { AgentInternalEvent, AgentTaskInput, ResolvedProviderConfig } from '../types.js';
import { runStructuredAgentLoop, createLlmClientFor } from '../builtin.provider.js';
import { runCliStructuredTask } from '../cli/cli-executor.js';
import { PR_SUMMARY_JSON_SCHEMA } from '../cli/schemas.js';
import { createToolExecutor } from '../tools.js';
import { buildRepoTreeSummary } from '../context-builder.js';
import { PrSummaryOutputSchema, type PrSummaryOutput } from '../registry.js';
import { buildLanguagePolicyBlock, composeSystemPrompt, resolveAiLanguages } from '../prompt-composer.js';

function renderDiffOverview(
  input: Extract<AgentTaskInput, { kind: 'pr_summary' }>,
): { text: string; truncated: boolean; truncatedCount: number } {
  const { ctx } = input;
  const budget = 48_000;
  const parts: string[] = [];
  let used = 0;
  let truncatedCount = 0;
  // 优先保留非忽略业务文件 Diff
  const ordered = [
    ...ctx.diffFiles.filter((f) => !f.isIgnored && !f.isBinary && !f.isNonBusiness),
    ...ctx.diffFiles.filter((f) => !f.isIgnored && !f.isBinary && f.isNonBusiness),
  ];
  for (const file of ordered) {
    const section: string[] = [`### FILE: ${file.path} (${file.status} +${file.additions}/-${file.deletions})`];
    for (const hunk of file.hunks) {
      section.push(hunk.header);
      for (const line of hunk.lines) {
        const prefix = line.type === 'add' ? '+' : line.type === 'delete' ? '-' : ' ';
        section.push(prefix + line.content);
      }
    }
    const text = section.join('\n');
    if (used + text.length > budget) {
      truncatedCount += 1;
      parts.push(`### FILE: ${file.path} — (Diff omitted due to budget; use read_file only if this is a core file and inspection is necessary)`);
      continue;
    }
    parts.push(text);
    used += text.length;
  }
  return { text: parts.join('\n\n'), truncated: truncatedCount > 0, truncatedCount };
}

function inferCategory(filePath: string, isNonBusiness: boolean): 'core' | 'adapter' | 'config' | 'test' | 'docs' {
  if (!isNonBusiness) return filePath.includes('adapter') || filePath.includes('compat') ? 'adapter' : 'core';
  if (/\.test\.|\.spec\.|__tests__|(^|\/)(tests|test)\//.test(filePath)) return 'test';
  if (/\.mdx?$|(^|\/)docs\//.test(filePath)) return 'docs';
  return 'config';
}

/** 补全 AI 遗漏的非忽略文件（按字母顺序追加到 readingOrder 末尾） */
export function completeReadingOrder(
  output: { motivation: string; keyChanges: string[]; impact: string; readingOrder: Array<{ filePath: string; category: 'core' | 'adapter' | 'config' | 'test' | 'docs'; reason: string }> },
  input: Extract<AgentTaskInput, { kind: 'pr_summary' }>,
): PrSummaryOutput {
  const seen = new Set(output.readingOrder.map((r) => r.filePath));
  const missing = input.ctx.diffFiles
    .filter((f) => !f.isIgnored && !seen.has(f.path))
    .map((f) => ({ file: f, path: f.path }))
    .sort((a, b) => a.path.localeCompare(b.path));
  const fallbackReason =
    input.lang === 'zh'
      ? '（AI 未覆盖，已按字母序自动补全）'
      : '(Not covered by AI; auto-appended alphabetically)';
  for (const { file, path } of missing) {
    output.readingOrder.push({
      filePath: path,
      category: inferCategory(path, file.isNonBusiness),
      reason: fallbackReason,
    });
  }
  return output as PrSummaryOutput;
}

export async function runPrSummaryTask(
  providerConfig: ResolvedProviderConfig,
  input: Extract<AgentTaskInput, { kind: 'pr_summary' }>,
  signal: AbortSignal,
  emit: (event: AgentInternalEvent) => void | Promise<void>,
): Promise<void> {
  const { ctx, lang, customPrompt } = input;
  const uiLang: UiLang = ctx.uiLang ?? 'en';
  const isZh = uiLang === 'zh';
  const aiLanguages = resolveAiLanguages(ctx);
  const overview = renderDiffOverview(input);
  const repoTree = buildRepoTreeSummary(ctx.worktreeDir, 60);
  const toolGuidance = overview.truncated
    ? `${overview.truncatedCount} file diffs were omitted due to budget: if you must inspect omitted core files, call read_file/search_code in parallel within 1 round; otherwise output the final JSON directly.`
    : 'All text diffs for this PR are provided in full. Output the final JSON directly in one step without exploring the repository.';

  const system = composeSystemPrompt({
    roleAndRules: customPrompt,
    languagePolicy: buildLanguagePolicyBlock({
      taskKind: 'pr_summary',
      aiLanguages,
      summaryLang: lang,
    }),
    executionPolicy: toolGuidance,
    outputContract: `Output strictly the following JSON Schema (do not rename keys; output raw JSON only):
{
  "motivation": "string (Markdown summarizing the PR motivation concisely)",
  "keyChanges": ["string (1-2 sentences per core change)"],
  "impact": "string (potential impact scope, compatibility notes, or key risks)",
  "readingOrder": [
    {
      "filePath": "string (must match a path from the changed files list)",
      "category": "core | adapter | config | test | docs",
      "reason": "string (one-sentence reading rationale)"
    }
  ]
}`,
  });
  const fileSummaries = ctx.diffFiles
    .filter((f) => !f.isIgnored)
    .map(
      (f) =>
        `- ${f.path} [${f.status}] +${f.additions}/-${f.deletions}${f.isNonBusiness ? ' (non-business: test/docs/config)' : ''}${f.isBinary ? ' (binary)' : ''}`,
    )
    .join('\n');
  const user = `## PR Metadata
Title: ${ctx.prMeta.title}
Number: #${ctx.prMeta.prNumber}
Author: ${ctx.prMeta.author}
Branch: ${ctx.prMeta.headRef} -> ${ctx.prMeta.baseRef}
Commits: ${ctx.prMeta.commitsCount}; Changed files: ${ctx.prMeta.changedFilesCount}; +${ctx.prMeta.additions}/-${ctx.prMeta.deletions}

## PR Description
${ctx.prMeta.body || '(No description)'}
${repoTree ? `\n## Top-Level Repository Structure\n${repoTree}\n` : ''}
## Changed Files
${fileSummaries}

## Diff Overview${overview.truncated ? ` (core changes shown within 48,000-char budget; ${overview.truncatedCount} files omitted)` : ' (complete)'}
${overview.text || '(No text diff)'}`;

  const executor = createToolExecutor({
    worktreeDir: ctx.worktreeDir,
    bareDir: ctx.bareDir,
    mergeBaseSha: ctx.mergeBaseSha,
  });

  // Fast 0-tool single-shot path when diff is complete; allow bounded read-only lookup only if truncated
  const scopedTools = overview.truncated ? executor.selectSpecs(['read_file', 'search_code']) : [];
  const maxSteps = overview.truncated ? Math.min(providerConfig.maxToolSteps, 3) : 1;

  const result =
    providerConfig.kind === 'cli_agent'
      ? await runCliStructuredTask({
          provider: providerConfig,
          ctx,
          systemPrompt: system,
          userPrompt: user,
          schema: PrSummaryOutputSchema,
          jsonSchema: PR_SUMMARY_JSON_SCHEMA,
          taskLabel: isZh ? 'PR 概览摘要' : 'PR Summary',
          uiLang,
          signal,
          onEvent: async (event) => {
            if (event.type === 'tool_call' || event.type === 'progress') {
              await emit(event);
            }
          },
        })
      : await runStructuredAgentLoop({
          client: createLlmClientFor(providerConfig.protocol),
          provider: providerConfig,
          systemPrompt: system,
          userPrompt: user,
          tools: scopedTools,
          maxSteps,
          taskLabel: isZh ? 'PR 概览摘要' : 'PR Summary',
          uiLang,
          executeTool: (name, argsJson, sig) => executor.execute(name, argsJson, sig),
          schema: PrSummaryOutputSchema,
          signal,
          onEvent: async (event) => {
            if (event.type === 'tool_call' || event.type === 'progress') {
              await emit(event);
            }
          },
        });

  const completed = completeReadingOrder({ ...result.data }, input);
  await emit({ type: 'result', payload: completed });
  await emit({
    type: 'usage',
    inputTokens: result.usage.inputTokens,
    outputTokens: result.usage.outputTokens,
  });
}
