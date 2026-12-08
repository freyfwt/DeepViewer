import { AppError } from '../../errors.js';
import type { LlmClient, LlmMessage, LlmRequestOptions, LlmStepResult, LlmToolCall } from '../types.js';

interface OpenAiToolCall {
  id?: string;
  type?: string;
  function?: { name?: string; arguments?: string };
}

interface OpenAiResponse {
  choices?: Array<{
    message?: {
      content?: string | null;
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
        tool_calls: msg.toolCalls.map((tc) => ({
          id: tc.id,
          type: 'function',
          function: { name: tc.name, arguments: tc.argumentsJson },
        })),
      };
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

export function createOpenAiClient(): LlmClient {
  return {
    async complete(opts: LlmRequestOptions): Promise<LlmStepResult> {
      const url = `${opts.baseUrl.replace(/\/+$/, '')}/chat/completions`;
      const body: Record<string, unknown> = {
        model: opts.model,
        messages: toOpenAiMessages(opts.messages),
        temperature: opts.temperature,
        max_tokens: opts.maxTokens,
      };
      if (opts.tools && opts.tools.length > 0) {
        body['tools'] = opts.tools.map((t) => ({
          type: 'function',
          function: { name: t.name, description: t.description, parameters: t.parameters },
        }));
      }
      if (opts.stream && opts.onDelta) {
        body['stream'] = true;
      }

      const res = await fetch(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${opts.apiKey}`,
          'Content-Type': 'application/json',
          Accept: opts.stream ? 'text/event-stream' : 'application/json',
          ...opts.extraHeaders,
        },
        body: JSON.stringify(body),
        signal: opts.signal,
      });

      if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new AppError(
          502,
          'LLM_API_ERROR',
          `LLM API 错误（HTTP ${res.status}）：${text.slice(0, 800) || res.statusText}`,
        );
      }

      // 流式模式：解析 SSE 分片，拼接 content delta 与 tool_calls
      if (opts.stream && opts.onDelta) {
        let content = '';
        const toolAcc = new Map<number, { id: string; name: string; args: string }>();
        let usage: { inputTokens: number; outputTokens: number } | undefined;
        const reader = res.body!.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const chunks = buffer.split('\n');
          buffer = chunks.pop() ?? '';
          for (const line of chunks) {
            const trimmed = line.trim();
            if (!trimmed.startsWith('data:')) continue;
            const payload = trimmed.slice(5).trim();
            if (payload === '[DONE]') continue;
            try {
              const parsed = JSON.parse(payload) as {
                choices?: Array<{
                  delta?: { content?: string | null; tool_calls?: OpenAiToolCall[] };
                }>;
                usage?: { prompt_tokens?: number; completion_tokens?: number };
              };
              const delta = parsed.choices?.[0]?.delta;
              if (delta?.content) {
                content += delta.content;
                opts.onDelta!(delta.content);
              }
              if (delta?.tool_calls) mergeStreamedToolCalls(toolAcc, delta.tool_calls);
              if (parsed.usage) {
                usage = {
                  inputTokens: parsed.usage.prompt_tokens ?? 0,
                  outputTokens: parsed.usage.completion_tokens ?? 0,
                };
              }
            } catch {
              // 忽略无法解析的心跳/分片行
            }
          }
        }
        const toolCalls: LlmToolCall[] = [...toolAcc.entries()]
          .sort((a, b) => a[0] - b[0])
          .map(([, v], i) => ({ id: v.id || `call_${i}`, name: v.name, argumentsJson: v.args || '{}' }));
        return { content, toolCalls, usage };
      }

      const json = (await res.json()) as OpenAiResponse;
      const message = json.choices?.[0]?.message;
      const toolCalls: LlmToolCall[] = (message?.tool_calls ?? []).map((tc, i) => ({
        id: tc.id || `call_${i}`,
        name: tc.function?.name ?? '',
        argumentsJson: tc.function?.arguments ?? '{}',
      }));
      return {
        content: message?.content ?? '',
        toolCalls,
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
