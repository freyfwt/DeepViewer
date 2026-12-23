import type { DiffFile, UiLang } from '@deepviewer/shared';
import { extractErrorReviewTrace } from '../builtin.provider.js';
import { loadRepoReviewGuidelines } from '../context-builder.js';
import { buildLanguagePolicyBlock, composeSystemPrompt, resolveAiLanguages } from '../prompt-composer.js';
import { PrReviewOutputSchema } from '../registry.js';
import { emitValidatedComments, formatRemoteComments } from '../tasks/pr-review.task.js';
import { prefilterDeterministicSkips, renderCompactStatList } from '../tasks/review-triage.task.js';
import { describeLegalLines } from '../tools.js';
import type { AgentInternalEvent, AgentTaskInput, ResolvedProviderConfig } from '../types.js';
import { runCliStructuredTask } from './cli-executor.js';
import { PR_REVIEW_JSON_SCHEMA } from './schemas.js';

const WHOLE_PR_DIFF_BUDGET = 60_000;
const WHOLE_PR_LEGAL_LINES_BUDGET = 16_000;

function renderWholePrDiffs(
  files: DiffFile[],
  mergeBaseSha: string,
  headSha: string,
): { diffText: string; omittedFiles: string[] } {
  const parts: string[] = [];
  const omittedFiles: string[] = [];
  let used = 0;

  for (const file of files) {
    const fileParts: string[] = [`### FILE: ${file.path} (${file.status} +${file.additions}/-${file.deletions})`];
    for (const hunk of file.hunks) {
      fileParts.push(hunk.header);
      for (const line of hunk.lines) {
        const prefix = line.type === 'add' ? '+' : line.type === 'delete' ? '-' : ' ';
        const lineNo =
          line.type === 'context'
            ? `L${line.oldLine}/R${line.newLine}`
            : line.type === 'add'
              ? `R${line.newLine}`
              : `L${line.oldLine}`;
        fileParts.push(`${prefix} [${lineNo}] ${line.content}`);
      }
    }
    const block = fileParts.join('\n');
    if (used > 0 && used + block.length > WHOLE_PR_DIFF_BUDGET) {
      omittedFiles.push(file.path);
      continue;
    }
    if (block.length > WHOLE_PR_DIFF_BUDGET) {
      parts.push(
        `${block.slice(0, WHOLE_PR_DIFF_BUDGET)}\n... (Diff truncated; inspect "${file.path}" directly in the worktree or via git diff ${mergeBaseSha.slice(0, 12)}..${headSha.slice(0, 12)} -- "${file.path}")`,
      );
      used = WHOLE_PR_DIFF_BUDGET;
      continue;
    }
    parts.push(block);
    used += block.length + 2;
  }

  return { diffText: parts.join('\n\n'), omittedFiles };
}

function renderWholePrLegalLines(files: DiffFile[]): string {
  const lines: string[] = [];
  let used = 0;
  for (const file of files) {
    const row = describeLegalLines(file);
    if (used + row.length + 1 > WHOLE_PR_LEGAL_LINES_BUDGET) {
      lines.push(`... (${files.length - lines.length} more files omitted; anchor to changed lines in diff or use null for file-level)`);
      break;
    }
    lines.push(row);
    used += row.length + 1;
  }
  return lines.join('\n');
}

/**
 * Whole-PR Single Delegation review for CLI Agent providers (Codex / Antigravity):
 * Sends the entire PR (or explicit subset) in a single read-only CLI session so the agent
 * explores cross-file callers and invariants holistically without per-batch cold starts.
 */
