import { z } from 'zod';

export const AgentProviderKindSchema = z.enum([
  'builtin_llm', // v0.1 主力实现
  'http_agent', // v0.2 预留
  'cli_agent', // v0.2 预留
]);
export type AgentProviderKind = z.infer<typeof AgentProviderKindSchema>;

export const LlmProtocolSchema = z.enum(['openai', 'openai_responses', 'anthropic']);
export type LlmProtocol = z.infer<typeof LlmProtocolSchema>;

export const ReasoningEffortSchema = z.enum(['low', 'medium', 'high']);
export type ReasoningEffort = z.infer<typeof ReasoningEffortSchema>;

export const DEFAULT_MAX_TOKENS = 65_536;
export const MAX_ALLOWED_TOKENS = 1_048_576;

export const AgentProviderConfigSchema = z.object({
  id: z.string(),
  name: z.string().min(1),
  kind: AgentProviderKindSchema,
  protocol: LlmProtocolSchema.default('openai'),
  baseUrl: z.string().url(), // 如 https://api.openai.com/v1
  model: z.string().min(1),
  hasApiKey: z.boolean(), // 接口永不回传明文 apiKey
  temperature: z.number().min(0).max(2).default(0.2),
  maxToolSteps: z.number().int().min(1).max(60).default(25),
  maxTokens: z.number().int().min(512).max(MAX_ALLOWED_TOKENS).default(DEFAULT_MAX_TOKENS),
  reasoningEffort: ReasoningEffortSchema.nullable().default(null),
  extraHeaders: z.record(z.string()).default({}),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type AgentProviderConfig = z.infer<typeof AgentProviderConfigSchema>;

export const UpsertProviderInputSchema = z.object({
  name: z.string().min(1),
  kind: AgentProviderKindSchema.default('builtin_llm'),
  protocol: LlmProtocolSchema.default('openai'),
  baseUrl: z.string().url(),
  model: z.string().min(1),
  apiKey: z.string().optional(), // 新建时必填（Ollama 可传 "ollama"）；编辑不传则保留旧值
  temperature: z.number().min(0).max(2).default(0.2),
  maxToolSteps: z.number().int().min(1).max(60).default(25),
  maxTokens: z.number().int().min(512).max(MAX_ALLOWED_TOKENS).default(DEFAULT_MAX_TOKENS),
  reasoningEffort: ReasoningEffortSchema.nullable().optional(),
  extraHeaders: z.record(z.string()).default({}),
});
export type UpsertProviderInput = z.infer<typeof UpsertProviderInputSchema>;
