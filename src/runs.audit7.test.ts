import { describe, expect, it } from 'vitest';
import {
  CORE_REPO,
  loadWorkflowCatalog,
  loadWorkflowInputsSchema,
} from './runs';
import type { ResolvedWorkflow } from './runs';

// Регрессия к таймаутам #73: часть fetch-реализаций (и моки) на abort
// составного сигнала отклоняет тело ответа DOMException('AbortError'), а не
// signal.reason (TimeoutError). Раньше такой таймаут чтения тела в
// loadWorkflowInputsSchema/loadWorkflowCatalog пробрасывался сырым AbortError
// наружу и валил весь раздел «Прогоны» вместо fallback-схемы/note, хотя
// таймаут fetch-стадии там уже обрабатывался как ошибка с «N мс».

const workflow = (): ResolvedWorkflow => ({
  key: 'dispatch',
  name: 'core / dispatch',
  repo: CORE_REPO,
  workflowId: 7,
  path: '.github/workflows/dispatch.yml',
  state: 'active',
});

/** Ответ с ok:true, тело которого виснет и на abort отклоняется AbortError. */
function hangingAbortErrorBody(init?: RequestInit): Response {
  return {
    ok: true,
    status: 200,
    headers: new Headers(),
    text: () =>
      new Promise<string>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () =>
          reject(new DOMException('The user aborted a request.', 'AbortError')),
        );
      }),
  } as unknown as Response;
}

describe('runs audit7: таймаут чтения тела как сырой AbortError', () => {
  it('loadWorkflowInputsSchema: таймаут тела с AbortError → fallback с «5 мс», не исключение', async () => {
    const fetchImpl = (async (_input: RequestInfo | URL, init?: RequestInit) =>
      hangingAbortErrorBody(init)) as unknown as typeof fetch;
    const result = await loadWorkflowInputsSchema('token', workflow(), {
      fetchImpl,
      timeoutMs: 5,
    });
    expect(result.source).toBe('fallback');
    expect(result.note ?? '').toContain('5 мс');
  });

  it('loadWorkflowCatalog: таймаут тела target-манифеста с AbortError → note, а не исключение', async () => {
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/contents/targets/core.yml')) return hangingAbortErrorBody(init);
      return new Response('not found', { status: 404 });
    }) as unknown as typeof fetch;
    const result = await loadWorkflowCatalog('token', { fetchImpl, timeoutMs: 5 });
    expect(result.workflows).toEqual([]);
    expect(result.notes.join(' ')).toContain('недоступен');
  });

  it('внешний AbortSignal по-прежнему пробрасывается как AbortError, а не глотается', async () => {
    let bodyStarted: () => void = () => undefined;
    const bodyListening = new Promise<void>((resolve) => {
      bodyStarted = resolve;
    });
    const fetchImpl = (async (_input: RequestInfo | URL, init?: RequestInit) => ({
      ok: true,
      status: 200,
      headers: new Headers(),
      text: () =>
        new Promise<string>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
          bodyStarted();
        }),
    })) as unknown as typeof fetch;

    const controller = new AbortController();
    const promise = loadWorkflowInputsSchema('token', workflow(), {
      fetchImpl,
      signal: controller.signal,
      timeoutMs: 10_000,
    });
    await bodyListening;
    controller.abort(new DOMException('aborted by unmount', 'AbortError'));
    await expect(promise).rejects.toMatchObject({ name: 'AbortError' });
  });

  // First-guard: внешний сигнал с reason TimeoutError (не наш внутренний
  // таймаут) должен пробрасываться как есть, а не превращаться в fallback
  // из-за того, что isTimeoutAbort(combined.signal) видит reason внешнего
  // сигнала. Без `if (options.signal?.aborted) throw cause` эти тесты падают
  // (возвращается fallback/note вместо reject).
  it('loadWorkflowInputsSchema: внешний signal с reason TimeoutError пробрасывается, не fallback', async () => {
    const controller = new AbortController();
    const reason = new DOMException('timed out externally', 'TimeoutError');
    controller.abort(reason);
    const fetchImpl = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      throw init?.signal?.reason ?? reason;
    }) as unknown as typeof fetch;
    const promise = loadWorkflowInputsSchema('token', workflow(), {
      fetchImpl,
      signal: controller.signal,
      timeoutMs: 1000,
    });
    await expect(promise).rejects.toBe(reason);
  });

  it('loadWorkflowInputsSchema: abort in-flight с reason TimeoutError пробрасывается, не fallback', async () => {
    let bodyStarted: () => void = () => undefined;
    const bodyListening = new Promise<void>((resolve) => {
      bodyStarted = resolve;
    });
    let calls = 0;
    const fetchImpl = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      calls += 1;
      if (init?.signal?.aborted) throw init.signal.reason;
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        text: () =>
          new Promise<string>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
            bodyStarted();
          }),
      } as unknown as Response;
    }) as unknown as typeof fetch;

    const controller = new AbortController();
    const reason = new DOMException('timed out externally', 'TimeoutError');
    const promise = loadWorkflowInputsSchema('token', workflow(), {
      fetchImpl,
      signal: controller.signal,
      timeoutMs: 10_000,
    });
    await bodyListening;
    controller.abort(reason);
    await expect(promise).rejects.toBe(reason);
    expect(calls).toBe(1);
  });

  it('loadWorkflowCatalog/loadTargetRepo: внешний abort с reason TimeoutError при чтении target-манифеста пробрасывается', async () => {
    let bodyStarted: () => void = () => undefined;
    const bodyListening = new Promise<void>((resolve) => {
      bodyStarted = resolve;
    });
    let calls = 0;
    const fetchImpl = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      calls += 1;
      if (init?.signal?.aborted) throw init.signal.reason;
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        text: () =>
          new Promise<string>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
            bodyStarted();
          }),
      } as unknown as Response;
    }) as unknown as typeof fetch;

    const controller = new AbortController();
    const reason = new DOMException('timed out externally', 'TimeoutError');
    const promise = loadWorkflowCatalog('token', {
      fetchImpl,
      signal: controller.signal,
      timeoutMs: 10_000,
    });
    await bodyListening;
    controller.abort(reason);
    await expect(promise).rejects.toBe(reason);
    // Без first-guard loadTargetRepo проглотил бы отмену как недоступный
    // манифест и пошёл бы за следующим alias (calls > 1).
    expect(calls).toBe(1);
  });
});
