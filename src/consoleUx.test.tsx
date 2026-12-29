import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { SECTION_ITEMS, isSectionId, sectionById, visibleNavItems } from './consoleNav';
import { SectionMenu } from './components/SectionMenu';
import { TestUserResultsView } from './components/TestUserResults';
import { GUEST_ACCESS, accessFor } from './access';
import type { TestUserVerdictEntry } from './testUser';
import type { Session } from './auth/types';

const AUTHENTICATED_SESSION: Session = {
  userId: 42,
  login: 'e2e-operator',
  name: 'E2E Operator',
  avatarUrl: null,
  accessToken: 'token',
  scopes: 'read:user,public_repo,repo',
  createdAt: '2026-12-11T00:00:00.000Z',
};
const AUTHENTICATED = accessFor(AUTHENTICATED_SESSION);

/**
 * P6.5 в jsdom-независимом виде: React рендерится в статическую разметку
 * (node-окружение vitest без jsdom), интерактив и реальные ширины 320/375/768
 * проверяет Playwright e2e в настоящем Chromium. Здесь — порядок пунктов,
 * доступная структура контрола выбора, checked-состояние и состояния
 * раздела test-user.
 */

describe('разделы консоли и правое меню', () => {
  it('восемь разделов в порядке меню, Главная первой', () => {
    expect(SECTION_ITEMS.map((item) => item.label)).toEqual([
      'Главная',
      'Ишью',
      'Тест-юзер',
      'Бенчи',
      'Прогоны',
      'Ключи провайдера',
      'Конфиг',
      'Оператору',
    ]);
    expect(new Set(SECTION_ITEMS.map((item) => item.id)).size).toBe(8);
    for (const item of SECTION_ITEMS) {
      expect(item.description.length).toBeGreaterThan(10);
      expect(sectionById(item.id)).toBe(item);
      expect(isSectionId(item.id)).toBe(true);
    }
    expect(isSectionId('no-such-section')).toBe(false);
    expect(isSectionId(null)).toBe(false);
  });

  it('гость видит публичные разделы; ключи и операторские скрыты', () => {
    const visible = visibleNavItems(GUEST_ACCESS);
    expect(visible.map((item) => item.id)).toEqual([
      'home',
      'issues',
      'test-user',
      'benches',
      'runs',
      'config',
    ]);
    expect(visible.map((item) => item.id)).not.toContain('keys');
    expect(visible.map((item) => item.id)).not.toContain('operator');
  });

  it('авторизованный пользователь видит все восемь разделов', () => {
    expect(visibleNavItems(AUTHENTICATED).map((item) => item.id)).toEqual([
      'home',
      'issues',
      'test-user',
      'benches',
      'runs',
      'keys',
      'config',
      'operator',
    ]);
  });

  it('гостевое меню: публичные разделы есть, ключей и операторского нет', () => {
    const html = renderToStaticMarkup(
      <SectionMenu value="home" onSelect={() => undefined} access={GUEST_ACCESS} />,
    );
    expect(html).toContain('Главная');
    expect(html).toContain('Ишью');
    expect(html).toContain('Тест-юзер');
    expect(html).toContain('Бенчи');
    expect(html).toContain('Прогоны');
    expect(html).toContain('Конфиг');
    expect(html).not.toContain('data-section-button="keys"');
    expect(html).not.toContain('data-section-button="operator"');
    const items = html.match(/data-section-button=/g) ?? [];
    expect(items).toHaveLength(6);
  });

  it('hamburger-меню: кнопка ☰, ровно один активный пункт, порядок как в SECTION_ITEMS', () => {
    const html = renderToStaticMarkup(
      <SectionMenu value="runs" onSelect={() => undefined} access={AUTHENTICATED} />,
    );
    expect(html).toContain('section-menu-btn');
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('Разделы консоли');
    let cursor = -1;
    for (const item of SECTION_ITEMS) {
      const at = html.indexOf(`data-section-button="${item.id}"`);
      expect(at).toBeGreaterThan(cursor);
      cursor = at;
      expect(html).toContain(item.description);
    }
    const items = html.match(/data-section-button=/g) ?? [];
    expect(items).toHaveLength(8);
    expect(html.match(/aria-current="page"/g) ?? []).toHaveLength(1);
    expect(html).toContain('data-section-button="runs"');
  });

  it('раздел «Оператору» — пункт того же меню для оператора', () => {
    const html = renderToStaticMarkup(
      <SectionMenu value="home" onSelect={() => undefined} access={AUTHENTICATED} />,
    );
    expect(html).toContain('data-section-button="operator"');
    expect(html).toContain('>Оператору<');
  });
});

const verdictEntry: TestUserVerdictEntry = {
  project: 'console',
  verdictToken: 'continue',
  verdictRaw: 'continue ⚠️',
  dateLabel: '2026-12-14',
  mismatches: 6,
  tasks: 1,
  liveUrl: 'https://free-autonomy-harness.github.io/fah-console/',
  issueUrl: 'https://github.com/free-autonomy-harness/fah-core/issues/48',
  issueRepo: 'free-autonomy-harness/fah-core',
  issueNumber: 48,
  commentUrl: 'https://github.com/free-autonomy-harness/fah-core/issues/15#issuecomment-556',
  createdAt: '2026-12-14T14:59:39Z',
  reason: 'Кнопка «Создать репозиторий» не открывается в мобильной вёрстке.',
  prLinks: [{ url: 'https://github.com/free-autonomy-harness/fah-console/pull/21', number: 21 }],
};

