import { z } from 'zod';

export const SummaryLangSchema = z.enum(['zh', 'en', 'bilingual']);
export type SummaryLang = z.infer<typeof SummaryLangSchema>;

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
  cacheDir: z.string().nullable(), // 用户指定的托管 Git 缓存目录，null 表示未配置
  cacheRetentionDays: z.number().int().min(1).max(365).default(14),
  githubAuthMode: GithubAuthModeSchema.default('none'),
  hasGithubPat: z.boolean().default(false), // 接口只返回布尔值，永不回传明文 PAT
  defaultSummaryLang: SummaryLangSchema.default('zh'),
  defaultExplainProviderId: z.string().nullable().default(null),
  defaultReviewProviderId: z.string().nullable().default(null),
  ignorePatterns: z.array(z.string()), // minimatch glob 列表
  nonBusinessPatterns: z.array(z.string()), // 判定“非业务代码（测试/文档/配置）”的 glob
  prompts: PromptsConfigSchema,
});
export type AppSettings = z.infer<typeof AppSettingsSchema>;

export const UpdateSettingsInputSchema = AppSettingsSchema.omit({
  hasGithubPat: true,
})
  .partial()
  .extend({
    githubPat: z.string().optional(), // 仅写入时传入；传空字符串 "" 表示清除 PAT
  });
export type UpdateSettingsInput = z.infer<typeof UpdateSettingsInputSchema>;
