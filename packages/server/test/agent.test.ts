import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'deepviewer-agent-test-'));
const wtDir = path.join(tmpRoot, 'worktree');
fs.mkdirSync(path.join(wtDir, 'src'), { recursive: true });
fs.writeFileSync(
  path.join(wtDir, 'src', 'auth.ts'),
  Array.from({ length: 250 }, (_, i) => `line ${i + 1}`).join('\n') + '\n',
);
fs.writeFileSync(path.join(wtDir, 'src', 'helper.ts'), 'export function helper() { return "callme"; }\n');
fs.writeFileSync(path.join(wtDir, 'logo.bin'), Buffer.from([0, 1, 2, 0, 3]));
const outsideDir = path.join(tmpRoot, 'outside');
fs.mkdirSync(outsideDir);
fs.writeFileSync(path.join(outsideDir, 'passwd'), 'fixture');
fs.symlinkSync(outsideDir, path.join(wtDir, 'etc-link'), process.platform === 'win32' ? 'junction' : 'dir');

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 't',
      GIT_AUTHOR_EMAIL: 't@t',
      GIT_COMMITTER_NAME: 't',
      GIT_COMMITTER_EMAIL: 't@t',
    },
  });
}
const bareDir = path.join(tmpRoot, 'bare.git');
git(wtDir, ['init', '-b', 'main']);
git(wtDir, ['add', '-A']);
git(wtDir, ['commit', '-m', 'init']);
fs.mkdirSync(bareDir, { recursive: true });
git(bareDir, ['init', '--bare']);
git(wtDir, ['remote', 'add', 'origin', bareDir]);
git(wtDir, ['push', 'origin', 'main']);
const headSha = git(wtDir, ['rev-parse', 'HEAD']).trim();

const tools = await import('../src/agent/tools.js');
const jsonRepair = await import('../src/agent/json-repair.js');
const anthropic = await import('../src/agent/llm-clients/anthropic.client.js');
const registry = await import('../src/agent/registry.js');
const discuss = await import('../src/agent/tasks/comment-discuss.task.js');
const { runStructuredAgentLoop } = await import('../src/agent/builtin.provider.js');
const zc = await import('zod');
const z: typeof import('zod').z = (zc as unknown as { z: typeof import('zod').z }).z ?? zc;

const ctx = { worktreeDir: wtDir, bareDir, mergeBaseSha: headSha };
const signal = new AbortController().signal;

