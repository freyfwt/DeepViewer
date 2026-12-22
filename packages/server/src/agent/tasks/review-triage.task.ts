import type { DiffFile, PrSummary, ReviewMode, ReviewTier, UiLang } from '@deepviewer/shared';
import type { AgentInternalEvent, PrContext, ResolvedProviderConfig } from '../types.js';
import { createLlmClientFor, runStructuredAgentLoop } from '../builtin.provider.js';
import {
  buildFileDiffStatLine,
  buildRepoTreeSummary,
  estimateFileDiffChars,
} from '../context-builder.js';
import { ReviewTriageOutputSchema, type ReviewTriageOutput } from '../registry.js';
import { buildLanguagePolicyBlock, composeSystemPrompt, resolveAiLanguages } from '../prompt-composer.js';

export const TRIAGE_MIN_FILES = 8;
export const TRIAGE_MIN_DIFF_CHARS = 30_000;
export const TRIAGE_TIMEOUT_MS = 45_000;
export const TRIAGE_REASONING_MAX_CHARS = 8_000;
const TRIAGE_STAT_BUDGET_CHARS = 18_000;

export interface TriageFileDecision {
  file: DiffFile;
  tier: ReviewTier;
  groupId: string;
  reason: string;
}

export interface NormalizedTriagePlan {
  source: 'llm' | 'heuristic';
  prIntent: string;
  crossCuttingRisks: string[];
  decisions: TriageFileDecision[];
  usage: { inputTokens: number; outputTokens: number };
}

export interface DeterministicSkipEntry {
  file: DiffFile;
  reason: string;
}

/** 确定性零耗时预过滤：纯重命名且零增删改动直接跳过 */
export function prefilterDeterministicSkips(
  files: DiffFile[],
  uiLang: UiLang = 'en',
): { deterministicSkips: DeterministicSkipEntry[]; remaining: DiffFile[] } {
  const isZh = uiLang === 'zh';
  const deterministicSkips: DeterministicSkipEntry[] = [];
  const remaining: DiffFile[] = [];
  for (const file of files) {
    if (file.status === 'renamed' && file.additions === 0 && file.deletions === 0) {
      deterministicSkips.push({
        file,
        reason: isZh ? '纯文件重命名，无内容变更' : 'Pure file rename with no content changes',
      });
      continue;
    }
    remaining.push(file);
  }
  return { deterministicSkips, remaining };
}

/** 判断是否达到自动全局 Triage 门槛（小 PR 零开销直通） */
export function shouldRunGlobalTriage(files: DiffFile[]): boolean {
  if (files.length >= TRIAGE_MIN_FILES) return true;
  if (files.length < 4) return false;
  let totalDiffChars = 0;
  for (const file of files) {
    totalDiffChars += estimateFileDiffChars(file);
    if (totalDiffChars >= TRIAGE_MIN_DIFF_CHARS) return true;
  }
  return false;
}

function inferDirGroupId(filePath: string): string {
  const parts = filePath.split('/').filter(Boolean);
  if (parts.length <= 1) return 'root';
  if (parts.length === 2) return parts[0]!;
  return `${parts[0]}/${parts[1]}`;
}

/** 确定性启发式分层（用于小 PR 直通或 Triage 超时/异常兜底） */
export function buildHeuristicTriagePlan(
  files: DiffFile[],
  mode: ReviewMode,
  uiLang: UiLang = 'en',
  cachedSummary?: Pick<PrSummary, 'motivation' | 'impact'> | null,
): NormalizedTriagePlan {
  const isZh = uiLang === 'zh';
  const decisions: TriageFileDecision[] = files.map((file) => {
    const isNonBiz = file.isNonBusiness;
    const tier: ReviewTier = isNonBiz ? 'fast' : 'deep';
    const groupId = isNonBiz ? `fast:${inferDirGroupId(file.path)}` : inferDirGroupId(file.path);
    const reason = isNonBiz
      ? isZh
        ? '非核心业务文件（测试/文档/配置），走极速扫描'
        : 'Non-business file (test/docs/config); fast scan'
      : isZh
        ? '核心业务代码变更，走深度检视'
        : 'Core business code change; deep review';
    // thorough 模式也不会出现 skip，此处均为 deep/fast
    void mode;
    return { file, tier, groupId, reason };
  });
  return {
    source: 'heuristic',
    prIntent: cachedSummary?.motivation?.slice(0, 400) ?? '',
    crossCuttingRisks: cachedSummary?.impact ? [cachedSummary.impact.slice(0, 300)] : [],
    decisions,
    usage: { inputTokens: 0, outputTokens: 0 },
  };
}

