import fs from 'node:fs';
import path from 'node:path';
import type { UiLang } from '@deepviewer/shared';
import type {
  CliDriver,
  CliDriverState,
  CliInvocation,
  CliInvocationOptions,
  CliParsedEvent,
} from '../types.js';

function summarizeCodexItem(item: Record<string, unknown>, uiLang: UiLang): { tool: string; summary: string } | null {
  const isZh = uiLang === 'zh';
  const itemType = typeof item['type'] === 'string' ? item['type'] : '';
  if (itemType === 'command_execution') {
    const cmd = typeof item['command'] === 'string' ? item['command'].trim() : '';
    const short = cmd.length > 90 ? `${cmd.slice(0, 90)}…` : cmd;
    return {
      tool: 'command_execution',
      summary: short ? (isZh ? `执行只读命令: ${short}` : `Run: ${short}`) : 'command_execution',
    };
  }
  if (itemType === 'mcp_tool_call') {
    const toolName = typeof item['tool'] === 'string' ? item['tool'] : 'mcp_tool';
    return {
      tool: toolName,
      summary: isZh ? `调用工具 ${toolName}` : `Call ${toolName}`,
    };
  }
  if (itemType === 'web_search') {
    const query = typeof item['query'] === 'string' ? item['query'] : '';
    return {
      tool: 'web_search',
      summary: query ? (isZh ? `检索: ${query}` : `Search: ${query}`) : 'web_search',
    };
  }
  if (itemType === 'file_change') {
    return {
      tool: 'file_change',
      summary: isZh ? '文件变更事件' : 'File change',
    };
  }
  return null;
}

export const codexCliDriver: CliDriver = {
  engine: 'codex',

  buildInvocation(opts: CliInvocationOptions): CliInvocation {
    const outputLastMessagePath = path.join(opts.tempDir, 'last-message.txt');
    const args: string[] = [
      'exec',
      '--json',
      '--sandbox',
      'read-only',
      '--skip-git-repo-check',
      '--ephemeral',
      '-C',
      opts.cwd,
      '--output-last-message',
      outputLastMessagePath,
    ];

    if (opts.model && opts.model.trim()) {
      args.push('-m', opts.model.trim());
    }
    if (opts.reasoningEffort) {
      args.push('-c', `model_reasoning_effort=${JSON.stringify(opts.reasoningEffort)}`);
    }
    if (opts.jsonSchema) {
      const schemaPath = path.join(opts.tempDir, 'output-schema.json');
      fs.writeFileSync(schemaPath, JSON.stringify(opts.jsonSchema, null, 2), 'utf8');
      args.push('--output-schema', schemaPath);
    }
    if (opts.extraArgs && opts.extraArgs.length > 0) {
      args.push(...opts.extraArgs);
    }
    // '-' reads prompt from stdin, avoiding OS argv length limits
    args.push('-');

    return {
      binary: opts.binaryPath,
      args,
      cwd: opts.cwd,
      stdinPrompt: opts.prompt,
      outputLastMessagePath,
    };
  },

  parseLine(line: string, state: CliDriverState, opts: { streamText: boolean; uiLang: UiLang }): CliParsedEvent[] {
    let parsed: Record<string, unknown>;
    try {
      const raw: unknown = JSON.parse(line);
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return [];
      parsed = raw as Record<string, unknown>;
    } catch {
      return [];
    }

    const type = typeof parsed['type'] === 'string' ? parsed['type'] : '';
    const events: CliParsedEvent[] = [];

    if (type === 'turn.started') {
      state.steps += 1;
      return events;
    }

    if (type === 'item.started' || type === 'item.completed') {
      const item = parsed['item'];
      if (!item || typeof item !== 'object' || Array.isArray(item)) return events;
      const rec = item as Record<string, unknown>;
      const itemType = typeof rec['type'] === 'string' ? rec['type'] : '';

      if (type === 'item.started') {
        const toolInfo = summarizeCodexItem(rec, opts.uiLang);
        if (toolInfo) {
          state.steps += 1;
          if (state.toolCalls.length < 30) state.toolCalls.push(toolInfo.summary);
          events.push({ type: 'tool_call', tool: toolInfo.tool, summary: toolInfo.summary });
        }
        return events;
      }

      // item.completed
      if (itemType === 'reasoning') {
        const text = typeof rec['text'] === 'string' ? rec['text'] : '';
        if (text) {
          state.thinkingPreview = `${state.thinkingPreview}\n${text}`.trim().slice(-1_200);
          events.push({ type: 'reasoning_delta', delta: text });
        }
        return events;
      }

      if (itemType === 'agent_message') {
        const text = typeof rec['text'] === 'string' ? rec['text'] : '';
        if (text) {
          state.finalText = text;
          if (opts.streamText) {
            const delta = state.streamedText ? `\n${text}` : text;
            state.streamedText += delta;
            events.push({ type: 'text_delta', delta });
          }
        }
        return events;
      }

      // Fallback: if tool was emitted only on item.completed without item.started
      if (state.toolCalls.length === 0) {
        const toolInfo = summarizeCodexItem(rec, opts.uiLang);
        if (toolInfo) {
          state.steps += 1;
          state.toolCalls.push(toolInfo.summary);
          events.push({ type: 'tool_call', tool: toolInfo.tool, summary: toolInfo.summary });
        }
      }
      return events;
    }

    if (type === 'turn.completed') {
      const usage = parsed['usage'];
      if (usage && typeof usage === 'object' && !Array.isArray(usage)) {
        const u = usage as Record<string, unknown>;
        if (typeof u['input_tokens'] === 'number') state.inputTokens += u['input_tokens'];
        if (typeof u['output_tokens'] === 'number') state.outputTokens += u['output_tokens'];
      }
      return events;
    }

    if (type === 'error' || type === 'turn.failed') {
      const msg =
        (typeof parsed['message'] === 'string' && parsed['message']) ||
        (typeof (parsed['error'] as Record<string, unknown> | undefined)?.['message'] === 'string' &&
          ((parsed['error'] as Record<string, unknown>)['message'] as string)) ||
        'Codex execution failed';
      state.errorMessage = msg;
    }

    return events;
  },

  finalize(invocation: CliInvocation, state: CliDriverState): void {
    if (!invocation.outputLastMessagePath) return;
    try {
      if (fs.existsSync(invocation.outputLastMessagePath)) {
        const fromFile = fs.readFileSync(invocation.outputLastMessagePath, 'utf8').trim();
        if (fromFile) state.finalText = fromFile;
      }
    } catch {
      // keep state.finalText from JSONL stream
    }
  },
};
