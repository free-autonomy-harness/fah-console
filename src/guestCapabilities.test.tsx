import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  AccessDeniedError,
  CONSOLE_CAPABILITIES,
  GUEST_ACCESS,
  accessFor,
  hasCapability,
  requireCapability,
} from './access';
import type { ConsoleCapability } from './access';
import type { Session } from './auth/types';
import { ConsolePage } from './components/ConsolePage';
import { CreateRepositoryForm } from './components/CreateRepositoryForm';
import { ProjectCard } from './components/DashboardProjects';
import { EventBusPanels } from './components/EventBusPanels';
import { LoginPage } from './components/LoginPage';
import { RunsSection } from './components/RunsSection';
import { SectionMenu } from './components/SectionMenu';
import { TestUserResults, TestUserResultsView } from './components/TestUserResults';
import type { DashboardProjectResult } from './dashboard';
import type { TestUserLoadResult } from './testUser';

const SESSION: Session = {
  userId: 101,
  login: 'console-operator',
  name: 'Console Operator',
  avatarUrl: null,
  accessToken: 'operator-oauth-token',
  scopes: 'read:user,public_repo,repo',
  createdAt: '2026-12-17T00:00:00.000Z',
};

const AUTHENTICATED = accessFor(SESSION);

const PROJECT_RESULT: DashboardProjectResult = {
  alias: 'fain',
  project: {
    alias: 'fain',
    name: 'fain',
    repo: 'free-autonomy-harness/fain',
    liveUrl: 'https://free-autonomy-harness.github.io/fain/',
    chronicleUrl: 'https://free-autonomy-harness.github.io/fah-chronicle/',
  },
  manifestError: null,
  issuesError: null,
  tasks: [
    {
      projectAlias: 'fain',
      number: 77,
      title: 'Публичная задача проекта',
      state: 'task',
      issueUrl: 'https://github.com/free-autonomy-harness/fah-core/issues/77',
      prUrl: null,
      prNumber: null,
      updatedAt: '2026-12-17T10:00:00.000Z',
      closedAt: null,
      summary: null,
      detailsError: null,
    },
  ],
};

const TEST_USER_READY: Extract<TestUserLoadResult, { ok: true }> = {
  ok: true,
  verdicts: [
    {
      project: 'fain',
      verdictToken: 'done',
      verdictRaw: 'done',
      dateLabel: '2026-12-17',
      mismatches: 0,
      tasks: 0,
      liveUrl: 'https://free-autonomy-harness.github.io/fain/',
      issueUrl: 'https://github.com/free-autonomy-harness/fah-core/issues/77',
      issueRepo: 'free-autonomy-harness/fah-core',
      issueNumber: 77,
      commentUrl: 'https://github.com/free-autonomy-harness/fah-core/issues/15#issuecomment-1',
      createdAt: '2026-12-17T08:00:00.000Z',
      reason: null,
      prLinks: [],
    },
  ],
  runs: [
    {
      id: 9001,
      runNumber: 12,
      status: 'completed',
      conclusion: 'success',
      htmlUrl: 'https://github.com/free-autonomy-harness/fah-work/actions/runs/9001',
      createdAt: '2026-12-17T08:05:00.000Z',
      failureReason: null,
    },
  ],
  workflowRunsUrl: 'https://github.com/free-autonomy-harness/fah-work/actions/workflows/test-user.yml',
  warnings: [],
};

describe('матрица capability гостевого и авторизованного доступа', () => {
  it('перечисляет все 5 capability контракта', () => {
    expect(CONSOLE_CAPABILITIES).toEqual([
      'readPrivateData',
      'createRepository',
      'manageKeys',
      'writeRuns',
      'editChronicle',
    ]);
  });

  it.each(CONSOLE_CAPABILITIES)(
    'capability «%s»: гость получает AccessDeniedError, authenticated проходит guard',
    (capability: ConsoleCapability) => {
      expect(hasCapability(GUEST_ACCESS, capability)).toBe(false);
      expect(hasCapability(accessFor(null), capability)).toBe(false);

      let caught: unknown = null;
      try {
        requireCapability(GUEST_ACCESS, capability);
      } catch (cause) {
        caught = cause;
      }
      expect(caught).toBeInstanceOf(AccessDeniedError);
      expect((caught as AccessDeniedError).capability).toBe(capability);

      expect(hasCapability(AUTHENTICATED, capability)).toBe(true);
      expect(() => requireCapability(AUTHENTICATED, capability)).not.toThrow();
    },
  );
});

