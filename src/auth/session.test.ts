import { describe, expect, it } from 'vitest';
import { clearSession, isSession, loadSession, saveSession } from './session';
import { memoryStore, prefixedStore } from './storage';
import type { Session } from './types';

const session: Session = {
  userId: 42,
  login: 'octo',
  name: 'Octo Cat',
  avatarUrl: null,
  accessToken: 'tok-1',
  scopes: 'read:user',
  createdAt: '2026-12-10T10:00:00.000Z',
};

describe('session storage', () => {
  it('roundtrip через префиксованный store', () => {
    const store = prefixedStore(memoryStore());
    saveSession(session, store);
    expect(loadSession(store)).toEqual(session);
    clearSession(store);
    expect(loadSession(store)).toBeNull();
  });

  it('битый JSON возвращает null и не бросает', () => {
    const store = memoryStore();
    store.set('session', 'not-json');
    expect(loadSession(store)).toBeNull();
  });

  it('объект не той формы отбрасывается', () => {
    const store = memoryStore();
    store.set('session', JSON.stringify({ userId: '42' }));
    expect(loadSession(store)).toBeNull();
  });
});

describe('isSession', () => {
  it('принимает валидную сессию', () => {
    expect(isSession(session)).toBe(true);
  });

  it('отклоняет мусор', () => {
    expect(isSession(null)).toBe(false);
    expect(isSession('session')).toBe(false);
    expect(isSession({ ...session, userId: '42' })).toBe(false);
    expect(isSession({ ...session, login: '' })).toBe(false);
    expect(isSession({ ...session, accessToken: '' })).toBe(false);
    expect(isSession({ ...session, createdAt: 5 })).toBe(false);
  });

  it('сессия без валидного createdAt не считается входом', () => {
    expect(isSession({ ...session, createdAt: '' })).toBe(false);
    expect(isSession({ ...session, createdAt: 'not-a-date' })).toBe(false);
    expect(loadSession(storeWith(JSON.stringify({ ...session, createdAt: 'вчера' })))).toBeNull();
  });
});

function storeWith(value: string) {
  const store = memoryStore();
  store.set('session', value);
  return store;
}
