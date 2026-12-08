import { describe, it, expect, vi, afterEach } from 'vitest';
import type { SseEvent } from '@deepviewer/shared';
import { consumeSsePost } from '../src/lib/api.js';

function streamFromChunks(chunks: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('consumeSsePost', () => {
  it('reassembles SSE frames split across arbitrary stream chunks', async () => {
    const body = streamFromChunks([
      'event: message\ndata: {"type":"task_started","taskId":"t1',
      '","kind":"explain"}\n\nevent: message\n',
      'data: {"type":"progress","taskId":"t1","stage":"explain","current":1,"total":2,"message":"ok"}\n\n',
      'data: {"type":"done","taskId":"t1"}\n\n',
    ]);
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })),
    );

    const events: SseEvent[] = [];
    const onError = vi.fn();
    await consumeSsePost('/api/test', { hello: 1 }, { onEvent: (e) => events.push(e), onError });

    expect(onError).not.toHaveBeenCalled();
    expect(events.map((e) => e.type)).toEqual(['task_started', 'progress', 'done']);
  });

  it('reports JSON error messages on non-2xx responses', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ error: { code: 'VALIDATION_ERROR', message: '参数无效' } }), {
          status: 400,
          headers: { 'Content-Type': 'application/json' },
        }),
      ),
    );

    const onError = vi.fn();
    await consumeSsePost('/api/test', {}, { onEvent: () => {}, onError });
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0]?.[0]?.message).toBe('参数无效');
  });

  it('exits quietly without invoking onError when aborted', async () => {
    const abortErr = new Error('aborted');
    abortErr.name = 'AbortError';
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(abortErr));

    const controller = new AbortController();
    controller.abort();
    const onError = vi.fn();
    await consumeSsePost('/api/test', {}, { onEvent: () => {}, onError }, controller.signal);
    expect(onError).not.toHaveBeenCalled();
  });
});
