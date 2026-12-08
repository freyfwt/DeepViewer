import { AppError } from '../../errors.js';
import type { LlmClient, LlmMessage, LlmRequestOptions, LlmStepResult, LlmToolCall } from '../types.js';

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
  return {
    async complete(opts: LlmRequestOptions): Promise<LlmStepResult> {
      const { system, messages } = toAnthropicMessages(opts.messages);
      const body: Record<string, unknown> = {
        model: opts.model,
        max_tokens: opts.maxTokens,
        temperature: opts.temperature,
        messages,
      };
      if (system) body['system'] = system;
      if (opts.tools && opts.tools.length > 0) {
        body['tools'] = opts.tools.map((t) => ({
          name: t.name,
          description: t.description,
          input_schema: t.parameters,
        }));
      }
      const streaming = Boolean(opts.stream && opts.onDelta);
      if (streaming) body['stream'] = true;

      const res = await fetch(resolveUrl(opts.baseUrl), {
        method: 'POST',
        headers: {
          'x-api-key': opts.apiKey,
          'anthropic-version': '2023-06-01',
          'Content-Type': 'application/json',
          Accept: streaming ? 'text/event-stream' : 'application/json',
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

      if (streaming) {
        let content = '';
        const toolAcc = new Map<number, { id: string; name: string; args: string }>();
        let usage: { inputTokens: number; outputTokens: number } | undefined;
        let blockIndex = -1;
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
            try {
              const parsed = JSON.parse(trimmed.slice(5).trim()) as {
                type?: string;
                delta?: { type?: string; text?: string };
                content_block?: AnthropicContentBlock;
                index?: number;
                message?: { usage?: { input_tokens?: number; output_tokens?: number } };
                usage?: { input_tokens?: number; output_tokens?: number };
              };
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
                  opts.onDelta!(parsed.delta.text);
                } else if (parsed.delta?.type === 'input_json_delta') {
                  const partial = (parsed.delta as unknown as { partial_json?: string }).partial_json ?? '';
                  const acc = toolAcc.get(blockIndex);
                  if (acc) acc.args += partial;
                }
              } else if (parsed.type === 'message_start' && parsed.message?.usage) {
                usage = {
                  inputTokens: parsed.message.usage.input_tokens ?? 0,
                  outputTokens: parsed.message.usage.output_tokens ?? 0,
                };
              } else if (parsed.type === 'message_delta' && parsed.usage) {
                usage = {
                  ...(usage ?? { inputTokens: 0, outputTokens: 0 }),
                  outputTokens: parsed.usage.output_tokens ?? usage?.outputTokens ?? 0,
                };
              }
            } catch {
              // 忽略无法解析的行
            }
          }
        }
        const toolCalls: LlmToolCall[] = [...toolAcc.values()].map((v) => ({
          id: v.id,
          name: v.name,
          argumentsJson: v.args || '{}',
        }));
        return { content, toolCalls, usage };
      }

      const json = (await res.json()) as AnthropicResponse;
      return fromAnthropicResponse(json);
    },
  };
}
