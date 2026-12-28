import os from 'node:os';
import type { z } from 'zod';
import type { CliAgentEngine, FileReviewTrace, UiLang } from '@deepviewer/shared';
import { AppError } from '../../errors.js';
import type { ErrorWithReviewTrace } from '../builtin.provider.js';
import { llmFormatError, parseWithSchema } from '../json-repair.js';
import type { AgentInternalEvent, LlmMessage, PrContext, ResolvedProviderConfig } from '../types.js';
import { resolveCliBinary } from './detect.js';
import { antigravityCliDriver } from './drivers/antigravity.driver.js';
import { codexCliDriver } from './drivers/codex.driver.js';
import { runCliProcess } from './runner.js';
import type { CliDriver } from './types.js';

export function getCliDriver(engine: CliAgentEngine): CliDriver {
  if (engine === 'codex') return codexCliDriver;
  if (engine === 'antigravity') return antigravityCliDriver;
  const exhaustive: never = engine;
  throw new AppError(400, 'VALIDATION_ERROR', `Unsupported CLI engine: ${String(exhaustive)}`);
}

export function resolveCliExecutionTarget(provider: ResolvedProviderConfig): {
  driver: CliDriver;
  binaryPath: string;
  timeoutSec: number;
  extraArgs: string[];
} {
  const cliConfig = provider.cliConfig;
  if (!cliConfig) {
    throw new AppError(400, 'VALIDATION_ERROR', 'CLI Agent provider is missing cliConfig');
  }
  const binaryPath = resolveCliBinary(cliConfig.engine, cliConfig.binaryPath);
  if (!binaryPath) {
    const installHint =
      cliConfig.engine === 'codex'
        ? 'Install Codex CLI (`npm i -g @openai/codex && codex login`) or configure its binary path in Settings.'
        : 'Install Antigravity CLI (`agy`) or configure its binary path (e.g. ~/.gemini/bin/agy) in Settings.';
    throw new AppError(400, 'CLI_NOT_FOUND', `${cliConfig.engine} CLI binary not found. ${installHint}`);
  }
  return {
    driver: getCliDriver(cliConfig.engine),
    binaryPath,
    timeoutSec: cliConfig.timeoutSec ?? 300,
    extraArgs: cliConfig.extraArgs ?? [],
  };
}

function buildCliReadOnlyPreamble(ctx?: Pick<PrContext, 'worktreeDir' | 'mergeBaseSha' | 'headSha'>): string {
  const repoInfo = ctx
    ? `Repository worktree (checked out at head ${ctx.headSha.slice(0, 12)}, merge-base ${ctx.mergeBaseSha.slice(0, 12)}): ${ctx.worktreeDir}`
    : '';
  return [
    '## Execution Environment Constraints (STRICT)',
    '- You are running inside an automated read-only code review workbench (DeepViewer).',
    '- NEVER create, edit, delete, stage, or commit any files in the repository.',
    '- Prefer your built-in read-only file reading and code search tools first; when running git via shell/command tools, execute a single simple read-only git command per call (no `;`, `&&`, pipes, or redirections).',
    ...(repoInfo ? [`- ${repoInfo}`] : []),
  ].join('\n');
}

export interface CliStructuredTaskOptions<T> {
  provider: ResolvedProviderConfig;
  ctx: Pick<PrContext, 'worktreeDir' | 'bareDir' | 'mergeBaseSha' | 'headSha'>;
  systemPrompt: string;
  userPrompt: string;
  schema: z.ZodType<T, z.ZodTypeDef, unknown>;
  jsonSchema?: Record<string, unknown>;
  taskLabel?: string;
  filePaths?: string[];
  uiLang?: UiLang;
  signal: AbortSignal;
  onEvent?: (event: AgentInternalEvent) => void | Promise<void>;
}