describe('отсутствие операторских DOM-узлов у гостя по каждой capability', () => {
  const guestConsoleHtml = renderToStaticMarkup(
    <ConsolePage
      session={null}
      onSignOut={() => undefined}
      onSignIn={() => undefined}
      onOperatorReauth={() => undefined}
    />,
  );
  const operatorConsoleHtml = renderToStaticMarkup(
    <ConsolePage
      session={SESSION}
      onSignOut={() => undefined}
      onSignIn={() => undefined}
      onOperatorReauth={() => undefined}
      initialSection="home"
    />,
  );
  const operatorKeysHtml = renderToStaticMarkup(
    <ConsolePage
      session={SESSION}
      onSignOut={() => undefined}
      onSignIn={() => undefined}
      onOperatorReauth={() => undefined}
      initialSection="keys"
    />,
  );
  const guestConsoleRunsHtml = renderToStaticMarkup(
    <ConsolePage
      session={null}
      onSignOut={() => undefined}
      onSignIn={() => undefined}
      onOperatorReauth={() => undefined}
      initialSection="runs"
    />,
  );
  const operatorRegionHtml = renderToStaticMarkup(
    <ConsolePage
      session={SESSION}
      onSignOut={() => undefined}
      onSignIn={() => undefined}
      onOperatorReauth={() => undefined}
      initialSection="operator"
    />,
  );

  it('readPrivateData: приватные секции (права, user id, scopes, логин) не монтируются у гостя', () => {
    expect(guestConsoleHtml).not.toContain('class="permissions"');
    expect(guestConsoleHtml).not.toContain('id="permissions-title"');
    expect(guestConsoleHtml).not.toContain('Ваши права');
    expect(guestConsoleHtml).not.toContain('data-user-id');
    expect(guestConsoleHtml).not.toContain('OAuth-scopes');
    expect(guestConsoleHtml).not.toContain('class="user-login"');

    expect(operatorConsoleHtml).toContain('class="permissions"');
    expect(operatorConsoleHtml).toContain('Ваши права');
    expect(operatorConsoleHtml).toContain(`data-user-id="${SESSION.userId}"`);
  });

  it('createRepository: у гостя нет пункта навигации, кнопок в карточках и формы создания', () => {
    const guestNav = renderToStaticMarkup(
      <SectionMenu value="home" onSelect={() => undefined} access={GUEST_ACCESS} />,
    );
    const operatorNav = renderToStaticMarkup(
      <SectionMenu value="home" onSelect={() => undefined} access={AUTHENTICATED} />,
    );
    expect(guestNav).not.toContain('data-section-button="keys"');
    expect(guestNav).not.toContain('Создать репозиторий');
    expect(operatorNav).toContain('data-section-button="issues"');

    const guestCard = renderToStaticMarkup(
      <ProjectCard result={PROJECT_RESULT} access={GUEST_ACCESS} onCreateRepository={() => undefined} />,
    );
    expect(guestCard).not.toContain('task-create-repository');
    expect(guestCard).not.toContain('Создать репозиторий');

    const guestForm = renderToStaticMarkup(
      <CreateRepositoryForm access={GUEST_ACCESS} accessToken="ignored" />,
    );
    const operatorForm = renderToStaticMarkup(
      <CreateRepositoryForm access={AUTHENTICATED} accessToken={SESSION.accessToken} />,
    );
    expect(guestForm).toBe('');
    expect(operatorForm).toContain('Создать репозиторий');

    expect(guestConsoleHtml).not.toContain('Создать репозиторий');
    expect(guestConsoleHtml).not.toContain('section-create-repository');
  });

  it('manageKeys: у гостя нет пункта навигации и панели ключей провайдера', () => {
    const guestNav = renderToStaticMarkup(
      <SectionMenu value="home" onSelect={() => undefined} access={GUEST_ACCESS} />,
    );
    const operatorNav = renderToStaticMarkup(
      <SectionMenu value="home" onSelect={() => undefined} access={AUTHENTICATED} />,
    );
    expect(guestNav).not.toContain('data-section-button="keys"');
    expect(guestNav).not.toContain('Ключи провайдера');
    expect(operatorNav).toContain('data-section-button="keys"');

    expect(guestConsoleHtml).not.toContain('id="section-keys"');
    expect(guestConsoleHtml).not.toContain('Ключи провайдера');
    expect(operatorKeysHtml).toContain('id="section-keys"');
  });

  it('writeRuns: у гостя в разделе прогонов нет форм запуска, отмены и retry', () => {
    const guestRunsHtml = renderToStaticMarkup(<RunsSection session={null} />);
    expect(guestRunsHtml).toContain('Прогоны');
    expect(guestRunsHtml).not.toContain('runs-form');
    expect(guestRunsHtml).not.toContain('Запустить прогон');
    expect(guestRunsHtml).not.toContain('>Отменить<');
    expect(guestRunsHtml).not.toContain('Retry в #');

    expect(guestConsoleRunsHtml).toContain('id="section-runs"');
    expect(guestConsoleRunsHtml).not.toContain('Запустить прогон');
    expect(guestConsoleRunsHtml).not.toContain('runs-form');
  });

  it('editChronicle: локальная хроника не монтируется в DOM гостя (без CSS-скрытия)', () => {
    expect(guestConsoleHtml).not.toContain('local-chronicle');
    expect(guestConsoleHtml).not.toContain('Локальная демо-хроника');
    expect(guestConsoleHtml).not.toContain('Добавить запись');
    expect(guestConsoleHtml).not.toContain('display:none');

    expect(operatorConsoleHtml).toContain('local-chronicle');
    expect(operatorConsoleHtml).toContain('Локальная демо-хроника');
    expect(operatorConsoleHtml).toContain('Добавить запись');
  });

  it('operator-region и пункт «Оператору» не монтируются у гостя', () => {
    const guestNav = renderToStaticMarkup(
      <SectionMenu value="home" onSelect={() => undefined} access={GUEST_ACCESS} />,
    );
    const operatorNav = renderToStaticMarkup(
      <SectionMenu value="home" onSelect={() => undefined} access={AUTHENTICATED} />,
    );

    expect(guestNav).not.toContain('data-section-button="operator"');
    expect(guestNav).not.toContain('Оператору');
    expect(operatorNav).toContain('data-section-button="operator"');
    expect(operatorNav).toContain('Оператору');

    expect(guestConsoleHtml).not.toContain('operator-region');
    expect(guestConsoleHtml).not.toContain('id="section-operator"');
    expect(guestConsoleHtml).not.toContain('Оператору');

    expect(operatorRegionHtml).toContain('operator-region');
    expect(operatorRegionHtml).toContain('id="section-operator"');
    expect(operatorRegionHtml).toContain('Оператору');
  });
});

