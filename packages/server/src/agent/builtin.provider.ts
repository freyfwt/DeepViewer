import type { FileReviewTrace, LlmProtocol, UiLang } from '@deepviewer/shared';
import { AppError } from '../errors.js';
import { createAnthropicClient } from './llm-clients/anthropic.client.js';
import { createOpenAiClient } from './llm-clients/openai.client.js';
import { createOpenAiResponsesClient } from './llm-clients/openai-responses.client.js';
import {
  hasReasoningRepetition,
  LlmStreamTimeoutError,
  SALVAGE_STEP_TIMEOUT_MS,
} from './llm-clients/http.js';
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
    throw new AppError(499, 'TASK_ABORTED', 'Task aborted by user');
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

/** Format tool call arguments into a concise human-readable summary (instead of raw JSON) */
export function formatToolCallSummary(name: string, argsJson: string, uiLang: UiLang = 'en'): string {
  const isZh = uiLang === 'zh';
  let args: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(argsJson || '{}') as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      args = parsed as Record<string, unknown>;
    }
  } catch {
    return `${name} ${previewArgs(argsJson)}`;
  }
  const str = (key: string) => (typeof args[key] === 'string' ? (args[key] as string).trim() : '');
  const num = (key: string) => (typeof args[key] === 'number' && Number.isFinite(args[key]) ? (args[key] as number) : null);

  if (name === 'read_file') {
    const p = str('path');
    const s = num('startLine');
    const e = num('endLine');
    const range = s !== null || e !== null ? `:${s ?? 1}-${e ?? ''}` : '';
    if (isZh) return p ? `读取 ${p}${range}` : `读取文件 ${previewArgs(argsJson)}`;
    const enRange = s !== null || e !== null ? ` (lines ${s ?? 1}-${e ?? ''})` : '';
    return p ? `Read ${p}${enRange}` : `Read file ${previewArgs(argsJson)}`;
  }
  if (name === 'search_code') {
    const q = str('query');
    const dir = str('path') || str('dir') || str('glob');
    if (q) {
      if (isZh) return dir ? `搜索 "${q}"（${dir}）` : `搜索 "${q}"`;
      return dir ? `Search "${q}" in ${dir}` : `Search "${q}"`;
    }
  }
  if (name === 'git_show_base') {
    const p = str('path');
    if (p) return isZh ? `对比基线 ${p}` : `Git base ${p}`;
  }
  if (name === 'git_blame') {
    const p = str('path');
    const s = num('startLine');
    const e = num('endLine');
    const range = s !== null ? `:${s}-${e ?? s}` : '';
    if (p) return isZh ? `查看 Blame ${p}${range}` : `Git blame ${p}${range}`;
  }
  if (name === 'list_dir') {
    const p = str('path') || '.';
    return isZh ? `查看目录 ${p}` : `List dir ${p}`;
  }
  if (name === 'get_pr_diff_stat') {
    const p = str('pathPrefix');
    if (isZh) return p ? `查看变更统计（${p}）` : '查看全仓 PR 变更统计';
    return p ? `PR diff stat (${p})` : 'PR diff stat';
  }
  if (name === 'read_diff_hunks') {
    const p = str('path');
    const indices = Array.isArray(args['hunkIndices'])
      ? (args['hunkIndices'] as unknown[]).filter((n) => typeof n === 'number').slice(0, 6)
      : [];
    const suffix = indices.length > 0 ? ` #${indices.join(',')}` : '';
    if (isZh) return p ? `拉取 Diff ${p}${suffix}` : `拉取 Diff ${previewArgs(argsJson)}`;
    return p ? `Read diff ${p}${suffix}` : `Read diff ${previewArgs(argsJson)}`;
  }
  return `${name} ${previewArgs(argsJson)}`;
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
  filePaths?: string[],
  recordedToolCalls?: string[],
  uiLang: UiLang = 'en',
): Promise<LlmMessage[]> {
  assertNotAborted(signal);
  for (const call of toolCalls) {
    const summary = formatToolCallSummary(call.name, call.argumentsJson, uiLang);
    if (recordedToolCalls && recordedToolCalls.length < 30) {
      recordedToolCalls.push(summary);
    }
    await emit(onEvent, {
      type: 'tool_call',
      tool: call.name,
      summary,
      ...(filePaths ? { filePaths } : {}),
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
        if (cache.size >= MAX_SHARED_TOOL_CACHE_ENTRIES) {
          const firstKey = cache.keys().next().value;
          if (firstKey !== undefined) cache.delete(firstKey);
        }
        cache.set(key, pending);
      }
      const content = await pending;
      return { role: 'tool' as const, content, toolCallId: call.id };
    }),
  );
  return results;
}

