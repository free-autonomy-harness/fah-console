import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EffectCallback } from 'react';
import type { CreateRepoStatusResult } from '../createRepoStatus';

/**
 * Тест polling-обвязки CreateRepoStatusPanel без jsdom: useEffect собирается
 * в массив, тест сам исполняет эффекты и cleanup (unmount), fetch-слой заглушён
 * очередью управляемых deferred-результатов, а setTimeout-цепочка компонента
 * идёт на fake timers через подменённый window.setTimeout/clearTimeout.
 */

type Effect = () => void | (() => void);
const effects: Effect[] = [];

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useEffect: (effect: EffectCallback) => {
      if (typeof effect === 'function') effects.push(effect as Effect);
    },
  };
});

interface Deferred {
  promise: Promise<CreateRepoStatusResult>;
  resolve: (result: CreateRepoStatusResult) => void;
}

function deferred(): Deferred {
  let resolve!: (result: CreateRepoStatusResult) => void;
  const promise = new Promise<CreateRepoStatusResult>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

const fetchCalls: Array<{
  issueNumber: number;
  repositoryName: string;
  signal: AbortSignal | undefined;
  timeoutMs: number | undefined;
}> = [];
const queue: Deferred[] = [];

/** Заранее готовит ответ для следующего вызова fetchCreateRepoStatus. */
function enqueue(): Deferred {
  const next = deferred();
  queue.push(next);
  return next;
}

vi.mock('../createRepoStatus', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../createRepoStatus')>();
  return {
    ...actual,
    fetchCreateRepoStatus: (
      _token: string,
      issueNumber: number,
      repositoryName: string,
      options?: { signal?: AbortSignal; timeoutMs?: number },
    ) => {
      fetchCalls.push({
        issueNumber,
        repositoryName,
        signal: options?.signal,
        timeoutMs: options?.timeoutMs,
      });
      const next = queue.shift();
      if (next !== undefined) return next.promise;
      return new Promise<CreateRepoStatusResult>(() => undefined);
    },
  };
});

import { CreateRepoStatusPanel } from './CreateRepoStatus';
import { POLL_BASE_INTERVAL_MS, POLL_MAX_INTERVAL_MS } from '../createRepoStatus';

function statusResult(phase: 'pending' | 'active' | 'done' | 'needs-approval'): CreateRepoStatusResult {
  return {
    ok: true,
    status: {
      phase,
      reason: null,
      repositoryUrl: null,
      repositoryUrlConfirmed: false,
      issueUrl: 'https://github.com/free-autonomy-harness/fah-core/issues/77',
    },
  };
}

function renderPanel(
  issueUrl = 'https://github.com/free-autonomy-harness/fah-core/issues/77',
  timeoutMs?: number,
): string {
  effects.length = 0;
  return renderToStaticMarkup(
    <CreateRepoStatusPanel
      accessToken="token"
      issueNumber={77}
      issueUrl={issueUrl}
      repositoryName="fah-console-e2e"
      {...(timeoutMs !== undefined ? { timeoutMs } : {})}
    />,
  );
}

/** Монтирует панель: исполняет все эффекты и возвращает cleanup polling-эффекта. */
function mount(timeoutMs?: number): () => void {
  renderPanel(undefined, timeoutMs);
  let cleanup: (() => void) | undefined;
  for (const effect of effects) {
    const result = effect();
    if (typeof result === 'function') cleanup = result;
  }
  return cleanup ?? (() => undefined);
}

const flush = async (): Promise<void> => {
  await vi.advanceTimersByTimeAsync(0);
};

