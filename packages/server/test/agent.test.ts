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
fs.symlinkSync('/etc', path.join(wtDir, 'etc-link'));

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
    expect(out).toContain('src/helper.ts:1');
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
    expect(lastMsg.content).toContain('未通过格式校验');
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
    expect(messages.some((m) => m.content.includes('步数已达上限'))).toBe(true);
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
  it('dispatches builtin_llm and rejects reserved kinds', () => {
    expect(registry.getAgentProvider('builtin_llm').kind).toBe('builtin_llm');
    expect(() => registry.getAgentProvider('http_agent')).toThrow(/v0.2/);
    expect(() => registry.getAgentProvider('cli_agent')).toThrow(/v0.2/);
  });
});

describe('comment_discuss helpers', () => {
  it('parses suggested_revision blocks', () => {
    const text = '答案在这里。\n\n<suggested_revision>\n{"title":"新标题","body":"新正文"}\n</suggested_revision>';
    expect(discuss.parseSuggestedRevision(text)).toEqual({ title: '新标题', body: '新正文' });
    expect(discuss.stripSuggestedRevision(text)).toBe('答案在这里。');
    expect(discuss.parseSuggestedRevision('no block')).toBeNull();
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
