import type { AppSettings, PromptsConfig, UiLang, UpdateSettingsInput } from '@deepviewer/shared';
import { getDefaultPrompts } from '@deepviewer/shared';

export class AppError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: unknown;

  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = 'AppError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export function validationError(message: string, details?: unknown): AppError {
  return new AppError(400, 'VALIDATION_ERROR', message, details);
}

export function notFoundError(message = 'Resource not found'): AppError {
  return new AppError(404, 'NOT_FOUND', message);
}

export function conflictError(message: string): AppError {
  return new AppError(409, 'CONFLICT', message);
}

/** Merge stored prompts with language-appropriate default prompts */
export function mergePrompts(
  stored: Partial<PromptsConfig> | undefined,
  lang: UiLang = 'en',
): PromptsConfig {
  const defaults = getDefaultPrompts(lang);
  return {
    summaryPrompt: stored?.summaryPrompt ?? defaults.summaryPrompt,
    explainGranularityPrompt: stored?.explainGranularityPrompt ?? defaults.explainGranularityPrompt,
    reviewPrompt: stored?.reviewPrompt ?? defaults.reviewPrompt,
    reviewSummaryPrompt: stored?.reviewSummaryPrompt ?? defaults.reviewSummaryPrompt,
  };
}

/** UpdateSettingsInput 中的 prompts 字段允许部分覆盖 */
export function partialPrompts(
  current: PromptsConfig,
  patch: UpdateSettingsInput['prompts'],
): PromptsConfig {
  if (!patch) return current;
  return {
    summaryPrompt: patch.summaryPrompt ?? current.summaryPrompt,
    explainGranularityPrompt: patch.explainGranularityPrompt ?? current.explainGranularityPrompt,
    reviewPrompt: patch.reviewPrompt ?? current.reviewPrompt,
    reviewSummaryPrompt: patch.reviewSummaryPrompt ?? current.reviewSummaryPrompt,
  };
}

export type { AppSettings };
