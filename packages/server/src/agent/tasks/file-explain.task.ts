import { nanoid } from 'nanoid';
import type { DiffFile, ExplanationBlock } from '@deepviewer/shared';
import type { AgentInternalEvent, AgentTaskInput, ResolvedProviderConfig } from '../types.js';
import { runStructuredAgentLoop, createLlmClientFor } from '../builtin.provider.js';
import { runCliStructuredTask } from '../cli/cli-executor.js';
import { BATCH_FILE_EXPLAIN_JSON_SCHEMA, FILE_EXPLAIN_JSON_SCHEMA } from '../cli/schemas.js';
import { createToolExecutor } from '../tools.js';
import { buildExpandedFileContext } from '../context-builder.js';
import { BatchFileExplainOutputSchema, FileExplainOutputSchema } from '../registry.js';
import { buildLanguagePolicyBlock, composeSystemPrompt, resolveAiLanguages } from '../prompt-composer.js';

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
        parts.push('... (Diff truncated due to budget)');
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
  const uiLang = ctx.uiLang ?? 'en';
  const aiLanguages = resolveAiLanguages(ctx);
  const executor = createToolExecutor({
    worktreeDir: ctx.worktreeDir,
    bareDir: ctx.bareDir,
    mergeBaseSha: ctx.mergeBaseSha,
  });

  const expandedContext = file.isNonBusiness
    ? null
    : buildExpandedFileContext(ctx.worktreeDir, file, { maxFullLines: 220, contextRadius: 18, maxChars: 12_000 });

  const system = composeSystemPrompt({
    roleAndRules: `You are a senior code walkthrough expert. Produce a structured explanation for the given single-file diff.\n\nGranularity policy (MUST follow):\n${customPrompt}`,
    languagePolicy: buildLanguagePolicyBlock({
      taskKind: 'file_explanation',
      aiLanguages,
    }),
    executionPolicy:
      'If the preloaded context below is sufficient, output raw JSON directly in one step; only call read-only tools in parallel within 1 round if you must verify cross-file callers or external type definitions.',
    outputContract: `Output raw JSON only matching this schema:
{
  "granularityMode": "file | chunk",
  "blocks": [
    {
      "granularity": "file | chunk",
      "side": "RIGHT | LEFT",
      "startLine": 12 | null,
      "endLine": 20 | null,
      "title": "Concise short title",
      "content": "Precise description of what changed (Markdown)",
      "meaning": "Business or architectural purpose and impact of the change (Markdown)"
    }
  ]
}
Line number rules: startLine/endLine must be valid line numbers annotated in the diff (R<n> for RIGHT new lines, L<n> for LEFT old lines); pass null for file-level blocks.`,
  });

  const nonBusinessNote = file.isNonBusiness
    ? '[Non-business file (test/docs/config/build script): use file-level granularity, output exactly 1 block, and return raw JSON in one step]'
    : '[Business code: break down into semantic change chunks]';

  const user = `${nonBusinessNote}

## PR Context
PR #${ctx.prMeta.prNumber}: ${ctx.prMeta.title} (${ctx.prMeta.headRef} -> ${ctx.prMeta.baseRef})

## File Diff (with line annotations)
${renderFileDiff(file)}
${expandedContext ? `\n## Preloaded Local File Context (with line numbers; avoids redundant read_file)\n${expandedContext}` : ''}`;

  // Fast 0-tool single-shot path for non-business files; bounded tools (<= 3 steps) for business files
  const scopedTools = file.isNonBusiness ? [] : executor.selectSpecs(['read_file', 'search_code', 'git_show_base']);
  const maxSteps = file.isNonBusiness ? 1 : Math.min(providerConfig.maxToolSteps, 3);

  const result =
    providerConfig.kind === 'cli_agent'
      ? await runCliStructuredTask({
          provider: providerConfig,
          ctx,
          systemPrompt: system,
          userPrompt: user,
          schema: FileExplainOutputSchema,
          jsonSchema: FILE_EXPLAIN_JSON_SCHEMA,
          taskLabel: file.path.split('/').pop() ?? file.path,
          filePaths: [file.path],
          uiLang,
          signal,
          onEvent: async (event) => {
            if (event.type === 'tool_call') await emit(event);
          },
        })
      : await runStructuredAgentLoop({
          client: createLlmClientFor(providerConfig.protocol),
          provider: providerConfig,
          systemPrompt: system,
          userPrompt: user,
          tools: scopedTools,
          maxSteps,
          uiLang,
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
  const uiLang = ctx.uiLang ?? 'en';
  const aiLanguages = resolveAiLanguages(ctx);
  const answerIsZh = aiLanguages.answerLang === 'zh';

  const system = composeSystemPrompt({
    roleAndRules:
      'You are a senior code walkthrough expert. The files below are non-business files (tests, docs, config, build scripts) in this PR. Generate 1 concise file-level walkthrough entry for **every file** in the list.',
    languagePolicy: buildLanguagePolicyBlock({
      taskKind: 'file_explanation_batch',
      aiLanguages,
    }),
    outputContract: `Output strictly the following JSON Schema (raw JSON only):
{
  "files": [
    {
      "filePath": "string (must match the file list below verbatim)",
      "title": "Short title",
      "content": "Concise summary of what changed in this file (Markdown, 1-3 sentences)",
      "meaning": "How this change relates to the PR goal (Markdown, 1-2 sentences)"
    }
  ]
}`,
  });

  const diffs = files.map((f) => renderFileDiff(f, 3_500)).join('\n\n');
  const user = `## PR Context
PR #${ctx.prMeta.prNumber}: ${ctx.prMeta.title} (${ctx.prMeta.headRef} -> ${ctx.prMeta.baseRef})

## Non-Business Files in This Batch (${files.length} files, cover all)
${files.map((f) => `- ${f.path} [${f.status}] +${f.additions}/-${f.deletions}`).join('\n')}

## File Diffs
${diffs}`;

  const result =
    providerConfig.kind === 'cli_agent'
      ? await runCliStructuredTask({
          provider: providerConfig,
          ctx,
          systemPrompt: system,
          userPrompt: user,
          schema: BatchFileExplainOutputSchema,
          jsonSchema: BATCH_FILE_EXPLAIN_JSON_SCHEMA,
          uiLang,
          signal,
        })
      : await runStructuredAgentLoop({
          client: createLlmClientFor(providerConfig.protocol),
          provider: providerConfig,
          systemPrompt: system,
          userPrompt: user,
          tools: [],
          maxSteps: 1,
          uiLang,
          executeTool: async () => '',
          schema: BatchFileExplainOutputSchema,
          signal,
        });

  const byPath = new Map(result.data.files.map((item) => [item.filePath, item]));
  for (const file of files) {
    const matched = byPath.get(file.path);
    const fallbackTitle = answerIsZh
      ? `${file.status === 'added' ? '新增' : file.status === 'deleted' ? '删除' : '更新'}非业务文件`
      : `${file.status === 'added' ? 'Added' : file.status === 'deleted' ? 'Deleted' : 'Updated'} non-business file`;
    const fallbackContent = answerIsZh
      ? `变更统计：+${file.additions}/-${file.deletions}（非业务文件批量导读）。`
      : `Changes: +${file.additions}/-${file.deletions} (batch non-business file walkthrough).`;
    const fallbackMeaning = answerIsZh
      ? '配合本次 PR 变更同步更新的测试、文档或配置文件。'
      : 'Test, documentation, or configuration file updated alongside this PR.';
    const block: ExplanationBlock = {
      id: nanoid(),
      granularity: 'file',
      side: 'RIGHT',
      startLine: null,
      endLine: null,
      title: matched?.title || fallbackTitle,
      content: matched?.content || fallbackContent,
      meaning: matched?.meaning || fallbackMeaning,
    };
    await emit({
      type: 'result',
      payload: { filePath: file.path, granularityMode: 'file' as const, blocks: [block] },
    });
  }
  await emit({ type: 'usage', inputTokens: result.usage.inputTokens, outputTokens: result.usage.outputTokens });
}