/** 将 LLM 输出的 Triage 计划规范化：补全遗漏文件、校验路径、强制执行 thorough 不跳过约束 */
export function normalizeTriagePlan(
  raw: ReviewTriageOutput,
  files: DiffFile[],
  mode: ReviewMode,
  uiLang: UiLang = 'en',
  usage: { inputTokens: number; outputTokens: number } = { inputTokens: 0, outputTokens: 0 },
): NormalizedTriagePlan {
  const isZh = uiLang === 'zh';
  const byPath = new Map(files.map((f) => [f.path, f]));
  const seen = new Set<string>();
  const decisions: TriageFileDecision[] = [];

  for (const item of raw.files) {
    const file = byPath.get(item.filePath);
    if (!file || seen.has(file.path)) continue;
    seen.add(file.path);
    let tier: ReviewTier = item.tier;
    if (mode === 'thorough' && tier === 'skip') {
      tier = 'fast';
    }
    const groupId = (item.groupId || '').trim() || inferDirGroupId(file.path);
    const reason =
      (item.reason || '').trim() ||
      (tier === 'skip'
        ? isZh
          ? '低风险纯文档/样板变更'
          : 'Low-risk docs/boilerplate change'
        : tier === 'fast'
          ? isZh
            ? '外围/中低风险变更，走极速扫描'
            : 'Peripheral/low-risk change; fast scan'
          : isZh
            ? '核心逻辑改动，走深度检视'
            : 'Core logic change; deep review');
    decisions.push({ file, tier, groupId, reason });
  }

  // 自动补全 AI 遗漏的文件，确保覆盖率为 100%
  for (const file of files) {
    if (seen.has(file.path)) continue;
    const tier: ReviewTier = file.isNonBusiness ? 'fast' : 'deep';
    decisions.push({
      file,
      tier,
      groupId: inferDirGroupId(file.path),
      reason: isZh
        ? '（分诊未显式列出，按文件类型自动归类）'
        : '(Auto-classified fallback)',
    });
  }

  return {
    source: 'llm',
    prIntent: (raw.prIntent || '').trim().slice(0, 600),
    crossCuttingRisks: (raw.crossCuttingRisks ?? [])
      .map((r) => r.trim())
      .filter(Boolean)
      .slice(0, 5),
    decisions,
    usage,
  };
}

/** 构建紧凑的文件变更统计列表（受字符预算保护） */
export function renderCompactStatList(files: DiffFile[], maxChars = TRIAGE_STAT_BUDGET_CHARS): string {
  const lines: string[] = [];
  let used = 0;
  for (const file of files) {
    const line = buildFileDiffStatLine(file);
    if (lines.length > 0 && used + line.length + 1 > maxChars) {
      // 超预算时退化为极简 path + stat
      const minimal = `- ${file.path} [${file.status}] +${file.additions}/-${file.deletions}${file.isNonBusiness ? ' [non-business]' : ''}`;
      lines.push(minimal);
      used += minimal.length + 1;
      continue;
    }
    lines.push(line);
    used += line.length + 1;
  }
  return lines.join('\n');
}