export async function runCliStructuredTask<T>(opts: CliStructuredTaskOptions<T>): Promise<{
  data: T;
  usage: { inputTokens: number; outputTokens: number };
  trace: FileReviewTrace;
}> {
  const target = resolveCliExecutionTarget(opts.provider);
  const combinedPrompt = [
    buildCliReadOnlyPreamble(opts.ctx),
    '## System Instructions',
    opts.systemPrompt,
    '## Task Input',
    opts.userPrompt,
  ].join('\n\n');

  const res = await runCliProcess({
    driver: target.driver,
    binaryPath: target.binaryPath,
    cwd: opts.ctx.worktreeDir,
    extraReadableDirs: [opts.ctx.bareDir],
    prompt: combinedPrompt,
    model: opts.provider.model || undefined,
    reasoningEffort: opts.provider.reasoningEffort,
    extraArgs: target.extraArgs,
    jsonSchema: opts.jsonSchema,
    streamText: false,
    timeoutSec: target.timeoutSec,
    taskLabel: opts.taskLabel,
    filePaths: opts.filePaths,
    uiLang: opts.uiLang,
    signal: opts.signal,
    onEvent: opts.onEvent,
  });

  // Prefer structured_output directly from CLI when valid, else parse/repair raw text
  if (res.structuredOutput !== undefined) {
    const direct = opts.schema.safeParse(res.structuredOutput);
    if (direct.success) {
      if (opts.onEvent) {
        await opts.onEvent({ type: 'usage', ...res.usage });
      }
      return { data: direct.data, usage: res.usage, trace: res.trace };
    }
  }

  const candidateText =
    res.text || (res.structuredOutput !== undefined ? JSON.stringify(res.structuredOutput) : '');
  const parsed = parseWithSchema(candidateText, opts.schema);
  if (parsed.data === undefined) {
    const err = llmFormatError(parsed.errorDetail ?? 'CLI returned invalid JSON');
    (err as ErrorWithReviewTrace).reviewTrace = res.trace;
    throw err;
  }

  if (opts.onEvent) {
    await opts.onEvent({ type: 'usage', ...res.usage });
  }
  return { data: parsed.data, usage: res.usage, trace: res.trace };
}

export interface CliStreamingTaskOptions {
  provider: ResolvedProviderConfig;
  ctx: Pick<PrContext, 'worktreeDir' | 'bareDir' | 'mergeBaseSha' | 'headSha'>;
  systemPrompt: string;
  messages: LlmMessage[];
  taskLabel?: string;
  uiLang?: UiLang;
  signal: AbortSignal;
  onEvent?: (event: AgentInternalEvent) => void | Promise<void>;
}

export async function runCliStreamingTask(opts: CliStreamingTaskOptions): Promise<{
  content: string;
  usage: { inputTokens: number; outputTokens: number };
}> {
  const target = resolveCliExecutionTarget(opts.provider);
  const transcript = opts.messages
    .map((m) => `### ${m.role === 'assistant' ? 'Assistant' : 'User'}\n${m.content}`)
    .join('\n\n');
  const combinedPrompt = [
    buildCliReadOnlyPreamble(opts.ctx),
    '## System Instructions',
    opts.systemPrompt,
    '## Conversation',
    transcript,
  ].join('\n\n');

  const res = await runCliProcess({
    driver: target.driver,
    binaryPath: target.binaryPath,
    cwd: opts.ctx.worktreeDir,
    extraReadableDirs: [opts.ctx.bareDir],
    prompt: combinedPrompt,
    model: opts.provider.model || undefined,
    reasoningEffort: opts.provider.reasoningEffort,
    extraArgs: target.extraArgs,
    streamText: true,
    timeoutSec: target.timeoutSec,
    taskLabel: opts.taskLabel,
    uiLang: opts.uiLang,
    signal: opts.signal,
    onEvent: opts.onEvent,
  });

  if (opts.onEvent) {
    await opts.onEvent({ type: 'usage', ...res.usage });
  }
  return { content: res.text, usage: res.usage };
}

export async function testCliProvider(
  provider: ResolvedProviderConfig,
  signal: AbortSignal,
): Promise<{ binaryPath: string }> {
  const target = resolveCliExecutionTarget(provider);
  await runCliProcess({
    driver: target.driver,
    binaryPath: target.binaryPath,
    cwd: os.tmpdir(),
    prompt: 'Reply with JSON {"pong": true} only. Do not run any tools.',
    model: provider.model || undefined,
    reasoningEffort: provider.cliConfig?.engine === 'codex' ? 'low' : undefined,
    extraArgs: target.extraArgs,
    jsonSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['pong'],
      properties: { pong: { type: 'boolean' } },
    },
    streamText: false,
    timeoutSec: Math.min(target.timeoutSec, 45),
    signal,
  });
  return { binaryPath: target.binaryPath };
}
