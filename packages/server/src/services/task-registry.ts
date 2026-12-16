import { nanoid } from 'nanoid';
import type { Context } from 'hono';
import { streamSSE } from 'hono/streaming';
import type { SseEvent, TaskTraceEntry } from '@deepviewer/shared';
import { getSettings } from '../db/repositories/settings.repo.js';
import { AppError } from '../errors.js';

function isZhUi(): boolean {
  try {
    return getSettings().uiLang === 'zh';
  } catch {
    return false;
  }
}

const MAX_TASK_TRACES = 80;
const MAX_REASONING_BUFFER = 2_400;

export interface ActiveTaskSnapshot {
  taskId: string;
  kind: string;
  scopeKey?: string;
  message: string;
  current: number;
  total: number;
  startedAt: number;
  lastToolCall?: string;
  traces: TaskTraceEntry[];
  latestReasoning?: string;
  latestContent?: string;
  reasoningByFile?: Record<string, string>;
}

export interface TaskOutcomeSnapshot {
  taskId: string;
  kind: string;
  scopeKey: string;
  status: 'done' | 'error' | 'cancelled';
  message: string;
  startedAt: number;
  finishedAt: number;
  durationMs: number;
}

interface RunningTask {
  taskId: string;
  kind: string;
  scopeKey?: string;
  controller: AbortController;
  message: string;
  current: number;
  total: number;
  startedAt: number;
  lastToolCall?: string;
  traces: TaskTraceEntry[];
  latestReasoning: string;
  latestContent: string;
  reasoningByFile: Record<string, string>;
  subscribers: Set<(event: SseEvent) => void>;
  done: boolean;
}

export class TaskRegistry {
  private tasks = new Map<string, RunningTask>();
  /** 按 `${scopeKey}::${kind}` 保留最近一次结束的任务摘要，刷新页面也能看到是正常跑完还是报错中断 */
  private recentOutcomes = new Map<string, TaskOutcomeSnapshot>();

  create(kind: string, scopeKey?: string): RunningTask {
    const taskId = `tsk_${nanoid()}`;
    const controller = new AbortController();
    if (scopeKey) {
      this.recentOutcomes.delete(`${scopeKey}::${kind}`);
    }
    const task: RunningTask = {
      taskId,
      kind,
      scopeKey,
      controller,
      message: isZhUi() ? '任务已启动...' : 'Task started...',
      current: 0,
      total: 0,
      startedAt: Date.now(),
      traces: [],
      latestReasoning: '',
      latestContent: '',
      reasoningByFile: {},
      subscribers: new Set(),
      done: false,
    };
    this.tasks.set(taskId, task);
    return task;
  }

  /** 查找同 scopeKey + kind 下正在运行的任务（避免重复触发或方便重连） */
  findRunning(scopeKey: string, kind: string): RunningTask | undefined {
    for (const task of this.tasks.values()) {
      if (!task.done && task.scopeKey === scopeKey && task.kind === kind) return task;
    }
    return undefined;
  }

  listByScope(scopeKey: string): ActiveTaskSnapshot[] {
    const out: ActiveTaskSnapshot[] = [];
    for (const task of this.tasks.values()) {
      if (task.done || task.scopeKey !== scopeKey) continue;
      out.push({
        taskId: task.taskId,
        kind: task.kind,
        scopeKey: task.scopeKey,
        message: task.message,
        current: task.current,
        total: task.total,
        startedAt: task.startedAt,
        lastToolCall: task.lastToolCall,
        traces: [...task.traces],
        ...(task.latestReasoning ? { latestReasoning: task.latestReasoning } : {}),
        ...(task.latestContent ? { latestContent: task.latestContent } : {}),
        ...(Object.keys(task.reasoningByFile).length > 0
          ? { reasoningByFile: { ...task.reasoningByFile } }
          : {}),
      });
    }
    return out;
  }