export async function runReviewTriage(opts: {
  providerConfig: ResolvedProviderConfig;
  ctx: PrContext;
  files: DiffFile[];
  mode: ReviewMode;
  repoGuidelines?: { filePath: string; content: string } | null;
  cachedSummary?: Pick<PrSummary, 'motivation' | 'keyChanges' | 'impact' | 'readingOrder'> | null;
  signal: AbortSignal;
  emit: (event: AgentInternalEvent) => void | Promise<void>;
}): Promise<NormalizedTriagePlan> {
  const { providerConfig, ctx, files, mode, repoGuidelines, cachedSummary, signal, emit } = opts;
  const uiLang: UiLang = ctx.uiLang ?? 'en';
  const isZh = uiLang === 'zh';
  const aiLanguages = resolveAiLanguages(ctx);

  await emit({
    type: 'progress',
    stage: 'triage',
    current: 0,
    total: 1,
    message: isZh
      ? `正在全局分诊 ${files.length} 个变更文件（规划模块分组与风险层级）…`
      : `Triaging ${files.length} changed files (planning module groups and risk tiers)...`,
  });

  const repoTree = buildRepoTreeSummary(ctx.worktreeDir, 45);
  const statList = renderCompactStatList(files);
  const allowSkip = mode !== 'thorough';

  const system = composeSystemPrompt({
    roleAndRules: `You are a senior principal engineer planning a fast, high-signal code review for a Pull Request.
Your job is to classify every changed file into an execution tier and group closely related files into cohesive semantic modules so that downstream reviewers catch cross-file contract/logic bugs without wasting compute on noise.`,
    languagePolicy: buildLanguagePolicyBlock({
      taskKind: 'pr_review',
      aiLanguages,
    }),
    executionPolicy: `Classification discipline:
- "deep": Core business logic, API/type contracts, concurrency/state machines, database/storage, security/auth, error handling, non-trivial algorithms, or files with high regression risk. Group strongly related files (e.g., interface + implementation + caller) under the same short groupId (aim for 1-4 files per groupId).
- "fast": Routine low/medium-risk changes such as unit tests, config/build files, simple UI copy/styling, trivial glue/adapters, or straightforward refactors where a quick single-pass diff check is sufficient.
${allowSkip ? '- "skip": Pure documentation/markdown, release notes fragments, CHANGELOG, comments-only tweaks, or trivial boilerplate/snapshot test fixtures with negligible defect risk.' : '- Do NOT use "skip" in thorough mode; classify low-risk files as "fast" instead.'}
- Include EVERY file path from the Changed Files list exactly once.
- Be fast and decisive: output raw JSON directly in one step without lengthy speculation.`,
    outputContract: `Output raw JSON only matching this schema:
{
  "prIntent": "1-2 sentences summarizing the PR goal and primary change path",
  "crossCuttingRisks": ["Up to 5 concrete cross-file risks/contracts reviewers must verify"],
  "files": [
    {
      "filePath": "exact path from Changed Files list",
      "tier": "deep | fast | skip",
      "groupId": "short semantic module id, e.g. auth-core, api-routes, tests",
      "reason": "brief one-sentence rationale"
    }
  ]
}`,
  });

  const summaryBlock = cachedSummary
    ? `\n## Cached PR Summary\nMotivation: ${cachedSummary.motivation.slice(0, 600)}\nImpact: ${cachedSummary.impact.slice(0, 400)}\n`
    : '';
  const guidelinesBlock = repoGuidelines
    ? `\n## Repository Review Guidelines (${repoGuidelines.filePath})\n${repoGuidelines.content.slice(0, 2_000)}\n`
    : '';

  const user = `## PR Metadata
#${ctx.prMeta.prNumber} ${ctx.prMeta.title} (${ctx.prMeta.headRef} -> ${ctx.prMeta.baseRef})
Commits: ${ctx.prMeta.commitsCount}; Changed files: ${files.length}; +${ctx.prMeta.additions}/-${ctx.prMeta.deletions}

## PR Description
${(ctx.prMeta.body || '(No description)').slice(0, 2_000)}
${summaryBlock}${guidelinesBlock}${repoTree ? `\n## Top-Level Repository Structure\n${repoTree}\n` : ''}
## Changed Files (${files.length})
${statList}`;

  try {
    const res = await runStructuredAgentLoop({
      client: createLlmClientFor(providerConfig.protocol),
      provider: providerConfig,
      systemPrompt: system,
      userPrompt: user,
      tools: [],
      maxSteps: 1,
      finalStepMaxTokens: 8_192,
      stepTimeoutMs: TRIAGE_TIMEOUT_MS,
      reasoningMaxChars: TRIAGE_REASONING_MAX_CHARS,
      salvageReasoningMaxChars: 4_000,
      salvageTimeoutMs: 30_000,
      reasoningEffort: 'low',
      salvageReasoningEffort: 'low',
      taskLabel: isZh ? '全局分诊' : 'Global Triage',
      uiLang,
      executeTool: async () => '',
      schema: ReviewTriageOutputSchema,
      signal,
    });
    return normalizeTriagePlan(res.data, files, mode, uiLang, res.usage);
  } catch (err) {
    if (signal.aborted) throw err;
    const msg = err instanceof Error ? err.message : String(err);
    console.warn(`[DeepViewer][Triage] fallback to heuristic plan: ${msg}`);
    await emit({
      type: 'progress',
      stage: 'triage',
      current: 1,
      total: 1,
      message: isZh
        ? `全局分诊超时/降级，已自动按文件类型分层继续检视`
        : `Global triage fell back to heuristic tiering; continuing review`,
    });
    return buildHeuristicTriagePlan(files, mode, uiLang, cachedSummary);
  }
}
