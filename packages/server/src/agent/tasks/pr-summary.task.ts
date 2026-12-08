import type { SummaryLang } from '@deepviewer/shared';
import type { AgentInternalEvent, AgentTaskInput, ResolvedProviderConfig } from '../types.js';
import { runStructuredAgentLoop } from '../builtin.provider.js';
import { createToolExecutor } from '../tools.js';
import { PrSummaryOutputSchema, type PrSummaryOutput } from '../registry.js';

const LANG_INSTRUCTIONS: Record<SummaryLang, string> = {
  zh: '全部使用简体中文撰写（代码标识符、文件路径保留原文）。',
  en: 'Write everything in English (keep code identifiers and file paths verbatim).',
  bilingual:
    '每个字段先给简体中文，空一行后给对应英文对照（代码标识符、文件路径保留原文）。',
};

function renderDiffOverview(input: Extract<AgentTaskInput, { kind: 'pr_summary' }>): string {
  const { ctx } = input;
  const budget = 40_000;
  const parts: string[] = [];
  let used = 0;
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
      parts.push(`### FILE: ${file.path} —（Diff 过长已截略，可用 read_file 工具查证）`);
      continue;
    }
    parts.push(text);
    used += text.length;
  }
  return parts.join('\n\n');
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
  for (const { file, path } of missing) {
    output.readingOrder.push({
      filePath: path,
      category: inferCategory(path, file.isNonBusiness),
      reason: '（AI 未覆盖，已按字母序自动补全）',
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
  const diffOverview = renderDiffOverview(input);
  const system = `${customPrompt}

语言指令：${LANG_INSTRUCTIONS[lang]}

严格输出以下 JSON Schema（字段名不得更改，仅输出纯 JSON）：
{
  "motivation": "string（Markdown，高度概括 PR 动机）",
  "keyChanges": ["string（每条 1-2 句概括一个核心修改点）"],
  "impact": "string（潜在影响范围、兼容性或需重点关注的风险）",
  "readingOrder": [
    {
      "filePath": "string（必须取自变更文件清单中的路径）",
      "category": "core | adapter | config | test | docs",
      "reason": "string（一句话阅读理由）"
    }
  ]
}`;
  const fileSummaries = ctx.diffFiles
    .filter((f) => !f.isIgnored)
    .map(
      (f) =>
        `- ${f.path} [${f.status}] +${f.additions}/-${f.deletions}${f.isNonBusiness ? '（非业务：测试/文档/配置）' : ''}${f.isBinary ? '（二进制）' : ''}`,
    )
    .join('\n');
  const user = `## PR 元信息
标题：${ctx.prMeta.title}
编号：#${ctx.prMeta.prNumber}
作者：${ctx.prMeta.author}
分支：${ctx.prMeta.headRef} -> ${ctx.prMeta.baseRef}
Commit 数：${ctx.prMeta.commitsCount}；变更文件：${ctx.prMeta.changedFilesCount}；+${ctx.prMeta.additions}/-${ctx.prMeta.deletions}

## PR 描述
${ctx.prMeta.body || '（无描述）'}

## 变更文件清单
${fileSummaries}

## 核心 Diff 概览（截断至 40,000 字符；可用 read_file / search_code 工具查证上下文）
${diffOverview || '（无文本 Diff）'}`;

  const executor = createToolExecutor({
    worktreeDir: ctx.worktreeDir,
    bareDir: ctx.bareDir,
    mergeBaseSha: ctx.mergeBaseSha,
  });

  const result = await runStructuredAgentLoop({
    client: (await import('../builtin.provider.js')).createLlmClientFor(providerConfig.protocol),
    provider: providerConfig,
    systemPrompt: system,
    userPrompt: user,
    tools: executor.specs,
    executeTool: (name, argsJson, sig) => executor.execute(name, argsJson, sig),
    schema: PrSummaryOutputSchema,
    signal,
    onEvent: async (event) => {
      if (event.type === 'tool_call') {
        await emit({ type: 'tool_call', tool: event.tool, summary: event.summary });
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
