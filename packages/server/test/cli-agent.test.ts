import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { UpsertProviderInputSchema } from '@deepviewer/shared';
import { parseAgyModelsOutput, parseCodexModelsCache } from '../src/agent/cli/detect.js';
import { codexCliDriver } from '../src/agent/cli/drivers/codex.driver.js';
import { antigravityCliDriver } from '../src/agent/cli/drivers/antigravity.driver.js';
import { runCliProcess } from '../src/agent/cli/runner.js';
import type { CliDriverState } from '../src/agent/cli/types.js';

function emptyState(): CliDriverState {
  return {
    finalText: '',
    streamedText: '',
    inputTokens: 0,
    outputTokens: 0,
    toolCalls: [],
    thinkingPreview: '',
    steps: 0,
  };
}

describe('CLI Agent provider schema', () => {
  it('accepts cli_agent without baseUrl/model/apiKey and requires cliConfig', () => {
    const ok = UpsertProviderInputSchema.safeParse({
      name: 'Codex Local',
      kind: 'cli_agent',
      cliConfig: { engine: 'codex', timeoutSec: 300 },
    });
    expect(ok.success).toBe(true);

    const missingCfg = UpsertProviderInputSchema.safeParse({
      name: 'Broken CLI',
      kind: 'cli_agent',
    });
    expect(missingCfg.success).toBe(false);
  });
});

describe('parseAgyModelsOutput', () => {
  it('strips spinner ANSI fragments and extracts model id/label pairs', () => {
    const raw =
      '\r⠋ Fetching available models...\r⠙ Fetching available models...\rgemini-4-neon-high            Gemini Neon (High)\nclaude-opus-5-5-high          Claude Opus 5.5 (High)\n';
    expect(parseAgyModelsOutput(raw)).toEqual([
      { id: 'gemini-4-neon-high', label: 'Gemini Neon (High)' },
      { id: 'claude-opus-5-5-high', label: 'Claude Opus 5.5 (High)' },
    ]);
  });
});

describe('parseCodexModelsCache', () => {
  it('filters hidden models and sorts visible models by priority', () => {
    const raw = JSON.stringify({
      models: [
        { slug: 'gpt-6-luna', display_name: 'GPT-6-Luna', visibility: 'list', priority: 9 },
        { slug: 'gpt-reserve', display_name: 'GPT-Reserve', visibility: 'hide', priority: 4 },
        { slug: 'gpt-6.3-astra', display_name: 'GPT-6.3-Astra', visibility: 'list', priority: 1 },
      ],
    });
    expect(parseCodexModelsCache(raw)).toEqual([
      { id: 'gpt-6.3-astra', label: 'GPT-6.3-Astra' },
      { id: 'gpt-6-luna', label: 'GPT-6-Luna' },
    ]);
  });
});

describe('codexCliDriver', () => {
  it('builds read-only codex exec invocation with schema and stdin prompt', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dv-codex-test-'));
    try {
      const inv = codexCliDriver.buildInvocation({
        binaryPath: '/usr/local/bin/codex',
        cwd: '/repo/wt',
        prompt: 'Review this PR',
        model: 'gpt-5.3-codex',
        reasoningEffort: 'xhigh',
        jsonSchema: { type: 'object' },
        tempDir: tmp,
      });
      expect(inv.args).toContain('exec');
      expect(inv.args).toContain('--json');
      expect(inv.args).toContain('read-only');
      expect(inv.args).toContain('--skip-git-repo-check');
      expect(inv.args).toContain('--ephemeral');
      expect(inv.args).toContain('-m');
      expect(inv.args).toContain('gpt-5.3-codex');
      expect(inv.args).toContain('-c');
      expect(inv.args).toContain('model_reasoning_effort="xhigh"');
      expect(inv.args[inv.args.length - 1]).toBe('-');
      expect(inv.stdinPrompt).toBe('Review this PR');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('parses Codex JSONL stream events and usage', () => {
    const state = emptyState();
    const ev1 = codexCliDriver.parseLine(
      JSON.stringify({ type: 'item.started', item: { type: 'command_execution', command: 'git diff HEAD~1' } }),
      state,
      { streamText: false, uiLang: 'en' },
    );
    expect(ev1[0]).toMatchObject({ type: 'tool_call', tool: 'command_execution' });

    const ev2 = codexCliDriver.parseLine(
      JSON.stringify({ type: 'item.completed', item: { type: 'reasoning', text: 'Checking null guard' } }),
      state,
      { streamText: false, uiLang: 'en' },
    );
    expect(ev2[0]).toEqual({ type: 'reasoning_delta', delta: 'Checking null guard' });

    codexCliDriver.parseLine(
      JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: '{"comments":[]}' } }),
      state,
      { streamText: false, uiLang: 'en' },
    );
    codexCliDriver.parseLine(
      JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 1200, output_tokens: 340 } }),
      state,
      { streamText: false, uiLang: 'en' },
    );
    expect(state.finalText).toBe('{"comments":[]}');
    expect(state.inputTokens).toBe(1200);
    expect(state.outputTokens).toBe(340);
  });
});

