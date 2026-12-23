import { AppError } from '../../errors.js';
import type { LlmClient, LlmMessage, LlmRequestOptions, LlmStepResult, LlmToolCall } from '../types.js';
import { fetchLlmWithRetry, iterateSseLines, ReasoningLoopGuard } from './http.js';

interface OpenAiToolCall {
  id?: string;
  type?: string;
  function?: { name?: string; arguments?: string };
}

interface OpenAiResponse {
  choices?: Array<{
    finish_reason?: string | null;
    message?: {
      content?: string | null;
      reasoning_content?: string | null;
      tool_calls?: OpenAiToolCall[];
    };
  }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number };
}

function toOpenAiMessages(messages: LlmMessage[]): Array<Record<string, unknown>> {
  return messages.map((msg) => {
    if (msg.role === 'tool') {
      return { role: 'tool', tool_call_id: msg.toolCallId ?? '', content: msg.content };
    }
    if (msg.role === 'assistant' && msg.toolCalls && msg.toolCalls.length > 0) {
      return {
        role: 'assistant',
        content: msg.content || null,
        ...(msg.reasoningContent ? { reasoning_content: msg.reasoningContent } : {}),
        tool_calls: msg.toolCalls.map((tc) => ({
          id: tc.id,
          type: 'function',
          function: { name: tc.name, arguments: tc.argumentsJson },
        })),
      };
    }
    if (msg.role === 'assistant' && msg.reasoningContent) {
      return { role: 'assistant', content: msg.content, reasoning_content: msg.reasoningContent };
    }
    return { role: msg.role, content: msg.content };
  });
}

/** 把流式 tool_calls 分片按 index 拼回完整调用 */
function mergeStreamedToolCalls(
  acc: Map<number, { id: string; name: string; args: string }>,
  deltaToolCalls: OpenAiToolCall[] | undefined,
): void {
  if (!deltaToolCalls) return;
  for (const part of deltaToolCalls) {
    const idx = (part as unknown as { index?: number }).index ?? 0;
    const existing = acc.get(idx) ?? { id: '', name: '', args: '' };
    if (part.id) existing.id = part.id;
    if (part.function?.name) existing.name += part.function.name;
    if (part.function?.arguments) existing.args += part.function.arguments;
    acc.set(idx, existing);
  }
}

/** 从模型网关的 400/422 报错文本中尽量提取模型允许的最大输出 token 上限 */
export function parseMaxTokensCeiling(errorText: string, requested: number): number | null {
  const patterns = [
    /(?:<=|less than or equal to|at most|maximum(?:\s+is|\s+of|\s+value(?:\s+is)?)?|max(?:_output)?_tokens[^0-9]{0,20}(?:<=|<|>|limit|is|of)|exceeds?[^0-9]{0,20}|不超过|小于等于)\s*(\d{3,7})/i,
    /\[\s*\d+\s*,\s*(\d{3,7})\s*\]/,
    />\s*(\d{3,7})/,
  ];
  for (const re of patterns) {
    const match = errorText.match(re);
    if (!match) continue;
    const val = Number(match[1]);
    if (Number.isInteger(val) && val >= 512 && val < requested) return val;
  }
  return null;
}

const unsupportedReasoningEffortCache = new Set<string>();

function markReasoningEffortUnsupported(key: string): void {
  if (!key) return;
  if (unsupportedReasoningEffortCache.size >= 200) unsupportedReasoningEffortCache.clear();
  unsupportedReasoningEffortCache.add(key);
}

