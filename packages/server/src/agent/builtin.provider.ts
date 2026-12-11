import type { LlmProtocol } from '@deepviewer/shared';
import { AppError } from '../errors.js';
import { createAnthropicClient } from './llm-clients/anthropic.client.js';
import { createOpenAiClient } from './llm-clients/openai.client.js';
import { createOpenAiResponsesClient } from './llm-clients/openai-responses.client.js';
import { LlmStreamTimeoutError } from './llm-clients/http.js';
import { llmFormatError, parseWithSchema } from './json-repair.js';
import type {
  AgentInternalEvent,
  AgentProvider,
  AgentTaskInput,
  LlmClient,
  LlmMessage,
  ResolvedProviderConfig,
  StructuredLoopOptions,
} from './types.js';

export function createLlmClientFor(protocol: LlmProtocol): LlmClient {
  if (protocol === 'anthropic') return createAnthropicClient();
  if (protocol === 'openai_responses') return createOpenAiResponsesClient();
  return createOpenAiClient();
}

function assertNotAborted(signal: AbortSignal): void {
  if (signal.aborted) {
    throw new AppError(499, 'TASK_ABORTED', '任务已被用户中止');
  }
}

async function emit(
  onEvent: ((event: AgentInternalEvent) => void | Promise<void>) | undefined,
  event: AgentInternalEvent,
): Promise<void> {
  if (onEvent) await onEvent(event);
}

function formatElapsed(startedAt: number): string {
  const sec = (Date.now() - startedAt) / 1000;
  return sec < 10 ? `${sec.toFixed(1)}s` : `${Math.round(sec)}s`;
}

function canonicalToolKey(name: string, argsJson: string): string {
  try {
    const parsed = JSON.parse(argsJson || '{}') as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const sorted = Object.keys(parsed as Record<string, unknown>)
        .sort()
        .reduce<Record<string, unknown>>((acc, k) => {
          acc[k] = (parsed as Record<string, unknown>)[k];
          return acc;
        }, {});
      return `${name}:${JSON.stringify(sorted)}`;
    }
    return `${name}:${JSON.stringify(parsed)}`;
  } catch {
    return `${name}:${argsJson.trim()}`;
  }
}

function previewArgs(argsJson: string): string {
  try {
    return JSON.stringify(JSON.parse(argsJson || '{}')).slice(0, 100);
  } catch {
    return argsJson.slice(0, 100);
  }
}

/**
 * 并行执行同一轮的全部只读工具调用（Promise.all），并按顺序返回 tool 消息：
 * - 同一循环内重复的 (name, canonicalArgs) 直接复用缓存结果，避免模型重复读文件；
 * - 单个工具失败不中断循环，把错误作为 tool 结果返回给模型。
 */
async function executeToolCallsParallel(
  toolCalls: Array<{ id: string; name: string; argumentsJson: string }>,
  executeTool: (name: string, argsJson: string, signal: AbortSignal) => Promise<string>,
  cache: Map<string, Promise<string>>,
  signal: AbortSignal,
  onEvent: ((event: AgentInternalEvent) => void | Promise<void>) | undefined,
): Promise<LlmMessage[]> {
  assertNotAborted(signal);
  if (toolCalls.length === 1) {
    const call = toolCalls[0]!;
    await emit(onEvent, {
      type: 'tool_call',
      tool: call.name,
      summary: `${call.name} ${previewArgs(call.argumentsJson)}`,
    });
  } else {
    const names = toolCalls
      .slice(0, 3)
      .map((c) => `${c.name} ${previewArgs(c.argumentsJson).slice(0, 40)}`)
      .join(' | ');
    const suffix = toolCalls.length > 3 ? ` 等 ${toolCalls.length} 项` : '';
    await emit(onEvent, {
      type: 'tool_call',
      tool: 'parallel_tools',
      summary: `并行 ${toolCalls.length} 项：${names}${suffix}`,
    });
  }

  const results = await Promise.all(
    toolCalls.map(async (call) => {
      assertNotAborted(signal);
      const key = canonicalToolKey(call.name, call.argumentsJson);
      let pending = cache.get(key);
      if (!pending) {
        pending = executeTool(call.name, call.argumentsJson, signal).catch(
          (err) => `Tool error: ${(err as Error).message}`,
        );
        cache.set(key, pending);
      }
      const content = await pending;
      return { role: 'tool' as const, content, toolCallId: call.id };
    }),
  );
  return results;
}

