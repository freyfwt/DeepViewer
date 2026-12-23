import type { z } from 'zod';
import type {
  AiLanguagesConfig,
  CommentThreadMsg,
  ContextDiscussionTargetType,
  ContextThreadMsg,
  DiffFile,
  ExplanationBlock,
  FileReview,
  PrDetailMeta,
  PrSummary,
  ReasoningEffort,
  RemotePrComment,
  ReviewComment,
  ReviewMode,
  SummaryLang,
  UiLang,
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
  uiLang?: UiLang;
  aiLanguages?: AiLanguagesConfig;
}

export type AgentTaskInput =
  | { kind: 'pr_summary'; ctx: PrContext; lang: SummaryLang; customPrompt: string }
  | { kind: 'file_explanation'; ctx: PrContext; file: DiffFile; customPrompt: string }
  | { kind: 'file_explanation_batch'; ctx: PrContext; files: DiffFile[]; customPrompt: string }
  | {
      kind: 'pr_review';
      ctx: PrContext;
      targetFiles: DiffFile[];
      remoteComments: RemotePrComment[];
      customPrompt: string;
      /** 检视模式（默认 smart；单文件显式重跑由外层强制走 deep） */
      mode?: ReviewMode;
      /** 是否单文件/指定子集显式检视（跳过 Triage 直接深审） */
      explicitSubset?: boolean;
      /** 并发批次数（默认 5） */
      reviewConcurrency?: number;
      /** 是否自动加载仓库内 REVIEW.md / AGENTS.md 等审阅规范（默认 true） */
      enableRepoGuidelines?: boolean;
      /** 可选的已缓存 PR 概览（辅助 Triage 理解 PR 意图，避免重复推理） */
      cachedSummary?: Pick<PrSummary, 'motivation' | 'keyChanges' | 'impact' | 'readingOrder'> | null;
    }
  | {
      kind: 'comment_discuss';
      ctx: PrContext;
      comment: ReviewComment;
      history: CommentThreadMsg[];
      userMessage: string;
    }
  | {
      kind: 'context_discuss';
      ctx: PrContext;
      targetType: ContextDiscussionTargetType;
      filePath: string;
      explanationBlock?: ExplanationBlock | null;
      fileReview?: FileReview | null;
      history: ContextThreadMsg[];
      userMessage: string;
    }
  | {
      kind: 'review_summary';
      ctx: PrContext;
      selectedComments: ReviewComment[];
      customPrompt: string;
      eventType?: 'COMMENT' | 'APPROVE' | 'REQUEST_CHANGES' | 'PENDING_DRAFT';
      /** 传入时进入「与 AI 讨论/调整总评」模式 */
      instruction?: string;
      currentSummary?: string;
      history?: Array<{ role: 'user' | 'assistant'; content: string }>;
    };

/** Agent 引擎内部事件（由 routes 映射为 SSE SseEvent） */
export type AgentInternalEvent =
  | {
      type: 'progress';
      stage: string;
      message: string;
      current?: number;
      total?: number;
      filePaths?: string[];
    }
  | { type: 'tool_call'; tool: string; summary: string; filePaths?: string[] }
  | {
      type: 'reasoning_delta';
      delta: string;
      step?: number;
      filePaths?: string[];
      reset?: boolean;
    }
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
  /** 推理模型（GLM-5 / DeepSeek 等）在多轮工具调用间的思考链，需原样回传以保持思考连贯性与 Prefix KV-Cache 命中 */
  reasoningContent?: string;
  toolCalls?: LlmToolCall[];
  toolCallId?: string;
}

export interface LlmStepResult {
  content: string;
  reasoningContent?: string;
  toolCalls: LlmToolCall[];
  finishReason?: string;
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
  /** 仅无工具且非流式步骤时向支持的网关请求 JSON 输出约束（不兼容网关自动回退） */
  jsonMode?: boolean;
  stream?: boolean;
  /** 单步流式总耗时上限（毫秒，默认回退 DEFAULT_STEP_TIMEOUT_MS） */
  stepTimeoutMs?: number;
  /** 单分片流式空闲超时（毫秒，默认回退 DEFAULT_STREAM_IDLE_TIMEOUT_MS） */
  idleTimeoutMs?: number;
  /** 纯思考阶段（尚无正文/工具调用）允许的最大字符数，超限触发 runaway_reasoning 早停（0 表示禁用） */
  reasoningMaxChars?: number;
  /** 可选推理强度提示（OpenAI/Responses 支持按任务透传并在 400 时自动回退缓存；Anthropic 仅在 Provider 显式配置时启用） */
  reasoningEffort?: ReasoningEffort | null;
  /** 显式要求跳过扩展思考（如 salvage 强制收口；Anthropic 禁用 thinking，OpenAI/Responses 结合低推理强度收敛） */
  disableThinking?: boolean;
  onDelta?: (delta: string) => void;
  /** 流式收到思考增量时的回调（GLM/DeepSeek reasoning_content、Anthropic thinking、Responses reasoning） */
  onReasoningDelta?: (delta: string) => void;
  /** 流式收到新分片时的活性回调（用于 UI 展示实时思考/输出字节心跳） */
  onActivity?: (charsReceived: number, channel: 'content' | 'reasoning') => void;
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
  /** 本任务允许的最大工具调用轮次（默认回退 provider.maxToolSteps） */
  maxSteps?: number;
  /** 中间工具步 max_tokens 封顶（避免大 maxTokens 放任中间步超长思考） */
  toolStepMaxTokens?: number;
  /** 最终无工具步 max_tokens 封顶 */
  finalStepMaxTokens?: number;
  /** 单步流式总超时覆盖（毫秒） */
  stepTimeoutMs?: number;
  /** 单步纯思考软字符上限覆盖（0 表示禁用） */
  reasoningMaxChars?: number;
  /** salvage 强制收口阶段纯思考软字符上限覆盖 */
  salvageReasoningMaxChars?: number;
  /** salvage 强制收口阶段总超时覆盖（毫秒） */
  salvageTimeoutMs?: number;
  /** 本任务推理强度覆盖（仅在 provider.reasoningEffort 非空时生效） */
  reasoningEffort?: ReasoningEffort | null;
  /** salvage 阶段推理强度覆盖（仅在 provider.reasoningEffort 非空时生效） */
  salvageReasoningEffort?: ReasoningEffort | null;
  /** 可选跨批共享只读工具缓存（PR 级复用，避免并发批重复读同一文件/rg 搜索） */
  sharedToolCache?: Map<string, Promise<string>>;
  /** 最终无工具步是否启用 JSON Mode（默认 true） */
  jsonMode?: boolean;
  /** 进度事件展示前缀（如文件路径或批次号） */
  taskLabel?: string;
  /** Associated target file paths (routes concurrent batch events to file cards) */
  filePaths?: string[];
  /** Active UI/output language (defaults to 'en') */
  uiLang?: UiLang;
  onEvent?: (event: AgentInternalEvent) => void | Promise<void>;
}
