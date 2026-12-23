import { z } from 'zod';

export const AgentProviderKindSchema = z.enum([
  'builtin_llm', // v0.1 主力实现
  'http_agent', // v0.2 预留
  'cli_agent', // 本地无头 CLI Agent（Codex / Antigravity）
]);
export type AgentProviderKind = z.infer<typeof AgentProviderKindSchema>;

export const LlmProtocolSchema = z.enum(['openai', 'openai_responses', 'anthropic']);
export type LlmProtocol = z.infer<typeof LlmProtocolSchema>;

export const ReasoningEffortSchema = z.enum(['low', 'medium', 'high', 'xhigh']);
export type ReasoningEffort = z.infer<typeof ReasoningEffortSchema>;

export const CliAgentEngineSchema = z.enum(['codex', 'antigravity']);
export type CliAgentEngine = z.infer<typeof CliAgentEngineSchema>;

export const CliAgentConfigSchema = z.object({
  engine: CliAgentEngineSchema,
  binaryPath: z.string().trim().optional(),
  extraArgs: z.array(z.string()).default([]),
  timeoutSec: z.number().int().min(30).max(1800).default(300),
});
export type CliAgentConfig = z.infer<typeof CliAgentConfigSchema>;

export const DetectedCliModelSchema = z.object({
  id: z.string(),
  label: z.string(),
});
export type DetectedCliModel = z.infer<typeof DetectedCliModelSchema>;

export const DetectedCliInfoSchema = z.object({
  engine: CliAgentEngineSchema,
  installed: z.boolean(),
  binaryPath: z.string().nullable(),
  version: z.string().nullable(),
  models: z.array(DetectedCliModelSchema).default([]),
});
export type DetectedCliInfo = z.infer<typeof DetectedCliInfoSchema>;

export const DEFAULT_MAX_TOKENS = 65_536;
export const MAX_ALLOWED_TOKENS = 1_048_576;

export const AgentProviderConfigSchema = z.object({
  id: z.string(),
  name: z.string().min(1),
  kind: AgentProviderKindSchema,
  protocol: LlmProtocolSchema.default('openai'),
  baseUrl: z.string().default(''), // builtin_llm 必填 URL；cli_agent 留空
  model: z.string().default(''), // builtin_llm 必填；cli_agent 可留空使用 CLI 默认模型
  hasApiKey: z.boolean(), // 接口永不回传明文 apiKey
  temperature: z.number().min(0).max(2).default(0.2),
  maxToolSteps: z.number().int().min(1).max(60).default(25),
  maxTokens: z.number().int().min(512).max(MAX_ALLOWED_TOKENS).default(DEFAULT_MAX_TOKENS),
  reasoningEffort: ReasoningEffortSchema.nullable().default(null),
  extraHeaders: z.record(z.string()).default({}),
  cliConfig: CliAgentConfigSchema.nullable().default(null),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type AgentProviderConfig = z.infer<typeof AgentProviderConfigSchema>;

export const UpsertProviderInputBaseSchema = z.object({
  name: z.string().min(1),
  kind: AgentProviderKindSchema.default('builtin_llm'),
  protocol: LlmProtocolSchema.default('openai'),
  baseUrl: z.string().default(''),
  model: z.string().default(''),
  apiKey: z.string().optional(), // builtin_llm 新建时必填（Ollama 可传 "ollama"）；cli_agent 可省略
  temperature: z.number().min(0).max(2).default(0.2),
  maxToolSteps: z.number().int().min(1).max(60).default(25),
  maxTokens: z.number().int().min(512).max(MAX_ALLOWED_TOKENS).default(DEFAULT_MAX_TOKENS),
  reasoningEffort: ReasoningEffortSchema.nullable().optional(),
  extraHeaders: z.record(z.string()).default({}),
  cliConfig: CliAgentConfigSchema.nullable().optional(),
});

export const UpsertProviderInputSchema = UpsertProviderInputBaseSchema.superRefine((data, ctx) => {
  if (data.kind === 'cli_agent') {
    if (!data.cliConfig) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['cliConfig'],
        message: 'cliConfig is required for cli_agent providers',
      });
    }
    return;
  }
  // builtin_llm / http_agent require valid baseUrl & non-empty model
  if (!data.baseUrl || !/^https?:\/\/.+/.test(data.baseUrl)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['baseUrl'],
      message: 'Valid http(s) Base URL is required',
    });
  }
  if (!data.model || !data.model.trim()) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['model'],
      message: 'Model is required',
    });
  }
});
export type UpsertProviderInput = z.infer<typeof UpsertProviderInputBaseSchema>;