export function createOpenAiClient(): LlmClient {
  const maxTokensFallbackCache = new Map<string, number | 'omit'>();

  return {
    async complete(opts: LlmRequestOptions): Promise<LlmStepResult> {
      const url = `${opts.baseUrl.replace(/\/+$/, '')}/chat/completions`;
      const cacheKey = `${opts.baseUrl}::${opts.model}::${opts.maxTokens}`;
      const effortCacheKey = opts.reasoningEffort
        ? `${opts.baseUrl}::${opts.model}::${opts.reasoningEffort}`
        : '';
      const cachedLimit = maxTokensFallbackCache.get(cacheKey);
      const body: Record<string, unknown> = {
        model: opts.model,
        messages: toOpenAiMessages(opts.messages),
        temperature: opts.temperature,
      };
      if (cachedLimit === undefined) {
        body['max_tokens'] = opts.maxTokens;
      } else if (typeof cachedLimit === 'number') {
        body['max_tokens'] = cachedLimit;
      }
      if (opts.tools && opts.tools.length > 0) {
        body['tools'] = opts.tools.map((t) => ({
          type: 'function',
          function: { name: t.name, description: t.description, parameters: t.parameters },
        }));
      }
      if (opts.reasoningEffort && !unsupportedReasoningEffortCache.has(effortCacheKey)) {
        body['reasoning_effort'] = opts.reasoningEffort;
      }
      const streaming = Boolean(opts.stream);
      if (streaming) {
        body['stream'] = true;
      } else if (opts.jsonMode && (!opts.tools || opts.tools.length === 0)) {
        body['response_format'] = { type: 'json_object' };
      }

      const doFetch = (payload: Record<string, unknown>) =>
        fetchLlmWithRetry(
          url,
          {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${opts.apiKey}`,
              'Content-Type': 'application/json',
              Accept: streaming ? 'text/event-stream' : 'application/json',
              ...opts.extraHeaders,
            },
            body: JSON.stringify(payload),
          },
          opts.signal,
        );

      let currentBody = body;
      let res = await doFetch(currentBody);
      for (let retry = 0; retry < 3 && !res.ok && (res.status === 400 || res.status === 422); retry += 1) {
        const text = await res.text().catch(() => '');
        if (currentBody['reasoning_effort'] && /reasoning_effort|reasoning|unknown|unsupported|unrecognized|extra_forbidden|invalid/i.test(text)) {
          markReasoningEffortUnsupported(effortCacheKey);
          const next = { ...currentBody };
          delete next['reasoning_effort'];
          currentBody = next;
          res = await doFetch(currentBody);
          continue;
        }
        if (currentBody['response_format'] && /response_format|json_object|not support|unsupported|invalid/i.test(text)) {
          const next = { ...currentBody };
          delete next['response_format'];
          currentBody = next;
          res = await doFetch(currentBody);
          continue;
        }
        if (
          currentBody['max_tokens'] !== undefined &&
          /max_tokens|max_completion_tokens|max_output_tokens|token.*limit|exceed|range|maximum|小于等于|不超过/i.test(
            text,
          )
        ) {
          const next = { ...currentBody };
          const ceiling = parseMaxTokensCeiling(text, Number(currentBody['max_tokens']));
          if (ceiling !== null) {
            next['max_tokens'] = ceiling;
            maxTokensFallbackCache.set(cacheKey, ceiling);
          } else {
            delete next['max_tokens'];
            maxTokensFallbackCache.set(cacheKey, 'omit');
          }
          currentBody = next;
          res = await doFetch(currentBody);
          continue;
        }
        throw new AppError(
          502,
          'LLM_API_ERROR',
          `LLM API error (HTTP ${res.status}): ${text.slice(0, 800) || res.statusText}`,
        );
      }

      if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new AppError(
          502,
          'LLM_API_ERROR',
          `LLM API error (HTTP ${res.status}): ${text.slice(0, 800) || res.statusText}`,
        );
      }

      // 流式模式：带空闲/总耗时/思考失控看门狗解析 SSE 分片，拼接 content / reasoning_content / tool_calls
      const contentType = res.headers.get('content-type') ?? '';
      const isJsonBody = contentType.includes('application/json');
      if (streaming && res.body && !isJsonBody) {
        let content = '';
        let reasoningContent = '';
        let finishReason: string | undefined;
        const toolAcc = new Map<number, { id: string; name: string; args: string }>();
        let usage: { inputTokens: number; outputTokens: number } | undefined;
        const reasoningGuard = new ReasoningLoopGuard(opts.reasoningMaxChars);
        for await (const line of iterateSseLines(res.body, {
          signal: opts.signal,
          idleTimeoutMs: opts.idleTimeoutMs,
          totalTimeoutMs: opts.stepTimeoutMs,
        })) {
          const trimmed = line.trim();
          if (!trimmed.startsWith('data:')) continue;
          const payload = trimmed.slice(5).trim();
          if (payload === '[DONE]') continue;
          let parsed: {
            choices?: Array<{
              finish_reason?: string | null;
              delta?: {
                content?: string | null;
                reasoning_content?: string | null;
                tool_calls?: OpenAiToolCall[];
              };
            }>;
            usage?: { prompt_tokens?: number; completion_tokens?: number };
          };
          try {
            parsed = JSON.parse(payload);
          } catch {
            // 忽略无法解析的心跳/分片行
            continue;
          }
          const choice = parsed.choices?.[0];
          if (choice?.finish_reason) finishReason = choice.finish_reason;
          const delta = choice?.delta;
          if (delta?.content) {
            content += delta.content;
            opts.onDelta?.(delta.content);
            opts.onActivity?.(content.length + reasoningContent.length, 'content');
          }
          if (delta?.reasoning_content) {
            reasoningContent += delta.reasoning_content;
            opts.onReasoningDelta?.(delta.reasoning_content);
            opts.onActivity?.(content.length + reasoningContent.length, 'reasoning');
            reasoningGuard.feed(delta.reasoning_content, content.length > 0 || toolAcc.size > 0);
          }
          if (delta?.tool_calls) {
            mergeStreamedToolCalls(toolAcc, delta.tool_calls);
            opts.onActivity?.(content.length + reasoningContent.length, 'content');
          }
          if (parsed.usage) {
            usage = {
              inputTokens: parsed.usage.prompt_tokens ?? 0,
              outputTokens: parsed.usage.completion_tokens ?? 0,
            };
          }
        }
        const toolCalls: LlmToolCall[] = [...toolAcc.entries()]
          .sort((a, b) => a[0] - b[0])
          .map(([, v], i) => ({ id: v.id || `call_${i}`, name: v.name, argumentsJson: v.args || '{}' }));
        // 仅在正常结束（非 length 截断）时允许把 reasoning_content 兜底作正文，避免把 64k 未完思考塞进 JSON 解析/修复重试
        const finalContent =
          content.trim().length > 0
            ? content
            : toolCalls.length === 0 && reasoningContent && finishReason !== 'length'
              ? reasoningContent
              : content;
        return {
          content: finalContent,
          ...(reasoningContent ? { reasoningContent } : {}),
          toolCalls,
          finishReason,
          usage,
        };
      }

      const json = (await res.json()) as OpenAiResponse;
      const choice = json.choices?.[0];
      const message = choice?.message;
      const toolCalls: LlmToolCall[] = (message?.tool_calls ?? []).map((tc, i) => ({
        id: tc.id || `call_${i}`,
        name: tc.function?.name ?? '',
        argumentsJson: tc.function?.arguments ?? '{}',
      }));
      // 兼容 GLM / DeepSeek / vLLM 等推理模型：仅正常结束（非 length 截断）且 content 为空时兜底取 reasoning_content
      const rawContent = message?.content ?? '';
      const nonStreamFinish = choice?.finish_reason ?? undefined;
      const content =
        rawContent.trim().length > 0
          ? rawContent
          : toolCalls.length === 0 && message?.reasoning_content && nonStreamFinish !== 'length'
            ? message.reasoning_content
            : rawContent;
      return {
        content,
        ...(message?.reasoning_content ? { reasoningContent: message.reasoning_content } : {}),
        toolCalls,
        finishReason: nonStreamFinish,
        usage: json.usage
          ? {
              inputTokens: json.usage.prompt_tokens ?? 0,
              outputTokens: json.usage.completion_tokens ?? 0,
            }
          : undefined,
      };
    },
  };
}
