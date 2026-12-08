import type { LlmProtocol } from '@deepviewer/shared';
import { AppError } from '../errors.js';
import { createAnthropicClient } from './llm-clients/anthropic.client.js';
import { createOpenAiClient } from './llm-clients/openai.client.js';
import { createOpenAiResponsesClient } from './llm-clients/openai-responses.client.js';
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

/**
 * 所有需要结构化 JSON 输出的任务（pr_summary / file_explanation / pr_review）共用核心循环：
 * 工具循环 + JSON 提取 + 1 次自动修复重试。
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
  const maxToolSteps = provider.maxToolSteps;

  assertNotAborted(signal);
  let finalContent: string | null = null;

  for (let step = 0; step < maxToolSteps; step += 1) {
    assertNotAborted(signal);
    const lastStep = step === maxToolSteps - 1;
    const stepMessages = [...messages];
    if (lastStep && messages[messages.length - 1]?.role === 'tool') {
      stepMessages.push({
        role: 'user',
        content: '工具调用步数已达上限，请立即基于现有信息输出最终 JSON，不要再调用工具。',
      });
    }
    const stepResult = await client.complete({
      baseUrl: provider.baseUrl,
      apiKey: provider.apiKey,
      model: provider.model,
      messages: stepMessages,
      tools: lastStep ? [] : opts.tools,
      temperature: provider.temperature,
      maxTokens: provider.maxTokens,
      extraHeaders: provider.extraHeaders,
      signal,
    });
    inputTokens += stepResult.usage?.inputTokens ?? 0;
    outputTokens += stepResult.usage?.outputTokens ?? 0;

    if (stepResult.toolCalls.length > 0) {
      messages.push({
        role: 'assistant',
        content: stepResult.content,
        toolCalls: stepResult.toolCalls,
      });
      for (const call of stepResult.toolCalls) {
        if (signal.aborted) {
          throw new AppError(499, 'TASK_ABORTED', '任务已被用户中止');
        }
        let argsPreview = '';
        try {
          argsPreview = JSON.stringify(JSON.parse(call.argumentsJson || '{}')).slice(0, 120);
        } catch {
          argsPreview = call.argumentsJson.slice(0, 120);
        }
        await emit(onEvent, { type: 'tool_call', tool: call.name, summary: `${call.name} ${argsPreview}` });
        let resultText: string;
        try {
          resultText = await executeTool(call.name, call.argumentsJson, signal);
        } catch (err) {
          // 工具报错不崩任务，将错误文本作为 tool 结果返回给模型
          resultText = `Tool error: ${(err as Error).message}`;
        }
        messages.push({ role: 'tool', content: resultText, toolCallId: call.id });
      }
      continue;
    }

    // 无工具调用 → 进入 JSON 校验阶段
    finalContent = stepResult.content;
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
    const retryMessages: LlmMessage[] = [
      ...messages,
      { role: 'assistant', content: finalContent },
      {
        role: 'user',
        content: `你的输出未通过格式校验：${attempt.errorDetail}。请仅输出符合要求格式的纯 JSON，不要附加任何解释文字。`,
      },
    ];
    const retry = await client.complete({
      baseUrl: provider.baseUrl,
      apiKey: provider.apiKey,
      model: provider.model,
      messages: retryMessages,
      tools: [],
      temperature: provider.temperature,
      maxTokens: provider.maxTokens,
      extraHeaders: provider.extraHeaders,
      signal,
    });
    inputTokens += retry.usage?.inputTokens ?? 0;
    outputTokens += retry.usage?.outputTokens ?? 0;
    attempt = parseWithSchema(retry.content, schema);
    if (attempt.data === undefined) {
      throw llmFormatError(attempt.errorDetail ?? 'unknown');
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

  for (let step = 0; step < opts.maxToolSteps; step += 1) {
    assertNotAborted(signal);
    const stepResult = await client.complete({
      baseUrl: provider.baseUrl,
      apiKey: provider.apiKey,
      model: provider.model,
      messages,
      tools: opts.tools,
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
    for (const call of stepResult.toolCalls) {
      assertNotAborted(signal);
      await emit(onEvent, { type: 'tool_call', tool: call.name, summary: `${call.name} ${call.argumentsJson.slice(0, 120)}` });
      let resultText: string;
      try {
        resultText = await executeTool(call.name, call.argumentsJson, signal);
      } catch (err) {
        resultText = `Tool error: ${(err as Error).message}`;
      }
      messages.push({ role: 'tool', content: resultText, toolCallId: call.id });
    }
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
import { runFileExplainTask } from './tasks/file-explain.task.js';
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