export async function runCliPrReviewTask(
  providerConfig: ResolvedProviderConfig,
  input: Extract<AgentTaskInput, { kind: 'pr_review' }>,
  signal: AbortSignal,
  emit: (event: AgentInternalEvent) => void | Promise<void>,
): Promise<void> {
  const { ctx, targetFiles, remoteComments, customPrompt } = input;
  if (targetFiles.length === 0) return;

  const uiLang: UiLang = ctx.uiLang ?? 'en';
  const isZh = uiLang === 'zh';
  const aiLanguages = resolveAiLanguages(ctx);
  const mode = input.mode ?? 'smart';
  const explicitSubset = Boolean(input.explicitSubset);

  // Respect deterministic skip rules on full-PR non-thorough reviews
  let filesToReview = targetFiles;
  if (!explicitSubset && mode !== 'thorough') {
    const { deterministicSkips, remaining } = prefilterDeterministicSkips(targetFiles);
    if (deterministicSkips.length > 0) {
      const reasonsByFile: Record<string, string> = {};
      for (const s of deterministicSkips) reasonsByFile[s.file.path] = s.reason;
      await emit({
        type: 'result',
        payload: {
          batchSkipped: {
            filePaths: deterministicSkips.map((s) => s.file.path),
            tier: 'skip' as const,
            reasonsByFile,
          },
        },
      });
    }
    filesToReview = remaining;
  }
  if (filesToReview.length === 0) return;

  const targetPaths = filesToReview.map((f) => f.path);
  const engineLabel = providerConfig.cliConfig?.engine === 'codex' ? 'Codex' : 'Antigravity';
  const repoGuidelines =
    input.enableRepoGuidelines === false ? null : loadRepoReviewGuidelines(ctx.worktreeDir);
  const guidelineSection = repoGuidelines
    ? `\n\nRepository-specific guidelines (${repoGuidelines.filePath}) — honor these local rules:\n${repoGuidelines.content}`
    : '';

  const systemPrompt = composeSystemPrompt({
    roleAndRules: `${customPrompt}${guidelineSection}`,
    languagePolicy: buildLanguagePolicyBlock({ taskKind: 'pr_review', aiLanguages }),
    executionPolicy: `Whole-PR CLI review discipline:
- You are reviewing ${filesToReview.length} changed file(s) of this PR in a single read-only pass inside the local git worktree.
- Use your native read-only file reading, search, and git inspection capabilities to verify cross-file callers, type contracts, invariants, and edge cases whenever needed—NEVER modify any files.
- Report only real, evidence-backed defects (logic bugs, regressions, security flaws, contract/type breaks, concurrency/resource leaks, missing error handling). Ignore formatting/style nits and speculative claims.
- Emit at most 1 concise comment per distinct issue, referencing concrete filePath:lineNumber evidence.`,
    outputContract: `Output raw JSON only matching this schema:
{
  "comments": [
    {
      "filePath": "string (must match one of the target changed file paths below)",
      "side": "RIGHT | LEFT",
      "startLine": 42 | null,
      "endLine": 48 | null,
      "severity": "blocker | bug | suggestion | nitpick | question",
      "title": "One-sentence finding",
      "body": "Markdown body: root cause, cross-file evidence, and minimal fix suggestion"
    }
  ]
}
Strict line number rule: startLine/endLine must fall strictly within the legal diff line sets (R<n> for RIGHT, L<n> for LEFT) and must not cross diff hunks. Return {"comments": []} if no issues are found.`,
  });

  const { diffText, omittedFiles } = renderWholePrDiffs(filesToReview, ctx.mergeBaseSha, ctx.headSha);
  const legalLinesHint = renderWholePrLegalLines(filesToReview);
  const remoteCommentText = formatRemoteComments(remoteComments, isZh);
  const statList = renderCompactStatList(filesToReview, 16_000);
  const summarySection = input.cachedSummary
    ? `\n## Cached PR Summary\n- Motivation: ${input.cachedSummary.motivation.slice(0, 800)}\n- Impact: ${input.cachedSummary.impact.slice(0, 600)}\n`
    : '';
  const omittedSection =
    omittedFiles.length > 0
      ? `\n## Omitted Diffs (${omittedFiles.length} files exceeded inline budget — inspect directly in worktree or via \`git diff ${ctx.mergeBaseSha.slice(0, 12)}..${ctx.headSha.slice(0, 12)} -- <file>\`)\n${omittedFiles.map((p) => `- ${p}`).join('\n')}\n`
      : '';

  const userPrompt = `## PR Metadata
#${ctx.prMeta.prNumber} ${ctx.prMeta.title} (${ctx.prMeta.headRef} -> ${ctx.prMeta.baseRef})
Author: ${ctx.prMeta.author} | Commits: ${ctx.prMeta.commitsCount} | +${ctx.prMeta.additions}/-${ctx.prMeta.deletions}
Merge-base SHA: ${ctx.mergeBaseSha}
Head SHA: ${ctx.headSha}

## PR Description
${ctx.prMeta.body || '(No description)'}
${summarySection}
## Target Changed Files (${filesToReview.length})
${statList}
${omittedSection}
## Inline Diffs (with legal line annotations)
${diffText || '(Inspect target files directly in worktree)'}

## Legal GitHub Comment Line Sets
${legalLinesHint}

## Existing Comments on GitHub (do not duplicate)
${remoteCommentText}`;

  await emit({
    type: 'progress',
    stage: 'review',
    current: 0,
    total: 1,
    message: isZh
      ? `整 PR 单次委派给 ${engineLabel} 检视（共 ${filesToReview.length} 个文件）…`
      : `Delegating whole PR (${filesToReview.length} files) to ${engineLabel} in a single pass...`,
    filePaths: targetPaths,
  });

  let result;
  try {
    result = await runCliStructuredTask({
      provider: providerConfig,
      ctx,
      systemPrompt,
      userPrompt,
      schema: PrReviewOutputSchema,
      jsonSchema: PR_REVIEW_JSON_SCHEMA,
      taskLabel: isZh ? `${engineLabel} 整 PR 检视` : `${engineLabel} Whole-PR Review`,
      filePaths: targetPaths,
      uiLang,
      signal,
      onEvent: async (event) => {
        if (event.type === 'tool_call' || event.type === 'progress' || event.type === 'reasoning_delta') {
          await emit(event);
        }
      },
    });
  } catch (err) {
    if (signal.aborted) return;
    const errorObj = err instanceof Error ? err : new Error(String(err));
    const failureTrace = extractErrorReviewTrace(errorObj);
    await emit({
      type: 'result',
      payload: {
        batchFailed: {
          filePaths: targetPaths,
          errorMessage: errorObj.message,
          tier: 'deep' as const,
          ...(failureTrace ? { trace: failureTrace } : {}),
        },
      },
    });
    throw errorObj;
  }

  const countsByFile: Record<string, number> = {};
  for (const f of filesToReview) countsByFile[f.path] = 0;
  const emittedCounts = await emitValidatedComments({
    ctx,
    allowedFilePaths: new Set(targetPaths),
    comments: result.data.comments,
    emit,
  });
  for (const [fp, cnt] of Object.entries(emittedCounts)) {
    countsByFile[fp] = cnt;
  }

  await emit({
    type: 'result',
    payload: {
      batchCompleted: {
        filePaths: targetPaths,
        countsByFile,
        tier: 'deep' as const,
        trace: result.trace,
      },
    },
  });
  await emit({
    type: 'progress',
    stage: 'review',
    current: 1,
    total: 1,
    message: isZh
      ? `${engineLabel} 整 PR 检视完成（共 ${filesToReview.length} 个文件）`
      : `${engineLabel} whole-PR review completed (${filesToReview.length} files)`,
    filePaths: targetPaths,
  });
  await emit({
    type: 'usage',
    inputTokens: result.usage.inputTokens,
    outputTokens: result.usage.outputTokens,
  });
}
