import type { AiLanguagesConfig, AiOutputLang, SummaryLang, ThinkingLang } from '@deepviewer/shared';
import { DEFAULT_AI_LANGUAGES } from '@deepviewer/shared';
import type { PrContext } from './types.js';

export type PromptComposeKind =
  | 'pr_summary'
  | 'file_explanation'
  | 'file_explanation_batch'
  | 'pr_review'
  | 'comment_discuss'
  | 'context_discuss_review'
  | 'context_discuss_explanation'
  | 'review_summary_generate'
  | 'review_summary_discuss';

export function resolveAiLanguages(ctx: Pick<PrContext, 'uiLang' | 'aiLanguages'>): AiLanguagesConfig {
  if (ctx.aiLanguages) return ctx.aiLanguages;
  const fallback: AiOutputLang = ctx.uiLang === 'zh' ? 'zh' : 'en';
  return {
    thinkingLang: fallback,
    answerLang: fallback,
    reviewLang: fallback,
  };
}

export function formatLanguageLabel(lang: AiOutputLang): string {
  return lang === 'zh' ? 'Simplified Chinese (简体中文)' : 'English';
}

export function resolveEffectiveThinkingLang(
  thinkingLang: ThinkingLang,
  primaryOutputLang: AiOutputLang,
): AiOutputLang {
  return thinkingLang === 'auto' ? primaryOutputLang : thinkingLang;
}

export function buildLanguagePolicyBlock(opts: {
  taskKind: PromptComposeKind;
  aiLanguages?: AiLanguagesConfig;
  summaryLang?: SummaryLang;
}): string {
  const langs = opts.aiLanguages ?? DEFAULT_AI_LANGUAGES;
  const lines: string[] = [];

  let primaryOutput: AiOutputLang = langs.answerLang;
  if (opts.taskKind === 'pr_summary') {
    primaryOutput = opts.summaryLang ?? langs.answerLang;
  } else if (opts.taskKind === 'pr_review' || opts.taskKind === 'review_summary_generate') {
    primaryOutput = langs.reviewLang;
  }

  const thinkingTarget = resolveEffectiveThinkingLang(langs.thinkingLang, primaryOutput);
  lines.push(
    `- Thinking / Reasoning language: Conduct your internal reasoning and step-by-step analysis in ${formatLanguageLabel(thinkingTarget)}.`,
  );

  switch (opts.taskKind) {
    case 'pr_summary':
      lines.push(
        `- Summary output language: Write motivation, keyChanges, impact, and every readingOrder[].reason strictly in ${formatLanguageLabel(primaryOutput)}.`,
      );
      break;
    case 'file_explanation':
    case 'file_explanation_batch':
      lines.push(
        `- Walkthrough output language: Write every block's title, content, and meaning strictly in ${formatLanguageLabel(langs.answerLang)}.`,
      );
      break;
    case 'pr_review':
      lines.push(
        `- Review comment language: Write every review comment's title and body (intended for GitHub PR Review) strictly in ${formatLanguageLabel(langs.reviewLang)}.`,
      );
      break;
    case 'comment_discuss':
      lines.push(
        `- Discussion reply language: Write your conversational analysis and reply to the reviewer strictly in ${formatLanguageLabel(langs.answerLang)}.`,
      );
      lines.push(
        `- Suggested revision language: If you emit a <suggested_revision> block, write its JSON "title" and "body" fields strictly in ${formatLanguageLabel(langs.reviewLang)} (intended for GitHub PR Review).`,
      );
      break;
    case 'context_discuss_review':
    case 'context_discuss_explanation':
      lines.push(
        `- Discussion reply language: Write your conversational explanation and reply to the reviewer strictly in ${formatLanguageLabel(langs.answerLang)}.`,
      );
      lines.push(
        `- Suggested comment language: If you emit a <suggested_comment> block, write its JSON "title" and "body" fields strictly in ${formatLanguageLabel(langs.reviewLang)} (intended for GitHub PR Review).`,
      );
      break;
    case 'review_summary_generate':
      lines.push(
        `- Review summary language: Write the GitHub Pull Request top-level Review Body strictly in ${formatLanguageLabel(langs.reviewLang)}.`,
      );
      break;
    case 'review_summary_discuss':
      lines.push(
        `- Discussion reply language: Write your conversational reply to the reviewer strictly in ${formatLanguageLabel(langs.answerLang)}.`,
      );
      lines.push(
        `- Suggested revision language: If you emit a <suggested_revision> block, write its JSON "summaryBody" field strictly in ${formatLanguageLabel(langs.reviewLang)} (intended for GitHub PR Review).`,
      );
      break;
  }

  lines.push(
    '- Preserve verbatim: Always keep code identifiers, symbol names, file paths, JSON field names, and enum values verbatim.',
  );

  return lines.join('\n');
}

export function composeSystemPrompt(sections: {
  roleAndRules: string;
  languagePolicy: string;
  executionPolicy?: string;
  outputContract?: string;
}): string {
  const parts: string[] = [sections.roleAndRules.trim()];
  if (sections.languagePolicy.trim()) {
    parts.push(`## Language Policy (STRICT)\n${sections.languagePolicy.trim()}`);
  }
  if (sections.executionPolicy?.trim()) {
    parts.push(`## Execution & Efficiency Policy\n${sections.executionPolicy.trim()}`);
  }
  if (sections.outputContract?.trim()) {
    parts.push(`## Output Contract (STRICT)\n${sections.outputContract.trim()}`);
  }
  return parts.join('\n\n');
}
