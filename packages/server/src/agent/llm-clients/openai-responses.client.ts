import { AppError } from '../../errors.js';
import type { LlmClient, LlmMessage, LlmRequestOptions, LlmStepResult, LlmToolCall } from '../types.js';
import { parseMaxTokensCeiling } from './openai.client.js';
import { fetchLlmWithRetry, iterateSseLines, ReasoningLoopGuard } from './http.js';

interface ResponsesOutputItem {
  type?: string;
  id?: string;
  call_id?: string;
  name?: string;
  arguments?: string;
  content?: Array<{ type?: string; text?: string }>;
}

interface ResponsesApiResponse {
  status?: string;
  output?: ResponsesOutputItem[];
  output_text?: string;
  usage?: { input_tokens?: number; output_tokens?: number };
}

/** 将内部 LlmMessage[] 转换为 OpenAI Responses API 的 instructions + input 数组 */
export function toResponsesInput(messages: LlmMessage[]): {
  instructions: string;
  input: Array<Record<string, unknown>>;
} {
  const sysParts: string[] = [];
  const input: Array<Record<string, unknown>> = [];

  for (const msg of messages) {
    if (msg.role === 'system') {
      if (msg.content) sysParts.push(msg.content);
      continue;
    }
    if (msg.role === 'tool') {
      input.push({
        type: 'function_call_output',
        call_id: msg.toolCallId ?? '',
        output: msg.content,
      });
      continue;
    }
    if (msg.role === 'assistant' && msg.toolCalls && msg.toolCalls.length > 0) {
      if (msg.content) {
        input.push({ type: 'message', role: 'assistant', content: msg.content });
      }
      for (const tc of msg.toolCalls) {
        input.push({
          type: 'function_call',
          call_id: tc.id,
          name: tc.name,
          arguments: tc.argumentsJson || '{}',
        });
      }
      continue;
    }
    input.push({
      type: 'message',
      role: msg.role === 'assistant' ? 'assistant' : 'user',
      content: msg.content,
    });
  }

  return { instructions: sysParts.join('\n\n'), input };
}

export function fromResponsesBody(json: ResponsesApiResponse): LlmStepResult {
  let content = '';
  const toolCalls: LlmToolCall[] = [];
  let idx = 0;

  for (const item of json.output ?? []) {
    if (item.type === 'message') {
      for (const part of item.content ?? []) {
        if ((part.type === 'output_text' || part.type === 'text') && part.text) {
          content += part.text;
        }
      }
    } else if (item.type === 'function_call') {
      toolCalls.push({
        id: item.call_id || item.id || `call_${idx}`,
        name: item.name ?? '',
        argumentsJson: item.arguments || '{}',
      });
      idx += 1;
    }
  }
  if (!content && typeof json.output_text === 'string') {
    content = json.output_text;
  }
  return {
    content,
    toolCalls,
    usage: json.usage
      ? {
          inputTokens: json.usage.input_tokens ?? 0,
          outputTokens: json.usage.output_tokens ?? 0,
        }
      : undefined,
  };
}

const unsupportedResponsesEffortCache = new Set<string>();

function markResponsesEffortUnsupported(key: string): void {
  if (!key) return;
  if (unsupportedResponsesEffortCache.size >= 200) unsupportedResponsesEffortCache.clear();
  unsupportedResponsesEffortCache.add(key);
}

