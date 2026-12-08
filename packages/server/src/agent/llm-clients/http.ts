import { AppError } from '../../errors.js';

const RETRYABLE_STATUS = new Set([429, 502, 503, 504]);
const RETRYABLE_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'EPIPE',
  'EAI_AGAIN',
  'UND_ERR_SOCKET',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
]);

function extractErrorCause(err: unknown): { code?: string; detail: string } {
  if (!(err instanceof Error)) return { detail: String(err) };
  const cause = (err as Error & { cause?: unknown }).cause;
  if (cause instanceof Error) {
    const code = (cause as NodeJS.ErrnoException).code;
    const msg = cause.message || err.message;
    return { code, detail: code ? `${code}: ${msg}` : msg };
  }
  if (cause && typeof cause === 'object') {
    const rec = cause as Record<string, unknown>;
    const code = typeof rec['code'] === 'string' ? rec['code'] : undefined;
    const msg = typeof rec['message'] === 'string' ? rec['message'] : err.message;
    return { code, detail: code ? `${code}: ${msg}` : msg };
  }
  const code = (err as NodeJS.ErrnoException).code;
  return { code, detail: code ? `${code}: ${err.message}` : err.message };
}

function isAbortError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (err instanceof Error && (err.name === 'AbortError' || err.message.includes('aborted'))) return true;
  return false;
}

function isRetryableNetworkError(err: unknown, signal?: AbortSignal): boolean {
  if (isAbortError(err, signal)) return false;
  const { code, detail } = extractErrorCause(err);
  if (code && RETRYABLE_CODES.has(code)) return true;
  if (err instanceof TypeError && /fetch failed/i.test(err.message)) return true;
  return /other side closed|socket|timeout|econnreset|network/i.test(detail);
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new AppError(499, 'TASK_ABORTED', '任务已被用户中止'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new AppError(499, 'TASK_ABORTED', '任务已被用户中止'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function safeHost(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url.slice(0, 60);
  }
}

/**
 * 带自动指数退避重试与底层原因拆包的 LLM HTTP 请求封装：
 * - 自动重试瞬时断连（fetch failed / ECONNRESET / UND_ERR_SOCKET）及 429/502/503/504；
 * - 彻底消除裸 "fetch failed" 黑盒报错，明确透出底层错误码与目标域名。
 */
export async function fetchLlmWithRetry(
  url: string,
  init: RequestInit,
  signal?: AbortSignal,
  maxRetries = 2,
): Promise<Response> {
  let lastErr: unknown;
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    if (signal?.aborted) {
      throw new AppError(499, 'TASK_ABORTED', '任务已被用户中止');
    }
    try {
      const res = await fetch(url, { ...init, signal });
      if (!res.ok && RETRYABLE_STATUS.has(res.status) && attempt < maxRetries) {
        const retryAfterRaw = res.headers.get('retry-after');
        const retryAfterMs = retryAfterRaw && /^\d+$/.test(retryAfterRaw)
          ? Math.min(Number(retryAfterRaw) * 1000, 5_000)
          : 800 * (attempt + 1) * (attempt + 1);
        await res.text().catch(() => '');
        await sleepAbortable(retryAfterMs, signal);
        continue;
      }
      return res;
    } catch (err) {
      if (isAbortError(err, signal)) {
        throw new AppError(499, 'TASK_ABORTED', '任务已被用户中止');
      }
      lastErr = err;
      if (attempt < maxRetries && isRetryableNetworkError(err, signal)) {
        await sleepAbortable(800 * (attempt + 1) * (attempt + 1), signal);
        continue;
      }
      const { detail } = extractErrorCause(err);
      const host = safeHost(url);
      console.warn(`[DeepViewer] LLM fetch failed (host=${host}, attempts=${attempt + 1}): ${detail}`);
      throw new AppError(
        502,
        'LLM_API_ERROR',
        `请求模型接口失败（${host}，已尝试 ${attempt + 1} 次）：${detail}`,
      );
    }
  }
  const { detail } = extractErrorCause(lastErr);
  throw new AppError(502, 'LLM_API_ERROR', `请求模型接口失败（${safeHost(url)}）：${detail}`);
}
