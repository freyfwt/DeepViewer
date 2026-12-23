import { AppError } from '../../errors.js';

const RETRYABLE_STATUS = new Set([429, 502, 503, 504]);
/** 对齐 Codex 流式容忍度：允许慢冷 Prefill/深度思考停顿，不在 45s/180s 误杀正在吐字的流 */
export const DEFAULT_HEADERS_TIMEOUT_MS = 120_000;
export const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 120_000;
export const DEFAULT_STEP_TIMEOUT_MS = 600_000;
export const SALVAGE_STEP_TIMEOUT_MS = 180_000;
/** 单步纯思考阶段（尚无正文或工具调用）的软字符上限，防止长思维链空耗满 600s */
export const DEFAULT_REASONING_SOFT_MAX_CHARS = 36_000;

export type LlmStreamTimeoutReason = 'idle' | 'total' | 'stream_error' | 'runaway_reasoning';

/** 流式空闲/总耗时/读取中断/思考失控错误：仅静默空闲断连与流读取中断可原样重连，总超时与思考失控走降级收口 */
export class LlmStreamTimeoutError extends AppError {
  readonly reason: LlmStreamTimeoutReason;
  readonly retryable: boolean;
  constructor(message: string, reason: LlmStreamTimeoutReason = 'idle') {
    super(504, 'LLM_STREAM_TIMEOUT', message);
    this.reason = reason;
    this.retryable = reason === 'idle' || reason === 'stream_error';
  }
}

/**
 * 流式思考失控守卫（仅在尚无正文 content 与 tool_calls 时生效）：
 * 1. 检测滑动窗口内的连续复读 / 高频重复句段；
 * 2. 限制单步纯思考软上限，避免推理模型持续吐思考 token 耗满 600s。
 */
export class ReasoningLoopGuard {
  private readonly maxChars: number;
  private totalChars = 0;
  private tail = '';
  private lastCheckAt = 0;

  constructor(maxChars = DEFAULT_REASONING_SOFT_MAX_CHARS) {
    this.maxChars = maxChars;
  }

  feed(delta: string, hasPrimaryOutput: boolean): void {
    if (!delta) return;
    this.totalChars += delta.length;
    if (hasPrimaryOutput) return;

    if (this.maxChars > 0 && this.totalChars >= this.maxChars) {
      throw new LlmStreamTimeoutError(
        `LLM reasoning exceeded ${this.maxChars} chars without producing output (runaway reasoning guard)`,
        'runaway_reasoning',
      );
    }

    this.tail = `${this.tail}${delta}`.slice(-3_200);
    if (this.totalChars < 1_600 || this.totalChars - this.lastCheckAt < 400) return;
    this.lastCheckAt = this.totalChars;

    if (hasReasoningRepetition(this.tail)) {
      throw new LlmStreamTimeoutError(
        `LLM reasoning entered a repetitive loop after ${this.totalChars} chars (runaway reasoning guard)`,
        'runaway_reasoning',
      );
    }
  }
}