const RECENT_FULL_TOOL_ROUNDS = 2;
const COMPACT_TOOL_RESULT_THRESHOLD = 1_500;
const COMPACT_HEAD_CHARS = 600;
const COMPACT_TAIL_CHARS = 300;

function compactOldToolContent(content: string, roundNumber: number): string {
  if (content.length <= COMPACT_TOOL_RESULT_THRESHOLD) return content;
  const head = content.slice(0, COMPACT_HEAD_CHARS).trimEnd();
  const tail = content.slice(-COMPACT_TAIL_CHARS).trimStart();
  return `${head}\n\n... [已折叠早期第 ${roundNumber} 轮工具输出（原长 ${content.length} 字符，为控制上下文体积仅保留首尾摘录）；如需核实细节可重新调用工具] ...\n\n${tail}`;
}

/**
 * 构造单轮发送给模型的消息快照（不修改原始 messages）：
 * 1. 滚动折叠更早轮次的超长 tool 结果（仅完整保留最近 2 轮），避免多轮查证后上下文滚雪球；
 * 2. 在已执行 ≥2 轮工具或剩余 ≤2 轮工具时，向本轮最后一条 tool 消息追加进度与收敛提示；
 * 3. 在最后一轮（无工具）明确要求立即基于现有证据输出最终纯 JSON。
 */
export function buildStructuredStepMessages(
  messages: LlmMessage[],
  opts: { step: number; maxToolSteps: number; hasTools: boolean },
): LlmMessage[] {
  // 统计每条消息所属的工具调用轮次（1-based）
  let totalToolRounds = 0;
  const roundByMsgIndex = new Map<number, number>();
  for (let i = 0; i < messages.length; i += 1) {
    const msg = messages[i]!;
    if (msg.role === 'assistant' && msg.toolCalls && msg.toolCalls.length > 0) {
      totalToolRounds += 1;
    } else if (msg.role === 'tool' && totalToolRounds > 0) {
      roundByMsgIndex.set(i, totalToolRounds);
    }
  }

  const compactBeforeRound = totalToolRounds - RECENT_FULL_TOOL_ROUNDS;
  const stepMessages: LlmMessage[] = messages.map((msg, idx) => {
    if (msg.role !== 'tool') return msg;
    const roundNumber = roundByMsgIndex.get(idx);
    if (roundNumber === undefined || roundNumber > compactBeforeRound) return msg;
    const compacted = compactOldToolContent(msg.content, roundNumber);
    return compacted === msg.content ? msg : { ...msg, content: compacted };
  });

  const lastStep = opts.step === opts.maxToolSteps - 1;
  const lastIdx = stepMessages.length - 1;
  const endsWithTool = lastIdx >= 0 && stepMessages[lastIdx]!.role === 'tool';

  if (lastStep && endsWithTool) {
    stepMessages.push({
      role: 'user',
      content: '工具调用步数已达上限，请立即基于现有证据精炼收敛并输出最终纯 JSON，不要再调用工具或展开冗长推理。',
    });
    return stepMessages;
  }

  if (opts.hasTools && !lastStep && endsWithTool) {
    const usedToolRounds = opts.step;
    const maxToolRounds = Math.max(1, opts.maxToolSteps - 1);
    const remainingToolRounds = Math.max(0, maxToolRounds - usedToolRounds);
    if (remainingToolRounds > 0 && (usedToolRounds >= 2 || remainingToolRounds <= 2)) {
      const nudge =
        remainingToolRounds === 1
          ? `[审阅进度提示：已完成 ${usedToolRounds}/${maxToolRounds} 轮工具查证（仅剩最后 1 轮工具调用）。若核心问题与代码证据已基本明确，请直接输出最终 JSON；若确有最后一个关键点待核实，请合并在下一轮一次查清。]`
          : `[审阅进度提示：已完成 ${usedToolRounds}/${maxToolRounds} 轮工具查证（剩余 ${remainingToolRounds} 轮）。大部分文件在 2–4 轮内即可收敛：若核心问题与代码证据已核实（或确认无实质问题），请立即停止探索并直接输出最终 JSON，避免做边缘发散搜索。]`;
      stepMessages.push({ role: 'user', content: nudge });
    }
  }

  return stepMessages;
}