describe('компоненты вне issue-страниц: только публичное чтение для гостя', () => {
  it('TestUserResults (session=null) и TestUserResultsView показывают только публичные данные и чтение', () => {
    const wrapperHtml = renderToStaticMarkup(<TestUserResults session={null} />);
    const readyHtml = renderToStaticMarkup(
      <TestUserResultsView state={{ phase: 'ready', result: TEST_USER_READY }} onRetry={() => undefined} />,
    );

    expect(wrapperHtml).toContain('Загружаем результаты test-user…');
    expect(readyHtml).toContain('Обновить');

    for (const html of [wrapperHtml, readyHtml]) {
      expect(html).toContain('Результаты test-user');
      expect(html).not.toContain('Создать репозиторий');
      expect(html).not.toContain('Ключи провайдера');
      expect(html).not.toContain('Запустить прогон');
      expect(html).not.toContain('Оператору');
      expect(html).not.toContain('Локальная демо-хроника');
    }
    expect(readyHtml).toContain('fain');
    expect(readyHtml).toContain('done');
    expect(readyHtml).toContain('work / test-user');
  });

  it('EventBusPanels рендерит публичные блоки шины без сессии и без операторских действий', () => {
    const html = renderToStaticMarkup(<EventBusPanels />);
    expect(html).toContain('События и модули FAH');
    expect(html).toContain('События');
    expect(html).toContain('Модули');
    expect(html).toContain('Обновить');
    expect(html).not.toContain('Создать репозиторий');
    expect(html).not.toContain('Ключи провайдера');
    expect(html).not.toContain('Запустить прогон');
    expect(html).not.toContain('Оператору');
    expect(html).not.toContain('Локальная демо-хроника');
    expect(html).not.toContain('Ваши права');
  });
});

