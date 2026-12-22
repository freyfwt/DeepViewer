import { z } from 'zod';

export const ReviewModeSchema = z.enum(['smart', 'focused', 'thorough']);
export type ReviewMode = z.infer<typeof ReviewModeSchema>;

export const UiLangSchema = z.enum(['en', 'zh']);
export type UiLang = z.infer<typeof UiLangSchema>;

export const SummaryLangSchema = z.enum(['zh', 'en']);
export type SummaryLang = z.infer<typeof SummaryLangSchema>;

export const AiOutputLangSchema = z.enum(['en', 'zh']);
export type AiOutputLang = z.infer<typeof AiOutputLangSchema>;

export const ThinkingLangSchema = z.enum(['en', 'zh', 'auto']);
export type ThinkingLang = z.infer<typeof ThinkingLangSchema>;

export const AiLanguagesConfigSchema = z.object({
  thinkingLang: ThinkingLangSchema.default('en'),
  answerLang: AiOutputLangSchema.default('en'),
  reviewLang: AiOutputLangSchema.default('en'),
});
export type AiLanguagesConfig = z.infer<typeof AiLanguagesConfigSchema>;

export const DEFAULT_AI_LANGUAGES: AiLanguagesConfig = {
  thinkingLang: 'en',
  answerLang: 'en',
  reviewLang: 'en',
};

export const GithubAuthModeSchema = z.enum(['pat', 'gh_cli', 'none']);
export type GithubAuthMode = z.infer<typeof GithubAuthModeSchema>;

export const PromptsConfigSchema = z.object({
  summaryPrompt: z.string().min(1),
  explainGranularityPrompt: z.string().min(1),
  reviewPrompt: z.string().min(1),
  reviewSummaryPrompt: z.string().min(1),
});
export type PromptsConfig = z.infer<typeof PromptsConfigSchema>;

export const AppSettingsSchema = z.object({
  uiLang: UiLangSchema.default('en'),
  aiLanguages: AiLanguagesConfigSchema.default(DEFAULT_AI_LANGUAGES),
  cacheDir: z.string().nullable(), // Managed local Git cache directory; null means unconfigured
  cacheRetentionDays: z.number().int().min(1).max(365).default(14),
  githubAuthMode: GithubAuthModeSchema.default('none'),
  hasGithubPat: z.boolean().default(false), // Boolean only; plaintext PAT is never returned
  defaultSummaryLang: SummaryLangSchema.default('en'),
  defaultExplainProviderId: z.string().nullable().default(null),
  defaultReviewProviderId: z.string().nullable().default(null),
  defaultReviewMode: ReviewModeSchema.default('smart'),
  reviewConcurrency: z.number().int().min(1).max(10).default(5),
  enableRepoGuidelines: z.boolean().default(true),
  ignorePatterns: z.array(z.string()), // minimatch glob patterns
  nonBusinessPatterns: z.array(z.string()), // Glob patterns for non-business files (tests/docs/config)
  prompts: PromptsConfigSchema,
});
export type AppSettings = z.infer<typeof AppSettingsSchema>;

export const UpdateSettingsInputSchema = AppSettingsSchema.omit({
  hasGithubPat: true,
  aiLanguages: true,
  prompts: true,
})
  .partial()
  .extend({
    aiLanguages: AiLanguagesConfigSchema.partial().optional(),
    prompts: PromptsConfigSchema.partial().optional(),
    githubPat: z.string().optional(), // Write-only; pass "" to clear stored PAT
  });
export type UpdateSettingsInput = z.infer<typeof UpdateSettingsInputSchema>;
