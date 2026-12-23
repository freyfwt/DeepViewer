import { AppError } from '../../errors.js';
import type { LlmClient, LlmMessage, LlmRequestOptions, LlmStepResult, LlmToolCall } from '../types.js';
import { parseMaxTokensCeiling } from './openai.client.js';
import { fetchLlmWithRetry, iterateSseLines, ReasoningLoopGuard } from './http.js';

interface AnthropicContentBlock {
  type: string;
  text?: string;
  id?: string;
  name?: string;
  input?: unknown;
}

interface AnthropicResponse {
  content?: AnthropicContentBlock[];
  usage?: { input_tokens?: number; output_tokens?: number };
}

/**
 * Anthropic 消息映射（极易踩坑，严格实现）：
 * - system 消息提取到顶层 system 字段，不放进 messages；
 * - assistant 带 toolCalls 映射为 text + tool_use 内容块；
 * - 连续多条 role:'tool' 结果必须合并为同一条 role:'user' 消息（content 为多个 tool_result 块）。
 */
export function toAnthropicMessages(messages: LlmMessage[]): {
  system: string;
  messages: Array<Record<string, unknown>>;
} {
  const systemParts: string[] = [];
  const out: Array<Record<string, unknown>> = [];

  const pushUserBlocks = (blocks: Array<Record<string, unknown>>) => {
    if (blocks.length === 0) return;
    const prev = out[out.length - 1];
    if (prev && prev['role'] === 'user') {
      // Anthropic 要求 user/assistant 严格交替：相邻 user 消息自动合并为同一内容块数组
      const prevContent = prev['content'];
      const normalizedPrev = Array.isArray(prevContent)
        ? prevContent
        : [{ type: 'text', text: String(prevContent ?? '') }];
      prev['content'] = [...normalizedPrev, ...blocks];
      return;
    }
    out.push({ role: 'user', content: blocks });
  };

  const flushToolResults = (pending: LlmMessage[]) => {
    if (pending.length === 0) return;
    pushUserBlocks(
      pending.map((m) => ({
        type: 'tool_result',
        tool_use_id: m.toolCallId ?? '',
        content: m.content,
      })),
    );
    pending.length = 0;
  };

  const pendingToolResults: LlmMessage[] = [];
  for (const msg of messages) {
    if (msg.role === 'system') {
      systemParts.push(msg.content);
      continue;
    }
    if (msg.role === 'tool') {
      pendingToolResults.push(msg);
      continue;
    }
    flushToolResults(pendingToolResults);
    if (msg.role === 'assistant' && msg.toolCalls && msg.toolCalls.length > 0) {
      const content: AnthropicContentBlock[] = [];
      if (msg.content) content.push({ type: 'text', text: msg.content });
      for (const tc of msg.toolCalls) {
        let input: unknown = {};
        try {
          input = JSON.parse(tc.argumentsJson || '{}');
        } catch {
          input = {};
        }
        content.push({ type: 'tool_use', id: tc.id, name: tc.name, input });
      }
      out.push({ role: 'assistant', content });
      continue;
    }
    if (msg.role === 'assistant') {
      out.push({ role: 'assistant', content: msg.content });
    } else {
      const prev = out[out.length - 1];
      if (prev && prev['role'] === 'user') {
        pushUserBlocks([{ type: 'text', text: msg.content }]);
      } else {
        out.push({ role: 'user', content: msg.content });
      }
    }
  }
  flushToolResults(pendingToolResults);

  return { system: systemParts.join('\n\n'), messages: out };
}