describe('матрица повреждённой сессии: capability не появляются из-за непустого session-объекта', () => {
  it('сессия с userId вне контракта классифицируется как гость: все 5 capability deny', () => {
    for (const userId of [0, -1, 1.5, 2 ** 53]) {
      const broken = { ...SESSION, userId } as Session;
      const access = accessFor(broken);
      expect(access.mode).toBe('guest');
      expect(access.userId).toBeNull();
      expect(access.capabilities.size).toBe(0);
      for (const capability of CONSOLE_CAPABILITIES) {
        expect(hasCapability(access, capability)).toBe(false);
        expect(() => requireCapability(access, capability)).toThrow(AccessDeniedError);
      }
    }
  });
});

describe('нет CSS-only скрытия: операторские блоки гостя отсутствуют в DOM', () => {
  it('в разметке гостевой консоли нет display:none, hidden и aria-hidden="true"', () => {
    const html = renderToStaticMarkup(
      <ConsolePage
        session={null}
        onSignOut={() => undefined}
        onSignIn={() => undefined}
        onOperatorReauth={() => undefined}
      />,
    );
    expect(html).not.toMatch(/display\s*:\s*none/i);
    // Закрытая панель hamburger-меню (hidden) и aria-hidden на её иконке ☰ —
    // легитимный тоггл, не CSS-скрытие операторских блоков: вырезаем их перед проверкой.
    const withoutMenuToggle = html
      .replace(/<nav class="section-menu-panel"([^>]*)hidden=""([^>]*)>/, '<nav class="section-menu-panel"$1$2>')
      .replace(' aria-hidden="true"', '');
    expect(withoutMenuToggle).not.toMatch(/\shidden(?:=""|="hidden"|>|\s)/);
    expect(withoutMenuToggle).not.toContain('aria-hidden="true"');
  });
});

describe('форма создания репозитория: гость не получает её даже в контексте задачи', () => {
  it('sourceTask и все обработчики не монтируют форму гостю', () => {
    const html = renderToStaticMarkup(
      <CreateRepositoryForm
        access={GUEST_ACCESS}
        accessToken="ignored"
        sourceTask={PROJECT_RESULT.tasks[0]}
        onClose={() => undefined}
        onRepositoryCreated={() => undefined}
      />,
    );
    expect(html).toBe('');
  });
});

describe('маркировка режима доступа в карточке проекта', () => {
  it('data-access отражает политику: guest у гостя, authenticated у сессии', () => {
    const guestCard = renderToStaticMarkup(
      <ProjectCard result={PROJECT_RESULT} access={GUEST_ACCESS} />,
    );
    const operatorCard = renderToStaticMarkup(
      <ProjectCard result={PROJECT_RESULT} access={AUTHENTICATED} />,
    );
    expect(guestCard).toContain('data-access="guest"');
    expect(operatorCard).toContain('data-access="authenticated"');
  });
});

describe('страница входа: только публичная информация', () => {
  it('LoginPage не содержит операторских действий и приватных данных', () => {
    const html = renderToStaticMarkup(<LoginPage />);
    expect(html).toContain('Войти через GitHub');
    for (const marker of [
      'Создать репозиторий',
      'Ключи провайдера',
      'Запустить прогон',
      'Оператору',
      'Локальная демо-хроника',
      'Ваши права',
    ]) {
      expect(html).not.toContain(marker);
    }
  });
});

describe('TestUserResults: состояние ошибки остаётся публичным', () => {
  it('ошибка показывает причину и повтор, без операторских действий', () => {
    const html = renderToStaticMarkup(
      <TestUserResultsView
        state={{ phase: 'error', message: 'GitHub API вернул ошибку 500.' }}
        onRetry={() => undefined}
      />,
    );
    expect(html).toContain('GitHub API вернул ошибку 500.');
    expect(html).toContain('Повторить');
    for (const marker of [
      'Создать репозиторий',
      'Ключи провайдера',
      'Запустить прогон',
      'Оператору',
      'Локальная демо-хроника',
      'Ваши права',
    ]) {
      expect(html).not.toContain(marker);
    }
  });
});
