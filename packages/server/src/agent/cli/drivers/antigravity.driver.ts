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

// Windows CreateProcessW enforces a 32,767-char command-line limit; spill large prompts earlier on Win32.
const LARGE_PROMPT_ARG_THRESHOLD = process.platform === 'win32' ? 16_000 : 90_000;

// Session-only Antigravity CLI permissions: allow strictly read-only git/rg inspection commands
// without shell chaining/redirections so headless print mode works on Windows builds where OS
// sandboxing is unavailable (otherwise agy auto-denies run_command and aborts with empty output).
const AGY_READONLY_SESSION_SETTINGS = {
  permissions: {
    allow: [
      'command(regex:^git(\\s+(--no-pager|-C\\s+\\S+))*\\s+(status|diff|log|show|grep|blame|rev-parse|ls-files|ls-tree|merge-base|shortlog|cat-file)(\\s+([^;&><|`\\r\\n]|\\\\\\|)+)?$)',
      'command(regex:^rg(\\s+([^;&><|`\\r\\n]|\\\\\\|)+)?$)',
    ],
    deny: ['command(regex:.*\\$\\(.*)'],
  },
};

/** Antigravity model IDs like `gemini-4-neon-high` already embed their thinking level and conflict with `--effort`. */
export function agyModelEncodesEffort(model: string | undefined): boolean {
  if (!model) return false;
  return /(?:^|[-_])(none|low|medium|high|xhigh|max)$/i.test(model.trim());
}

function formatAgyToolSummary(
  toolName: string,
  params: Record<string, unknown> | undefined,
  uiLang: UiLang,
): string {
  const isZh = uiLang === 'zh';
  const str = (...keys: string[]): string => {
    if (!params) return '';
    for (const k of keys) {
      const v = params[k];
      if (typeof v === 'string' && v.trim()) return v.trim();
    }
    return '';
  };

  if (toolName === 'read_file' || toolName === 'view_file') {
    const p = str('Path', 'AbsolutePath', 'path');
    const short = p ? path.basename(p) : '';
    return short ? (isZh ? `读取 ${short}` : `Read ${short}`) : isZh ? '读取文件' : 'Read file';
  }
  if (toolName === 'grep_search' || toolName === 'search_code') {
    const q = str('Query', 'query');
    return q ? (isZh ? `搜索 "${q.slice(0, 60)}"` : `Search "${q.slice(0, 60)}"`) : isZh ? '搜索代码' : 'Search code';
  }
  if (toolName === 'find_by_name' || toolName === 'list_dir') {
    const dir = str('SearchDirectory', 'DirectoryPath', 'path');
    const short = dir ? path.basename(dir) : '.';
    return isZh ? `浏览目录 ${short}` : `Browse ${short}`;
  }
  if (toolName === 'run_command') {
    const cmd = str('CommandLine', 'command');
    const short = cmd.length > 75 ? `${cmd.slice(0, 75)}…` : cmd;
    return short ? (isZh ? `执行命令: ${short}` : `Run: ${short}`) : 'run_command';
  }
  return toolName;
}

