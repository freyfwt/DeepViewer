import { nanoid } from 'nanoid';
import type { Context } from 'hono';
import { streamSSE } from 'hono/streaming';
import type { SseEvent } from '@deepviewer/shared';
import { AppError } from '../errors.js';

interface RunningTask {
  kind: string;
  controller: AbortController;
}

export class TaskRegistry {
  private tasks = new Map<string, RunningTask>();

  create(kind: string): { taskId: string; controller: AbortController } {
    const taskId = `tsk_${nanoid()}`;
    const controller = new AbortController();
    this.tasks.set(taskId, { kind, controller });
    return { taskId, controller };
  }

  /** 调用 controller.abort() 并从 Map 移除 */
  cancel(taskId: string): boolean {
    const task = this.tasks.get(taskId);
    if (!task) return false;
    task.controller.abort();
    this.tasks.delete(taskId);
    return true;
  }

  get(taskId: string): RunningTask | undefined {
    return this.tasks.get(taskId);
  }

  finish(taskId: string): void {
    this.tasks.delete(taskId);
  }

  cancelAll(): void {
    for (const [taskId, task] of this.tasks) {
      task.controller.abort();
      this.tasks.delete(taskId);
    }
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

/**
 * SSE 任务统一封装：
 * - 响应头 Content-Type / Cache-Control / Connection / X-Accel-Buffering；
 * - task_started 首帧，drive 正常返回后自动补 done 帧（可携带 stats）；
 * - 业务错误转 { type:'error' } 帧后正常关闭，不抛未处理异常；
 * - 客户端断开时自动 abort 后台任务。
 */
export function runSseTask(
  c: Context,
  kind: string,
  drive: (handle: SseTaskHandle) => Promise<{ stats?: { inputTokens?: number; outputTokens?: number } } | void>,
): Response {
  const { taskId, controller } = taskRegistry.create(kind);
  c.header('Content-Type', 'text/event-stream; charset=utf-8');
  c.header('Cache-Control', 'no-cache, no-transform');
  c.header('Connection', 'keep-alive');
  c.header('X-Accel-Buffering', 'no');

  return streamSSE(c, async (stream) => {
    const emit = async (event: SseEvent) => {
      await stream.writeSSE({ event: 'message', data: JSON.stringify(event) });
    };
    stream.onAbort(() => {
      controller.abort();
    });
    try {
      await emit({ type: 'task_started', taskId, kind });
      const ret = await drive({ taskId, signal: controller.signal, emit });
      await emit({ type: 'done', taskId, stats: ret?.stats });
    } catch (err) {
      const code = err instanceof AppError ? err.code : 'INTERNAL_ERROR';
      const message =
        err instanceof AppError
          ? err.message
          : ((err as Error)?.message ?? '任务执行失败');
      await emit({ type: 'error', taskId, code, message });
    } finally {
      taskRegistry.finish(taskId);
    }
  });
}
