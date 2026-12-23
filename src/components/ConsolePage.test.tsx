import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { EffectCallback } from 'react';

/**
 * Hook-level тест wiring'а «401 дашборда → выход из мёртвой OAuth-сессии» в
 * ConsolePage. jsdom в зависимостях нет, а новые не добавляем, поэтому:
 *
 * - серверный рендер эффекты не выполняет — useEffect собирается в массив, а
 *   тест выполняет собранные эффекты сразу после рендера;
 * - тяжёлые дочерние компоненты и useChronicle заглушены, чтобы в дереве
 *   остался только эффект дашборда самой ConsolePage.
 *
 * Так проверяется реальный код ConsolePage: `isUnauthorizedError(cause)`,
 * гостевой гейт `!isGuest` и вызов `onSignOut()`, а не только предикат.
 */

const effects: Array<() => void> = [];

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useEffect: (effect: EffectCallback) => {
      if (typeof effect === 'function') effects.push(effect as () => void);
    },
  };
});

let loadDashboardCalls = 0;
let loadDashboardImpl: () => Promise<unknown> = async () => [];

vi.mock('../githubDashboard', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../githubDashboard')>();
  return {
    ...actual,
    loadDashboard: () => {
      loadDashboardCalls += 1;
      return loadDashboardImpl();
    },
  };
});

vi.mock('../chronicle/useChronicle', () => ({
  useChronicle: () => ({ entries: [], error: null, add: () => false, remove: () => undefined }),
}));
vi.mock('./CreateRepositoryForm', () => ({ CreateRepositoryForm: () => null }));
vi.mock('./DashboardProjects', () => ({ ProjectCard: () => null }));
vi.mock('./EventBusPanels', () => ({ EventBusPanels: () => null }));
vi.mock('./KeyVaultPanel', () => ({ KeyVaultPanel: () => null }));
vi.mock('./RunbookChecklist', () => ({ RunbookChecklist: () => null }));
vi.mock('./RunsSection', () => ({ RunsSection: () => null }));
vi.mock('./StartNavigation', () => ({ StartNavigation: () => null }));
vi.mock('./TestUserResults', () => ({ TestUserResults: () => null }));

import { ConsolePage } from './ConsolePage';
import { DashboardRequestError } from '../githubDashboard';
import type { Session } from '../auth/types';

const SESSION: Session = {
  userId: 42,
  login: 'operator',
  name: 'Operator',
  avatarUrl: null,
  accessToken: 'token',
  scopes: 'read:user',
  createdAt: '2026-12-11T00:00:00.000Z',
};

function renderConsole(session: Session | null, onSignOut: () => void): void {
  effects.length = 0;
  renderToStaticMarkup(
    <ConsolePage
      session={session}
      onSignOut={onSignOut}
      onSignIn={() => undefined}
      onOperatorReauth={() => undefined}
    />,
  );
  for (const effect of effects) effect();
}

const flush = (): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, 0);
  });

describe('ConsolePage: 401 дашборда выкидывает из мёртвой сессии', () => {
  beforeEach(() => {
    loadDashboardCalls = 0;
    loadDashboardImpl = async () => [];
  });

  it('401 в залогиненной сессии вызывает onSignOut ровно один раз', async () => {
    loadDashboardImpl = async () => {
      throw new DashboardRequestError('OAuth-сессия мертва', 401);
    };
    const onSignOut = vi.fn();
    renderConsole(SESSION, onSignOut);
    await flush();
    expect(onSignOut).toHaveBeenCalledTimes(1);
    expect(loadDashboardCalls).toBe(1);
  });

  it('401 у гостя не вызывает onSignOut: гостевой режим не разлогинивается', async () => {
    loadDashboardImpl = async () => {
      throw new DashboardRequestError('OAuth-сессия мертва', 401);
    };
    const onSignOut = vi.fn();
    renderConsole(null, onSignOut);
    await flush();
    expect(onSignOut).not.toHaveBeenCalled();
  });

  it('не-401 ошибка дашборда не разлогинивает', async () => {
    loadDashboardImpl = async () => {
      throw new Error('network down');
    };
    const onSignOut = vi.fn();
    renderConsole(SESSION, onSignOut);
    await flush();
    expect(onSignOut).not.toHaveBeenCalled();
    expect(loadDashboardCalls).toBe(1);
  });

  it('AbortError не разлогинивает даже при 401-статусе: отмена важнее', async () => {
    loadDashboardImpl = async () => {
      const cause = new DashboardRequestError('aborted', 401);
      cause.name = 'AbortError';
      throw cause;
    };
    const onSignOut = vi.fn();
    renderConsole(SESSION, onSignOut);
    await flush();
    expect(onSignOut).not.toHaveBeenCalled();
  });

  it('успешная загрузка дашборда не разлогинивает', async () => {
    const onSignOut = vi.fn();
    renderConsole(SESSION, onSignOut);
    await flush();
    expect(onSignOut).not.toHaveBeenCalled();
    expect(loadDashboardCalls).toBe(1);
  });
});