  publish(task: RunningTask, event: SseEvent): void {
    const pushTrace = (entry: TaskTraceEntry) => {
      task.traces.push(entry);
      if (task.traces.length > MAX_TASK_TRACES) {
        task.traces.splice(0, task.traces.length - MAX_TASK_TRACES);
      }
    };
    if (event.type === 'progress') {
      task.message = event.message;
      // total > 0 才更新进度分母，避免子步推理提示覆盖外层 (current/total)
      if (event.total > 0) {
        task.current = event.current;
        task.total = event.total;
      }
      if (event.stage !== 'llm_heartbeat' && event.message) {
        pushTrace({
          kind: event.stage === 'llm_step' ? 'step' : 'info',
          label: event.message,
          ...(event.filePaths ? { filePaths: event.filePaths } : {}),
          at: Date.now(),
        });
      }
    } else if (event.type === 'tool_call') {
      const label = event.summary || event.tool;
      task.lastToolCall = label;
      pushTrace({
        kind: 'tool',
        label,
        tool: event.tool,
        ...(event.filePaths ? { filePaths: event.filePaths } : {}),
        at: Date.now(),
      });
    } else if (event.type === 'reasoning_delta') {
      const nextGlobal = event.reset ? event.delta : `${task.latestReasoning}${event.delta}`;
      task.latestReasoning = nextGlobal.slice(-MAX_REASONING_BUFFER);
      if (event.filePaths && event.filePaths.length > 0) {
        for (const fp of event.filePaths) {
          const prev = event.reset ? '' : (task.reasoningByFile[fp] ?? '');
          task.reasoningByFile[fp] = `${prev}${event.delta}`.slice(-MAX_REASONING_BUFFER);
        }
      }
    } else if (event.type === 'text_delta') {
      task.latestContent = `${task.latestContent}${event.delta}`.slice(-16_000);
    }
    for (const sub of [...task.subscribers]) {
      try {
        sub(event);
      } catch {
        // 单个订阅者异常不影响任务继续执行
      }
    }
  }

  /** 仅用户显式取消或服务退出时中止后台任务 */
  cancel(taskId: string): boolean {
    const task = this.tasks.get(taskId);
    if (!task) return false;
    task.controller.abort();
    return true;
  }

  get(taskId: string): RunningTask | undefined {
    return this.tasks.get(taskId);
  }

  recordOutcome(
    task: RunningTask,
    status: 'done' | 'error' | 'cancelled',
    message: string,
  ): void {
    const finishedAt = Date.now();
    const durationMs = Math.max(0, finishedAt - task.startedAt);
    if (task.scopeKey) {
      this.recentOutcomes.set(`${task.scopeKey}::${task.kind}`, {
        taskId: task.taskId,
        kind: task.kind,
        scopeKey: task.scopeKey,
        status,
        message,
        startedAt: task.startedAt,
        finishedAt,
        durationMs,
      });
      // 防止长期运行内存增长，保留最近 200 条
      if (this.recentOutcomes.size > 200) {
        const oldestKey = this.recentOutcomes.keys().next().value;
        if (oldestKey) this.recentOutcomes.delete(oldestKey);
      }
    }
    const sec = (durationMs / 1000).toFixed(1);
    const prefix = `[DeepViewer][Task] ${status} kind=${task.kind} scope=${task.scopeKey ?? '-'} duration=${sec}s`;
    if (status === 'error') {
      console.warn(`${prefix} error=${message}`);
    } else {
      console.log(`${prefix} ${message}`);
    }
  }

  listOutcomesByScope(scopeKey: string): TaskOutcomeSnapshot[] {
    const out: TaskOutcomeSnapshot[] = [];
    for (const outcome of this.recentOutcomes.values()) {
      if (outcome.scopeKey === scopeKey) out.push(outcome);
    }
    return out.sort((a, b) => b.finishedAt - a.finishedAt);
  }

  clearOutcome(scopeKey: string, kind: string): boolean {
    return this.recentOutcomes.delete(`${scopeKey}::${kind}`);
  }

  finish(taskId: string): void {
    const task = this.tasks.get(taskId);
    if (task) {
      task.done = true;
      task.subscribers.clear();
    }
    this.tasks.delete(taskId);
  }

  cancelAll(): void {
    for (const task of this.tasks.values()) {
      task.controller.abort();
    }
    this.tasks.clear();
  }

  get size(): number {
    return this.tasks.size;
  }
}

export const taskRegistry = new TaskRegistry();

export interface SseTaskHandle {
  taskId: string;
  signal: AbortSignal;
  emit: (event: SseEvent) => Promise<void>;
}

export interface RunSseTaskOptions {
  scopeKey?: string;
  /** 为 true 时页面刷新/断连不中止后台任务，可随时通过 /api/tasks/:taskId/stream 重连 */
  detachOnDisconnect?: boolean;
}