describe('P6.5: раздел результатов test-user (состояния)', () => {
  it('loading: статус загрузки, без данных', () => {
    const html = renderToStaticMarkup(<TestUserResultsView state={{ phase: 'loading' }} />);
    expect(html).toContain('role="status"');
    expect(html).toContain('Загружаем результаты test-user');
    expect(html).not.toContain('test-user-item');
  });

  it('error: явная причина и кнопка повтора', () => {
    const html = renderToStaticMarkup(
      <TestUserResultsView state={{ phase: 'error', message: 'GitHub вернул ошибку 500.' }} onRetry={() => undefined} />,
    );
    expect(html).toContain('role="alert"');
    expect(html).toContain('GitHub вернул ошибку 500.');
    expect(html).toContain('Повторить');
  });

  it('empty: понятное пустое состояние со ссылкой на дневник, без фейковых результатов', () => {
    const html = renderToStaticMarkup(
      <TestUserResultsView
        state={{ phase: 'ready', result: { ok: true, verdicts: [], runs: [], workflowRunsUrl: null, warnings: [] } }}
      />,
    );
    expect(html).toContain('Результатов test-user пока нет');
    expect(html).toContain('паузе');
    expect(html).toContain('href="https://github.com/free-autonomy-harness/fah-core/issues/15"');
    expect(html).not.toContain('test-user-item');
  });

  it('warning дневника + пусто: не утверждаем «в дневнике нет сводок», только предупреждение', () => {
    const html = renderToStaticMarkup(
      <TestUserResultsView
        state={{
          phase: 'ready',
          result: {
            ok: true,
            verdicts: [],
            runs: [],
            workflowRunsUrl: null,
            warnings: ['Сводки test-user из дневника #15 не загрузились: GitHub API вернул ошибку 500.'],
            diaryUnavailable: true,
            runsUnavailable: false,
          },
        }}
      />,
    );
    expect(html).toContain('не загрузились');
    expect(html).not.toContain('нет свежих сводок');
    expect(html).not.toContain('В дневнике #15 свежих сводок вердиктов пока нет');
    expect(html).not.toContain('Сводок вердиктов в дневнике пока нет');
    // Прогоны при этом честно пустые — это можно утверждать.
    expect(html).toContain('Последние прогоны');
    expect(html).toContain('не найдены');
  });

  it('warning прогонов + пусто: не утверждаем «прогоны не найдены», только предупреждение', () => {
    const html = renderToStaticMarkup(
      <TestUserResultsView
        state={{
          phase: 'ready',
          result: {
            ok: true,
            verdicts: [],
            runs: [],
            workflowRunsUrl: null,
            warnings: ['Прогоны work / test-user не загрузились: GitHub API вернул ошибку 500.'],
            diaryUnavailable: false,
            runsUnavailable: true,
          },
        }}
      />,
    );
    expect(html).toContain('не загрузились');
    expect(html).toContain('В дневнике #15 свежих сводок вердиктов пока нет');
    expect(html).not.toContain('не найдены');
  });

  it('warning дневника при видимых прогонах: плашки «сводок пока нет» нет, прогоны видны', () => {
    const html = renderToStaticMarkup(
      <TestUserResultsView
        state={{
          phase: 'ready',
          result: {
            ok: true,
            verdicts: [],
            runs: [
              {
                id: 777,
                runNumber: 9,
                status: 'completed',
                conclusion: 'success',
                htmlUrl: 'https://github.com/free-autonomy-harness/fah-work/actions/runs/777',
                createdAt: '2026-12-14T14:58:18Z',
                failureReason: null,
              },
            ],
            workflowRunsUrl: null,
            warnings: ['Сводки test-user из дневника #15 не загрузились: GitHub API вернул ошибку 500.'],
            diaryUnavailable: true,
            runsUnavailable: false,
          },
        }}
      />,
    );
    expect(html).toContain('не загрузились');
    expect(html).not.toContain('Сводок вердиктов в дневнике пока нет');
    expect(html).toContain('work / test-user · run #9');
  });

  it('data: проект, вердикт, причина, ссылки issue/PR/живого сайта и прогон с failure-причиной', () => {
    const html = renderToStaticMarkup(
      <TestUserResultsView
        state={{
          phase: 'ready',
          result: {
            ok: true,
            verdicts: [verdictEntry],
            runs: [
              {
                id: 777,
                runNumber: 9,
                status: 'completed',
                conclusion: 'failure',
                htmlUrl: 'https://github.com/free-autonomy-harness/fah-work/actions/runs/777',
                createdAt: '2026-12-14T14:58:18Z',
                failureReason: 'Прогон завершился с ошибкой.',
              },
            ],
            workflowRunsUrl: 'https://github.com/free-autonomy-harness/fah-work/actions/workflows/test-user.yml',
            warnings: ['Сводки дневника недоступны: mocked'],
          },
        }}
      />,
    );
    expect(html).toContain('console');
    expect(html).toContain('continue · остались пробелы');
    expect(html).toContain('Кнопка «Создать репозиторий» не открывается');
    expect(html).toContain('href="https://github.com/free-autonomy-harness/fah-core/issues/48"');
    expect(html).toContain('href="https://github.com/free-autonomy-harness/fah-console/pull/21"');
    expect(html).toContain('href="https://free-autonomy-harness.github.io/fah-console/"');
    expect(html).toContain('href="https://github.com/free-autonomy-harness/fah-work/actions/runs/777"');
    expect(html).toContain('Прогон завершился с ошибкой.');
    expect(html).toContain('mocked');
    expect(html).toContain('расхождений: 6');
  });
});