export const DEFAULT_TOOL_STEP_MAX_TOKENS = 16_384;
export const DEFAULT_FINAL_STEP_MAX_TOKENS = 24_576;
export const DEFAULT_SALVAGE_MAX_TOKENS = 16_384;
export const DEFAULT_SALVAGE_REASONING_MAX_CHARS = 32_000;
export const MAX_SHARED_TOOL_CACHE_ENTRIES = 300;

export interface ErrorWithReviewTrace extends Error {
  reviewTrace?: FileReviewTrace;
}

export function extractErrorReviewTrace(err: unknown): FileReviewTrace | null {
  if (err && typeof err === 'object' && 'reviewTrace' in err) {
    const trace = (err as ErrorWithReviewTrace).reviewTrace;
    if (trace) return trace;
  }
  return null;
}

/** 构造工具轮次收敛提示文本（仅在已执行 ≥2 轮或剩余 ≤2 轮工具时返回） */
export function buildToolRoundNudge(opts: {
  usedToolRounds: number;
  maxToolRounds: number;
  uiLang?: UiLang;
}): string | null {
  const { usedToolRounds, maxToolRounds } = opts;
  const remainingToolRounds = Math.max(0, maxToolRounds - usedToolRounds);
  if (remainingToolRounds <= 0 || (usedToolRounds < 2 && remainingToolRounds > 2)) return null;
  const isZh = opts.uiLang === 'zh';
  if (isZh) {
    return remainingToolRounds === 1
      ? `[审阅进度提示：已完成 ${usedToolRounds}/${maxToolRounds} 轮工具查证（仅剩最后 1 轮工具调用）。若核心问题与代码证据已基本明确，请直接输出最终 JSON；若确有最后一个关键点待核实，请合并在下一轮一次查清。]`
      : `[审阅进度提示：已完成 ${usedToolRounds}/${maxToolRounds} 轮工具查证（剩余 ${remainingToolRounds} 轮）。大部分文件在 2–4 轮内即可收敛：若核心问题与代码证据已核实（或确认无实质问题），请立即停止探索并直接输出最终 JSON，避免做边缘发散搜索。]`;
  }
  return remainingToolRounds === 1
    ? `[Progress note: completed ${usedToolRounds}/${maxToolRounds} tool rounds (1 tool round remaining). If the core findings and code evidence are clear, output the final JSON now; otherwise batch any final verification into the next round.]`
    : `[Progress note: completed ${usedToolRounds}/${maxToolRounds} tool rounds (${remainingToolRounds} rounds remaining). Most files converge within 2-4 rounds: once key findings are verified (or confirmed clean), stop exploring and output the final JSON immediately.]`;
}

/**
 * 将进度提示持久化附加到本轮最后一条 tool 消息尾部：
 * - 严格保持 messages Append-Only（不再每轮临时插删 user 消息），最大化跨轮 KV-Cache 前缀命中；
 * - 避免在工具调用链中插入合成 role:'user' 轮次而打断推理模型的 interleaved thinking。
 */
export function appendToolRoundNudge(
  toolMessages: LlmMessage[],
  opts: { usedToolRounds: number; maxToolRounds: number; uiLang?: UiLang },
): LlmMessage[] {
  if (toolMessages.length === 0) return toolMessages;
  const nudge = buildToolRoundNudge(opts);
  if (!nudge) return toolMessages;
  const copy = [...toolMessages];
  const last = copy[copy.length - 1]!;
  copy[copy.length - 1] = {
    ...last,
    content: last.content ? `${last.content}\n\n${nudge}` : nudge,
  };
  return copy;
}