export const antigravityCliDriver: CliDriver = {
  engine: 'antigravity',

  buildInvocation(opts: CliInvocationOptions): CliInvocation {
    const settingsPath = path.join(opts.tempDir, 'agy-settings.json');
    fs.writeFileSync(settingsPath, JSON.stringify(AGY_READONLY_SESSION_SETTINGS, null, 2), 'utf8');

    const args: string[] = [
      '--output-format',
      'stream-json',
      '--disable-slash-commands',
      '--sandbox',
      '--settings',
      settingsPath,
    ];

    const addDirs = new Set<string>([opts.cwd]);
    for (const d of opts.extraReadableDirs ?? []) {
      if (d) addDirs.add(d);
    }

    let promptArg = opts.prompt;
    if (opts.prompt.length > LARGE_PROMPT_ARG_THRESHOLD) {
      const promptPath = path.join(opts.tempDir, 'prompt.md');
      fs.writeFileSync(promptPath, opts.prompt, 'utf8');
      addDirs.add(opts.tempDir);
      promptArg = `Read the complete task instructions and PR diff from "${promptPath}" using read_file/view_file, then follow every instruction and output contract strictly. Do not modify any repository files.`;
    }

    for (const dir of addDirs) {
      args.push('--add-dir', dir);
    }

    if (opts.model && opts.model.trim()) {
      args.push('--model', opts.model.trim());
    }
    if (opts.reasoningEffort && !agyModelEncodesEffort(opts.model)) {
      args.push('--effort', opts.reasoningEffort);
    }
    if (opts.jsonSchema) {
      const schemaPath = path.join(opts.tempDir, 'output-schema.json');
      fs.writeFileSync(schemaPath, JSON.stringify(opts.jsonSchema, null, 2), 'utf8');
      args.push('--json-schema', schemaPath);
    }
    if (opts.extraArgs && opts.extraArgs.length > 0) {
      args.push(...opts.extraArgs);
    }

    // Use --print=... (Go flag syntax) so prompts starting with '-' are never misparsed as flags
    args.push(`--print=${promptArg}`);

    return {
      binary: opts.binaryPath,
      args,
      cwd: opts.cwd,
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

    const eventType = typeof parsed['event'] === 'string' ? parsed['event'] : '';
    const events: CliParsedEvent[] = [];

    if (eventType === 'step_update') {
      const step = parsed['step_update'];
      if (!step || typeof step !== 'object' || Array.isArray(step)) return events;
      const rec = step as Record<string, unknown>;
      const stepType = typeof rec['step_type'] === 'string' ? rec['step_type'] : '';
      const stepState = typeof rec['state'] === 'string' ? rec['state'] : '';

      if (stepType === 'tool' && stepState === 'ACTIVE') {
        state.steps += 1;
        const toolName = typeof rec['tool_name'] === 'string' ? rec['tool_name'] : 'tool';
        const toolInfo = rec['tool_info'];
        const params =
          toolInfo && typeof toolInfo === 'object' && !Array.isArray(toolInfo)
            ? ((toolInfo as Record<string, unknown>)['parameters'] as Record<string, unknown> | undefined)
            : undefined;
        const summary = formatAgyToolSummary(toolName, params, opts.uiLang);
        if (state.toolCalls.length < 30) state.toolCalls.push(summary);
        events.push({ type: 'tool_call', tool: toolName, summary });
        return events;
      }

      if (stepType === 'agent_response') {
        const thoughtDelta =
          (typeof rec['thinking_delta'] === 'string' && rec['thinking_delta']) ||
          (typeof rec['reasoning_delta'] === 'string' && rec['reasoning_delta']) ||
          (typeof rec['thought_delta'] === 'string' && rec['thought_delta']) ||
          '';
        if (thoughtDelta) {
          state.thinkingPreview = `${state.thinkingPreview}${thoughtDelta}`.slice(-1_200);
          events.push({ type: 'reasoning_delta', delta: thoughtDelta });
        }

        const textDelta = typeof rec['text_delta'] === 'string' ? rec['text_delta'] : '';
        if (textDelta) {
          state.streamedText += textDelta;
          if (opts.streamText) {
            events.push({ type: 'text_delta', delta: textDelta });
          }
        }
      }
      return events;
    }

    if (eventType === 'result') {
      const res = parsed['result'];
      if (!res || typeof res !== 'object' || Array.isArray(res)) return events;
      const rec = res as Record<string, unknown>;
      const status = typeof rec['status'] === 'string' ? rec['status'] : '';
      if (status === 'ERROR') {
        state.errorMessage =
          typeof rec['error'] === 'string' && rec['error'] ? rec['error'] : 'Antigravity CLI returned ERROR status';
      }
      if (rec['structured_output'] !== undefined && rec['structured_output'] !== null) {
        state.structuredOutput = rec['structured_output'];
      }
      if (typeof rec['response'] === 'string' && rec['response']) {
        state.finalText = rec['response'];
      }
      const deniedActions = Array.isArray(rec['denied_actions']) ? rec['denied_actions'] : [];
      if (
        !state.errorMessage &&
        !state.finalText &&
        state.structuredOutput === undefined &&
        deniedActions.length > 0
      ) {
        const names = deniedActions
          .map((item) => {
            if (!item || typeof item !== 'object') return '';
            const d = item as Record<string, unknown>;
            return (
              (typeof d['display_name'] === 'string' && d['display_name']) ||
              (typeof d['action'] === 'string' && d['action']) ||
              ''
            );
          })
          .filter(Boolean);
        state.errorMessage = `Antigravity CLI auto-denied headless tool permission(s): ${names.join(', ') || 'unknown'}`;
      }
      const usage = rec['usage'];
      if (usage && typeof usage === 'object' && !Array.isArray(usage)) {
        const u = usage as Record<string, unknown>;
        if (typeof u['input_tokens'] === 'number') state.inputTokens = u['input_tokens'];
        if (typeof u['output_tokens'] === 'number') state.outputTokens = u['output_tokens'];
      }
    }

    return events;
  },
};
