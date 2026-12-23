import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { loadSession, saveSession } from './session';
import { LEGACY_STORE_PREFIX, STORE_PREFIX } from './storage';
import type { Session } from './types';
import { useSession } from './useSession';

/**
 * Hook-level тест useSession без jsdom (jsdom нет в зависимостях, а новые не
 * добавляем). Хук исполняется настоящим React при серверном рендере probe-
 * компонента; возвращённые signIn/signOut вызываются тестом после рендера.
 * Наблюдаем persisted-контракт: следующий mount читает ровно то, что оставил
 * предыдущий (в SSR это единственный способ увидеть эффект setState-пути).
 */

const SESSION: Session = {
  userId: 42,
  login: 'octo',
  name: 'Octo Cat',
  avatarUrl: null,
  accessToken: 'tok-1',
  scopes: 'read:user',
  createdAt: '2026-12-10T10:00:00.000Z',
};

const NEXT: Session = {
  ...SESSION,
  userId: 7,
  login: 'hubot',
  accessToken: 'tok-2',
};

function memoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length(): number {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (key) => map.get(key) ?? null,
    key: (index) => [...map.keys()][index] ?? null,
    removeItem: (key) => {
      map.delete(key);
    },
    setItem: (key, value) => {
      map.set(key, String(value));
    },
  };
}

let originalLocalStorage: PropertyDescriptor | undefined;
let storage: Storage;

beforeAll(() => {
  originalLocalStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  storage = memoryStorage();
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    writable: true,
    value: storage,
  });
});

afterEach(() => storage.clear());

afterAll(() => {
  if (originalLocalStorage !== undefined) {
    Object.defineProperty(globalThis, 'localStorage', originalLocalStorage);
  } else {
    delete (globalThis as { localStorage?: Storage }).localStorage;
  }
});

let captured: ReturnType<typeof useSession> | null = null;

function Probe(): null {
  captured = useSession();
  return null;
}

function renderUseSession(): ReturnType<typeof useSession> {
  captured = null;
  renderToStaticMarkup(createElement(Probe));
  if (captured === null) throw new Error('useSession не вернул значение при рендере');
  return captured;
}

describe('useSession: сессия в состоянии и в localStorage', () => {
  it('монтируется с сохранённой сессией из localStorage', () => {
    saveSession(SESSION);
    expect(renderUseSession().session).toEqual(SESSION);
  });

  it('без сохранённой сессии монтируется гостем', () => {
    expect(renderUseSession().session).toBeNull();
  });

  it('signIn сохраняет сессию: следующий mount уже залогинен', () => {
    const hook = renderUseSession();
    expect(hook.session).toBeNull();
    hook.signIn(NEXT);
    expect(loadSession()).toEqual(NEXT);
    expect(renderUseSession().session).toEqual(NEXT);
  });

  it('signOut очищает хранилище: следующий mount гостевой, повторный вызов безопасен', () => {
    saveSession(SESSION);
    const hook = renderUseSession();
    expect(hook.session).toEqual(SESSION);
    hook.signOut();
    expect(loadSession()).toBeNull();
    expect(storage.getItem(`${STORE_PREFIX}session`)).toBeNull();
    hook.signOut();
    expect(renderUseSession().session).toBeNull();
  });

  it('signOut удаляет и legacy-ключ: сессия не воскресает после выхода', () => {
    storage.setItem(`${LEGACY_STORE_PREFIX}session`, JSON.stringify(SESSION));
    // Первое чтение мигрирует legacy-ключ в текущий namespace.
    const hook = renderUseSession();
    expect(hook.session).toEqual(SESSION);
    expect(storage.getItem(`${STORE_PREFIX}session`)).toEqual(JSON.stringify(SESSION));
    hook.signOut();
    expect(storage.getItem(`${STORE_PREFIX}session`)).toBeNull();
    expect(storage.getItem(`${LEGACY_STORE_PREFIX}session`)).toBeNull();
    expect(renderUseSession().session).toBeNull();
  });

  it('битые данные в хранилище не делают из гостя пользователя', () => {
    storage.setItem(`${STORE_PREFIX}session`, '{not-json');
    expect(renderUseSession().session).toBeNull();
  });
});