/**
 * 构造单轮发送给模型的消息快照（严格 Append-Only 前缀，绝不篡改历史 tool 消息以最大化命中 Prompt/KV-Cache）：
 * - 中间轮次进度提示已持久化在对应 tool 消息尾部，这里不再临时插入/移除 user 消息；
 * - 仅在最后一轮（无工具）明确要求立即基于现有证据输出最终纯 JSON。
 */
export function buildStructuredStepMessages(
  messages: LlmMessage[],
  opts: { step: number; maxToolSteps: number; hasTools: boolean; uiLang?: UiLang },
): LlmMessage[] {
  const isZh = opts.uiLang === 'zh';
  const stepMessages: LlmMessage[] = [...messages];
  const lastStep = opts.step === opts.maxToolSteps - 1;
  const lastIdx = stepMessages.length - 1;
  const endsWithTool = lastIdx >= 0 && stepMessages[lastIdx]!.role === 'tool';

  if (lastStep && endsWithTool) {
    stepMessages.push({
      role: 'user',
      content: isZh
        ? '工具调用步数已达上限，请立即基于现有证据精炼收敛并输出最终纯 JSON，不要再调用工具或展开冗长推理。'
        : 'Tool step budget reached. Immediately synthesize the existing evidence and output the final raw JSON only without further tool calls or lengthy reasoning.',
    });
  }

  return stepMessages;
}

/**
 * 所有需要结构化 JSON 输出的任务（pr_summary / file_explanation / pr_review）共用核心循环：
 * 并行只读工具循环 + 工具去重缓存 + Append-Only 前缀缓存 + reasoning_content 回传 + 步数收敛提示 + JSON 修复重试。
 */