/** 检测尾部思考文本是否存在明显的连续复读或高频句段循环 */
export function hasReasoningRepetition(rawTail: string): boolean {
  const norm = rawTail.replace(/\s+/g, ' ').trim();
  if (norm.length < 360) return false;

  // 1) 末尾连续 3 次精确重复（单元长度 48..320 字符）
  const maxUnit = Math.min(320, Math.floor(norm.length / 3));
  for (let len = 48; len <= maxUnit; len += 4) {
    const unit = norm.slice(-len);
    if (norm.endsWith(unit.repeat(3))) return true;
  }

  // 2) 高频重复句段：抽取末尾附近的 80 字符探针，在最近 2400 字符中非重叠出现 >= 4 次
  const window = norm.slice(-2_400);
  if (window.length >= 600) {
    const probeLen = 80;
    for (const offset of [20, 120, 220]) {
      const start = window.length - offset - probeLen;
      if (start < 0) continue;
      const probe = window.slice(start, start + probeLen).trim();
      if (probe.length < 60) continue;
      let hits = 0;
      let pos = 0;
      while ((pos = window.indexOf(probe, pos)) !== -1) {
        hits += 1;
        if (hits >= 4) return true;
        pos += probe.length;
      }
    }
  }
  return false;
}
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
      reject(new AppError(499, 'TASK_ABORTED', 'Task aborted by user'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new AppError(499, 'TASK_ABORTED', 'Task aborted by user'));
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
  headersTimeoutMs = DEFAULT_HEADERS_TIMEOUT_MS,
): Promise<Response> {
  let lastErr: unknown;
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    if (signal?.aborted) {
      throw new AppError(499, 'TASK_ABORTED', 'Task aborted by user');
    }
    const reqTimeout = new AbortController();
    const timer = setTimeout(() => reqTimeout.abort(new Error(`headers timeout after ${headersTimeoutMs}ms`)), headersTimeoutMs);
    const combinedSignal = signal ? AbortSignal.any([signal, reqTimeout.signal]) : reqTimeout.signal;
    try {
      const res = await fetch(url, { ...init, signal: combinedSignal });
      clearTimeout(timer);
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
      clearTimeout(timer);
      if (signal?.aborted) {
        throw new AppError(499, 'TASK_ABORTED', 'Task aborted by user');
      }
      const timedOut = reqTimeout.signal.aborted;
      const effectiveErr = timedOut
        ? Object.assign(new Error(`Connection or response headers timed out (>${Math.round(headersTimeoutMs / 1000)}s)`), {
            code: 'UND_ERR_HEADERS_TIMEOUT',
          })
        : err;
      lastErr = effectiveErr;
      if (attempt < maxRetries && (timedOut || isRetryableNetworkError(effectiveErr, signal))) {
        await sleepAbortable(800 * (attempt + 1) * (attempt + 1), signal);
        continue;
      }
      const { detail } = extractErrorCause(effectiveErr);
      const host = safeHost(url);
      console.warn(`[DeepViewer] LLM fetch failed (host=${host}, attempts=${attempt + 1}): ${detail}`);
      throw new AppError(
        502,
        'LLM_API_ERROR',
        `LLM API request failed (${host}, ${attempt + 1} attempts): ${detail}`,
      );
    }
  }
  const { detail } = extractErrorCause(lastErr);
  throw new AppError(502, 'LLM_API_ERROR', `LLM API request failed (${safeHost(url)}): ${detail}`);
}

/**
 * 带「单分片空闲超时 + 单步总超时」看门狗的 SSE 行迭代器：
 * 防止代理 / TUN 假连接 (CLOSED) 导致 reader.read() 永久死等。
 */
export async function* iterateSseLines(
  body: ReadableStream<Uint8Array>,
  opts: {
    signal?: AbortSignal;
    idleTimeoutMs?: number;
    totalTimeoutMs?: number;
  } = {},
): AsyncGenerator<string> {
  const idleMs = opts.idleTimeoutMs ?? DEFAULT_STREAM_IDLE_TIMEOUT_MS;
  const totalMs = opts.totalTimeoutMs ?? DEFAULT_STEP_TIMEOUT_MS;
  const deadline = Date.now() + totalMs;
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  const readChunkWithTimeout = async (): Promise<ReadableStreamReadResult<Uint8Array>> => {
    if (opts.signal?.aborted) {
      throw new AppError(499, 'TASK_ABORTED', 'Task aborted by user');
    }
    const remainingTotal = deadline - Date.now();
    if (remainingTotal <= 0) {
      throw new LlmStreamTimeoutError(
        `LLM streaming response exceeded ${Math.round(totalMs / 1000)}s total step limit`,
        'total',
      );
    }
    const waitMs = Math.min(idleMs, remainingTotal);
    const isTotalCap = remainingTotal <= idleMs;

    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    try {
      return await Promise.race([
        reader.read(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            reject(
              new LlmStreamTimeoutError(
                isTotalCap
                  ? `LLM streaming response exceeded ${Math.round(totalMs / 1000)}s total step limit`
                  : `LLM stream received no data for over ${Math.round(idleMs / 1000)}s (connection may have dropped silently)`,
                isTotalCap ? 'total' : 'idle',
              ),
            );
          }, waitMs);
          if (opts.signal) {
            onAbort = () => reject(new AppError(499, 'TASK_ABORTED', 'Task aborted by user'));
            opts.signal.addEventListener('abort', onAbort, { once: true });
          }
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
      if (onAbort && opts.signal) opts.signal.removeEventListener('abort', onAbort);
    }
  };

  try {
    for (;;) {
      const { done, value } = await readChunkWithTimeout();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) yield line;
    }
    if (buffer.trim()) yield buffer;
  } catch (err) {
    await reader.cancel().catch(() => {});
    if (err instanceof AppError) throw err;
    if (opts.signal?.aborted) throw new AppError(499, 'TASK_ABORTED', 'Task aborted by user');
    const { detail } = extractErrorCause(err);
    throw new LlmStreamTimeoutError(`LLM stream read interrupted: ${detail}`, 'stream_error');
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // ignore
    }
  }
}
