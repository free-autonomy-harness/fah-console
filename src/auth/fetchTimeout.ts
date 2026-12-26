/**
 * Общий таймаут-хелпер сетевых запросов входа: зависший fetch не держит
 * страницу входа и не оставляет пользователя на вечно висящем экране.
 * Один и тот же паттерн используется device flow (oauth.ts) и web flow
 * (webFlow.ts), чтобы таймаут и отмена вели себя одинаково во всех потоках.
 */

/** Таймаут одного запроса к GitHub/обменному endpoint, мс. */
export const DEFAULT_FETCH_TIMEOUT_MS = 20_000;

/** Общий AbortSignal с таймаутом поверх пользовательского signal. */
export function fetchSignal(
  signal: AbortSignal | undefined,
  timeoutMs: number,
): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController();
  const forwardAbort = (): void => controller.abort(signal?.reason);
  if (signal !== undefined) {
    if (signal.aborted) controller.abort(signal.reason);
    else signal.addEventListener('abort', forwardAbort, { once: true });
  }
  const timer = setTimeout(() => {
    controller.abort(new DOMException('Запрос к GitHub не ответил вовремя.', 'TimeoutError'));
  }, Math.max(1, timeoutMs));
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', forwardAbort);
    },
  };
}

export function isTimeoutAbort(combined: AbortSignal): boolean {
  const reason: unknown = combined.reason;
  return (
    combined.aborted &&
    typeof reason === 'object' &&
    reason !== null &&
    (reason as { name?: unknown }).name === 'TimeoutError'
  );
}