export function createOpenAiResponsesClient(): LlmClient {
  const maxTokensFallbackCache = new Map<string, number | 'omit'>();

  return {
    async complete(opts: LlmRequestOptions): Promise<LlmStepResult> {
      const url = `${opts.baseUrl.replace(/\/+$/, '')}/responses`;
      const { instructions, input } = toResponsesInput(opts.messages);
      const cacheKey = `${opts.baseUrl}::${opts.model}::${opts.maxTokens}`;
      const effortCacheKey = opts.reasoningEffort
        ? `${opts.baseUrl}::${opts.model}::${opts.reasoningEffort}`
        : '';
      const cachedLimit = maxTokensFallbackCache.get(cacheKey);
      const body: Record<string, unknown> = {
        model: opts.model,
        input,
        temperature: opts.temperature,
      };
      if (cachedLimit === undefined) {
        body['max_output_tokens'] = opts.maxTokens;
      } else if (typeof cachedLimit === 'number') {
        body['max_output_tokens'] = cachedLimit;
      }
      if (instructions) body['instructions'] = instructions;
      if (opts.tools && opts.tools.length > 0) {
        body['tools'] = opts.tools.map((t) => ({
          type: 'function',
          name: t.name,
          description: t.description,
          parameters: t.parameters,
        }));
      }
      if (opts.reasoningEffort && !unsupportedResponsesEffortCache.has(effortCacheKey)) {
        body['reasoning'] = { effort: opts.reasoningEffort };
      }
      const streaming = Boolean(opts.stream);
      if (streaming) {
        body['stream'] = true;
      } else if (opts.jsonMode && (!opts.tools || opts.tools.length === 0)) {
        body['text'] = { format: { type: 'json_object' } };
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
        if (currentBody['reasoning'] && /reasoning|effort|unknown|unsupported|unrecognized|invalid/i.test(text)) {
          markResponsesEffortUnsupported(effortCacheKey);
          const next = { ...currentBody };
          delete next['reasoning'];
          currentBody = next;
          res = await doFetch(currentBody);
          continue;
        }
        if (currentBody['text'] && /format|json_object|text|not support|unsupported|invalid/i.test(text)) {
          const next = { ...currentBody };
          delete next['text'];
          currentBody = next;
          res = await doFetch(currentBody);
          continue;
        }
        if (
          currentBody['max_output_tokens'] !== undefined &&
          /max_output_tokens|max_tokens|token.*limit|exceed|range|maximum|小于等于|不超过/i.test(text)
        ) {
          const next = { ...currentBody };
          const ceiling = parseMaxTokensCeiling(text, Number(currentBody['max_output_tokens']));
          if (ceiling !== null) {
            next['max_output_tokens'] = ceiling;
            maxTokensFallbackCache.set(cacheKey, ceiling);
          } else {
            delete next['max_output_tokens'];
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

      const contentType = res.headers.get('content-type') ?? '';
      if (!streaming || !res.body || contentType.includes('application/json')) {
        return fromResponsesBody((await res.json()) as ResponsesApiResponse);
      }

      let content = '';
      let reasoningChars = 0;
      let finishReason: string | undefined;
      const toolAcc = new Map<string, { id: string; name: string; args: string }>();
      let usage: { inputTokens: number; outputTokens: number } | undefined;
      let completedBody: ResponsesApiResponse | null = null;
      const reasoningGuard = new ReasoningLoopGuard(opts.reasoningMaxChars);

      for await (const line of iterateSseLines(res.body, {
        signal: opts.signal,
        idleTimeoutMs: opts.idleTimeoutMs,
        totalTimeoutMs: opts.stepTimeoutMs,
      })) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('data:')) continue;
        const payload = trimmed.slice(5).trim();
        if (!payload || payload === '[DONE]') continue;
        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(payload) as Record<string, unknown>;
        } catch {
          continue;
        }
        const type = String(parsed['type'] ?? '');
        if (type === 'response.output_text.delta' && typeof parsed['delta'] === 'string') {
          content += parsed['delta'];
          opts.onDelta?.(parsed['delta']);
          opts.onActivity?.(content.length + reasoningChars, 'content');
        } else if (type === 'response.reasoning_summary_text.delta' || type === 'response.reasoning_text.delta') {
          if (typeof parsed['delta'] === 'string' && parsed['delta']) {
            reasoningChars += parsed['delta'].length;
            opts.onReasoningDelta?.(parsed['delta']);
            opts.onActivity?.(content.length + reasoningChars, 'reasoning');
            reasoningGuard.feed(parsed['delta'], content.length > 0 || toolAcc.size > 0);
          } else {
            opts.onActivity?.(content.length + reasoningChars, 'reasoning');
          }
        } else if (type === 'response.output_item.added') {
          const item = parsed['item'] as ResponsesOutputItem | undefined;
          if (item?.type === 'function_call') {
            const key = item.id || item.call_id || String(parsed['output_index'] ?? toolAcc.size);
            toolAcc.set(key, {
              id: item.call_id || item.id || `call_${toolAcc.size}`,
              name: item.name ?? '',
              args: item.arguments ?? '',
            });
          }
        } else if (type === 'response.function_call_arguments.delta' && typeof parsed['delta'] === 'string') {
          const key = String(parsed['item_id'] ?? parsed['output_index'] ?? '');
          const acc = toolAcc.get(key);
          if (acc) acc.args += parsed['delta'];
          opts.onActivity?.(content.length + reasoningChars, 'content');
        } else if (type === 'response.function_call_arguments.done' && typeof parsed['arguments'] === 'string') {
          const key = String(parsed['item_id'] ?? parsed['output_index'] ?? '');
          const acc = toolAcc.get(key);
          if (acc) acc.args = parsed['arguments'];
        } else if (type === 'response.output_item.done') {
          const item = parsed['item'] as ResponsesOutputItem | undefined;
          if (item?.type === 'function_call') {
            const key = item.id || item.call_id || String(parsed['output_index'] ?? '');
            toolAcc.set(key, {
              id: item.call_id || item.id || `call_${toolAcc.size}`,
              name: item.name ?? '',
              args: item.arguments || '{}',
            });
          }
        } else if ((type === 'response.completed' || type === 'response.incomplete') && parsed['response']) {
          completedBody = parsed['response'] as ResponsesApiResponse;
          if (type === 'response.incomplete' || completedBody.status === 'incomplete') {
            finishReason = 'length';
          }
          if (completedBody.usage) {
            usage = {
              inputTokens: completedBody.usage.input_tokens ?? 0,
              outputTokens: completedBody.usage.output_tokens ?? 0,
            };
          }
        } else if (type === 'response.failed' || type === 'error') {
          const errObj = (parsed['error'] ?? (parsed['response'] as { error?: { message?: string } } | undefined)?.error) as
            | { message?: string }
            | undefined;
          throw new AppError(
            502,
            'LLM_API_ERROR',
            `LLM Responses stream error: ${errObj?.message ?? payload.slice(0, 400)}`,
          );
        }
      }

      const toolCalls: LlmToolCall[] = [...toolAcc.values()].map((v, i) => ({
        id: v.id || `call_${i}`,
        name: v.name,
        argumentsJson: v.args || '{}',
      }));
      if (completedBody && !content && toolCalls.length === 0 && finishReason !== 'length') {
        const fallback = fromResponsesBody(completedBody);
        return { ...fallback, finishReason, usage: usage ?? fallback.usage };
      }
      return { content, toolCalls, finishReason, usage };
    },
  };
}
