import type { SseEvent } from '@deepviewer/shared';
import { trGlobal } from '../i18n/index.js';

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details: unknown;

  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export async function api<T>(path: string, init?: RequestInit): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, {
      ...init,
      headers: {
        ...(init?.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...init?.headers,
      },
    });
  } catch {
    throw new ApiError(
      0,
      'NETWORK_ERROR',
      trGlobal(
        'Cannot connect to the local DeepViewer backend service. Please reopen the app or check the server logs.',
        '无法连接到 DeepViewer 本地后台服务，请重新打开应用或检查服务日志',
      ),
    );
  }
  if (!res.ok) {
    let code = 'UNKNOWN';
    let message = `HTTP ${res.status}`;
    let details: unknown;
    try {
      const body = (await res.json()) as { error?: { code?: string; message?: string; details?: unknown } };
      if (body.error) {
        code = body.error.code ?? code;
        message = body.error.message ?? message;
        details = body.error.details;
      }
    } catch {
      // 非 JSON 错误体
    }
    throw new ApiError(res.status, code, message, details);
  }
  return (await res.json()) as T;
}

export function apiPost<T>(path: string, body?: unknown): Promise<T> {
  return api<T>(path, { method: 'POST', body: body === undefined ? '{}' : JSON.stringify(body) });
}

export function apiPut<T>(path: string, body?: unknown): Promise<T> {
  return api<T>(path, { method: 'PUT', body: body === undefined ? '{}' : JSON.stringify(body) });
}

export function apiPatch<T>(path: string, body?: unknown): Promise<T> {
  return api<T>(path, { method: 'PATCH', body: JSON.stringify(body) });
}

export function apiDelete<T>(path: string): Promise<T> {
  return api<T>(path, { method: 'DELETE' });
}

/** 同时中止前端 AbortController 并通知后端取消对应运行中任务 */
export function cancelTask(task: { taskId?: string; abortController: AbortController } | undefined): void {
  if (!task) return;
  task.abortController.abort();
  if (task.taskId) {
    void apiPost(`/api/tasks/${encodeURIComponent(task.taskId)}/cancel`, {}).catch(() => {});
  }
}

/**
 * GET-SSE 流客户端（用于页面刷新后自动重连后台仍在运行的任务）。
 */
export async function consumeSseGet(
  url: string,
  handlers: {
    onEvent: (event: SseEvent) => void;
    onError?: (err: Error) => void;
  },
  signal?: AbortSignal,
): Promise<void> {
  let res: Response;
  try {
    res = await fetch(url, {
      method: 'GET',
      headers: { Accept: 'text/event-stream' },
      signal,
    });
  } catch (err) {
    if ((err as Error).name === 'AbortError') return;
    handlers.onError?.(err as Error);
    return;
  }
  if (!res.ok || !res.body) return;

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const blocks = buffer.split('\n\n');
      buffer = blocks.pop() ?? '';
      for (const block of blocks) {
        const dataLines = block
          .split('\n')
          .filter((line) => line.startsWith('data:'))
          .map((line) => line.slice(5).trim());
        if (dataLines.length === 0) continue;
        try {
          handlers.onEvent(JSON.parse(dataLines.join('\n')) as SseEvent);
        } catch {
          // ignore
        }
      }
    }
  } catch (err) {
    if ((err as Error).name === 'AbortError') return;
    handlers.onError?.(err as Error);
  }
}

/**
 * POST-SSE 流客户端：
 * 浏览器原生 EventSource 仅支持 GET，本项目流接口均为 POST，
 * 必须使用 fetch + response.body.getReader() + TextDecoder 解析。
 */
export async function consumeSsePost(
  url: string,
  body: unknown,
  handlers: {
    onEvent: (event: SseEvent) => void;
    onError?: (err: Error) => void;
  },
  signal?: AbortSignal,
): Promise<void> {
  let res: Response;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
      },
      body: JSON.stringify(body ?? {}),
      signal,
    });
  } catch (err) {
    if ((err as Error).name === 'AbortError') return;
    handlers.onError?.(err as Error);
    return;
  }

  if (!res.ok) {
    let message = `HTTP ${res.status}`;
    try {
      const payload = (await res.json()) as { error?: { message?: string; code?: string } };
      if (payload.error?.message) message = payload.error.message;
    } catch {
      // ignore
    }
    handlers.onError?.(new ApiError(res.status, 'API_ERROR', message));
    return;
  }
  if (!res.body) {
    handlers.onError?.(new Error(trGlobal('Response has no readable stream', '响应无内容流')));
    return;
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      // 按 \n\n 切分完整 SSE 块
      const blocks = buffer.split('\n\n');
      buffer = blocks.pop() ?? '';
      for (const block of blocks) {
        const dataLines = block
          .split('\n')
          .filter((line) => line.startsWith('data:'))
          .map((line) => line.slice(5).trim());
        if (dataLines.length === 0) continue;
        const payload = dataLines.join('\n');
        try {
          const event = JSON.parse(payload) as SseEvent;
          handlers.onEvent(event);
        } catch {
          // 忽略无法解析的帧
        }
      }
    }
  } catch (err) {
    if ((err as Error).name === 'AbortError') return;
    handlers.onError?.(err as Error);
  }
}
