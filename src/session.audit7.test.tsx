import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { isSession, loadSession } from './auth/session';
import { memoryStore } from './auth/storage';
import type { Session } from './auth/types';
import { ConsolePage } from './components/ConsolePage';

const SESSION: Session = {
  userId: 42,
  login: 'octo',
  name: 'Octo Cat',
  avatarUrl: null,
  accessToken: 'tok-1',
  scopes: 'read:user',
  createdAt: '2026-12-10T10:00:00.000Z',
};

describe('isSession: name/avatarUrl контракта Session (audit7)', () => {
  it('отклоняет нестроковые name/avatarUrl, а не пропускает их в UI', () => {
    expect(isSession({ ...SESSION, name: { evil: true } })).toBe(false);
    expect(isSession({ ...SESSION, name: 5 })).toBe(false);
    expect(isSession({ ...SESSION, avatarUrl: 123 })).toBe(false);
    expect(isSession({ ...SESSION, avatarUrl: { x: 1 } })).toBe(false);
  });

  it('принимает string/null в name и avatarUrl', () => {
    expect(isSession({ ...SESSION, name: null, avatarUrl: null })).toBe(true);
    expect(isSession({ ...SESSION, name: 'Octo', avatarUrl: 'https://avatars.githubusercontent.com/u/42' })).toBe(true);
  });

  it('loadSession отбрасывает повреждённую запись с object-name вместо падения рендера', () => {
    const store = memoryStore();
    store.set('session', JSON.stringify({ ...SESSION, name: { evil: true } }));
    expect(loadSession(store)).toBeNull();
    // Запись с корректными полями по-прежнему читается.
    store.set('session', JSON.stringify(SESSION));
    expect(loadSession(store)).toEqual(SESSION);
  });

  it('повреждённая сессия из localStorage не роняет ConsolePage, а деградирует в гостя', () => {
    const store = memoryStore();
    store.set('session', JSON.stringify({ ...SESSION, name: { evil: true } }));
    const loaded = loadSession(store);
    const html = renderToStaticMarkup(
      <ConsolePage
        session={loaded}
        onSignOut={() => undefined}
        onSignIn={() => undefined}
        onOperatorReauth={() => undefined}
      />,
    );
    expect(html).toContain('Гость');
    expect(html).not.toContain('operator-oauth-token');
  });
});