function fromAnthropicResponse(json: AnthropicResponse): LlmStepResult {
  let content = '';
  const toolCalls: LlmToolCall[] = [];
  for (const block of json.content ?? []) {
    if (block.type === 'text' && block.text) {
      content += block.text;
    } else if (block.type === 'tool_use' && block.id && block.name) {
      toolCalls.push({
        id: block.id,
        name: block.name,
        argumentsJson: JSON.stringify(block.input ?? {}),
      });
    }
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

function resolveUrl(baseUrl: string): string {
  const trimmed = baseUrl.replace(/\/+$/, '');
  return trimmed.endsWith('/v1') ? `${trimmed}/messages` : `${trimmed}/v1/messages`;
}

export function createAnthropicClient(): LlmClient {
  const maxTokensFallbackCache = new Map<string, number>();

  return {
    async complete(opts: LlmRequestOptions): Promise<LlmStepResult> {
      const { system, messages } = toAnthropicMessages(opts.messages);
      const streaming = Boolean(opts.stream);
      const cacheKey = `${opts.baseUrl}::${opts.model}::${opts.maxTokens}`;

      const effortBudgetMap = { low: 1024, medium: 4096, high: 10240, xhigh: 24576 } as const;
      const buildBody = (
        withCacheControl: boolean,
        maxTokensValue: number,
        withThinking: boolean,
      ): Record<string, unknown> => {
        const thinkingBudget =
          withThinking && opts.reasoningEffort ? effortBudgetMap[opts.reasoningEffort] : 0;
        const enableThinking = thinkingBudget > 0 && maxTokensValue > thinkingBudget + 256;
        const body: Record<string, unknown> = {
          model: opts.model,
          max_tokens: maxTokensValue,
          temperature: enableThinking ? 1 : opts.temperature,
          messages,
        };
        if (enableThinking) {
          body['thinking'] = { type: 'enabled', budget_tokens: thinkingBudget };
        }
        if (system) {
          body['system'] = withCacheControl
            ? [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }]
            : system;
        }
        if (opts.tools && opts.tools.length > 0) {
          body['tools'] = opts.tools.map((t, idx) => {
            const spec: Record<string, unknown> = {
              name: t.name,
              description: t.description,
              input_schema: t.parameters,
            };
            if (withCacheControl && idx === opts.tools!.length - 1) {
              spec['cache_control'] = { type: 'ephemeral' };
            }
            return spec;
          });
        }
        if (streaming) body['stream'] = true;
        return body;
      };

      const doFetch = (payload: Record<string, unknown>) =>
        fetchLlmWithRetry(
          resolveUrl(opts.baseUrl),
          {
            method: 'POST',
            headers: {
              'x-api-key': opts.apiKey,
              'anthropic-version': '2023-06-01',
              'Content-Type': 'application/json',
              Accept: streaming ? 'text/event-stream' : 'application/json',
              ...opts.extraHeaders,
            },
            body: JSON.stringify(payload),
          },
          opts.signal,
        );

      let withCacheControl = Boolean(system || (opts.tools && opts.tools.length > 0));
      let withThinking = Boolean(opts.reasoningEffort) && !opts.disableThinking;
      let currentMaxTokens = maxTokensFallbackCache.get(cacheKey) ?? opts.maxTokens;
      let res = await doFetch(buildBody(withCacheControl, currentMaxTokens, withThinking));
      for (let retry = 0; retry < 3 && !res.ok && (res.status === 400 || res.status === 422); retry += 1) {
        const text = await res.text().catch(() => '');
        if (withThinking && /thinking|budget_tokens|temperature|not support|unsupported|invalid/i.test(text)) {
          withThinking = false;
          res = await doFetch(buildBody(withCacheControl, currentMaxTokens, false));
          continue;
        }
        if (
          /max_tokens|token.*limit|exceed|range|maximum|小于等于|不超过/i.test(text) &&
          currentMaxTokens > 8192
        ) {
          const ceiling = parseMaxTokensCeiling(text, currentMaxTokens);
          currentMaxTokens = ceiling ?? (currentMaxTokens > 16384 ? 16384 : 8192);
          maxTokensFallbackCache.set(cacheKey, currentMaxTokens);
          res = await doFetch(buildBody(withCacheControl, currentMaxTokens, withThinking));
          continue;
        }
        if (withCacheControl && /cache_control|system|invalid|not support|unsupported/i.test(text)) {
          withCacheControl = false;
          res = await doFetch(buildBody(false, currentMaxTokens, withThinking));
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
      if (streaming && res.body && !contentType.includes('application/json')) {
        let content = '';
        let reasoningChars = 0;
        let finishReason: string | undefined;
        const toolAcc = new Map<number, { id: string; name: string; args: string }>();
        let usage: { inputTokens: number; outputTokens: number } | undefined;
        let blockIndex = -1;
        const reasoningGuard = new ReasoningLoopGuard(opts.reasoningMaxChars);
        for await (const line of iterateSseLines(res.body, {
          signal: opts.signal,
          idleTimeoutMs: opts.idleTimeoutMs,
          totalTimeoutMs: opts.stepTimeoutMs,
        })) {
          const trimmed = line.trim();
          if (!trimmed.startsWith('data:')) continue;
          let parsed: {
            type?: string;
            delta?: { type?: string; text?: string; thinking?: string; stop_reason?: string };
            content_block?: AnthropicContentBlock;
            index?: number;
            message?: { usage?: { input_tokens?: number; output_tokens?: number } };
            usage?: { input_tokens?: number; output_tokens?: number };
          };
          try {
            parsed = JSON.parse(trimmed.slice(5).trim());
          } catch {
            // 忽略无法解析的行
            continue;
          }
          if (parsed.type === 'content_block_start' && parsed.content_block?.type === 'tool_use') {
            blockIndex += 1;
            toolAcc.set(blockIndex, {
              id: parsed.content_block.id ?? '',
              name: parsed.content_block.name ?? '',
              args: '',
            });
          } else if (parsed.type === 'content_block_delta') {
            if (parsed.delta?.type === 'text_delta' && parsed.delta.text) {
              content += parsed.delta.text;
              opts.onDelta?.(parsed.delta.text);
              opts.onActivity?.(content.length + reasoningChars, 'content');
            } else if (parsed.delta?.type === 'thinking_delta') {
              if (parsed.delta.thinking) {
                reasoningChars += parsed.delta.thinking.length;
                opts.onReasoningDelta?.(parsed.delta.thinking);
              }
              opts.onActivity?.(content.length + reasoningChars, 'reasoning');
              if (parsed.delta.thinking) {
                reasoningGuard.feed(parsed.delta.thinking, content.length > 0 || toolAcc.size > 0);
              }
            } else if (parsed.delta?.type === 'input_json_delta') {
              const partial = (parsed.delta as unknown as { partial_json?: string }).partial_json ?? '';
              const acc = toolAcc.get(blockIndex);
              if (acc) acc.args += partial;
              opts.onActivity?.(content.length + reasoningChars, 'content');
            }
          } else if (parsed.type === 'message_start' && parsed.message?.usage) {
            usage = {
              inputTokens: parsed.message.usage.input_tokens ?? 0,
              outputTokens: parsed.message.usage.output_tokens ?? 0,
            };
          } else if (parsed.type === 'message_delta') {
            if (parsed.delta?.stop_reason === 'max_tokens') finishReason = 'length';
            else if (parsed.delta?.stop_reason) finishReason = parsed.delta.stop_reason;
            if (parsed.usage) {
              usage = {
                ...(usage ?? { inputTokens: 0, outputTokens: 0 }),
                outputTokens: parsed.usage.output_tokens ?? usage?.outputTokens ?? 0,
              };
            }
          }
        }
        const toolCalls: LlmToolCall[] = [...toolAcc.values()].map((v) => ({
          id: v.id,
          name: v.name,
          argumentsJson: v.args || '{}',
        }));
        return { content, toolCalls, finishReason, usage };
      }

      const json = (await res.json()) as AnthropicResponse;
      return fromAnthropicResponse(json);
    },
  };
}