function setSseHeaders(c: Context): void {
  c.header('Content-Type', 'text/event-stream; charset=utf-8');
  c.header('Cache-Control', 'no-cache, no-transform');
  c.header('Connection', 'keep-alive');
  c.header('X-Accel-Buffering', 'no');
}

function subscribeStream(c: Context, task: RunningTask, abortOnDisconnect: boolean): Response {
  setSseHeaders(c);
  return streamSSE(c, async (stream) => {
    const queue: SseEvent[] = [];
    let notify: (() => void) | null = null;
    let closed = false;

    const push = (event: SseEvent) => {
      if (closed) return;
      queue.push(event);
      notify?.();
      notify = null;
    };

    task.subscribers.add(push);
    stream.onAbort(() => {
      closed = true;
      task.subscribers.delete(push);
      if (abortOnDisconnect) task.controller.abort();
      notify?.();
      notify = null;
    });

    // 首帧回放当前快照，保证刷新重连立刻恢复进度与工具轨迹
    push({ type: 'task_started', taskId: task.taskId, kind: task.kind });
    if (task.message) {
      push({
        type: 'progress',
        taskId: task.taskId,
        stage: task.kind,
        current: task.current,
        total: task.total,
        message: task.message,
      });
    }
    if (task.lastToolCall) {
      push({
        type: 'tool_call',
        taskId: task.taskId,
        tool: 'tool',
        summary: task.lastToolCall,
      });
    }

    try {
      for (;;) {
        while (queue.length > 0) {
          const ev = queue.shift()!;
          await stream.writeSSE({ event: 'message', data: JSON.stringify(ev) });
          if (ev.type === 'done' || ev.type === 'error') return;
        }
        if (closed || task.done) return;
        await new Promise<void>((resolve) => {
          notify = resolve;
        });
      }
    } finally {
      closed = true;
      task.subscribers.delete(push);
    }
  });
}

/** 断线重连：订阅一个已在后台运行的任务流 */
export function attachSseToTask(c: Context, taskId: string): Response {
  const task = taskRegistry.get(taskId);
  if (!task || task.done) {
    setSseHeaders(c);
    return streamSSE(c, async (stream) => {
      await stream.writeSSE({
        event: 'message',
        data: JSON.stringify({ type: 'done', taskId } satisfies SseEvent),
      });
    });
  }
  return subscribeStream(c, task, false);
}

/** SSE 任务统一封装（支持页面断连后继续在后台运行并重连） */
export function runSseTask(
  c: Context,
  kind: string,
  drive: (
    handle: SseTaskHandle,
  ) => Promise<{ stats?: { inputTokens?: number; outputTokens?: number }; summary?: string } | void>,
  opts: RunSseTaskOptions = {},
): Response {
  if (opts.detachOnDisconnect && opts.scopeKey) {
    const existing = taskRegistry.findRunning(opts.scopeKey, kind);
    if (existing) {
      return subscribeStream(c, existing, false);
    }
  }

  const task = taskRegistry.create(kind, opts.scopeKey);
  const emit = async (event: SseEvent) => {
    taskRegistry.publish(task, event);
  };

  // 先建立订阅，再在微任务启动后台执行，确保首帧与全部事件不遗漏
  const response = subscribeStream(c, task, !opts.detachOnDisconnect);
  queueMicrotask(() => {
    void (async () => {
      try {
        const ret = await drive({ taskId: task.taskId, signal: task.controller.signal, emit });
        const isZh = isZhUi();
        const summary = ret?.summary || task.message || (isZh ? '任务已完成' : 'Task completed');
        taskRegistry.recordOutcome(
          task,
          task.controller.signal.aborted ? 'cancelled' : 'done',
          task.controller.signal.aborted ? (isZh ? '任务已取消' : 'Task cancelled') : summary,
        );
        taskRegistry.publish(task, { type: 'done', taskId: task.taskId, stats: ret?.stats });
      } catch (err) {
        const code = err instanceof AppError ? err.code : 'INTERNAL_ERROR';
        const message =
          err instanceof AppError
            ? err.message
            : ((err as Error)?.message ?? (isZhUi() ? '任务执行失败' : 'Task execution failed'));
        const cancelled = code === 'TASK_ABORTED' || task.controller.signal.aborted;
        taskRegistry.recordOutcome(task, cancelled ? 'cancelled' : 'error', message);
        taskRegistry.publish(task, { type: 'error', taskId: task.taskId, code, message });
      } finally {
        taskRegistry.finish(task.taskId);
      }
    })();
  });

  return response;
}
