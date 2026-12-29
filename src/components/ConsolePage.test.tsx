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
vi.mock('./SectionMenu', () => ({ SectionMenu: () => null }));
vi.mock('./ConfigSection', () => ({ ConfigSection: () => null }));
vi.mock('./BenchesResults', () => ({ BenchesResults: () => null }));
vi.mock('./TestUserResults', () => ({ TestUserResults: () => null }));

import { ConsolePage } from './ConsolePage';
import { DashboardRequestError } from '../githubDashboard';
import type { Session } from '../auth/types';
import { accessFor } from '../access';

const SESSION: Session = {
  userId: 42,
  login: 'operator',
  name: 'Operator',
  avatarUrl: null,
  accessToken: 'token',
  scopes: 'read:user',
  createdAt: '2026-12-11T00:00:00.000Z',
};

function consoleElement(session: Session | null, onSignOut: () => void, initialSection?: 'home' | 'issues' | 'keys' | 'operator') {
  return (
    <ConsolePage
      session={session}
      onSignOut={onSignOut}
      onSignIn={() => undefined}
      onOperatorReauth={() => undefined}
      initialSection={initialSection}
    />
  );
}

function renderConsole(session: Session | null, onSignOut: () => void): void {
  effects.length = 0;
  renderToStaticMarkup(consoleElement(session, onSignOut));
  for (const effect of effects) effect();
}

/** Разметка без выполнения эффектов: проверяем только то, что смонтировано в DOM. */
function renderMarkup(session: Session | null, initialSection?: 'home' | 'issues' | 'keys' | 'operator'): string {
  effects.length = 0;
  const html = renderToStaticMarkup(consoleElement(session, () => undefined, initialSection));
  effects.length = 0;
  return html;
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

describe('ConsolePage: повреждённая сессия не даёт операторских узлов', () => {
  // userId вне контракта (0/отрицательный/дробный/NaN/2**53) accessFor уже
  // классифицирует как гостя; presence объекта Session не должен монтировать
  // операторские блоки и использовать токен/профиль такой сессии.
  const brokenUserIds: Array<[string, number]> = [
    ['0', 0],
    ['-1', -1],
    ['1.5', 1.5],
    ['NaN', Number.NaN],
    ['2**53', 2 ** 53],
  ];

  it.each(brokenUserIds)(
    'userId=%s: accessFor=гость → permissions/keys/operator/chronicle не монтируются',
    (_label: string, userId: number) => {
      const broken: Session = { ...SESSION, userId };
      // Предпосылка теста: политика уже считает такую сессию гостем.
      expect(accessFor(broken).mode).toBe('guest');

      const html = renderMarkup(broken);

      // Операторские узлы отсутствуют целиком, а не скрыты CSS.
      expect(html).not.toContain('class="permissions"');
      expect(html).not.toContain('Ваши права');
      expect(html).not.toContain('id="section-keys"');
      expect(html).not.toContain('operator-region');
      expect(html).not.toContain('id="section-operator"');
      expect(html).not.toContain('Оператору');
      expect(html).not.toContain('local-chronicle');
      expect(html).not.toContain('Локальная демо-хроника');

      // Шапка гостя: login-контрол справа сверху, без «Выйти».
      expect(html).toContain('>Гость<');
      expect(html).toContain('Войти через GitHub');
      expect(html).not.toContain('>Выйти<');
      expect(html).toContain('Гостевой режим');

      // Публичная часть остаётся видимой.
      expect(html).toContain('Проекты и задачи FAH');
      expect(html).toContain('GitHub · публичный режим');
      expect(html).not.toContain('Создать репозиторий');
    },
  );

  it('контроль: валидная сессия монтирует операторские узлы', () => {
    const homeHtml = renderMarkup(SESSION, 'home');
    expect(homeHtml).toContain('class="permissions"');
    expect(homeHtml).toContain('Ваши права');
    expect(homeHtml).toContain('local-chronicle');
    expect(homeHtml).toContain('>Выйти<');
    expect(homeHtml).not.toContain('>Гость<');
    expect(homeHtml).not.toContain('Гостевой режим');
    const keysHtml = renderMarkup(SESSION, 'keys');
    expect(keysHtml).toContain('id="section-keys"');
    const operatorHtml = renderMarkup(SESSION, 'operator');
    expect(operatorHtml).toContain('operator-region');
    expect(operatorHtml).toContain('id="section-operator"');
    expect(operatorHtml).toContain('Оператору');
  });
});
