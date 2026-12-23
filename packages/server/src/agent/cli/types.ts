import type { CliAgentEngine, ReasoningEffort, UiLang } from '@deepviewer/shared';
import type { AgentInternalEvent } from '../types.js';

export interface CliInvocationOptions {
  binaryPath: string;
  cwd: string;
  /** Additional readable directories (e.g. bareDir for detached git worktrees) */
  extraReadableDirs?: string[];
  prompt: string;
  model?: string;
  reasoningEffort?: ReasoningEffort | null;
  extraArgs?: string[];
  /** Optional JSON Schema object to enforce structured final output */
  jsonSchema?: Record<string, unknown>;
  /** Whether to emit text_delta events during streaming */
  streamText?: boolean;
  uiLang?: UiLang;
  /** Temp directory managed by CliRunner (cleaned up automatically) */
  tempDir: string;
}

export interface CliInvocation {
  binary: string;
  args: string[];
  cwd: string;
  stdinPrompt?: string;
  /** Optional path where the CLI writes only the final message (e.g. codex --output-last-message) */
  outputLastMessagePath?: string;
}

export interface CliDriverState {
  finalText: string;
  streamedText: string;
  structuredOutput?: unknown;
  inputTokens: number;
  outputTokens: number;
  toolCalls: string[];
  thinkingPreview: string;
  steps: number;
  errorMessage?: string;
}

export type CliParsedEvent =
  | { type: 'tool_call'; tool: string; summary: string }
  | { type: 'reasoning_delta'; delta: string }
  | { type: 'text_delta'; delta: string }
  | { type: 'progress'; stage: string; message: string };

export interface CliDriver {
  readonly engine: CliAgentEngine;
  buildInvocation(opts: CliInvocationOptions): CliInvocation;
  parseLine(line: string, state: CliDriverState, opts: { streamText: boolean; uiLang: UiLang }): CliParsedEvent[];
  finalize?(invocation: CliInvocation, state: CliDriverState): void;
}

export interface CliRunOptions {
  driver: CliDriver;
  binaryPath: string;
  cwd: string;
  extraReadableDirs?: string[];
  prompt: string;
  model?: string;
  reasoningEffort?: ReasoningEffort | null;
  extraArgs?: string[];
  jsonSchema?: Record<string, unknown>;
  streamText?: boolean;
  timeoutSec?: number;
  taskLabel?: string;
  filePaths?: string[];
  uiLang?: UiLang;
  signal: AbortSignal;
  onEvent?: (event: AgentInternalEvent) => void | Promise<void>;
}

export interface CliRunResult {
  text: string;
  structuredOutput?: unknown;
  usage: { inputTokens: number; outputTokens: number };
  trace: {
    steps: number;
    durationMs: number;
    toolCalls: string[];
    thinkingPreview?: string;
  };
}