describe('CreateRepoStatusPanel: abort и backoff', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    fetchCalls.length = 0;
    queue.length = 0;
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      writable: true,
      value: {
        setTimeout: (fn: (...args: unknown[]) => void, ms?: number) =>
          globalThis.setTimeout(fn, ms) as unknown as number,
        clearTimeout: (id: number) => globalThis.clearTimeout(id),
      },
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    delete (globalThis as { window?: unknown }).window;
  });

  it('передаёт AbortSignal в fetchCreateRepoStatus и при unmount прерывает запрос и таймер', async () => {
    enqueue();
    const cleanup = mount();
    expect(fetchCalls).toHaveLength(1);
    const signal = fetchCalls[0]?.signal;
    expect(signal).toBeInstanceOf(AbortSignal);
    expect(signal?.aborted).toBe(false);

    cleanup();
    expect(signal?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('пробрасывает timeoutMs в fetchCreateRepoStatus (и не задаёт, если проп не передан)', () => {
    enqueue();
    const cleanupDefault = mount();
    expect(fetchCalls[0]?.timeoutMs).toBeUndefined();
    cleanupDefault();
    fetchCalls.length = 0;

    enqueue();
    const cleanupTimed = mount(1234);
    expect(fetchCalls[0]?.timeoutMs).toBe(1234);
    cleanupTimed();
  });

  it('unmount во время опроса: поздний ответ не ошибка и не новый таймер', async () => {
    const first = enqueue();
    const cleanup = mount();
    cleanup();
    first.resolve(statusResult('pending'));
    await flush();
    expect(vi.getTimerCount()).toBe(0);
    expect(fetchCalls).toHaveLength(1);
  });

  it('backoff растёт между опросами, а смена фазы сбрасывает его к базовой паузе', async () => {
    const first = enqueue();
    const cleanup = mount();
    expect(fetchCalls).toHaveLength(1);

    // 1-й ответ pending → следующая проверка через базовую паузу (15с).
    first.resolve(statusResult('pending'));
    await flush();
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(POLL_BASE_INTERVAL_MS - 1);
    expect(fetchCalls).toHaveLength(1);

    // 2-й запрос: снова pending → пауза удваивается (30с), не базовая.
    const second = enqueue();
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchCalls).toHaveLength(2);
    second.resolve(statusResult('pending'));
    await flush();
    await vi.advanceTimersByTimeAsync(POLL_BASE_INTERVAL_MS);
    expect(fetchCalls).toHaveLength(2);

    // 3-й запрос: смена фазы на active → backoff сброшен к 15с.
    const third = enqueue();
    await vi.advanceTimersByTimeAsync(POLL_BASE_INTERVAL_MS);
    expect(fetchCalls).toHaveLength(3);
    third.resolve(statusResult('active'));
    await flush();
    const fourth = enqueue();
    await vi.advanceTimersByTimeAsync(POLL_BASE_INTERVAL_MS - 1);
    expect(fetchCalls).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchCalls).toHaveLength(4);

    // 4-й запрос: та же фаза active, но attempt уже 1 → пауза снова 30с.
    fourth.resolve(statusResult('active'));
    await flush();
    await vi.advanceTimersByTimeAsync(POLL_BASE_INTERVAL_MS);
    expect(fetchCalls).toHaveLength(4);
    const fifth = enqueue();
    await vi.advanceTimersByTimeAsync(POLL_BASE_INTERVAL_MS);
    expect(fetchCalls).toHaveLength(5);
    fifth.resolve(statusResult('done'));
    await flush();
    // Терминальная фаза — новых таймеров нет.
    expect(vi.getTimerCount()).toBe(0);
    expect(POLL_MAX_INTERVAL_MS).toBeGreaterThan(POLL_BASE_INTERVAL_MS);

    cleanup();
    expect(fetchCalls[0]?.signal?.aborted).toBe(true);
  });

  it('fallback issueUrl не из github.com/.../issues/N заменяется каноническим адресом', () => {
    const bad = renderPanel('javascript:alert(1)');
    expect(bad).not.toContain('javascript:');
    expect(bad).toContain('https://github.com/free-autonomy-harness/fah-core/issues/77');

    const foreign = renderPanel('https://evil.example/free-autonomy-harness/fah-core/issues/77');
    expect(foreign).not.toContain('evil.example');
    expect(foreign).toContain('https://github.com/free-autonomy-harness/fah-core/issues/77');

    const wrongNumber = renderPanel('https://github.com/free-autonomy-harness/fah-core/issues/99');
    expect(wrongNumber).not.toContain('/issues/99');
    expect(wrongNumber).toContain('https://github.com/free-autonomy-harness/fah-core/issues/77');

    const valid = renderPanel('https://github.com/free-autonomy-harness/fah-core/issues/77');
    expect(valid).toContain('https://github.com/free-autonomy-harness/fah-core/issues/77');
  });
});
