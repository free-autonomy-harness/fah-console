import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { MAIN_NAV_ITEMS, OPERATOR_SECTION_ANCHOR_ID, navItemById, visibleNavItems } from './consoleNav';
import { StartNavigation } from './components/StartNavigation';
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

describe('P6.5: стартовый выбор основного сценария', () => {
  it('пять основных действий в порядке владельца, с якорями разделов', () => {
    expect(MAIN_NAV_ITEMS.map((item) => item.label)).toEqual([
      'Обзор',
      'Создать репозиторий',
      'Ключи провайдера',
      'Прогоны',
      'Результаты test-user',
    ]);
    expect(MAIN_NAV_ITEMS.map((item) => item.anchorId)).toEqual([
      'section-overview',
      'section-create-repository',
      'section-keys',
      'section-runs',
      'section-test-user-results',
    ]);
    expect(new Set(MAIN_NAV_ITEMS.map((item) => item.id)).size).toBe(5);
    for (const item of MAIN_NAV_ITEMS) {
      expect(item.description.length).toBeGreaterThan(10);
      expect(navItemById(item.id)).toBe(item);
    }
    expect(OPERATOR_SECTION_ANCHOR_ID).toBe('section-operator');
  });

  it('гость видит только read-only пункты: обзор, прогоны, test-user; операторские скрыты', () => {
    const visible = visibleNavItems(GUEST_ACCESS);
    expect(visible.map((item) => item.id)).toEqual(['overview', 'runs', 'test-user-results']);
    expect(visible.map((item) => item.id)).not.toContain('create-repository');
    expect(visible.map((item) => item.id)).not.toContain('keys');
  });

  it('авторизованный пользователь видит все пять пунктов', () => {
    expect(visibleNavItems(AUTHENTICATED).map((item) => item.id)).toEqual([
      'overview',
      'create-repository',
      'keys',
      'runs',
      'test-user-results',
    ]);
  });

  it('гостевая навигация: ни «Создать репозиторий», ни «Ключи», ни ссылки «Оператору»', () => {
    const html = renderToStaticMarkup(
      <StartNavigation value="overview" onSelect={() => undefined} access={GUEST_ACCESS} />,
    );
    expect(html).toContain('Обзор');
    expect(html).toContain('Прогоны');
    expect(html).toContain('Результаты test-user');
    expect(html).not.toContain('Создать репозиторий');
    expect(html).not.toContain('Ключи провайдера');
    expect(html).not.toContain(`href="#${OPERATOR_SECTION_ANCHOR_ID}"`);
    const radios = html.match(/type="radio"/g) ?? [];
    expect(radios).toHaveLength(3);
  });

  it('рендерит доступную radio-группу: один label-контрол на пункт, ровно один checked', () => {
    const html = renderToStaticMarkup(
      <StartNavigation value="runs" onSelect={() => undefined} access={AUTHENTICATED} />,
    );
    expect(html).toContain('role="radiogroup"');
    expect(html).toContain('Что хотите сделать?');
    // Порядок пунктов в разметке совпадает с заявленным.
    let cursor = -1;
    for (const item of MAIN_NAV_ITEMS) {
      const at = html.indexOf(item.label);
      expect(at).toBeGreaterThan(cursor);
      cursor = at;
      expect(html).toContain(item.description);
    }
    const radios = html.match(/type="radio"/g) ?? [];
    expect(radios).toHaveLength(5);
    expect(html.match(/checked=""/g) ?? []).toHaveLength(1);
    expect(html).toMatch(/checked="" value="runs"/);
    expect(html).toContain('name="console-main-section"');
    // Все пункты в одной группе одного имени — нативные стрелки клавиатуры работают.
    expect(new Set(html.match(/name="console-main-section"/g) ?? []).size).toBe(1);
  });

  it('операторский раздел предлагается отдельной ссылкой вне основной группы', () => {
    const html = renderToStaticMarkup(
      <StartNavigation value="overview" onSelect={() => undefined} access={AUTHENTICATED} />,
    );
    expect(html).toContain(`href="#${OPERATOR_SECTION_ANCHOR_ID}"`);
    expect(html).toContain('>Оператору<');
    const operatorAt = html.indexOf('Оператору<');
    const groupEnd = html.indexOf('</div>', html.indexOf('choice-grid'));
    expect(operatorAt).toBeGreaterThan(groupEnd);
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
