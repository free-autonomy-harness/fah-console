import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EffectCallback } from 'react';
import type { OAuthAppConfig, AuthResult } from '../auth/types';

/**
 * Тест wiring'а отмены обмена code на токен в OAuthCallbackPage без jsdom:
 * как и ConsolePage.test.tsx, useEffect собирается в массив, а тест сам
 * исполняет эффект и возвращённый cleanup (размонтирование).
 */

type Effect = () => void | (() => void);
const effects: Effect[] = [];
const stateSetterCalls: unknown[] = [];

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useEffect: (effect: EffectCallback) => {
      if (typeof effect === 'function') effects.push(effect as Effect);
    },
    useState: <T,>(initial: T | (() => T)) => {
      const [value, setValue] = actual.useState<T>(initial);
      const wrapped = (next: T | ((current: T) => T)) => {
        stateSetterCalls.push(typeof next === 'function' ? (next as (current: T) => T)(value) : next);
        return setValue(next);
      };
      return [value, wrapped] as const;
    },
  };
});

const config: OAuthAppConfig = {
  clientId: 'client-123',
  exchangeUrl: 'https://exchange.example/token',
};

interface Deferred {
  promise: Promise<AuthResult>;
  resolve: (result: AuthResult) => void;
  reject: (cause: unknown) => void;
}

function deferred(): Deferred {
  let resolve!: (result: AuthResult) => void;
  let reject!: (cause: unknown) => void;
  const promise = new Promise<AuthResult>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

let pending: Deferred;
let runCalls: Array<{ options: unknown }> = [];

vi.mock('../auth/webFlow', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../auth/webFlow')>();
  return {
    ...actual,
    runWebFlowCallback: (_config: unknown, _params: unknown, options: unknown) => {
      runCalls.push({ options });
      return pending.promise;
    },
  };
});

import { OAuthCallbackPage } from './OAuthCallbackPage';

const flush = (): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, 0);
  });

function installWindow(search: string): void {
  const replace = vi.fn();
  const assign = vi.fn();
  const replaceState = vi.fn();
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    writable: true,
    value: {
      location: { search, origin: 'https://app.example', replace, assign },
      history: { replaceState },
    },
  });
}

function mount(): { cleanup: () => void; onSuccess: ReturnType<typeof vi.fn> } {
  effects.length = 0;
  stateSetterCalls.length = 0;
  const onSuccess = vi.fn();
  renderToStaticMarkup(<OAuthCallbackPage config={config} onSuccess={onSuccess} />);
  const cleanup = (effects[0]?.() ?? (() => undefined)) as () => void;
  return { cleanup, onSuccess };
}

describe('OAuthCallbackPage: AbortSignal на размонтировании', () => {
  beforeEach(() => {
    pending = deferred();
    runCalls = [];
    installWindow('?code=one-time-code&state=state-1');
  });

  afterEach(() => {
    delete (globalThis as { window?: unknown }).window;
  });

  it('передаёт signal в runWebFlowCallback и при unmount прерывает обмен', async () => {
    const { cleanup } = mount();
    const options = runCalls[0]?.options as { signal?: AbortSignal } | undefined;
    expect(options?.signal).toBeInstanceOf(AbortSignal);
    expect(options?.signal?.aborted).toBe(false);

    cleanup();
    // Отмена отложена на макрозадачу (StrictMode remount успевает её снять).
    expect(options?.signal?.aborted).toBe(false);
    await flush();
    expect(options?.signal?.aborted).toBe(true);
  });

  it('unmount во время обмена: ошибка отменённого обмена не показывается и не вызывает onSuccess', async () => {
    const { cleanup, onSuccess } = mount();
    cleanup();
    await flush();
    // Обмен завершился ошибкой (AbortError/сбой сети) уже после unmount.
    pending.resolve({
      ok: false,
      error: { code: 'token_exchange_failed', message: 'Запрос к обменному endpoint не удался: aborted' },
    });
    await flush();
    expect(onSuccess).not.toHaveBeenCalled();
    expect(stateSetterCalls).toEqual([]);
  });

  it('unmount, затем ok-результат: onSuccess не вызывается и ошибка не показывается', async () => {
    const { cleanup, onSuccess } = mount();
    cleanup();
    await flush();
    // Обмен завершился успехом уже после unmount: guard (!active || aborted)
    // обязан сработать и на ok-ветке, а не только на error-ветке.
    pending.resolve({
      ok: true,
      session: {
        userId: 501,
        login: 'web-user',
        name: 'Web User',
        avatarUrl: null,
        accessToken: 'gho_web',
        scopes: '',
        createdAt: '2026-12-27T00:00:00.000Z',
      },
    });
    await flush();
    expect(onSuccess).not.toHaveBeenCalled();
    expect(stateSetterCalls).toEqual([]);
  });

  it('StrictMode remount (cleanup → mount в том же тике) не рвёт одноразовый обмен', async () => {
    const { onSuccess } = mount();
    const firstCleanup = effects[0]?.() as (() => void) | undefined;
    // В StrictMode cleanup первого запуска и повторный запуск эффекта идут
    // подряд до макрозадачи: первый cleanup должен быть снят вторым mount.
    firstCleanup?.();
    const secondCleanup = (effects[0]?.() ?? (() => undefined)) as () => void;
    // Повторный запуск не шлёт code ещё раз.
    expect(runCalls).toHaveLength(1);
    const options = runCalls[0]?.options as { signal?: AbortSignal } | undefined;
    await flush();
    expect(options?.signal?.aborted).toBe(false);

    pending.resolve({
      ok: true,
      session: {
        userId: 501,
        login: 'web-user',
        name: 'Web User',
        avatarUrl: null,
        accessToken: 'gho_web',
        scopes: '',
        createdAt: '2026-12-27T00:00:00.000Z',
      },
    });
    await flush();
    expect(onSuccess).toHaveBeenCalledTimes(1);
    secondCleanup();
  });

  it('внешняя отмена (AbortError reject из runWebFlowCallback) после unmount — тихий возврат', async () => {
    const { cleanup, onSuccess } = mount();
    cleanup();
    await flush();
    pending.reject(new DOMException('aborted by unmount', 'AbortError'));
    await flush();
    expect(onSuccess).not.toHaveBeenCalled();
    expect(stateSetterCalls).toEqual([]);
  });

  it('живой экран: reject не-AbortError показывается как ошибка обмена', async () => {
    const { cleanup, onSuccess } = mount();
    pending.reject(new Error('boom'));
    await flush();
    expect(onSuccess).not.toHaveBeenCalled();
    expect(stateSetterCalls).toEqual([
      { code: 'token_exchange_failed', message: 'boom' },
    ]);
    cleanup();
  });

  it('после успешного обмена ошибка не ставится', async () => {
    const { onSuccess } = mount();
    pending.resolve({
      ok: true,
      session: {
        userId: 501,
        login: 'web-user',
        name: 'Web User',
        avatarUrl: null,
        accessToken: 'gho_web',
        scopes: '',
        createdAt: '2026-12-27T00:00:00.000Z',
      },
    });
    await flush();
    expect(onSuccess).toHaveBeenCalledTimes(1);
    expect(stateSetterCalls).toEqual([]);
  });
});