/**
 * 所有需要结构化 JSON 输出的任务（pr_summary / file_explanation / pr_review）共用核心循环：
 * 并行只读工具循环 + 工具去重缓存 + 早期结果滚动折叠 + 步数收敛提示 + JSON 提取与修复重试。
 */
export async function runStructuredAgentLoop<T>(
  opts: StructuredLoopOptions<T>,
): Promise<{ data: T; usage: { inputTokens: number; outputTokens: number } }> {
  const { client, provider, schema, executeTool, signal, onEvent } = opts;
  const messages: LlmMessage[] = [
    { role: 'system', content: opts.systemPrompt },
    { role: 'user', content: opts.userPrompt },
  ];
  let inputTokens = 0;
  let outputTokens = 0;
  const hasTools = opts.tools.length > 0;
  const maxToolSteps = hasTools ? Math.max(1, opts.maxSteps ?? provider.maxToolSteps) : 1;
  // 仅在显式要求时启用 json_object（GLM/DeepSeek/vLLM 等推理模型开启 response_format 易出现 content 为空或截断）
  const allowJsonMode = opts.jsonMode === true;
  const toolCache = new Map<string, Promise<string>>();
  const startedAt = Date.now();
  const labelPrefix = opts.taskLabel ? `${opts.taskLabel} · ` : '';

  assertNotAborted(signal);
  let finalContent: string | null = null;
  let finalFinishReason: string | undefined;

  for (let step = 0; step < maxToolSteps; step += 1) {
    assertNotAborted(signal);
    const lastStep = step === maxToolSteps - 1;
    const stepTools = lastStep ? [] : opts.tools;
    const stepMessages = buildStructuredStepMessages(messages, {
      step,
      maxToolSteps,
      hasTools,
    });
    if (step > 0 || opts.taskLabel) {
      await emit(onEvent, {
        type: 'progress',
        stage: 'llm',
        message: `${labelPrefix}第 ${step + 1} 轮推理中${step > 0 ? `（已耗时 ${formatElapsed(startedAt)}）` : '…'}`,
      });
    }
    // 全程使用 stream: true 保持长连接活跃；仅静默空闲断连/流读取异常自动重连重试 1 次，单轮总耗时超限不空转重跑
    let lastHeartbeatAt = 0;
    const invokeStep = () =>
      client.complete({
        baseUrl: provider.baseUrl,
        apiKey: provider.apiKey,
        model: provider.model,
        messages: stepMessages,
        tools: stepTools,
        jsonMode: allowJsonMode && stepTools.length === 0,
        stream: true,
        temperature: provider.temperature,
        maxTokens: provider.maxTokens,
        extraHeaders: provider.extraHeaders,
        signal,
        onActivity: (chars, channel) => {
          const now = Date.now();
          if (now - lastHeartbeatAt < 2_500) return;
          lastHeartbeatAt = now;
          const size = chars >= 1000 ? `${(chars / 1000).toFixed(1)}K` : `${chars}`;
          const verb = channel === 'reasoning' ? '思考中' : '生成中';
          void emit(onEvent, {
            type: 'progress',
            stage: 'llm',
            message: `${labelPrefix}第 ${step + 1} 轮${verb} · 已接收 ${size} 字符（${formatElapsed(startedAt)}）`,
          });
        },
      });

    let stepResult;
    try {
      stepResult = await invokeStep();
    } catch (err) {
      if (err instanceof LlmStreamTimeoutError && err.retryable && !signal.aborted) {
        console.warn(
          `[DeepViewer] Stream interrupted on step ${step + 1} (${err.reason}), retrying once: ${err.message}`,
        );
        await emit(onEvent, {
          type: 'progress',
          stage: 'llm',
          message: `${labelPrefix}第 ${step + 1} 轮连接空闲中断，正在自动重连重试…`,
        });
        lastHeartbeatAt = 0;
        stepResult = await invokeStep();
      } else {
        throw err;
      }
    }
    inputTokens += stepResult.usage?.inputTokens ?? 0;
    outputTokens += stepResult.usage?.outputTokens ?? 0;

    if (stepResult.toolCalls.length > 0) {
      messages.push({
        role: 'assistant',
        content: stepResult.content,
        toolCalls: stepResult.toolCalls,
      });
      const toolMessages = await executeToolCallsParallel(
        stepResult.toolCalls,
        executeTool,
        toolCache,
        signal,
        onEvent,
      );
      messages.push(...toolMessages);
      continue;
    }

    // 无工具调用 → 进入 JSON 校验阶段
    finalContent = stepResult.content;
    finalFinishReason = stepResult.finishReason;
    break;
  }

  if (finalContent === null) {
    throw new AppError(
      502,
      'LLM_API_ERROR',
      `模型在 ${maxToolSteps} 步内未输出最终 JSON（一直处于工具调用状态）`,
    );
  }

  // JSON 提取与校验 + 最多 1 次自动修复重试
  let attempt = parseWithSchema(finalContent, schema);
  if (attempt.data === undefined) {
    assertNotAborted(signal);
    const truncatedByLength = finalFinishReason === 'length';
    const isEmpty = finalContent.trim().length === 0;
    const repairPrompt = truncatedByLength
      ? '你的上一次输出达到最大 Token 上限被截断，导致 JSON 未闭合。请显著精简每条描述字数，确保完整输出闭合的纯 JSON，不要附加解释文字。'
      : isEmpty
        ? '你的上一次回复内容为空。请直接输出符合要求格式的纯 JSON，不要附加任何解释文字。'
        : `你的输出未通过格式校验：${attempt.errorDetail}。请仅输出符合要求格式的纯 JSON，不要附加任何解释文字。`;

    const baseRepairMessages = buildStructuredStepMessages(messages, {
      step: maxToolSteps - 1,
      maxToolSteps,
      hasTools: false,
    }).filter((m, idx, arr) => !(idx === arr.length - 1 && m.role === 'user' && m.content.includes('工具调用步数已达上限')));

    const retryMessages: LlmMessage[] = isEmpty
      ? [...baseRepairMessages, { role: 'user', content: repairPrompt }]
      : [
          ...baseRepairMessages,
          { role: 'assistant', content: finalContent },
          { role: 'user', content: repairPrompt },
        ];
    const retry = await client.complete({
      baseUrl: provider.baseUrl,
      apiKey: provider.apiKey,
      model: provider.model,
      messages: retryMessages,
      tools: [],
      jsonMode: false,
      stream: true,
      temperature: provider.temperature,
      maxTokens: provider.maxTokens,
      extraHeaders: provider.extraHeaders,
      signal,
    });
    inputTokens += retry.usage?.inputTokens ?? 0;
    outputTokens += retry.usage?.outputTokens ?? 0;
    attempt = parseWithSchema(retry.content, schema);
    if (attempt.data === undefined) {
      const reasonTag = retry.finishReason === 'length'
        ? '（输出被 max_tokens 截断，可在设置页适当调大 maxTokens）'
        : retry.content.trim().length === 0
          ? '（模型返回内容为空）'
          : '';
      console.warn(
        `[DeepViewer] JSON format validation failed (model=${provider.model}, finishReason=${retry.finishReason ?? finalFinishReason ?? 'unknown'}, len=${retry.content.length}):`,
        retry.content.slice(0, 300),
      );
      throw llmFormatError(`${attempt.errorDetail ?? 'unknown'}${reasonTag}`);
    }
  }
  const finalData: T = attempt.data;

  await emit(onEvent, { type: 'usage', inputTokens, outputTokens });
  return { data: finalData, usage: { inputTokens, outputTokens } };
}