describe('antigravityCliDriver', () => {
  it('builds sandboxed agy invocation and falls back to temp file for huge prompts', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dv-agy-test-'));
    try {
      const huge = 'x'.repeat(100_000);
      const inv = antigravityCliDriver.buildInvocation({
        binaryPath: '/Users/me/.gemini/bin/agy',
        cwd: '/repo/wt',
        extraReadableDirs: ['/repo/bare'],
        prompt: huge,
        model: 'gemini-4-neon-high',
        reasoningEffort: 'high',
        jsonSchema: { type: 'object' },
        tempDir: tmp,
      });
      expect(inv.args).toContain('--disable-slash-commands');
      expect(inv.args).toContain('--sandbox');
      expect(inv.args).toContain('--settings');
      const settingsIdx = inv.args.indexOf('--settings');
      const settingsPath = inv.args[settingsIdx + 1]!;
      expect(fs.existsSync(settingsPath)).toBe(true);
      const settingsJson = JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as {
        permissions: { allow: string[]; deny: string[] };
      };
      expect(settingsJson.permissions.allow.some((r) => r.includes('git'))).toBe(true);
      expect(settingsJson.permissions.deny.some((r) => r.includes('$'))).toBe(true);
      expect(inv.args).toContain('/repo/bare');
      expect(inv.args).toContain(tmp);
      // Model already encodes -high, so --effort must be omitted to avoid agy CLI conflict
      expect(inv.args).not.toContain('--effort');
      expect(inv.args.some((a) => a.startsWith('--print=Read the complete task instructions'))).toBe(true);
      expect(fs.existsSync(path.join(tmp, 'prompt.md'))).toBe(true);

      const invNoSuffix = antigravityCliDriver.buildInvocation({
        binaryPath: '/Users/me/.gemini/bin/agy',
        cwd: '/repo/wt',
        prompt: 'hello',
        model: 'gemini-pro-orchestrator-neon',
        reasoningEffort: 'high',
        tempDir: tmp,
      });
      expect(invNoSuffix.args).toContain('--effort');
      expect(invNoSuffix.args).toContain('high');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('parses Antigravity stream-json tool, delta, and structured_output result events', () => {
    const state = emptyState();
    const ev1 = antigravityCliDriver.parseLine(
      JSON.stringify({
        event: 'step_update',
        step_update: {
          step_type: 'tool',
          state: 'ACTIVE',
          tool_name: 'read_file',
          tool_info: { parameters: { Path: '/repo/src/index.ts' } },
        },
      }),
      state,
      { streamText: true, uiLang: 'en' },
    );
    expect(ev1[0]).toEqual({ type: 'tool_call', tool: 'read_file', summary: 'Read index.ts' });

    const ev2 = antigravityCliDriver.parseLine(
      JSON.stringify({
        event: 'step_update',
        step_update: { step_type: 'agent_response', state: 'ACTIVE', text_delta: 'Hello' },
      }),
      state,
      { streamText: true, uiLang: 'en' },
    );
    expect(ev2[0]).toEqual({ type: 'text_delta', delta: 'Hello' });

    antigravityCliDriver.parseLine(
      JSON.stringify({
        event: 'result',
        result: {
          status: 'SUCCESS',
          response: '{"pong":true}',
          structured_output: { pong: true },
          usage: { input_tokens: 500, output_tokens: 25 },
        },
      }),
      state,
      { streamText: true, uiLang: 'en' },
    );
    expect(state.structuredOutput).toEqual({ pong: true });
    expect(state.inputTokens).toBe(500);
    expect(state.outputTokens).toBe(25);

    const deniedState = emptyState();
    antigravityCliDriver.parseLine(
      JSON.stringify({
        event: 'result',
        result: {
          status: 'SUCCESS',
          response: '',
          denied_actions: [{ action: 'command', display_name: 'Bash' }],
        },
      }),
      deniedState,
      { streamText: false, uiLang: 'en' },
    );
    expect(deniedState.errorMessage).toContain('Bash');
  });
});

describe('runCliProcess and whole-PR single delegation', () => {
  it('streams NDJSON from subprocess and handles AbortSignal cleanly', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dv-runner-test-'));
    const scriptPath = path.join(tmp, 'fake-agy.mjs');
    fs.writeFileSync(
      scriptPath,
      [
        'console.log(JSON.stringify({ event: "step_update", step_update: { step_type: "tool", state: "ACTIVE", tool_name: "read_file", tool_info: { parameters: { Path: "/repo/a.ts" } } } }));',
        'console.log(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "{\\"comments\\":[]}", structured_output: { comments: [] }, usage: { input_tokens: 100, output_tokens: 20 } } }));',
      ].join('\n'),
      'utf8',
    );
    const driver = {
      ...antigravityCliDriver,
      buildInvocation: (opts: Parameters<typeof antigravityCliDriver.buildInvocation>[0]) => ({
        binary: process.execPath,
        args: [scriptPath],
        cwd: opts.cwd,
      }),
    };
    const seenEvents: string[] = [];
    try {
      const res = await runCliProcess({
        driver,
        binaryPath: process.execPath,
        cwd: tmp,
        prompt: 'hello',
        signal: new AbortController().signal,
        onEvent: (ev) => {
          seenEvents.push(ev.type);
        },
      });
      expect(res.structuredOutput).toEqual({ comments: [] });
      expect(res.usage).toEqual({ inputTokens: 100, outputTokens: 20 });
      expect(seenEvents).toContain('tool_call');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('delegates an entire multi-file PR in a single CLI invocation and validates anchors', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dv-wholepr-test-'));
    const fakeBin = path.join(tmp, process.platform === 'win32' ? 'codex.cmd' : 'fake-codex');
    const entry = process.platform === 'win32'
      ? path.join(tmp, 'node_modules', '@openai', 'codex', 'bin', 'codex.js')
      : fakeBin;
    if (entry !== fakeBin) {
      fs.writeFileSync(fakeBin, '@exit /b 1');
      fs.mkdirSync(path.dirname(entry), { recursive: true });
      fs.writeFileSync(path.join(path.dirname(entry), 'package.json'), '{"type":"module"}');
    }
    fs.writeFileSync(
      entry,
      `#!${process.execPath}
import fs from 'node:fs';
const args = process.argv.slice(2);
const outIdx = args.indexOf('--output-last-message');
const payload = JSON.stringify({
  comments: [
    { filePath: 'src/a.ts', side: 'RIGHT', startLine: 2, endLine: 2, severity: 'bug', title: 'Null risk', body: 'Check null' },
    { filePath: 'src/b.ts', side: 'RIGHT', startLine: 999, endLine: 999, severity: 'suggestion', title: 'Clamped line', body: 'Should clamp safely' }
  ]
});
if (outIdx >= 0 && args[outIdx + 1]) fs.writeFileSync(args[outIdx + 1], payload, 'utf8');
console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: payload } }));
console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 400, output_tokens: 80 } }));
`,
      { encoding: 'utf8', mode: 0o755 },
    );

    const { runCliPrReviewTask } = await import('../src/agent/cli/pr-review-cli.js');
    const diffFiles = [
      {
        path: 'src/a.ts',
        oldPath: null,
        status: 'modified' as const,
        additions: 1,
        deletions: 0,
        isBinary: false,
        isIgnored: false,
        isNonBusiness: false,
        fileBlobSha: 'sha-a',
        fileHunkHash: 'hash-a',
        legalLeftLines: [1],
        legalRightLines: [1, 2],
        hunks: [
          {
            header: '@@ -1,2 +1,3 @@',
            oldStart: 1,
            oldLines: 2,
            newStart: 1,
            newLines: 3,
            lines: [
              { type: 'context' as const, oldLine: 1, newLine: 1, content: 'export const x = 1;' },
              { type: 'add' as const, oldLine: null, newLine: 2, content: 'export const y = foo.bar;' },
            ],
          },
        ],
      },
      {
        path: 'src/b.ts',
        oldPath: null,
        status: 'modified' as const,
        additions: 1,
        deletions: 0,
        isBinary: false,
        isIgnored: false,
        isNonBusiness: false,
        fileBlobSha: 'sha-b',
        fileHunkHash: 'hash-b',
        legalLeftLines: [],
        legalRightLines: [2],
        hunks: [
          {
            header: '@@ -1,1 +1,2 @@',
            oldStart: 1,
            oldLines: 1,
            newStart: 1,
            newLines: 2,
            lines: [{ type: 'add' as const, oldLine: null, newLine: 2, content: 'export const z = 2;' }],
          },
        ],
      },
    ];

    const emitted: Array<{ type: string; payload?: unknown }> = [];
    try {
      await runCliPrReviewTask(
        {
          id: 'cli-1',
          name: 'Codex Test',
          kind: 'cli_agent',
          protocol: 'openai',
          baseUrl: '',
          model: 'gpt-5.3-codex',
          hasApiKey: false,
          apiKey: '',
          temperature: 0.2,
          maxToolSteps: 25,
          maxTokens: 65536,
          reasoningEffort: 'high',
          extraHeaders: {},
          cliConfig: { engine: 'codex', binaryPath: fakeBin, extraArgs: [], timeoutSec: 60 },
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        },
        {
          kind: 'pr_review',
          ctx: {
            prMeta: {
              id: 'pr-1',
              repoId: 'r-1',
              prNumber: 7,
              title: 'Test PR',
              body: 'Body',
              state: 'open',
              isDraft: false,
              author: 'alice',
              authorAvatarUrl: null,
              headRef: 'feat',
              baseRef: 'main',
              headSha: 'abcdef123456',
              baseSha: '123456abcdef',
              worktreeHeadSha: 'abcdef123456',
              commitsCount: 1,
              changedFilesCount: 2,
              additions: 2,
              deletions: 0,
              url: 'https://github.com/o/r/pull/7',
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
            },
            worktreeDir: tmp,
            bareDir: tmp,
            baseSha: '123456abcdef',
            mergeBaseSha: '123456abcdef',
            headSha: 'abcdef123456',
            diffFiles,
            uiLang: 'en',
          },
          targetFiles: diffFiles,
          remoteComments: [],
          customPrompt: 'Be strict',
          mode: 'smart',
        },
        new AbortController().signal,
        (ev) => {
          emitted.push(ev);
        },
      );

      const candidates = emitted
        .filter((e) => e.type === 'result' && (e.payload as Record<string, unknown>)?.['candidate'])
        .map((e) => (e.payload as { candidate: Record<string, unknown> }).candidate);
      expect(candidates).toHaveLength(2);
      expect(candidates[0]).toMatchObject({ filePath: 'src/a.ts', startLine: 2, anchorType: 'line' });
      expect(candidates[1]).toMatchObject({ filePath: 'src/b.ts', anchorType: 'file', startLine: null });

      const completed = emitted.find(
        (e) => e.type === 'result' && (e.payload as Record<string, unknown>)?.['batchCompleted'],
      );
      expect(completed).toBeTruthy();
      const batchCompleted = (completed!.payload as { batchCompleted: { filePaths: string[]; countsByFile: Record<string, number> } }).batchCompleted;
      expect(batchCompleted.filePaths).toEqual(['src/a.ts', 'src/b.ts']);
      expect(batchCompleted.countsByFile).toEqual({ 'src/a.ts': 1, 'src/b.ts': 1 });
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