export async function runStructuredAgentLoop<T>(
  opts: StructuredLoopOptions<T>,
): Promise<{
  data: T;
  usage: { inputTokens: number; outputTokens: number };
  trace: FileReviewTrace;
}> {
  const { client, provider, schema, executeTool, signal, onEvent } = opts;
  const uiLang: UiLang = opts.uiLang ?? 'en';
  const isZh = uiLang === 'zh';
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
  const toolCache = opts.sharedToolCache ?? new Map<string, Promise<string>>();
  // OpenAI / Responses 支持按任务直接透传 reasoning_effort（如 fast/triage/salvage 传 'low'，
  // 避免 GLM-5.3-Flash 等默认 max 思考模型超长空转；不支持的网关会在 400 时自动剥离并缓存）。
  // Anthropic 传入 reasoningEffort 会显式开启 thinking，故普通轮仅在 Provider 配置时启用，salvage 显式禁用。
  const isAnthropic = provider.protocol === 'anthropic';
  const effectiveReasoningEffort = isAnthropic
    ? provider.reasoningEffort
      ? (opts.reasoningEffort ?? provider.reasoningEffort)
      : undefined
    : (opts.reasoningEffort ?? provider.reasoningEffort ?? undefined);
  const effectiveSalvageReasoningEffort = isAnthropic
    ? undefined
    : (opts.salvageReasoningEffort ?? 'low');
  const effectiveSalvageReasoningMaxChars = opts.salvageReasoningMaxChars ?? DEFAULT_SALVAGE_REASONING_MAX_CHARS;
  const effectiveSalvageTimeoutMs = opts.salvageTimeoutMs ?? SALVAGE_STEP_TIMEOUT_MS;
  const startedAt = Date.now();
  const labelPrefix = opts.taskLabel ? `${opts.taskLabel} · ` : '';
  const recordedToolCalls: string[] = [];
  let stepsUsed = 0;
  let latestStepReasoning = '';
  let lastStepChars = 0;
  let lastStepReasoning = '';
  let salvageAttempted = false;

  const attachFailureTrace = (err: unknown): unknown => {
    if (signal.aborted || !(err instanceof Error)) return err;
    const rawThinking = (lastStepReasoning || latestStepReasoning).trim();
    const header = `[Failed at step ${stepsUsed}/${maxToolSteps}, received ${lastStepChars} chars${salvageAttempted ? ', salvage attempted' : ''}]`;
    const thinkingPreview = rawThinking ? `${header}\n${rawThinking}`.slice(0, 1_500) : header;
    const failureTrace: FileReviewTrace = {
      steps: stepsUsed,
      durationMs: Math.max(0, Date.now() - startedAt),
      toolCalls: [...recordedToolCalls],
      thinkingPreview,
    };
    (err as ErrorWithReviewTrace).reviewTrace = failureTrace;
    console.warn(
      `[DeepViewer][Agent] failed label=${opts.taskLabel ?? '-'} step=${stepsUsed}/${maxToolSteps} duration=${formatElapsed(startedAt)} tools=${recordedToolCalls.length} stepChars=${lastStepChars} salvage=${salvageAttempted} reason=${err.message}`,
    );
    return err;
  };

  const makeStreamCallbacks = (stepNumber: number) => {
    let lastHeartbeatAt = 0;
    let reasoningBuf = '';
    let lastReasoningFlushAt = 0;
    let reasoningResetPending = true;
    let currentStepReasoning = '';
    let stepChars = 0;
    const flushReasoning = (force = false) => {
      if (!reasoningBuf) return;
      const now = Date.now();
      if (!force && now - lastReasoningFlushAt < 250 && reasoningBuf.length < 120) return;
      const chunk = reasoningBuf;
      reasoningBuf = '';
      lastReasoningFlushAt = now;
      const reset = reasoningResetPending;
      reasoningResetPending = false;
      void emit(onEvent, {
        type: 'reasoning_delta',
        delta: chunk,
        step: stepNumber,
        ...(opts.filePaths ? { filePaths: opts.filePaths } : {}),
        ...(reset ? { reset: true } : {}),
      });
    };
    return {
      flushReasoning,
      getReasoning: () => currentStepReasoning,
      getChars: () => stepChars,
      onReasoningDelta: (delta: string) => {
        stepChars += delta.length;
        lastStepChars = Math.max(lastStepChars, stepChars);
        currentStepReasoning = `${currentStepReasoning}${delta}`.slice(-2_400);
        lastStepReasoning = currentStepReasoning;
        reasoningBuf += delta;
        flushReasoning(false);
      },
      onActivity: (chars: number, channel: 'content' | 'reasoning') => {
        stepChars = Math.max(stepChars, chars);
        lastStepChars = Math.max(lastStepChars, stepChars);
        const now = Date.now();
        if (now - lastHeartbeatAt < 2_500) return;
        lastHeartbeatAt = now;
        const size = chars >= 1000 ? `${(chars / 1000).toFixed(1)}K` : `${chars}`;
        const verb = isZh
          ? channel === 'reasoning'
            ? '思考中'
            : '生成中'
          : channel === 'reasoning'
            ? 'thinking'
            : 'generating';
        void emit(onEvent, {
          type: 'progress',
          stage: 'llm_heartbeat',
          message: isZh
            ? `${labelPrefix}第 ${stepNumber}/${maxToolSteps} 轮${verb} · 已接收 ${size} 字符（${formatElapsed(startedAt)}）`
            : `${labelPrefix}Step ${stepNumber}/${maxToolSteps}: ${verb} · ${size} chars received (${formatElapsed(startedAt)})`,
          ...(opts.filePaths ? { filePaths: opts.filePaths } : {}),
        });
      },
    };
  };

  type SalvageReason = 'timeout' | 'runaway_reasoning' | 'length_tool_call' | 'length_empty';
  const runSalvageFinalize = async (reason: SalvageReason) => {
    salvageAttempted = true;
    const reasonLabelZh: Record<SalvageReason, string> = {
      timeout: '单轮流式响应超时',
      runaway_reasoning: '思考过长或出现重复循环',
      length_tool_call: '工具调用阶段触达 Token 上限',
      length_empty: '思考耗尽 Token 上限未输出正文',
    };
    const reasonLabelEn: Record<SalvageReason, string> = {
      timeout: 'step timed out',
      runaway_reasoning: 'excessive or repetitive reasoning detected',
      length_tool_call: 'tool call truncated by max_tokens',
      length_empty: 'reasoning exhausted max_tokens before emitting output',
    };
    console.warn(
      `[DeepViewer][Agent] triggering salvage finalize label=${opts.taskLabel ?? '-'} step=${stepsUsed}/${maxToolSteps} reason=${reason} stepChars=${lastStepChars}`,
    );
    await emit(onEvent, {
      type: 'progress',
      stage: 'llm_salvage',
      message: isZh
        ? `${labelPrefix}${reasonLabelZh[reason]}，正在基于已有证据强制收敛输出 JSON…`
        : `${labelPrefix}${reasonLabelEn[reason]}; forcing concise JSON finalization from gathered evidence...`,
      ...(opts.filePaths ? { filePaths: opts.filePaths } : {}),
    });
    const priorNotesRaw = reason === 'timeout' ? lastStepReasoning.trim() : '';
    const priorNotes =
      priorNotesRaw.length >= 200 && !hasReasoningRepetition(priorNotesRaw)
        ? priorNotesRaw.slice(-1_800)
        : '';
    const priorNotesBlock = priorNotes
      ? isZh
        ? `\n\n参考上一轮中断前的末尾分析摘录（请勿从零重复推导，直接基于以下已有结论与上方代码输出最终 JSON）：\n---\n${priorNotes}\n---`
        : `\n\nExcerpt of your concluding analysis right before timeout (do NOT re-derive from scratch; synthesize directly into final JSON):\n---\n${priorNotes}\n---`
      : '';
    const salvagePrompt = isZh
      ? `上一轮因${reasonLabelZh[reason]}未能输出最终结果。请跳过冗长推导与重复验算，仅基于上下文与已获取的代码证据，立即直接输出精简且闭合的纯 JSON，不要附加额外解释文字。${priorNotesBlock}`
      : `The previous step failed (${reasonLabelEn[reason]}) before emitting the final output. Skip lengthy re-derivation and immediately output concise, valid raw JSON matching the required schema based strictly on the existing context and gathered evidence.${priorNotesBlock}`;
    const cb = makeStreamCallbacks(stepsUsed);
    try {
      const res = await client.complete({
        baseUrl: provider.baseUrl,
        apiKey: provider.apiKey,
        model: provider.model,
        messages: [...messages, { role: 'user', content: salvagePrompt }],
        tools: [],
        jsonMode: false,
        stream: true,
        temperature: provider.temperature,
        maxTokens: Math.min(provider.maxTokens, DEFAULT_SALVAGE_MAX_TOKENS),
        stepTimeoutMs: effectiveSalvageTimeoutMs,
        reasoningMaxChars: effectiveSalvageReasoningMaxChars,
        reasoningEffort: effectiveSalvageReasoningEffort,
        disableThinking: true,
        extraHeaders: provider.extraHeaders,
        signal,
        onReasoningDelta: cb.onReasoningDelta,
        onActivity: cb.onActivity,
      });
      cb.flushReasoning(true);
      if (cb.getReasoning().trim()) latestStepReasoning = cb.getReasoning().trim();
      inputTokens += res.usage?.inputTokens ?? 0;
      outputTokens += res.usage?.outputTokens ?? 0;
      return res;
    } catch (salvageErr) {
      throw attachFailureTrace(salvageErr);
    }
  };

  assertNotAborted(signal);
  let finalContent: string | null = null;
  let finalFinishReason: string | undefined;

  for (let step = 0; step < maxToolSteps; step += 1) {
    assertNotAborted(signal);
    stepsUsed = step + 1;
    const lastStep = step === maxToolSteps - 1;
    const stepTools = lastStep ? [] : opts.tools;
    const stepMaxTokens =
      stepTools.length > 0
        ? Math.min(provider.maxTokens, opts.toolStepMaxTokens ?? DEFAULT_TOOL_STEP_MAX_TOKENS)
        : Math.min(provider.maxTokens, opts.finalStepMaxTokens ?? DEFAULT_FINAL_STEP_MAX_TOKENS);
    const stepMessages = buildStructuredStepMessages(messages, {
      step,
      maxToolSteps,
      hasTools,
      uiLang,
    });
    if (step > 0 || opts.taskLabel) {
      await emit(onEvent, {
        type: 'progress',
        stage: 'llm_step',
        message: isZh
          ? `${labelPrefix}第 ${step + 1}/${maxToolSteps} 轮推理中${step > 0 ? `（已耗时 ${formatElapsed(startedAt)}）` : '…'}`
          : `${labelPrefix}Step ${step + 1}/${maxToolSteps}: reasoning${step > 0 ? ` (${formatElapsed(startedAt)} elapsed)` : '...'}`,
        ...(opts.filePaths ? { filePaths: opts.filePaths } : {}),
      });
    }
    let cb = makeStreamCallbacks(step + 1);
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
        maxTokens: stepMaxTokens,
        stepTimeoutMs: opts.stepTimeoutMs,
        reasoningMaxChars: opts.reasoningMaxChars,
        reasoningEffort: effectiveReasoningEffort,
        extraHeaders: provider.extraHeaders,
        signal,
        onReasoningDelta: cb.onReasoningDelta,
        onActivity: cb.onActivity,
      });

    let stepResult;
    try {
      lastStepChars = 0;
      lastStepReasoning = '';
      stepResult = await invokeStep();
      cb.flushReasoning(true);
    } catch (err) {
      if (err instanceof LlmStreamTimeoutError && err.retryable && !signal.aborted) {
        console.warn(
          `[DeepViewer] Stream interrupted on step ${step + 1} (${err.reason}), retrying once: ${err.message}`,
        );
        await emit(onEvent, {
          type: 'progress',
          stage: 'llm_step',
          message: isZh
            ? `${labelPrefix}第 ${step + 1}/${maxToolSteps} 轮连接空闲中断，正在自动重连重试…`
            : `${labelPrefix}Step ${step + 1}/${maxToolSteps}: stream idle timeout, reconnecting and retrying...`,
          ...(opts.filePaths ? { filePaths: opts.filePaths } : {}),
        });
        cb = makeStreamCallbacks(step + 1);
        lastStepChars = 0;
        lastStepReasoning = '';
        try {
          stepResult = await invokeStep();
          cb.flushReasoning(true);
        } catch (retryErr) {
          throw attachFailureTrace(retryErr);
        }
      } else if (err instanceof LlmStreamTimeoutError && !err.retryable && !salvageAttempted && !signal.aborted) {
        const hasStreamingActivity = step > 0 || cb.getChars() >= 200 || cb.getReasoning().length > 0;
        if (err.reason === 'runaway_reasoning' || hasStreamingActivity) {
          const salvaged = await runSalvageFinalize(
            err.reason === 'runaway_reasoning' ? 'runaway_reasoning' : 'timeout',
          );
          finalContent = salvaged.content;
          finalFinishReason = salvaged.finishReason;
          break;
        }
        throw attachFailureTrace(err);
      } else {
        throw attachFailureTrace(err);
      }
    }
    if (cb.getReasoning().trim()) {
      latestStepReasoning = cb.getReasoning().trim();
    }
    inputTokens += stepResult.usage?.inputTokens ?? 0;
    outputTokens += stepResult.usage?.outputTokens ?? 0;

    if (stepResult.toolCalls.length > 0) {
      // 若在 tool_calls 生成阶段撞到 max_tokens，切勿把巨量残缺思考与断尾参数塞进下一轮，直接干净收口
      if (stepResult.finishReason === 'length' && !salvageAttempted) {
        const salvaged = await runSalvageFinalize('length_tool_call');
        finalContent = salvaged.content;
        finalFinishReason = salvaged.finishReason;
        break;
      }
      messages.push({
        role: 'assistant',
        content: stepResult.content,
        ...(stepResult.reasoningContent ? { reasoningContent: stepResult.reasoningContent } : {}),
        toolCalls: stepResult.toolCalls,
      });
      const rawToolMessages = await executeToolCallsParallel(
        stepResult.toolCalls,
        executeTool,
        toolCache,
        signal,
        onEvent,
        opts.filePaths,
        recordedToolCalls,
        uiLang,
      );
      const nudgedToolMessages = appendToolRoundNudge(rawToolMessages, {
        usedToolRounds: step + 1,
        maxToolRounds: Math.max(1, maxToolSteps - 1),
        uiLang,
      });
      messages.push(...nudgedToolMessages);
      continue;
    }

    // 无工具调用 → 进入 JSON 校验阶段
    finalContent = stepResult.content;
    finalFinishReason = stepResult.finishReason;
    break;
  }

  if (finalContent === null) {
    throw attachFailureTrace(
      new AppError(
        502,
        'LLM_API_ERROR',
        `Model did not produce final JSON within ${maxToolSteps} steps (remained in tool-calling state)`,
      ),
    );
  }

  // JSON extraction, schema validation, and at most 1 automatic repair / salvage retry
  let attempt = parseWithSchema(finalContent, schema);
  if (attempt.data === undefined) {
    assertNotAborted(signal);
    const truncatedByLength = finalFinishReason === 'length';
    const isEmpty = finalContent.trim().length === 0;

    if (salvageAttempted) {
      const reasonTag = truncatedByLength
        ? ' (salvage output truncated by max_tokens)'
        : isEmpty
          ? ' (salvage returned empty content)'
          : '';
      throw attachFailureTrace(llmFormatError(`${attempt.errorDetail ?? 'unknown'}${reasonTag}`));
    }

    let retry;
    if (truncatedByLength && isEmpty) {
      // 思考耗尽 max_tokens 导致正文为空：走干净收口兜底（不塞回 64k 残缺思考）
      retry = await runSalvageFinalize('length_empty');
    } else {
      const repairPrompt = isZh
        ? truncatedByLength
          ? '你的上一次输出达到最大 Token 上限被截断，导致 JSON 未闭合。请显著精简每条描述字数，确保完整输出闭合的纯 JSON，不要附加解释文字。'
          : isEmpty
            ? '你的上一次回复内容为空。请直接输出符合要求格式的纯 JSON，不要附加任何解释文字。'
            : `你的输出未通过格式校验：${attempt.errorDetail}。请仅输出符合要求格式的纯 JSON，不要附加任何解释文字。`
        : truncatedByLength
          ? 'Your previous output hit the max token limit and was truncated before the JSON closed. Significantly shorten each description and output complete, valid raw JSON only without extra commentary.'
          : isEmpty
            ? 'Your previous response was empty. Output valid raw JSON matching the required schema only, without extra commentary.'
            : `Your output failed format validation: ${attempt.errorDetail}. Output valid raw JSON matching the required schema only, without extra commentary.`;

      await emit(onEvent, {
        type: 'progress',
        stage: 'llm_repair',
        message: isZh
          ? `${labelPrefix}输出 JSON 格式校验未通过，正在自动修复重试…`
          : `${labelPrefix}JSON validation failed, retrying with format repair...`,
        ...(opts.filePaths ? { filePaths: opts.filePaths } : {}),
      });

      const retryMessages: LlmMessage[] = isEmpty
        ? [...messages, { role: 'user', content: repairPrompt }]
        : [
            ...messages,
            { role: 'assistant', content: finalContent },
            { role: 'user', content: repairPrompt },
          ];
      const repairCb = makeStreamCallbacks(stepsUsed);
      try {
        retry = await client.complete({
          baseUrl: provider.baseUrl,
          apiKey: provider.apiKey,
          model: provider.model,
          messages: retryMessages,
          tools: [],
          jsonMode: false,
          stream: true,
          temperature: provider.temperature,
          maxTokens: Math.min(provider.maxTokens, DEFAULT_SALVAGE_MAX_TOKENS),
          stepTimeoutMs: effectiveSalvageTimeoutMs,
          reasoningMaxChars: effectiveSalvageReasoningMaxChars,
          reasoningEffort: effectiveSalvageReasoningEffort,
          disableThinking: true,
          extraHeaders: provider.extraHeaders,
          signal,
          onReasoningDelta: repairCb.onReasoningDelta,
          onActivity: repairCb.onActivity,
        });
        repairCb.flushReasoning(true);
        if (repairCb.getReasoning().trim()) latestStepReasoning = repairCb.getReasoning().trim();
      } catch (repairErr) {
        throw attachFailureTrace(repairErr);
      }
      inputTokens += retry.usage?.inputTokens ?? 0;
      outputTokens += retry.usage?.outputTokens ?? 0;
    }

    attempt = parseWithSchema(retry.content, schema);
    if (attempt.data === undefined) {
      const lengthHint =
        provider.maxTokens >= 32_768
          ? ' (output truncated by max_tokens; model exhausted token budget during reasoning or output)'
          : ' (output truncated by max_tokens; increase maxTokens in Settings)';
      const reasonTag =
        retry.finishReason === 'length'
          ? lengthHint
          : retry.content.trim().length === 0
            ? ' (model returned empty content)'
            : '';
      console.warn(
        `[DeepViewer] JSON format validation failed (model=${provider.model}, finishReason=${retry.finishReason ?? finalFinishReason ?? 'unknown'}, len=${retry.content.length}):`,
        retry.content.slice(0, 300),
      );
      throw attachFailureTrace(llmFormatError(`${attempt.errorDetail ?? 'unknown'}${reasonTag}`));
    }
  }
  const finalData: T = attempt.data;

  await emit(onEvent, { type: 'usage', inputTokens, outputTokens });
  return {
    data: finalData,
    usage: { inputTokens, outputTokens },
    trace: {
      steps: stepsUsed,
      durationMs: Math.max(0, Date.now() - startedAt),
      toolCalls: recordedToolCalls,
      ...(latestStepReasoning ? { thinkingPreview: latestStepReasoning.slice(-1_200) } : {}),
    },
  };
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
  uiLang?: UiLang;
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
    let reasoningBuf = '';
    let lastReasoningFlushAt = 0;
    let reasoningResetPending = true;
    const flushReasoning = (force = false) => {
      if (!reasoningBuf) return;
      const now = Date.now();
      if (!force && now - lastReasoningFlushAt < 200 && reasoningBuf.length < 100) return;
      const chunk = reasoningBuf;
      reasoningBuf = '';
      lastReasoningFlushAt = now;
      const reset = reasoningResetPending;
      reasoningResetPending = false;
      void onEvent?.({
        type: 'reasoning_delta',
        delta: chunk,
        step: step + 1,
        ...(reset ? { reset: true } : {}),
      });
    };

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
      onReasoningDelta: (delta) => {
        reasoningBuf += delta;
        flushReasoning(false);
      },
      onDelta: (delta) => {
        flushReasoning(true);
        finalContent += delta;
        void onEvent?.({ type: 'text_delta', delta });
      },
    });
    flushReasoning(true);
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
      ...(stepResult.reasoningContent ? { reasoningContent: stepResult.reasoningContent } : {}),
      toolCalls: stepResult.toolCalls,
    });
    const toolMessages = await executeToolCallsParallel(
      stepResult.toolCalls,
      executeTool,
      toolCache,
      signal,
      onEvent,
      undefined,
      undefined,
      opts.uiLang ?? 'en',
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
import { runContextDiscussTask } from './tasks/context-discuss.task.js';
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
        case 'context_discuss':
          await runContextDiscussTask(providerConfig, input, signal, emit);
          break;
        case 'review_summary':
          await runReviewSummaryTask(providerConfig, input, signal, emit);
          break;
        default: {
          const exhaustive: never = input;
          throw new AppError(400, 'VALIDATION_ERROR', `Unknown task type: ${JSON.stringify(exhaustive)}`);
        }
      }
    });
  },
};