export interface StreamingLoopOptions {
  client: LlmClient;
  provider: ResolvedProviderConfig;
  systemPrompt: string;
  messages: LlmMessage[];
  tools: StructuredLoopOptions<unknown>['tools'];
  executeTool: (name: string, argsJson: string, signal: AbortSignal) => Promise<string>;
  signal: AbortSignal;
  maxToolSteps: number;
  onEvent?: (event: AgentInternalEvent) => void | Promise<void>;
}

/**
 * 流式工具循环（comment_discuss / review_summary 用）：
 * text_delta 实时推送；多轮工具调用后输出自然语言最终回复。
 */
export async function runStreamingToolLoop(
  opts: StreamingLoopOptions,
): Promise<{ content: string; usage: { inputTokens: number; outputTokens: number } }> {
  const { client, provider, executeTool, signal, onEvent } = opts;
  const messages: LlmMessage[] = [
    { role: 'system', content: opts.systemPrompt },
    ...opts.messages,
  ];
  let inputTokens = 0;
  let outputTokens = 0;
  let finalContent = '';
  const toolCache = new Map<string, Promise<string>>();

  for (let step = 0; step < opts.maxToolSteps; step += 1) {
    assertNotAborted(signal);
    const lastStep = step === opts.maxToolSteps - 1;
    const stepResult = await client.complete({
      baseUrl: provider.baseUrl,
      apiKey: provider.apiKey,
      model: provider.model,
      messages,
      tools: lastStep ? [] : opts.tools,
      temperature: provider.temperature,
      maxTokens: provider.maxTokens,
      extraHeaders: provider.extraHeaders,
      signal,
      stream: true,
      onDelta: (delta) => {
        finalContent += delta;
        void onEvent?.({ type: 'text_delta', delta });
      },
    });
    inputTokens += stepResult.usage?.inputTokens ?? 0;
    outputTokens += stepResult.usage?.outputTokens ?? 0;

    if (stepResult.toolCalls.length === 0) {
      // 流式模式下 finalContent 已通过 onDelta 累积；非流式兜底取 content
      if (!finalContent) finalContent = stepResult.content;
      break;
    }

    // 若模型先输出了一段文本再调用工具，保留已推送文本并用换行衔接后续输出
    if (stepResult.content && !finalContent.endsWith(stepResult.content)) {
      finalContent += stepResult.content;
      void onEvent?.({ type: 'text_delta', delta: stepResult.content });
    }
    finalContent += '\n';

    messages.push({
      role: 'assistant',
      content: stepResult.content,
      toolCalls: stepResult.toolCalls,
    });
    const toolMessages = await executeToolCallsParallel(
      stepResult.toolCalls,
      executeTool,
      toolCache,
      signal,
      onEvent,
    );
    messages.push(...toolMessages);
  }

  await emit(onEvent, { type: 'usage', inputTokens, outputTokens });
  return { content: finalContent, usage: { inputTokens, outputTokens } };
}

