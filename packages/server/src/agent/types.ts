import type { z } from 'zod';
import type {
  CommentThreadMsg,
  DiffFile,
  PrDetailMeta,
  RemotePrComment,
  ReviewComment,
  SummaryLang,
} from '@deepviewer/shared';
import type { AgentProviderConfig } from '@deepviewer/shared';

/** 含解密后 apiKey 的完整 Provider 配置（仅服务端内存中存在） */
export interface ResolvedProviderConfig extends AgentProviderConfig {
  apiKey: string;
}

export interface PrContext {
  prMeta: PrDetailMeta;
  worktreeDir: string;
  bareDir: string;
  baseSha: string;
  mergeBaseSha: string;
  headSha: string;
  diffFiles: DiffFile[];
}

export type AgentTaskInput =
  | { kind: 'pr_summary'; ctx: PrContext; lang: SummaryLang; customPrompt: string }
  | { kind: 'file_explanation'; ctx: PrContext; file: DiffFile; customPrompt: string }
  | {
      kind: 'pr_review';
      ctx: PrContext;
      targetFiles: DiffFile[];
      remoteComments: RemotePrComment[];
      customPrompt: string;
    }
  | {
      kind: 'comment_discuss';
      ctx: PrContext;
      comment: ReviewComment;
      history: CommentThreadMsg[];
      userMessage: string;
    }
  | { kind: 'review_summary'; ctx: PrContext; selectedComments: ReviewComment[]; customPrompt: string };

/** Agent 引擎内部事件（由 routes 映射为 SSE SseEvent） */
export type AgentInternalEvent =
  | { type: 'progress'; stage: string; message: string }
  | { type: 'tool_call'; tool: string; summary: string }
  | { type: 'text_delta'; delta: string }
  | { type: 'result'; payload: unknown }
  | { type: 'usage'; inputTokens: number; outputTokens: number };

export interface AgentProvider {
  readonly kind: 'builtin_llm' | 'http_agent' | 'cli_agent';
  runTask(
    providerConfig: ResolvedProviderConfig,
    input: AgentTaskInput,
    signal: AbortSignal,
  ): AsyncIterable<AgentInternalEvent>;
}

// ---------- LLM 统一内部消息模型 ----------

export interface LlmToolCall {
  id: string;
  name: string;
  argumentsJson: string;
}

export interface LlmMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  toolCalls?: LlmToolCall[];
  toolCallId?: string;
}

export interface LlmStepResult {
  content: string;
  toolCalls: LlmToolCall[];
  usage?: { inputTokens: number; outputTokens: number };
}

export interface LlmToolSpec {
  name: string;
  description: string;
  parameters: Record<string, unknown>; // JSON Schema
}

export interface LlmRequestOptions {
  baseUrl: string;
  apiKey: string;
  model: string;
  messages: LlmMessage[];
  tools?: LlmToolSpec[];
  temperature: number;
  maxTokens: number;
  extraHeaders?: Record<string, string>;
  signal: AbortSignal;
  stream?: boolean;
  onDelta?: (delta: string) => void;
  onUsage?: (usage: { inputTokens: number; outputTokens: number }) => void;
}

export interface LlmClient {
  complete(opts: LlmRequestOptions): Promise<LlmStepResult>;
}

// ---------- 结构化循环选项 ----------

export interface StructuredLoopOptions<T> {
  client: LlmClient;
  provider: ResolvedProviderConfig;
  systemPrompt: string;
  userPrompt: string;
  tools: LlmToolSpec[];
  executeTool: (name: string, argsJson: string, signal: AbortSignal) => Promise<string>;
  schema: z.ZodType<T, z.ZodTypeDef, unknown>;
  signal: AbortSignal;
  onEvent?: (event: AgentInternalEvent) => void | Promise<void>;
}
