import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { EffectCallback } from 'react';
import type { AuthResult, OAuthAppConfig } from '../auth/types';

/**
 * Тест wiring'а отмены Device Flow в DeviceCodePage без jsdom (тот же паттерн,
 * что OAuthCallbackPage.test.tsx/ConsolePage.test.tsx): useEffect собирается в
 * массив, тест сам исполняет эффект и возвращённый cleanup (unmount).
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

const config: OAuthAppConfig = { clientId: 'client-123' };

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
let runCalls: Array<{ config: unknown; options: unknown }> = [];

vi.mock('../auth/oauth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../auth/oauth')>();
  return {
    ...actual,
    runDeviceFlow: (actualConfig: unknown, options: unknown) => {
      runCalls.push({ config: actualConfig, options });
      return pending.promise;
    },
  };
});

import { DeviceCodePage } from './DeviceCodePage';

const flush = (): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, 0);
  });

function mount(): { cleanup: () => void; onSuccess: ReturnType<typeof vi.fn> } {
  effects.length = 0;
  stateSetterCalls.length = 0;
  const onSuccess = vi.fn();
  renderToStaticMarkup(
    <DeviceCodePage
      config={config}
      scope="read:user public_repo"
      onSuccess={onSuccess}
      onCancel={() => undefined}
    />,
  );
  const cleanup = (effects[0]?.() ?? (() => undefined)) as () => void;
  return { cleanup, onSuccess };
}

function session() {
  return {
    userId: 42,
    login: 'device-user',
    name: 'Device User',
    avatarUrl: null,
    accessToken: 'gho_device',
    scopes: 'read:user public_repo',
    createdAt: '2026-12-27T00:00:00.000Z',
  };
}

describe('DeviceCodePage: AbortSignal на размонтировании', () => {
  afterEach(() => {
    // никаких глобальных подмен: все эффекты локальны для теста
  });

  it('передаёт signal в runDeviceFlow и при unmount прерывает его', () => {
    pending = deferred();
    runCalls = [];
    const { cleanup } = mount();
    const options = runCalls[0]?.options as { signal?: AbortSignal; isCancelled?: () => boolean } | undefined;
    expect(options?.signal).toBeInstanceOf(AbortSignal);
    expect(options?.signal?.aborted).toBe(false);

    cleanup();
    expect(options?.signal?.aborted).toBe(true);
    expect(options?.isCancelled?.()).toBe(true);
  });

  it('unmount во время потока: результат после отмены не вызывает onSuccess и не ставит ошибку', async () => {
    pending = deferred();
    runCalls = [];
    const { cleanup, onSuccess } = mount();
    cleanup();
    pending.resolve({
      ok: false,
      error: { code: 'device_flow_failed', message: 'aborted' },
    });
    await flush();
    expect(onSuccess).not.toHaveBeenCalled();
    expect(stateSetterCalls).toEqual([]);
  });

  it('unmount, затем ok-результат: onSuccess не вызывается', async () => {
    pending = deferred();
    runCalls = [];
    const { cleanup, onSuccess } = mount();
    cleanup();
    pending.resolve({ ok: true, session: session() });
    await flush();
    expect(onSuccess).not.toHaveBeenCalled();
    expect(stateSetterCalls).toEqual([]);
  });

  it('отклонённый AbortError после unmount — тихий возврат без ошибки', async () => {
    pending = deferred();
    runCalls = [];
    const { cleanup, onSuccess } = mount();
    cleanup();
    pending.reject(new DOMException('aborted by unmount', 'AbortError'));
    await flush();
    expect(onSuccess).not.toHaveBeenCalled();
    expect(stateSetterCalls).toEqual([]);
  });

  it('живой экран: успешный поток вызывает onSuccess и не ставит ошибку', async () => {
    pending = deferred();
    runCalls = [];
    const { onSuccess } = mount();
    pending.resolve({ ok: true, session: session() });
    await flush();
    expect(onSuccess).toHaveBeenCalledTimes(1);
    expect(onSuccess.mock.calls[0]?.[0]).toMatchObject({ userId: 42 });
    expect(stateSetterCalls).toEqual([]);
  });
});