/** 把事件回调驱动包装成 AsyncIterable */
export function eventsToAsyncIterable<T>(
  drive: (emit: (event: T) => void) => Promise<void>,
): AsyncIterable<T> {
  const queue: T[] = [];
  let resolveNext: (() => void) | null = null;
  let done = false;
  let error: unknown = undefined;

  const emit = (event: T) => {
    queue.push(event);
    resolveNext?.();
    resolveNext = null;
  };
  void drive(emit).then(
    () => {
      done = true;
      resolveNext?.();
      resolveNext = null;
    },
    (err) => {
      error = err;
      done = true;
      resolveNext?.();
      resolveNext = null;
    },
  );

  return (async function* () {
    for (;;) {
      if (queue.length > 0) {
        yield queue.shift()!;
        continue;
      }
      if (done) {
        if (error !== undefined) throw error;
        return;
      }
      await new Promise<void>((resolve) => {
        resolveNext = resolve;
      });
    }
  })();
}

// ---------- Provider 实现（具体任务编排见 tasks/*.task.ts） ----------

import { runPrSummaryTask } from './tasks/pr-summary.task.js';
import { runFileExplainTask, runBatchNonBusinessExplainTask } from './tasks/file-explain.task.js';
import { runPrReviewTask } from './tasks/pr-review.task.js';
import { runCommentDiscussTask } from './tasks/comment-discuss.task.js';
import { runReviewSummaryTask } from './tasks/review-summary.task.js';

export const builtinLlmAgentProvider: AgentProvider = {
  kind: 'builtin_llm',
  runTask(providerConfig: ResolvedProviderConfig, input: AgentTaskInput, signal: AbortSignal) {
    return eventsToAsyncIterable<AgentInternalEvent>(async (emit) => {
      switch (input.kind) {
        case 'pr_summary':
          await runPrSummaryTask(providerConfig, input, signal, emit);
          break;
        case 'file_explanation':
          await runFileExplainTask(providerConfig, input, signal, emit);
          break;
        case 'file_explanation_batch':
          await runBatchNonBusinessExplainTask(providerConfig, input, signal, emit);
          break;
        case 'pr_review':
          await runPrReviewTask(providerConfig, input, signal, emit);
          break;
        case 'comment_discuss':
          await runCommentDiscussTask(providerConfig, input, signal, emit);
          break;
        case 'review_summary':
          await runReviewSummaryTask(providerConfig, input, signal, emit);
          break;
        default: {
          const exhaustive: never = input;
          throw new AppError(400, 'VALIDATION_ERROR', `未知任务类型: ${JSON.stringify(exhaustive)}`);
        }
      }
    });
  },
};
