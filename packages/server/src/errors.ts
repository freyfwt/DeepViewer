import type { AppSettings, PromptsConfig, UpdateSettingsInput } from '@deepviewer/shared';
import { DEFAULT_PROMPTS } from '@deepviewer/shared';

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

export function notFoundError(message = '资源不存在'): AppError {
  return new AppError(404, 'NOT_FOUND', message);
}

export function conflictError(message: string): AppError {
  return new AppError(409, 'CONFLICT', message);
}

/** 计算合并默认值后的完整提示词配置 */
export function mergePrompts(stored: Partial<PromptsConfig> | undefined): PromptsConfig {
  return {
    summaryPrompt: stored?.summaryPrompt ?? DEFAULT_PROMPTS.summaryPrompt,
    explainGranularityPrompt: stored?.explainGranularityPrompt ?? DEFAULT_PROMPTS.explainGranularityPrompt,
    reviewPrompt: stored?.reviewPrompt ?? DEFAULT_PROMPTS.reviewPrompt,
    reviewSummaryPrompt: stored?.reviewSummaryPrompt ?? DEFAULT_PROMPTS.reviewSummaryPrompt,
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
