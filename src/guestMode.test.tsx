import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { GUEST_ACCESS, accessFor, requireCapability, AccessDeniedError } from './access';
import { GUEST_ACCESS as EXPORTED_GUEST } from './access';
import { createRepositoryTask } from './repositoryTasks';
import { ProjectCard } from './components/DashboardProjects';
import { ConsolePage } from './components/ConsolePage';
import type { DashboardProjectResult } from './dashboard';
import { App } from './App';
import type { Session } from './auth/types';

const SESSION: Session = {
  userId: 42,
  login: 'e2e-operator',
  name: 'E2E Operator',
  avatarUrl: null,
  accessToken: 'token',
  scopes: 'read:user,public_repo,repo',
  createdAt: '2026-12-11T00:00:00.000Z',
};
const AUTHENTICATED = accessFor(SESSION);

const projectResult: DashboardProjectResult = {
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
      number: 42,
      title: 'Задача на создание репо',
      state: 'task',
      issueUrl: 'https://github.com/free-autonomy-harness/fah-core/issues/42',
      prUrl: null,
      prNumber: null,
      updatedAt: '2026-12-17T10:00:00.000Z',
      closedAt: null,
      summary: null,
      detailsError: null,
    },
  ],
};

describe('гостевой режим: политика доступа', () => {
  it('гость — deny-by-default: ни одна capability не выдаётся, даже новая в будущем', () => {
    expect(GUEST_ACCESS.mode).toBe('guest');
    expect(GUEST_ACCESS.userId).toBeNull();
    expect(GUEST_ACCESS.capabilities.size).toBe(0);
    expect(GUEST_ACCESS).toBe(EXPORTED_GUEST);
    expect(accessFor(null)).toBe(GUEST_ACCESS);
    expect(() => requireCapability(GUEST_ACCESS, 'createRepository')).toThrow(AccessDeniedError);
  });

  it('сессия даёт полный набор capability', () => {
    expect(AUTHENTICATED.mode).toBe('authenticated');
    expect(AUTHENTICATED.userId).toBe(42);
    expect(AUTHENTICATED.capabilities.has('createRepository')).toBe(true);
    expect(AUTHENTICATED.capabilities.has('manageKeys')).toBe(true);
  });

  it('createRepositoryTask для гостя отклоняется до любого сетевого вызова', async () => {
    const fetchSpy = vi.fn();
    const result = await createRepositoryTask(
      'guest-has-no-token',
      { name: 'demo-repo', template: 'vite', description: 'Описание', sourceIssue: null },
      { access: GUEST_ACCESS, fetchImpl: fetchSpy as unknown as typeof fetch },
    );
    expect(result).toMatchObject({ ok: false, kind: 'forbidden' });
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe('гостевой режим: карточки задач не содержат «Создать репозиторий»', () => {
  it('гость: кнопки создания нет ни в одной карточке issue', () => {
    const html = renderToStaticMarkup(
      <ProjectCard result={projectResult} access={GUEST_ACCESS} onCreateRepository={() => undefined} />,
    );
    expect(html).not.toContain('Создать репозиторий');
    expect(html).not.toContain('task-create-repository');
    // Публичная информация при этом видна.
    expect(html).toContain('#42');
    expect(html).toContain('Задача на создание репо');
  });

  it('авторизованный пользователь: кнопка создания есть и привязана к задаче', () => {
    const html = renderToStaticMarkup(
      <ProjectCard result={projectResult} access={AUTHENTICATED} onCreateRepository={() => undefined} />,
    );
    expect(html).toContain('Создать репозиторий');
    expect(html).toContain('Создать репозиторий по задаче #42');
  });

  it('авторизованный без обработчика (защита в глубину): кнопки нет', () => {
    const html = renderToStaticMarkup(<ProjectCard result={projectResult} access={AUTHENTICATED} />);
    expect(html).not.toContain('task-create-repository');
  });

  it('гость: 0 кнопок «Создать репозиторий» сразу на нескольких issue-карточках', () => {
    const secondProject: DashboardProjectResult = {
      ...projectResult,
      alias: 'fah-core',
      project: {
        alias: 'fah-core',
        name: 'fah-core',
        repo: 'free-autonomy-harness/fah-core',
        liveUrl: null,
        chronicleUrl: 'https://free-autonomy-harness.github.io/fah-chronicle/',
      },
      tasks: [
        ...projectResult.tasks,
        {
          ...projectResult.tasks[0],
          projectAlias: 'fah-core',
          number: 99,
          title: 'Вторая публичная задача',
          issueUrl: 'https://github.com/free-autonomy-harness/fah-core/issues/99',
        },
      ],
    };
    const html = renderToStaticMarkup(
      <div>
        <ProjectCard result={projectResult} access={GUEST_ACCESS} onCreateRepository={() => undefined} />
        <ProjectCard result={secondProject} access={GUEST_ACCESS} onCreateRepository={() => undefined} />
      </div>,
    );
    expect(html.match(/Создать репозиторий/g)).toBeNull();
    expect(html.match(/task-create-repository/g)).toBeNull();
    expect(html).toContain('#42');
    expect(html).toContain('#99');
  });
});

describe('гостевой режим: консоль', () => {
  const guestHtml = renderToStaticMarkup(
    <ConsolePage session={null} onSignOut={() => undefined} onSignIn={() => undefined} onOperatorReauth={() => undefined} />,
  );

  it('показывает гостевой баннер и кнопку входа справа сверху', () => {
    expect(guestHtml).toContain('Гостевой режим');
    expect(guestHtml).toContain('Войти через GitHub');
    expect(guestHtml).toContain('>Гость<');
    expect(guestHtml).not.toContain('>Выйти<');
    const headerMatch = guestHtml.match(/<header class="console-header">[\s\S]*?<\/header>/);
    expect(headerMatch).not.toBeNull();
    const headerHtml = headerMatch![0];
    expect(headerHtml).toContain('class="user-box"');
    expect(headerHtml).toContain('Войти через GitHub');
    expect(headerHtml).toContain('>Гость<');
    expect(headerHtml).not.toContain('class="avatar"');
    expect(headerHtml).not.toContain('class="user-login"');
  });

  it('login-контрол справа сверху: бренд первый, затем user-box и hamburger-меню', () => {
    const headerMatch = guestHtml.match(/<header class="console-header">[\s\S]*?<\/header>/);
    expect(headerMatch).not.toBeNull();
    const headerHtml = headerMatch![0];
    const brandAt = headerHtml.indexOf('class="console-brand"');
    const userBoxAt = headerHtml.indexOf('class="user-box"');
    const menuAt = headerHtml.indexOf('class="section-menu"');
    expect(brandAt).toBeGreaterThan(-1);
    expect(userBoxAt).toBeGreaterThan(brandAt);
    expect(menuAt).toBeGreaterThan(userBoxAt);
    // В user-box гостя ровно одно действие — вход; выхода и профиля нет.
    const userBoxHtml = headerHtml.slice(userBoxAt, menuAt);
    expect(userBoxHtml.match(/<button/g) ?? []).toHaveLength(1);
  });

  it('не содержит операторских действий и приватных данных', () => {
    expect(guestHtml).not.toContain('Создать репозиторий');
    expect(guestHtml).not.toContain('Ключи провайдера');
    expect(guestHtml).not.toContain('Ваши права');
    expect(guestHtml).not.toContain('Оператору');
    expect(guestHtml).not.toContain('Личная хроника');
    expect(guestHtml).not.toContain('Создать репозиторий по задаче');
  });

  it('гость видит публичные разделы: ишью, прогоны, тест-юзер', () => {
    expect(guestHtml).toContain('Проекты и задачи FAH');
    expect(guestHtml).toContain('Прогоны');
    expect(guestHtml).toContain('Тест-юзер');
    expect(guestHtml).toContain('публичн');
  });

  it('авторизованный видит операторские действия и выход', () => {
    const homeHtml = renderToStaticMarkup(
      <ConsolePage
        session={SESSION}
        onSignOut={() => undefined}
        onSignIn={() => undefined}
        onOperatorReauth={() => undefined}
        initialSection="home"
      />,
    );
    expect(homeHtml).toContain('Выйти');
    expect(homeHtml).toContain('Ваши права');
    expect(homeHtml).toContain('Ключи провайдера');
    expect(homeHtml).toContain('Личная хроника');
    expect(homeHtml).not.toContain('Гостевой режим');
    const issuesHtml = renderToStaticMarkup(
      <ConsolePage
        session={SESSION}
        onSignOut={() => undefined}
        onSignIn={() => undefined}
        onOperatorReauth={() => undefined}
        initialSection="issues"
      />,
    );
    expect(issuesHtml).toContain('Создать репозиторий');
  });
});

describe('гостевой режим: App по умолчанию открывает консоль, а не логин', () => {
  it('без сессии рендерится гостевая консоль', () => {
    const html = renderToStaticMarkup(<App />);
    expect(html).toContain('Гостевой режим');
    expect(html).toContain('Проекты и задачи FAH');
  });
});
