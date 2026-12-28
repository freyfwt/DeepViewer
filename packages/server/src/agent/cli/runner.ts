import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AppError } from '../../errors.js';
import { spawnProcess } from '../../platform/process.js';
import type { AgentInternalEvent } from '../types.js';
import { buildCliEnvPath, stripAnsiAndControl } from './detect.js';
import type { CliDriverState, CliRunOptions, CliRunResult } from './types.js';

function formatElapsed(startedAt: number): string {
  const sec = (Date.now() - startedAt) / 1000;
  return sec < 10 ? `${sec.toFixed(1)}s` : `${Math.round(sec)}s`;
}

export async function runCliProcess(opts: CliRunOptions): Promise<CliRunResult> {
  if (opts.signal.aborted) {
    throw new AppError(499, 'TASK_ABORTED', 'Task aborted by user');
  }

  const uiLang = opts.uiLang ?? 'en';
  const isZh = uiLang === 'zh';
  const streamText = opts.streamText === true;
  const timeoutMs = Math.max(30, opts.timeoutSec ?? 300) * 1000;
  const startedAt = Date.now();
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'deepviewer-cli-'));

  const state: CliDriverState = {
    finalText: '',
    streamedText: '',
    inputTokens: 0,
    outputTokens: 0,
    toolCalls: [],
    thinkingPreview: '',
    steps: 0,
  };

  const emit = async (event: AgentInternalEvent) => {
    if (opts.onEvent) await opts.onEvent(event);
  };

  try {
    const invocation = opts.driver.buildInvocation({
      binaryPath: opts.binaryPath,
      cwd: opts.cwd,
      extraReadableDirs: opts.extraReadableDirs,
      prompt: opts.prompt,
      model: opts.model,
      reasoningEffort: opts.reasoningEffort,
      extraArgs: opts.extraArgs,
      jsonSchema: opts.jsonSchema,
      streamText,
      uiLang,
      tempDir,
    });

    const engineLabel = opts.driver.engine === 'codex' ? 'Codex' : 'Antigravity';
    const labelPrefix = opts.taskLabel ? `${opts.taskLabel} · ` : '';

    await emit({
      type: 'progress',
      stage: 'cli_start',
      message: isZh
        ? `${labelPrefix}正在启动 ${engineLabel} CLI 执行只读分析…`
        : `${labelPrefix}Starting ${engineLabel} CLI for read-only analysis...`,
      ...(opts.filePaths ? { filePaths: opts.filePaths } : {}),
    });

    let stderrBuf = '';
    let timedOut = false;
    let aborted = false;

    const exitCode = await new Promise<number | null>((resolve, reject) => {
      const startChild = () =>
        spawnProcess(invocation.binary, invocation.args, {
          cwd: invocation.cwd,
          stdio: ['pipe', 'pipe', 'pipe'],
          env: {
            ...process.env,
            PATH: buildCliEnvPath(path.dirname(invocation.binary)),
            NO_COLOR: '1',
            CI: '1',
          },
        });
      let child: ReturnType<typeof startChild>;
      try {
        child = startChild();
      } catch (err) {
        reject(
          new AppError(
            502,
            'LLM_API_ERROR',
            `Failed to launch ${engineLabel} CLI: ${(err as Error).message}`,
          ),
        );
        return;
      }

      let killGraceTimer: ReturnType<typeof setTimeout> | null = null;
      const terminateChild = () => {
        if (child.killed || child.exitCode !== null) return;
        try {
          child.kill('SIGTERM');
        } catch {
          // ignore
        }
        killGraceTimer = setTimeout(() => {
          if (child.exitCode === null) {
            try {
              child.kill('SIGKILL');
            } catch {
              // ignore
            }
          }
        }, 3_000);
      };

      const onAbort = () => {
        aborted = true;
        terminateChild();
      };
      opts.signal.addEventListener('abort', onAbort, { once: true });

      const timeoutTimer = setTimeout(() => {
        timedOut = true;
        terminateChild();
      }, timeoutMs);

      const heartbeatTimer = setInterval(() => {
        const toolsCount = state.toolCalls.length;
        const msg = isZh
          ? `${labelPrefix}${engineLabel} 正在分析中（已调用 ${toolsCount} 次工具，耗时 ${formatElapsed(startedAt)}）`
          : `${labelPrefix}${engineLabel} analyzing (${toolsCount} tool calls, ${formatElapsed(startedAt)} elapsed)`;
        void emit({
          type: 'progress',
          stage: 'cli_heartbeat',
          message: msg,
          ...(opts.filePaths ? { filePaths: opts.filePaths } : {}),
        });
      }, 6_000);

      let stdoutRemainder = '';
      const handleLine = (rawLine: string) => {
        const trimmed = rawLine.trim();
        if (!trimmed) return;
        const events = opts.driver.parseLine(trimmed, state, { streamText, uiLang });
        for (const ev of events) {
          if (ev.type === 'tool_call') {
            void emit({
              type: 'tool_call',
              tool: ev.tool,
              summary: ev.summary,
              ...(opts.filePaths ? { filePaths: opts.filePaths } : {}),
            });
          } else if (ev.type === 'reasoning_delta') {
            void emit({
              type: 'reasoning_delta',
              delta: ev.delta,
              step: Math.max(1, state.steps),
              ...(opts.filePaths ? { filePaths: opts.filePaths } : {}),
            });
          } else if (ev.type === 'text_delta') {
            void emit({ type: 'text_delta', delta: ev.delta });
          } else if (ev.type === 'progress') {
            void emit({
              type: 'progress',
              stage: ev.stage,
              message: `${labelPrefix}${ev.message}`,
              ...(opts.filePaths ? { filePaths: opts.filePaths } : {}),
            });
          }
        }
      };

      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => {
        stdoutRemainder += chunk;
        const lines = stdoutRemainder.split('\n');
        stdoutRemainder = lines.pop() ?? '';
        for (const line of lines) handleLine(line);
      });

      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk: string) => {
        if (stderrBuf.length < 16_000) stderrBuf += chunk;
      });

      if (invocation.stdinPrompt !== undefined) {
        child.stdin.write(invocation.stdinPrompt, 'utf8');
      }
      child.stdin.end();

      const cleanupListeners = () => {
        opts.signal.removeEventListener('abort', onAbort);
        clearTimeout(timeoutTimer);
        clearInterval(heartbeatTimer);
        if (killGraceTimer) clearTimeout(killGraceTimer);
      };

      child.once('error', (err) => {
        cleanupListeners();
        reject(new AppError(502, 'LLM_API_ERROR', `Failed to launch ${engineLabel} CLI: ${err.message}`));
      });

      child.once('close', (code) => {
        cleanupListeners();
        if (stdoutRemainder.trim()) handleLine(stdoutRemainder);
        resolve(code);
      });
    });

    if (aborted || opts.signal.aborted) {
      throw new AppError(499, 'TASK_ABORTED', 'Task aborted by user');
    }
    if (timedOut) {
      throw new AppError(
        504,
        'LLM_API_ERROR',
        `${engineLabel} CLI timed out after ${Math.round(timeoutMs / 1000)}s`,
      );
    }

    opts.driver.finalize?.(invocation, state);

    const finalText = (state.finalText || state.streamedText).trim();
    const cleanedStderr = stripAnsiAndControl(stderrBuf).slice(0, 600);
    if (state.errorMessage) {
      throw new AppError(502, 'LLM_API_ERROR', `${engineLabel} CLI error: ${state.errorMessage}`);
    }
    if (exitCode !== 0 && !finalText && state.structuredOutput === undefined) {
      throw new AppError(
        502,
        'LLM_API_ERROR',
        `${engineLabel} CLI exited with code ${exitCode ?? 'null'}${cleanedStderr ? `: ${cleanedStderr}` : ''}`,
      );
    }
    if (!finalText && state.structuredOutput === undefined && cleanedStderr) {
      throw new AppError(502, 'LLM_API_ERROR', `${engineLabel} CLI produced no output: ${cleanedStderr}`);
    }

    return {
      text: finalText,
      structuredOutput: state.structuredOutput,
      usage: { inputTokens: state.inputTokens, outputTokens: state.outputTokens },
      trace: {
        steps: Math.max(1, state.steps),
        durationMs: Math.max(0, Date.now() - startedAt),
        toolCalls: state.toolCalls.slice(0, 30),
        ...(state.thinkingPreview ? { thinkingPreview: state.thinkingPreview } : {}),
      },
    };
  } finally {
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // ignore temp cleanup failure
    }
  }
}