afterAll(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe('assertSafeWorktreePath', () => {
  it('blocks absolute paths and ../ traversal', () => {
    expect(() => tools.assertSafeWorktreePath(wtDir, '/etc/passwd')).toThrow(/Absolute/);
    expect(() => tools.assertSafeWorktreePath(wtDir, '../outside.txt')).toThrow(/traversal/);
    expect(() => tools.assertSafeWorktreePath(wtDir, 'src/../../etc/passwd')).toThrow(/traversal/);
  });

  it('blocks symlink escape', () => {
    expect(() => tools.assertSafeWorktreePath(wtDir, 'etc-link/passwd')).toThrow(/Symlink/);
  });

  it('allows normal relative paths', () => {
    const resolved = tools.assertSafeWorktreePath(wtDir, 'src/auth.ts');
    // realpathSync 在 macOS 上可能把 /var 解析为 /private/var，这里按真实路径比对
    expect(resolved).toBe(fs.realpathSync(path.join(wtDir, 'src', 'auth.ts')));
  });
});

describe('read-only tools', () => {
  it('read_file returns numbered lines and supports ranges', async () => {
    const executor = tools.createToolExecutor(ctx);
    const out = await executor.execute('read_file', JSON.stringify({ path: 'src/auth.ts', startLine: 5, endLine: 8 }), signal);
    expect(out).toContain('L5: line 5');
    expect(out).toContain('L8: line 8');
    expect(out).not.toContain('L9:');
  });

  it('read_file caps at 300 lines', async () => {
    const executor = tools.createToolExecutor(ctx);
    const out = await executor.execute('read_file', JSON.stringify({ path: 'src/auth.ts' }), signal);
    const lines = out.split('\n');
    expect(lines.length).toBeLessThanOrEqual(300);
  });

  it('read_file rejects binary files', async () => {
    const executor = tools.createToolExecutor(ctx);
    await expect(
      executor.execute('read_file', JSON.stringify({ path: 'logo.bin' }), signal),
    ).rejects.toThrow(/Binary/);
  });

  it('truncates outputs over 12000 chars', async () => {
    const executor = tools.createToolExecutor(ctx);
    const out = await executor.execute('read_file', JSON.stringify({ path: 'src/auth.ts', startLine: 1, endLine: 250 }), signal);
    if (out.length > 12000) {
      expect(out.endsWith(`[truncated: output exceeded 12000 chars]`)).toBe(true);
    }
  });

  it('search_code finds matches and falls back to git grep', async () => {
    const executor = tools.createToolExecutor(ctx);
    const out = await executor.execute('search_code', JSON.stringify({ query: 'callme' }), signal);
    expect(out.split(path.sep).join('/')).toContain('src/helper.ts:1');
    const noMatch = await executor.execute('search_code', JSON.stringify({ query: 'zzz-definitely-not-there' }), signal);
    expect(noMatch).toContain('No matches');
  });

  it('git_show_base reads base version of a file', async () => {
    const executor = tools.createToolExecutor(ctx);
    const out = await executor.execute('git_show_base', JSON.stringify({ path: 'src/helper.ts' }), signal);
    expect(out).toContain('L1:');
  });

  it('git_blame parses porcelain output', async () => {
    const executor = tools.createToolExecutor(ctx);
    const out = await executor.execute('git_blame', JSON.stringify({ path: 'src/helper.ts', startLine: 1, endLine: 1 }), signal);
    expect(out).toMatch(/^L1 \([0-9a-f]{8} t \d{4}-\d{2}-\d{2}\): /);
  });

  it('git_blame rejects ranges over 80 lines', async () => {
    const executor = tools.createToolExecutor(ctx);
    await expect(
      executor.execute('git_blame', JSON.stringify({ path: 'src/helper.ts', startLine: 1, endLine: 100 }), signal),
    ).rejects.toThrow(/80/);
  });
});

describe('json-repair', () => {
  it('extracts from ```json fence', () => {
    const text = 'prefix\n```json\n{"a": 1}\n```\nsuffix';
    expect(jsonRepair.extractJson(text)).toEqual({ a: 1 });
  });

  it('extracts balanced object from prose', () => {
    expect(jsonRepair.extractJson('结论如下 {"a": {"b": [1,2]}} 完毕')).toEqual({ a: { b: [1, 2] } });
  });

  it('extracts array payloads', () => {
    expect(jsonRepair.extractJson('["x","y"]')).toEqual(['x', 'y']);
  });

  it('returns undefined on garbage', () => {
    expect(jsonRepair.extractJson('no json here')).toBeUndefined();
  });
});

describe('anthropic client message mapping', () => {
  it('merges consecutive tool results into a single user message', () => {
    const messages = [
      { role: 'system' as const, content: 'sys' },
      { role: 'user' as const, content: 'q' },
      {
        role: 'assistant' as const,
        content: '',
        toolCalls: [
          { id: 't1', name: 'read_file', argumentsJson: '{"path":"a.ts"}' },
          { id: 't2', name: 'search_code', argumentsJson: '{"query":"x"}' },
        ],
      },
      { role: 'tool' as const, content: 'result1', toolCallId: 't1' },
      { role: 'tool' as const, content: 'result2', toolCallId: 't2' },
    ];
    const { system, messages: mapped } = anthropic.toAnthropicMessages(messages);
    expect(system).toBe('sys');
    // user, assistant(tool_use), user(merged tool_result) — 3 条，绝不出现连续 user
    expect(mapped).toHaveLength(3);
    const merged = mapped[2]!;
    expect(merged.role).toBe('user');
    const content = merged.content as Array<{ type: string; tool_use_id: string }>;
    expect(content).toHaveLength(2);
    expect(content[0]).toMatchObject({ type: 'tool_result', tool_use_id: 't1' });
    expect(content[1]).toMatchObject({ type: 'tool_result', tool_use_id: 't2' });
  });

  it('maps assistant toolCalls to tool_use blocks', () => {
    const { messages } = anthropic.toAnthropicMessages([
      {
        role: 'assistant',
        content: 'thinking',
        toolCalls: [{ id: 't9', name: 'list_dir', argumentsJson: '{"path":"."}' }],
      },
    ]);
    const content = messages[0]!.content as Array<{ type: string }>;
    expect(content[0]).toMatchObject({ type: 'text', text: 'thinking' });
    expect(content[1]).toMatchObject({ type: 'tool_use', id: 't9', name: 'list_dir' });
  });
});

describe('structured loop behaviors', () => {
  const providerConfig = {
    id: 'p1',
    name: 'test',
    kind: 'builtin_llm' as const,
    protocol: 'openai' as const,
    baseUrl: 'http://localhost',
    model: 'test-model',
    hasApiKey: true,
    apiKey: 'key',
    temperature: 0.2,
    maxToolSteps: 25,
    maxTokens: 8192,
    extraHeaders: {},
    createdAt: '',
    updatedAt: '',
  };

  function makeClientWithSequence(responses: Array<{ content: string; toolCalls?: Array<{ id: string; name: string; argumentsJson: string }> }>) {
    let call = 0;
    const requests: Array<{ messages: unknown[]; tools?: unknown[] }> = [];
    return {
      requests,
      client: {
        async complete(opts: { messages: unknown[]; tools?: unknown[] }) {
          requests.push({ messages: opts.messages, tools: opts.tools });
          const res = responses[Math.min(call, responses.length - 1)]!;
          call += 1;
          return { content: res.content, toolCalls: res.toolCalls ?? [], usage: { inputTokens: 10, outputTokens: 5 } };
        },
      },
    };
  }

  const schema = z.object({ answer: z.string() });

  it('retries once with error feedback when JSON invalid, then succeeds', async () => {
    const { client, requests } = makeClientWithSequence([
      { content: 'I will answer: oops not json' },
      { content: '```json\n{"answer":"fixed"}\n```' },
    ]);
    const result = await runStructuredAgentLoop({
      client,
      provider: providerConfig,
      systemPrompt: 'sys',
      userPrompt: 'u',
      tools: [],
      executeTool: async () => '',
      schema,
      signal,
    });
    expect(result.data).toEqual({ answer: 'fixed' });
    // 第二次请求应先包含模型原始错误 assistant 输出，再附带校验失败 user 反馈
    const msgs = requests[1]!.messages as Array<{ role: string; content: string }>;
    expect(msgs.at(-2)).toEqual({ role: 'assistant', content: 'I will answer: oops not json' });
    const lastMsg = msgs.at(-1)!;
    expect(lastMsg.role).toBe('user');
    expect(lastMsg.content).toContain('failed format validation');
  });

  it('throws LLM_API_ERROR after the single repair retry fails', async () => {
    const { client } = makeClientWithSequence([
      { content: 'bad' },
      { content: 'still bad' },
    ]);
    await expect(
      runStructuredAgentLoop({
        client,
        provider: providerConfig,
        systemPrompt: 'sys',
        userPrompt: 'u',
        tools: [],
        executeTool: async () => '',
        schema,
        signal,
      }),
    ).rejects.toMatchObject({ code: 'LLM_API_ERROR' });
  });

  it('executes tool calls and feeds results back', async () => {
    const { client, requests } = makeClientWithSequence([
      { content: '', toolCalls: [{ id: 'c1', name: 'search_code', argumentsJson: '{"query":"q"}' }] },
      { content: '```json\n{"answer":"done"}\n```' },
    ]);
    const toolExecutions: string[] = [];
    const result = await runStructuredAgentLoop({
      client,
      provider: providerConfig,
      systemPrompt: 'sys',
      userPrompt: 'u',
      tools: [{ name: 'search_code', description: '', parameters: {} }],
      executeTool: async (name) => {
        toolExecutions.push(name);
        return 'tool output';
      },
      schema,
      signal,
    });
    expect(result.data).toEqual({ answer: 'done' });
    expect(toolExecutions).toEqual(['search_code']);
    // tool 消息被送回模型
    const toolMsg = requests[1]!.messages.find((m) => (m as { role: string }).role === 'tool') as { role: string; content: string };
    expect(toolMsg.content).toBe('tool output');
  });

  it('prompts the model to emit final JSON when tool budget exhausted', async () => {
    const responses = [
      { content: '', toolCalls: [{ id: 'c1', name: 'search_code', argumentsJson: '{}' }] },
      { content: '', toolCalls: [{ id: 'c2', name: 'search_code', argumentsJson: '{}' }] },
      { content: '```json\n{"answer":"last"}\n```' },
    ];
    const { client, requests } = makeClientWithSequence(responses);
    const result = await runStructuredAgentLoop({
      client,
      provider: { ...providerConfig, maxToolSteps: 3 },
      systemPrompt: 'sys',
      userPrompt: 'u',
      tools: [{ name: 'search_code', description: '', parameters: {} }],
      executeTool: async () => 'x',
      schema,
      signal,
    });
    expect(result.data).toEqual({ answer: 'last' });
    // 第三次调用：无 tools + 上限提示
    const last = requests[2]!;
    expect(last.tools).toEqual([]);
    const messages = last.messages as Array<{ role: string; content: string }>;
    expect(messages.some((m) => m.content.includes('Tool step budget reached'))).toBe(true);
  });

  it('aborts immediately when signal already aborted', async () => {
    const { client } = makeClientWithSequence([{ content: 'x' }]);
    const controller = new AbortController();
    controller.abort();
    await expect(
      runStructuredAgentLoop({
        client,
        provider: providerConfig,
        systemPrompt: 'sys',
        userPrompt: 'u',
        tools: [],
        executeTool: async () => '',
        schema,
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ code: 'TASK_ABORTED' });
  });
});

describe('registry', () => {
  it('dispatches builtin_llm and cli_agent, and rejects reserved http_agent', () => {
    expect(registry.getAgentProvider('builtin_llm').kind).toBe('builtin_llm');
    expect(registry.getAgentProvider('cli_agent').kind).toBe('cli_agent');
    expect(() => registry.getAgentProvider('http_agent')).toThrow(/v0.2/);
  });
});

describe('comment_discuss helpers', () => {
  it('parses suggested_revision blocks', () => {
    const text = '答案在这里。\n\n<suggested_revision>\n{"title":"新标题","body":"新正文"}\n</suggested_revision>';
    expect(discuss.parseSuggestedRevision(text)).toEqual({ title: '新标题', body: '新正文' });
    expect(discuss.stripSuggestedRevision(text)).toBe('答案在这里。');
    expect(discuss.parseSuggestedRevision('no block')).toBeNull();
  });

  it('parses and strips suggested_comment blocks for context discussions', async () => {
    const ctxDiscuss = await import('../src/agent/tasks/context-discuss.task.js');
    const raw =
      '核实后发现第 42 行确实缺少空值检查。\n\n<suggested_comment>\n{"side":"RIGHT","startLine":42,"endLine":45,"severity":"bug","title":"缺少空值保护","body":"当 x 为空时会抛异常"}\n</suggested_comment>';
    expect(ctxDiscuss.parseSuggestedComment(raw)).toEqual({
      side: 'RIGHT',
      startLine: 42,
      endLine: 45,
      severity: 'bug',
      title: '缺少空值保护',
      body: '当 x 为空时会抛异常',
    });
    expect(ctxDiscuss.stripSuggestedComment(raw)).toBe('核实后发现第 42 行确实缺少空值检查。');
    expect(ctxDiscuss.parseSuggestedComment('normal reply')).toBeNull();
  });
});

describe('anthropic consecutive user merge', () => {
  it('merges tool results followed by a user text prompt into a single user message', () => {
    const mapped = anthropic.toAnthropicMessages([
      { role: 'user', content: 'review' },
      { role: 'assistant', content: '', toolCalls: [{ id: 't1', name: 'read_file', argumentsJson: '{}' }] },
      { role: 'tool', content: 'file body', toolCallId: 't1' },
      { role: 'user', content: '工具调用步数已达上限，请立即输出 JSON' },
    ]);
    expect(mapped.messages).toHaveLength(3);
    expect(mapped.messages.map((m) => m['role'])).toEqual(['user', 'assistant', 'user']);
    const mergedContent = mapped.messages[2]!['content'] as Array<{ type: string }>;
    expect(mergedContent.map((b) => b.type)).toEqual(['tool_result', 'text']);
  });
});

describe('openai responses client', () => {
  it('maps system/tool/assistant messages into Responses API instructions + input', async () => {
    const mod = await import('../src/agent/llm-clients/openai-responses.client.js');
    const mapped = mod.toResponsesInput([
      { role: 'system', content: 'be strict' },
      { role: 'user', content: 'check auth.ts' },
      {
        role: 'assistant',
        content: '',
        toolCalls: [{ id: 'call_1', name: 'read_file', argumentsJson: '{"path":"auth.ts"}' }],
      },
      { role: 'tool', content: 'L1: ok', toolCallId: 'call_1' },
    ]);
    expect(mapped.instructions).toBe('be strict');
    expect(mapped.input).toEqual([
      { type: 'message', role: 'user', content: 'check auth.ts' },
      { type: 'function_call', call_id: 'call_1', name: 'read_file', arguments: '{"path":"auth.ts"}' },
      { type: 'function_call_output', call_id: 'call_1', output: 'L1: ok' },
    ]);
  });

  it('parses text and function_call items from Responses API body', async () => {
    const mod = await import('../src/agent/llm-clients/openai-responses.client.js');
    const parsed = mod.fromResponsesBody({
      output: [
        { type: 'message', content: [{ type: 'output_text', text: 'hello ' }] },
        { type: 'function_call', call_id: 'fc_1', name: 'search_code', arguments: '{"query":"x"}' },
      ],
      usage: { input_tokens: 120, output_tokens: 45 },
    });
    expect(parsed.content).toBe('hello ');
    expect(parsed.toolCalls).toEqual([
      { id: 'fc_1', name: 'search_code', argumentsJson: '{"query":"x"}' },
    ]);
    expect(parsed.usage).toEqual({ inputTokens: 120, outputTokens: 45 });
  });
});

describe('harness optimizations (parallel tools, dedup, context preloader, fallbacks)', () => {
  const providerConfig = {
    id: 'p1',
    name: 'test',
    kind: 'builtin_llm' as const,
    protocol: 'openai' as const,
    baseUrl: 'http://localhost',
    model: 'test-model',
    hasApiKey: true,
    apiKey: 'key',
    temperature: 0.2,
    maxToolSteps: 25,
    maxTokens: 8192,
    extraHeaders: {},
    createdAt: '',
    updatedAt: '',
  };

  it('executes tool calls in parallel, deduplicates identical canonical calls, and preserves order', async () => {
    const requests: Array<{ messages: unknown[]; tools?: unknown[]; jsonMode?: boolean }> = [];
    let turn = 0;
    const client = {
      async complete(opts: { messages: unknown[]; tools?: unknown[]; jsonMode?: boolean }) {
        requests.push({ messages: opts.messages, tools: opts.tools, jsonMode: opts.jsonMode });
        turn += 1;
        if (turn === 1) {
          return {
            content: '',
            toolCalls: [
              { id: 'c1', name: 'read_file', argumentsJson: '{"path":"a.ts","startLine":1}' },
              { id: 'c2', name: 'search_code', argumentsJson: '{"query":"foo"}' },
              // 与 c1 参数语义相同（键序不同），应命中去重缓存
              { id: 'c3', name: 'read_file', argumentsJson: '{"startLine":1,"path":"a.ts"}' },
            ],
          };
        }
        return { content: '{"ok":true}', toolCalls: [] };
      },
    };

    let active = 0;
    let maxConcurrent = 0;
    const executed: string[] = [];
    const result = await runStructuredAgentLoop({
      client,
      provider: providerConfig,
      systemPrompt: 'sys',
      userPrompt: 'u',
      tools: [{ name: 'read_file', description: '', parameters: {} }],
      maxSteps: 3,
      executeTool: async (name, argsJson) => {
        active += 1;
        maxConcurrent = Math.max(maxConcurrent, active);
        executed.push(`${name}:${argsJson}`);
        await new Promise((r) => setTimeout(r, 25));
        active -= 1;
        return `res:${name}`;
      },
      schema: z.object({ ok: z.boolean() }),
      signal,
    });

    expect(result.data).toEqual({ ok: true });
    expect(maxConcurrent).toBe(2);
    expect(executed).toHaveLength(2);
    const toolMsgs = (requests[1]!.messages as Array<{ role: string; toolCallId?: string; content: string }>).filter(
      (m) => m.role === 'tool',
    );
    expect(toolMsgs.map((m) => m.toolCallId)).toEqual(['c1', 'c2', 'c3']);
    expect(toolMsgs[0]!.content).toBe('res:read_file');
    // 最后一条 tool 消息除包含复用的读文件结果外，还附带 Append-Only 收敛进度提示（不插入临时 user 轮次）
    expect(toolMsgs[2]!.content.startsWith('res:read_file')).toBe(true);
    expect(toolMsgs[2]!.content).toContain('1 tool round remaining');
  });

  it('respects maxSteps override and keeps jsonMode off by default for reasoning-model compatibility', async () => {
    const requests: Array<{ tools?: unknown[]; jsonMode?: boolean }> = [];
    const client = {
      async complete(opts: { tools?: unknown[]; jsonMode?: boolean }) {
        requests.push({ tools: opts.tools, jsonMode: opts.jsonMode });
        if (requests.length === 1) {
          return { content: '', toolCalls: [{ id: 'c1', name: 'read_file', argumentsJson: '{}' }] };
        }
        return { content: '{"ok":true}', toolCalls: [] };
      },
    };
    const res = await runStructuredAgentLoop({
      client,
      provider: providerConfig,
      systemPrompt: 'sys',
      userPrompt: 'u',
      tools: [{ name: 'read_file', description: '', parameters: {} }],
      maxSteps: 2,
      executeTool: async () => 'done',
      schema: z.object({ ok: z.boolean() }),
      signal,
    });
    expect(res.data).toEqual({ ok: true });
    expect(requests[0]!.jsonMode).toBe(false);
    expect(requests[1]!.tools).toEqual([]);
    expect(requests[1]!.jsonMode).toBe(false);
  });

  it('extracts JSON after prose braces and strips <think> blocks', () => {
    expect(jsonRepair.extractJson('针对 {foo} 变量的修改如下：{"a": 1}')).toEqual({ a: 1 });
    expect(jsonRepair.extractJson('<think>先思考 {invalid}</think>\n{"a": 2}')).toEqual({ a: 2 });
  });

  it('recovers JSON from reasoning_content when OpenAI reasoning model returns empty content', async () => {
    const { createOpenAiClient } = await import('../src/agent/llm-clients/openai.client.js');
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          choices: [
            {
              finish_reason: 'stop',
              message: { content: '', reasoning_content: '思考完毕\n{"ok":true}' },
            },
          ],
        }),
        { status: 200 },
      )) as typeof fetch;
    try {
      const client = createOpenAiClient();
      const res = await client.complete({
        baseUrl: 'http://fake.local/v1',
        apiKey: 'k',
        model: 'glm-5.3-flash',
        messages: [{ role: 'user', content: 'hi' }],
        temperature: 0.2,
        maxTokens: 100,
        signal,
      });
      expect(res.finishReason).toBe('stop');
      expect(jsonRepair.extractJson(res.content)).toEqual({ ok: true });
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('preloads full small files and windowed hunk context for large files safely', async () => {
    const { buildExpandedFileContext, buildRepoTreeSummary, sortFilesByReadingOrder } = await import(
      '../src/agent/context-builder.js'
    );
    const small = buildExpandedFileContext(wtDir, {
      path: 'src/helper.ts',
      status: 'modified',
      additions: 1,
      deletions: 0,
      isBinary: false,
      isIgnored: false,
      isNonBusiness: false,
      fileBlobSha: null,
      fileHunkHash: 'h1',
      hunks: [],
      legalLeftLines: [],
      legalRightLines: [1],
    });
    expect(small).toContain('Full file');
    expect(small).toContain('L1: export function helper');

    const large = buildExpandedFileContext(wtDir, {
      path: 'src/auth.ts',
      status: 'modified',
      additions: 1,
      deletions: 0,
      isBinary: false,
      isIgnored: false,
      isNonBusiness: false,
      fileBlobSha: null,
      fileHunkHash: 'h2',
      hunks: [
        {
          header: '@@ -120,1 +120,1 @@',
          oldStart: 120,
          oldCount: 1,
          newStart: 120,
          newCount: 1,
          lines: [{ type: 'add', content: 'line 120', oldLine: null, newLine: 120 }],
        },
      ],
      legalLeftLines: [],
      legalRightLines: [120],
    });
    expect(large).toContain('L1: line 1');
    expect(large).toContain('L120: line 120');
    expect(large).toContain('omitted');

    expect(
      buildExpandedFileContext(wtDir, {
        path: '../outside.ts',
        status: 'modified',
        additions: 1,
        deletions: 0,
        isBinary: false,
        isIgnored: false,
        isNonBusiness: false,
        fileBlobSha: null,
        fileHunkHash: 'h3',
        hunks: [],
        legalLeftLines: [],
        legalRightLines: [],
      }),
    ).toBeNull();

    const tree = buildRepoTreeSummary(wtDir);
    expect(tree.split(path.sep).join('/')).toContain('src/auth.ts');
    expect(tree).not.toContain('.git');

    const sorted = sortFilesByReadingOrder(
      [
        { path: 'README.md', isNonBusiness: true },
        { path: 'src/b.ts', isNonBusiness: false },
        { path: 'src/a.ts', isNonBusiness: false },
      ] as never,
      [{ filePath: 'src/b.ts' }],
    );
    expect(sorted.map((f) => f.path)).toEqual(['src/b.ts', 'src/a.ts', 'README.md']);
  });

  it('falls back cleanly when OpenAI gateway rejects response_format json_object', async () => {
    const { createOpenAiClient } = await import('../src/agent/llm-clients/openai.client.js');
    const origFetch = globalThis.fetch;
    const bodies: Array<Record<string, unknown>> = [];
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      bodies.push(body);
      if (body['response_format']) {
        return new Response('{"error":"response_format json_object not supported"}', { status: 400 });
      }
      return new Response(JSON.stringify({ choices: [{ message: { content: '{"ok":true}' } }] }), { status: 200 });
    }) as typeof fetch;

    try {
      const client = createOpenAiClient();
      const res = await client.complete({
        baseUrl: 'http://fake.local/v1',
        apiKey: 'k',
        model: 'm',
        messages: [{ role: 'user', content: 'hi' }],
        temperature: 0,
        maxTokens: 100,
        jsonMode: true,
        signal,
      });
      expect(res.content).toBe('{"ok":true}');
      expect(bodies).toHaveLength(2);
      expect(bodies[0]!['response_format']).toEqual({ type: 'json_object' });
      expect(bodies[1]!['response_format']).toBeUndefined();
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('auto-clamps max_tokens when gateway rejects high values with HTTP 400', async () => {
    const { createOpenAiClient, parseMaxTokensCeiling } = await import(
      '../src/agent/llm-clients/openai.client.js'
    );
    expect(parseMaxTokensCeiling('max_tokens must be <= 65536', 1048576)).toBe(65536);
    expect(parseMaxTokensCeiling('valid range is [1, 16384]', 65536)).toBe(16384);
    expect(parseMaxTokensCeiling('max_tokens invalid', 65536)).toBeNull();

    const origFetch = globalThis.fetch;
    const seenMax: Array<unknown> = [];
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      seenMax.push(body['max_tokens']);
      if (Number(body['max_tokens']) > 16384) {
        return new Response('{"error":"max_tokens must be in [1, 16384]"}', { status: 400 });
      }
      return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), { status: 200 });
    }) as typeof fetch;

    try {
      const client = createOpenAiClient();
      const res = await client.complete({
        baseUrl: 'http://fake.local/v1',
        apiKey: 'k',
        model: 'gpt-4o',
        messages: [{ role: 'user', content: 'hi' }],
        temperature: 0.2,
        maxTokens: 65536,
        signal,
      });
      expect(res.content).toBe('ok');
      expect(seenMax).toEqual([65536, 16384]);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('retries transient fetch failed errors and surfaces underlying cause on exhaustion', async () => {
    const { fetchLlmWithRetry } = await import('../src/agent/llm-clients/http.js');
    const origFetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      if (calls === 1) {
        const err = new TypeError('fetch failed') as TypeError & { cause?: unknown };
        err.cause = Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' });
        throw err;
      }
      return new Response('ok', { status: 200 });
    }) as typeof fetch;
    try {
      const res = await fetchLlmWithRetry('https://open.bigmodel.cn/api/v4/chat/completions', { method: 'POST' }, signal, 2);
      expect(res.status).toBe(200);
      expect(calls).toBe(2);
    } finally {
      globalThis.fetch = origFetch;
    }

    globalThis.fetch = (async () => {
      const err = new TypeError('fetch failed') as TypeError & { cause?: unknown };
      err.cause = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
      throw err;
    }) as typeof fetch;
    try {
      await expect(
        fetchLlmWithRetry('https://open.bigmodel.cn/api/v4/chat/completions', { method: 'POST' }, signal, 0),
      ).rejects.toMatchObject({
        code: 'LLM_API_ERROR',
        message: expect.stringContaining('ECONNREFUSED'),
      });
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('parses streamed OpenAI SSE with reasoning_content fallback when content is empty', async () => {
    const { createOpenAiClient } = await import('../src/agent/llm-clients/openai.client.js');
    const origFetch = globalThis.fetch;
    const ssePayload = [
      'data: {"choices":[{"delta":{"reasoning_content":"思考\\n{\\"ok\\":true}"}}]}\n\n',
      'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n',
      'data: [DONE]\n\n',
    ].join('');
    globalThis.fetch = (async () =>
      new Response(ssePayload, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      })) as typeof fetch;
    try {
      const client = createOpenAiClient();
      const res = await client.complete({
        baseUrl: 'http://fake.local/v1',
        apiKey: 'k',
        model: 'glm-5.3-flash',
        messages: [{ role: 'user', content: 'hi' }],
        temperature: 0.2,
        maxTokens: 100,
        stream: true,
        signal,
      });
      expect(res.finishReason).toBe('stop');
      expect(jsonRepair.extractJson(res.content)).toEqual({ ok: true });
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('aborts hung SSE stream after idleTimeoutMs and retries once in structured loop', async () => {
    const { iterateSseLines, LlmStreamTimeoutError } = await import(
      '../src/agent/llm-clients/http.js'
    );
    // 构造一个永不结束也永不再发字节的挂起流（模拟代理/TUN 静默 CLOSED）
    const hungStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('data: {"hello":1}\n'));
      },
    });
    const received: string[] = [];
    await expect(async () => {
      for await (const line of iterateSseLines(hungStream, {
        idleTimeoutMs: 60,
        totalTimeoutMs: 500,
      })) {
        received.push(line);
      }
    }).rejects.toBeInstanceOf(LlmStreamTimeoutError);
    expect(received).toEqual(['data: {"hello":1}']);

    // 结构化循环遇到 LlmStreamTimeoutError 时应自动重连重试 1 次并成功
    let calls = 0;
    const progressMsgs: string[] = [];
    const client = {
      async complete(opts: { onActivity?: (chars: number, channel: 'content' | 'reasoning') => void }) {
        calls += 1;
        if (calls === 1) {
          throw new LlmStreamTimeoutError('模型流式连接超过 45s 无新数据');
        }
        opts.onActivity?.(1200, 'reasoning');
        return { content: '{"ok":true}', toolCalls: [] };
      },
    };
    const res = await runStructuredAgentLoop({
      client,
      provider: providerConfig,
      systemPrompt: 'sys',
      userPrompt: 'u',
      tools: [],
      taskLabel: 'demo.py',
      executeTool: async () => '',
      schema: z.object({ ok: z.boolean() }),
      signal,
      onEvent: (ev) => {
        if (ev.type === 'progress') progressMsgs.push(ev.message);
      },
    });
    expect(res.data).toEqual({ ok: true });
    expect(calls).toBe(2);
    expect(progressMsgs.some((m) => m.includes('reconnecting and retrying'))).toBe(true);
    expect(progressMsgs.some((m) => m.includes('1.2K'))).toBe(true);
  });

  it('infers review verdict from severities and parses summary suggested_revision blocks', async () => {
    const mod = await import('../src/agent/tasks/review-summary.task.js');
    expect(mod.inferRecommendedReviewEvent([])).toBe('APPROVE');
    expect(mod.inferRecommendedReviewEvent([{ severity: 'question' } as never])).toBe('COMMENT');
    expect(mod.inferRecommendedReviewEvent([{ severity: 'bug' } as never])).toBe('REQUEST_CHANGES');

    const raw =
      '建议改为 Comment。\n\n<suggested_revision>\n{"eventType":"COMMENT","summaryBody":"Looks good overall, one question left."}\n</suggested_revision>';
    expect(mod.parseSummarySuggestedRevision(raw)).toEqual({
      eventType: 'COMMENT',
      summaryBody: 'Looks good overall, one question left.',
    });
    expect(mod.stripSummarySuggestedRevision(raw)).toBe('建议改为 Comment。');
  });

  it('does not retry on total step timeout while still retrying idle timeout', async () => {
    const { iterateSseLines, LlmStreamTimeoutError } = await import(
      '../src/agent/llm-clients/http.js'
    );
    expect(new LlmStreamTimeoutError('idle', 'idle').retryable).toBe(true);
    expect(new LlmStreamTimeoutError('stream', 'stream_error').retryable).toBe(true);
    expect(new LlmStreamTimeoutError('total', 'total').retryable).toBe(false);

    // 持续滴流但超过 totalTimeoutMs，应抛出 reason='total' 且 retryable=false
    let timer: ReturnType<typeof setInterval> | undefined;
    const trickleStream = new ReadableStream<Uint8Array>({
      start(controller) {
        timer = setInterval(() => {
          try {
            controller.enqueue(new TextEncoder().encode('data: {"x":1}\n'));
          } catch {
            // closed
          }
        }, 25);
      },
      cancel() {
        if (timer) clearInterval(timer);
      },
    });
    let caught: unknown;
    try {
      for await (const _line of iterateSseLines(trickleStream, {
        idleTimeoutMs: 200,
        totalTimeoutMs: 70,
      })) {
        // consume
      }
    } catch (err) {
      caught = err;
    } finally {
      if (timer) clearInterval(timer);
    }
    expect(caught).toBeInstanceOf(LlmStreamTimeoutError);
    expect((caught as InstanceType<typeof LlmStreamTimeoutError>).reason).toBe('total');
    expect((caught as InstanceType<typeof LlmStreamTimeoutError>).retryable).toBe(false);

    // 结构化循环遇到 reason='total' 时不得重复空转重试
    let calls = 0;
    const client = {
      async complete() {
        calls += 1;
        throw new LlmStreamTimeoutError('模型单轮流式响应超过 180s 上限', 'total');
      },
    };
    await expect(
      runStructuredAgentLoop({
        client,
        provider: providerConfig,
        systemPrompt: 'sys',
        userPrompt: 'u',
        tools: [],
        executeTool: async () => '',
        schema: z.object({ ok: z.boolean() }),
        signal,
      }),
    ).rejects.toMatchObject({ code: 'LLM_STREAM_TIMEOUT', retryable: false });
    expect(calls).toBe(1);
  });

  it('preserves append-only prefix for KV-cache and echoes reasoning_content across tool turns', async () => {
    const { buildStructuredStepMessages, appendToolRoundNudge } = await import('../src/agent/builtin.provider.js');
    const { createOpenAiClient } = await import('../src/agent/llm-clients/openai.client.js');
    const big = `${'A'.repeat(900)}${'M'.repeat(1200)}${'Z'.repeat(500)}`;
    const messages = [
      { role: 'system' as const, content: 'sys' },
      { role: 'user' as const, content: 'review' },
      {
        role: 'assistant' as const,
        content: '',
        reasoningContent: '第一轮思考：先查定义',
        toolCalls: [{ id: 't1', name: 'read_file', argumentsJson: '{}' }],
      },
      { role: 'tool' as const, content: big, toolCallId: 't1' },
      { role: 'assistant' as const, content: '', toolCalls: [{ id: 't2', name: 'read_file', argumentsJson: '{}' }] },
      { role: 'tool' as const, content: big, toolCallId: 't2' },
      { role: 'assistant' as const, content: '', toolCalls: [{ id: 't3', name: 'read_file', argumentsJson: '{}' }] },
      { role: 'tool' as const, content: big, toolCallId: 't3' },
    ];

    const stepMsgs = buildStructuredStepMessages(messages, {
      step: 3,
      maxToolSteps: 10,
      hasTools: true,
    });
    // 严格 Append-Only：历史 tool 输出原样保留，且中间步不临时插删 role:'user' 破坏 KV-Cache
    expect(stepMsgs).toHaveLength(8);
    expect(stepMsgs[3]!.content).toBe(big);
    expect(stepMsgs[5]!.content).toBe(big);
    expect(stepMsgs[7]!.content).toBe(big);

    // 进度提示通过 appendToolRoundNudge 持久化附在最后一条 tool 结果尾部（无额外 user 轮次）
    const nudgedMid = appendToolRoundNudge([{ role: 'tool', content: 'res', toolCallId: 't3' }], {
      usedToolRounds: 3,
      maxToolRounds: 9,
    });
    expect(nudgedMid).toHaveLength(1);
    expect(nudgedMid[0]!.role).toBe('tool');
    expect(nudgedMid[0]!.content).toContain('completed 3/9 tool rounds (6 rounds remaining)');

    // 剩余最后 1 轮工具调用时给出更强的收尾提示
    const penultimate = appendToolRoundNudge([{ role: 'tool', content: 'res', toolCallId: 't8' }], {
      usedToolRounds: 8,
      maxToolRounds: 9,
    });
    expect(penultimate[0]!.content).toContain('1 tool round remaining');

    // 验证 OpenAI 客户端流式提取 reasoning_content 并在下一轮 assistant tool_calls 中原样回传
    const origFetch = globalThis.fetch;
    const sentPayloads: Array<Record<string, unknown>> = [];
    let callIdx = 0;
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      callIdx += 1;
      sentPayloads.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
      if (callIdx === 1) {
        const sse1 = [
          'data: {"choices":[{"delta":{"reasoning_content":"先检查 helper 定义"}}]}\n\n',
          'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"read_file","arguments":"{\\"path\\":\\"a.py\\"}"}}]}}]}\n\n',
          'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n\n',
          'data: [DONE]\n\n',
        ].join('');
        return new Response(sse1, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
      }
      const sse2 = [
        'data: {"choices":[{"delta":{"content":"{\\"ok\\":true}"}}]}\n\n',
        'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n',
        'data: [DONE]\n\n',
      ].join('');
      return new Response(sse2, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    }) as typeof fetch;
    try {
      const client = createOpenAiClient();
      const res = await runStructuredAgentLoop({
        client,
        provider: providerConfig,
        systemPrompt: 'sys',
        userPrompt: 'u',
        tools: [{ name: 'read_file', description: '', parameters: {} }],
        executeTool: async () => 'def helper(): pass',
        schema: z.object({ ok: z.boolean() }),
        signal,
      });
      expect(res.data).toEqual({ ok: true });
      const secondMessages = sentPayloads[1]!['messages'] as Array<Record<string, unknown>>;
      const assistantTurn = secondMessages.find((m) => m['role'] === 'assistant');
      expect(assistantTurn?.['reasoning_content']).toBe('先检查 helper 定义');
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('formats human-readable tool summaries, streams reasoning_delta, and caches task traces for refresh recovery', async () => {
    const { formatToolCallSummary } = await import('../src/agent/builtin.provider.js');
    const { TaskRegistry } = await import('../src/services/task-registry.js');

    expect(formatToolCallSummary('read_file', '{"path":"src/a.py","startLine":10,"endLine":50}')).toBe(
      'Read src/a.py (lines 10-50)',
    );
    expect(formatToolCallSummary('search_code', '{"query":"expert_buffer","path":"vllm_ascend"}')).toBe(
      'Search "expert_buffer" in vllm_ascend',
    );
    expect(formatToolCallSummary('git_show_base', '{"path":"src/a.py"}')).toBe('Git base src/a.py');
    expect(formatToolCallSummary('read_file', '{"path":"src/a.py","startLine":10,"endLine":50}', 'zh')).toBe(
      '读取 src/a.py:10-50',
    );

    const events: Array<Record<string, unknown>> = [];
    let stepCalls = 0;
    const client = {
      async complete(opts: { onReasoningDelta?: (d: string) => void }) {
        stepCalls += 1;
        if (stepCalls === 1) {
          opts.onReasoningDelta?.('先核查一下函数签名和调用点');
          return {
            content: '',
            toolCalls: [{ id: 'tc1', name: 'read_file', argumentsJson: '{"path":"src/a.py","startLine":1,"endLine":40}' }],
          };
        }
        opts.onReasoningDelta?.('确认没有越界风险，可以输出最终 JSON');
        return { content: '{"ok":true}', toolCalls: [] };
      },
    };
    const res = await runStructuredAgentLoop({
      client,
      provider: providerConfig,
      systemPrompt: 'sys',
      userPrompt: 'u',
      tools: [{ name: 'read_file', description: '', parameters: {} }],
      filePaths: ['src/a.py'],
      taskLabel: 'a.py',
      executeTool: async () => 'def foo(): pass',
      schema: z.object({ ok: z.boolean() }),
      signal,
      onEvent: (ev) => {
        events.push(ev as unknown as Record<string, unknown>);
      },
    });
    expect(res.data).toEqual({ ok: true });
    expect(res.trace.steps).toBe(2);
    expect(res.trace.toolCalls).toEqual(['Read src/a.py (lines 1-40)']);
    expect(res.trace.thinkingPreview).toContain('确认没有越界风险');
    expect(events.some((e) => e['type'] === 'reasoning_delta' && e['reset'] === true)).toBe(true);

    // TaskRegistry 缓存轨迹与思考流，但忽略高频 llm_heartbeat 噪音
    const reg = new TaskRegistry();
    const task = reg.create('review', 'repo1:42');
    reg.publish(task, {
      type: 'progress',
      taskId: task.taskId,
      stage: 'llm_step',
      current: 0,
      total: 0,
      message: 'a.py · 第 1/10 轮推理中…',
      filePaths: ['src/a.py'],
    });
    reg.publish(task, {
      type: 'progress',
      taskId: task.taskId,
      stage: 'llm_heartbeat',
      current: 0,
      total: 0,
      message: '心跳噪音不应写入轨迹',
      filePaths: ['src/a.py'],
    });
    reg.publish(task, {
      type: 'tool_call',
      taskId: task.taskId,
      tool: 'read_file',
      summary: '读取 src/a.py:1-40',
      filePaths: ['src/a.py'],
    });
    reg.publish(task, {
      type: 'reasoning_delta',
      taskId: task.taskId,
      delta: '正在检查空指针边界',
      filePaths: ['src/a.py'],
      reset: true,
    });
    const snap = reg.listByScope('repo1:42')[0]!;
    expect(snap.traces.map((t) => t.label)).toEqual(['a.py · 第 1/10 轮推理中…', '读取 src/a.py:1-40']);
    expect(snap.reasoningByFile?.['src/a.py']).toBe('正在检查空指针边界');

    // 验证 runStreamingToolLoop 推送 reasoning_delta 且 TaskRegistry 缓存 latestContent
    const { runStreamingToolLoop } = await import('../src/agent/builtin.provider.js');
    const streamEvents: Array<Record<string, unknown>> = [];
    const streamClient = {
      async complete(opts: { onReasoningDelta?: (d: string) => void; onDelta?: (d: string) => void }) {
        opts.onReasoningDelta?.('先验证调用方约束');
        opts.onDelta?.('结论：存在风险');
        return { content: '结论：存在风险', toolCalls: [] };
      },
    };
    const streamRes = await runStreamingToolLoop({
      client: streamClient,
      provider: providerConfig,
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'q' }],
      tools: [],
      executeTool: async () => '',
      signal,
      maxToolSteps: 3,
      onEvent: (ev) => {
        streamEvents.push(ev as unknown as Record<string, unknown>);
      },
    });
    expect(streamRes.content).toBe('结论：存在风险');
    expect(streamEvents.some((e) => e['type'] === 'reasoning_delta' && e['delta'] === '先验证调用方约束')).toBe(true);

    reg.publish(task, { type: 'text_delta', taskId: task.taskId, delta: '部分回答' });
    expect(reg.listByScope('repo1:42')[0]!.latestContent).toBe('部分回答');
  });

  it('composes modular system prompts with independent thinking, answer, and review languages', async () => {
    const { buildLanguagePolicyBlock, composeSystemPrompt } = await import(
      '../src/agent/prompt-composer.js'
    );

    const discussPolicy = buildLanguagePolicyBlock({
      taskKind: 'comment_discuss',
      aiLanguages: { thinkingLang: 'en', answerLang: 'zh', reviewLang: 'en' },
    });
    expect(discussPolicy).toContain(
      'Thinking / Reasoning language: Conduct your internal reasoning and step-by-step analysis in English.',
    );
    expect(discussPolicy).toContain(
      'Discussion reply language: Write your conversational analysis and reply to the reviewer strictly in Simplified Chinese',
    );
    expect(discussPolicy).toContain(
      'Suggested revision language: If you emit a <suggested_revision> block, write its JSON "title" and "body" fields strictly in English',
    );

    const reviewPolicy = buildLanguagePolicyBlock({
      taskKind: 'pr_review',
      aiLanguages: { thinkingLang: 'auto', answerLang: 'zh', reviewLang: 'en' },
    });
    expect(reviewPolicy).toContain('step-by-step analysis in English.');
    expect(reviewPolicy).toContain("Review comment language: Write every review comment's title and body");

    const explainPolicy = buildLanguagePolicyBlock({
      taskKind: 'file_explanation',
      aiLanguages: { thinkingLang: 'auto', answerLang: 'zh', reviewLang: 'en' },
    });
    expect(explainPolicy).toContain('step-by-step analysis in Simplified Chinese');
    expect(explainPolicy).toContain(
      "Walkthrough output language: Write every block's title, content, and meaning strictly in Simplified Chinese",
    );

    const composed = composeSystemPrompt({
      roleAndRules: 'Custom review rules',
      languagePolicy: reviewPolicy,
      executionPolicy: 'Parallel tool use',
      outputContract: 'Raw JSON only',
    });
    expect(composed).toContain('Custom review rules');
    expect(composed).toContain('## Language Policy (STRICT)');
    expect(composed).toContain('## Execution & Efficiency Policy');
    expect(composed).toContain('## Output Contract (STRICT)');
  });

  it('guards against runaway/repetitive reasoning and prevents length-truncated reasoning from leaking into content', async () => {
    const { ReasoningLoopGuard, LlmStreamTimeoutError } = await import('../src/agent/llm-clients/http.js');
    const { createOpenAiClient } = await import('../src/agent/llm-clients/openai.client.js');

    // 1) 超过纯思考字符上限触发 runaway_reasoning（但已有正文产出时不触发）
    const capGuard = new ReasoningLoopGuard(100);
    capGuard.feed('x'.repeat(150), true); // hasPrimaryOutput=true -> allowed
    expect(() => capGuard.feed('x'.repeat(100), false)).toThrow(LlmStreamTimeoutError);

    // 2) 连续 3 次重复长句段触发 runaway_reasoning
    const repGuard = new ReasoningLoopGuard(50_000);
    const unit = 'Let me re-verify the covariance matrix positive definiteness condition step by step. ';
    let caughtRep: unknown;
    try {
      for (let i = 0; i < 30; i += 1) {
        repGuard.feed(unit, false);
      }
    } catch (err) {
      caughtRep = err;
    }
    expect(caughtRep).toBeInstanceOf(LlmStreamTimeoutError);
    expect((caughtRep as InstanceType<typeof LlmStreamTimeoutError>).reason).toBe('runaway_reasoning');

    // 3) OpenAI 流式返回 finish_reason='length' 且 content 为空时，不把未完思考塞入 content
    const origFetch = globalThis.fetch;
    const sseTruncated = [
      'data: {"choices":[{"delta":{"reasoning_content":"half thinking {"}}]}\n\n',
      'data: {"choices":[{"delta":{},"finish_reason":"length"}]}\n\n',
      'data: [DONE]\n\n',
    ].join('');
    globalThis.fetch = (async () =>
      new Response(sseTruncated, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      })) as typeof fetch;
    try {
      const client = createOpenAiClient();
      const res = await client.complete({
        baseUrl: 'http://fake.local/v1',
        apiKey: 'k',
        model: 'glm-5.3-flash',
        messages: [{ role: 'user', content: 'hi' }],
        temperature: 0.2,
        maxTokens: 65536,
        stream: true,
        signal,
      });
      expect(res.finishReason).toBe('length');
      expect(res.content).toBe('');
      expect(res.reasoningContent).toContain('half thinking');
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('caps per-step maxTokens, salvages timeout/runaway/truncated-tool steps cleanly, and attaches failure trace', async () => {
    const { LlmStreamTimeoutError } = await import('../src/agent/llm-clients/http.js');
    const {
      DEFAULT_TOOL_STEP_MAX_TOKENS,
      DEFAULT_SALVAGE_MAX_TOKENS,
      extractErrorReviewTrace,
    } = await import('../src/agent/builtin.provider.js');
    const highTokenProvider = { ...providerConfig, maxTokens: 65_536 };

    // 1) 中间工具步封顶 16384，第 2 轮触发 runaway_reasoning 后走 1 次干净收口兜底成功
    const seenCalls: Array<{ maxTokens: number; tools?: unknown[]; messages: unknown[] }> = [];
    let turn = 0;
    const salvageClient = {
      async complete(opts: {
        maxTokens: number;
        tools?: unknown[];
        messages: unknown[];
        onReasoningDelta?: (d: string) => void;
      }) {
        seenCalls.push({ maxTokens: opts.maxTokens, tools: opts.tools, messages: opts.messages });
        turn += 1;
        if (turn === 1) {
          return {
            content: '',
            toolCalls: [{ id: 'tc1', name: 'read_file', argumentsJson: '{"path":"src/a.ts"}' }],
          };
        }
        if (turn === 2) {
          opts.onReasoningDelta?.('looping reasoning...');
          throw new LlmStreamTimeoutError('runaway reasoning', 'runaway_reasoning');
        }
        return { content: '{"ok":true}', toolCalls: [] };
      },
    };
    const salvaged = await runStructuredAgentLoop({
      client: salvageClient,
      provider: highTokenProvider,
      systemPrompt: 'sys',
      userPrompt: 'u',
      tools: [{ name: 'read_file', description: '', parameters: {} }],
      executeTool: async () => 'def f(): pass',
      schema: z.object({ ok: z.boolean() }),
      signal,
    });
    expect(salvaged.data).toEqual({ ok: true });
    expect(seenCalls[0]!.maxTokens).toBe(DEFAULT_TOOL_STEP_MAX_TOKENS);
    expect(seenCalls[2]!.tools).toEqual([]);
    expect(seenCalls[2]!.maxTokens).toBe(DEFAULT_SALVAGE_MAX_TOKENS);
    // 兜底请求保留第 1 轮工具结果，且不回塞失控思考原文
    expect(
      (seenCalls[2]!.messages as Array<{ role: string; content: string }>).some(
        (m) => m.role === 'tool' && m.content === 'def f(): pass',
      ),
    ).toBe(true);
    expect(
      (seenCalls[2]!.messages as Array<{ content: string }>).some((m) => m.content.includes('looping reasoning')),
    ).toBe(false);

    // 2) tool_calls 在 finishReason='length' 截断时不执行残缺工具，直接走干净收口
    let toolExecuted = 0;
    let lenTurn = 0;
    const lenToolClient = {
      async complete() {
        lenTurn += 1;
        if (lenTurn === 1) {
          return {
            content: '',
            reasoningContent: 'x'.repeat(5000),
            finishReason: 'length',
            toolCalls: [{ id: 'tc_bad', name: 'read_file', argumentsJson: '{"path":"cut' }],
          };
        }
        return { content: '{"ok":true}', toolCalls: [] };
      },
    };
    const lenRes = await runStructuredAgentLoop({
      client: lenToolClient,
      provider: highTokenProvider,
      systemPrompt: 'sys',
      userPrompt: 'u',
      tools: [{ name: 'read_file', description: '', parameters: {} }],
      executeTool: async () => {
        toolExecuted += 1;
        return '';
      },
      schema: z.object({ ok: z.boolean() }),
      signal,
    });
    expect(lenRes.data).toEqual({ ok: true });
    expect(toolExecuted).toBe(0);

    // 3) 兜底也失败时，异常对象携带诊断 reviewTrace
    let failTurn = 0;
    const failClient = {
      async complete(opts: { onReasoningDelta?: (d: string) => void }) {
        failTurn += 1;
        if (failTurn === 1) {
          return {
            content: '',
            toolCalls: [{ id: 'tc1', name: 'read_file', argumentsJson: '{"path":"src/a.ts"}' }],
          };
        }
        opts.onReasoningDelta?.('still stuck in verification');
        throw new LlmStreamTimeoutError('600s limit', 'total');
      },
    };
    let caughtFail: unknown;
    try {
      await runStructuredAgentLoop({
        client: failClient,
        provider: highTokenProvider,
        systemPrompt: 'sys',
        userPrompt: 'u',
        tools: [{ name: 'read_file', description: '', parameters: {} }],
        executeTool: async () => 'ok',
        schema: z.object({ ok: z.boolean() }),
        signal,
      });
    } catch (err) {
      caughtFail = err;
    }
    const trace = extractErrorReviewTrace(caughtFail);
    expect(trace).not.toBeNull();
    expect(trace!.steps).toBe(2);
    expect(trace!.toolCalls).toEqual(['Read src/a.ts']);
    expect(trace!.thinkingPreview).toContain('still stuck in verification');
  });

  it('deduplicates diff lines in expanded context, reports read_file continuation hints, and isolates failed review batches', async () => {
    const { buildExpandedFileContext } = await import('../src/agent/context-builder.js');
    const { runPrReviewTask } = await import('../src/agent/tasks/pr-review.task.js');

    // 1) excludeDiffLines 跳过已在 Diff 展示的行，只保留周边上下文与紧凑占位
    const dedup = buildExpandedFileContext(
      wtDir,
      {
        path: 'src/auth.ts',
        status: 'modified',
        additions: 3,
        deletions: 0,
        isBinary: false,
        isIgnored: false,
        isNonBusiness: false,
        fileBlobSha: null,
        fileHunkHash: 'h_dedup',
        hunks: [
          {
            header: '@@ -120,3 +120,3 @@',
            oldStart: 120,
            oldCount: 3,
            newStart: 120,
            newCount: 3,
            lines: [
              { type: 'add', content: 'line 120', oldLine: null, newLine: 120 },
              { type: 'add', content: 'line 121', oldLine: null, newLine: 121 },
              { type: 'add', content: 'line 122', oldLine: null, newLine: 122 },
            ],
          },
        ],
        legalLeftLines: [],
        legalRightLines: [120, 121, 122],
      },
      { excludeDiffLines: true, contextRadius: 5, maxChars: 6_000 },
    );
    expect(dedup).toContain('L119: line 119');
    expect(dedup).toContain('L120-L122 already shown in diff above');
    expect(dedup).not.toContain('L120: line 120');
    expect(dedup).toContain('L123: line 123');

    // 2) read_file 超过 300 行时附带明确的 continue with startLine 提示
    const bigFile = path.join(wtDir, 'src', 'huge.ts');
    fs.writeFileSync(bigFile, Array.from({ length: 420 }, (_, i) => `const v${i + 1} = ${i + 1};`).join('\n'));
    const executor = tools.createToolExecutor(ctx);
    const clamped = await executor.execute(
      'read_file',
      JSON.stringify({ path: 'src/huge.ts', startLine: 1, endLine: 400 }),
      signal,
    );
    expect(clamped).toContain('clamped to 300 lines (shown 1-300 of 420); continue with startLine=301');

    // 3) 并发批次错误隔离：Batch 1 成功、Batch 2 失败时各自独立产出 batchCompleted / batchFailed
    const bigLine = 'x'.repeat(280);
    const makeBigDiffFile = (p: string) => ({
      path: p,
      status: 'modified' as const,
      additions: 100,
      deletions: 0,
      isBinary: false,
      isIgnored: false,
      isNonBusiness: false,
      fileBlobSha: null,
      fileHunkHash: `hash_${p}`,
      hunks: [
        {
          header: '@@ -1,1 +1,100 @@',
          oldStart: 1,
          oldCount: 1,
          newStart: 1,
          newCount: 100,
          lines: Array.from({ length: 100 }, (_, i) => ({
            type: 'add' as const,
            content: `${bigLine}_${i}`,
            oldLine: null,
            newLine: i + 1,
          })),
        },
      ],
      legalLeftLines: [],
      legalRightLines: Array.from({ length: 100 }, (_, i) => i + 1),
    });

    const f1 = makeBigDiffFile('src/helper.ts');
    const f2 = makeBigDiffFile('src/auth.ts');
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      const bodyStr = String(init?.body ?? '');
      if (bodyStr.includes('### FILE: src/auth.ts')) {
        return new Response('{"error":"upstream failed"}', { status: 500 });
      }
      const okSse = [
        'data: {"choices":[{"delta":{"content":"{\\"comments\\":[]}"}}]}\n\n',
        'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n',
        'data: [DONE]\n\n',
      ].join('');
      return new Response(okSse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    }) as typeof fetch;

    const emitted: Array<Record<string, unknown>> = [];
    try {
      await runPrReviewTask(
        providerConfig,
        {
          kind: 'pr_review',
          ctx: {
            prMeta: {
              id: 'pr1',
              repoId: 'r1',
              prNumber: 1,
              title: 'test',
              body: '',
              state: 'open',
              isDraft: false,
              author: 'a',
              authorAvatarUrl: null,
              headRef: 'feat',
              baseRef: 'main',
              headSha,
              baseSha: headSha,
              worktreeHeadSha: headSha,
              commitsCount: 1,
              changedFilesCount: 2,
              additions: 200,
              deletions: 0,
              url: 'https://example.com',
              createdAt: '',
              updatedAt: '',
              owner: 'o',
              repo: 'r',
            },
            worktreeDir: wtDir,
            bareDir,
            baseSha: headSha,
            mergeBaseSha: headSha,
            headSha,
            diffFiles: [f1, f2],
          },
          targetFiles: [f1, f2],
          remoteComments: [],
          customPrompt: 'Review carefully.',
        },
        signal,
        (ev) => {
          emitted.push(ev as unknown as Record<string, unknown>);
        },
      );
    } finally {
      globalThis.fetch = origFetch;
    }

    const resultPayloads = emitted
      .filter((e) => e['type'] === 'result')
      .map((e) => e['payload'] as Record<string, unknown>);
    const completed = resultPayloads.find((p) => p['batchCompleted']);
    const failed = resultPayloads.find((p) => p['batchFailed']);
    expect(completed).toBeDefined();
    expect((completed!['batchCompleted'] as { filePaths: string[] }).filePaths).toEqual(['src/helper.ts']);
    expect(failed).toBeDefined();
    expect((failed!['batchFailed'] as { filePaths: string[] }).filePaths).toEqual(['src/auth.ts']);
    expect((failed!['batchFailed'] as { trace?: unknown }).trace).toBeDefined();
  });

  it('forwards task-level reasoning_effort on OpenAI without provider config, caches 400 fallback, disables Anthropic thinking on salvage, and carries non-repetitive timeout notes', async () => {
    const { LlmStreamTimeoutError } = await import('../src/agent/llm-clients/http.js');
    const { createOpenAiClient } = await import('../src/agent/llm-clients/openai.client.js');
    const { createAnthropicClient } = await import('../src/agent/llm-clients/anthropic.client.js');

    // 1) OpenAI 协议：即使 provider.reasoningEffort 未配置，fast/salvage 仍透传 reasoning_effort='low'，且 timeout salvage 携带非重复收尾摘录
    const capturedOpts: Array<{
      reasoningEffort?: string | null;
      disableThinking?: boolean;
      messages: Array<{ role: string; content: string }>;
    }> = [];
    let turn = 0;
    const timeoutNotes = `${'Step 1: checked array shapes and broadcasting invariants carefully across all dimensions. '.repeat(3)}Final conclusion: no defects found, return {"comments": []}.`;
    const timeoutClient = {
      async complete(opts: {
        reasoningEffort?: string | null;
        disableThinking?: boolean;
        messages: Array<{ role: string; content: string }>;
        onReasoningDelta?: (d: string) => void;
      }) {
        capturedOpts.push({
          reasoningEffort: opts.reasoningEffort,
          disableThinking: opts.disableThinking,
          messages: opts.messages,
        });
        turn += 1;
        if (turn === 1) {
          opts.onReasoningDelta?.(timeoutNotes);
          throw new LlmStreamTimeoutError('90s limit', 'total');
        }
        return { content: '{"ok":true}', toolCalls: [] };
      },
    };
    const res = await runStructuredAgentLoop({
      client: timeoutClient,
      provider: { ...providerConfig, reasoningEffort: null },
      systemPrompt: 'sys',
      userPrompt: 'u',
      tools: [],
      reasoningEffort: 'low',
      executeTool: async () => '',
      schema: z.object({ ok: z.boolean() }),
      signal,
    });
    expect(res.data).toEqual({ ok: true });
    expect(capturedOpts[0]!.reasoningEffort).toBe('low');
    expect(capturedOpts[1]!.reasoningEffort).toBe('low');
    expect(capturedOpts[1]!.disableThinking).toBe(true);
    expect(capturedOpts[1]!.messages.at(-1)!.content).toContain('Final conclusion: no defects found');

    // 2) OpenAI 客户端在网关返回 400 拒绝 reasoning_effort 后自动剥离并缓存，后续调用不再携带该参数
    const origFetch = globalThis.fetch;
    const sentBodies: Array<Record<string, unknown>> = [];
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      const parsed = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      sentBodies.push(parsed);
      if ('reasoning_effort' in parsed) {
        return new Response('{"error":"unsupported parameter: reasoning_effort"}', { status: 400 });
      }
      return new Response(
        JSON.stringify({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as typeof fetch;
    try {
      const c1 = createOpenAiClient();
      await c1.complete({
        baseUrl: 'http://no-effort.local/v1',
        apiKey: 'k',
        model: 'legacy-model',
        messages: [{ role: 'user', content: 'hi' }],
        temperature: 0.2,
        maxTokens: 1024,
        reasoningEffort: 'low',
        stream: false,
        signal,
      });
      // 第二次新建客户端，命中跨调用缓存，直接省略 reasoning_effort（无需再触发 400）
      const c2 = createOpenAiClient();
      await c2.complete({
        baseUrl: 'http://no-effort.local/v1',
        apiKey: 'k',
        model: 'legacy-model',
        messages: [{ role: 'user', content: 'hi again' }],
        temperature: 0.2,
        maxTokens: 1024,
        reasoningEffort: 'low',
        stream: false,
        signal,
      });
      expect(sentBodies).toHaveLength(3);
      expect(sentBodies[0]!['reasoning_effort']).toBe('low');
      expect(sentBodies[1]!['reasoning_effort']).toBeUndefined();
      expect(sentBodies[2]!['reasoning_effort']).toBeUndefined();

      // 3) Anthropic 客户端收到 disableThinking=true 时绝不附加 thinking 字段
      sentBodies.length = 0;
      const ac = createAnthropicClient();
      await ac.complete({
        baseUrl: 'http://anthropic.local',
        apiKey: 'k',
        model: 'claude-sonnet',
        messages: [{ role: 'user', content: 'hi' }],
        temperature: 0.2,
        maxTokens: 8192,
        reasoningEffort: 'high',
        disableThinking: true,
        stream: false,
        signal,
      });
      expect(sentBodies).toHaveLength(1);
      expect(sentBodies[0]!['thinking']).toBeUndefined();
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
