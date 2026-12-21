import { expect, test, type Locator, type Page, type Route } from '@playwright/test';

/**
 * E2E раздела «Прогоны» (P6.4 / C-6) поверх `vite preview` (base /fah-console/).
 * GitHub API подменяется маршрутами Playwright: реальные workflow не
 * запускаются, комментарии не публикуются, токен — фиктивный.
 *
 * Покрывается полный операторский цикл: dispatch существующего workflow →
 * история прогонов обновилась; отмена активного прогона; retry-комментарий к
 * задаче; audit-пост по каждому действию в issue #15 (маркер, без токена).
 * Гостевой сценарий: только публичная история, ноль форм и операторских
 * кнопок, ноль не-GET запросов к GitHub.
 */

const CORE = 'free-autonomy-harness/fah-core';
const SESSION_STORAGE_KEY = 'fah-console:session';
const AUDIT_ISSUE = 15;
const TASK_ISSUE = 66;

const SESSION = {
  userId: 314,
  login: 'runs-operator',
  name: 'Runs Operator',
  avatarUrl: null,
  accessToken: 'e2e-runs-token',
  scopes: 'read:user,public_repo,repo',
  createdAt: '2026-12-18T00:00:00.000Z',
};

const DISPATCH_WORKFLOW = {
  id: 101,
  name: 'core / dispatch',
  path: '.github/workflows/dispatch.yml',
  state: 'active',
};
const PUBLISH_WORKFLOW = {
  id: 102,
  name: 'core / publish',
  path: '.github/workflows/publish.yml',
  state: 'active',
};

/** Мини-файл workflow: форма запуска строится из live inputs, не из fallback. */
function workflowSource(name: string): string {
  return [
    `name: ${name}`,
    'on:',
    '  workflow_dispatch:',
    '    inputs:',
    '      target:',
    '        description: Target alias',
    '        required: true',
    '      issue:',
    '        description: Issue number',
    '        required: true',
  ].join('\n');
}

function runPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 9001,
    run_number: 41,
    name: DISPATCH_WORKFLOW.name,
    status: 'in_progress',
    conclusion: null,
    display_title: 'console #66',
    html_url: `https://github.com/${CORE}/actions/runs/9001`,
    created_at: '2026-12-18T10:00:00Z',
    event: 'workflow_dispatch',
    ...overrides,
  };
}

interface RunsMockState {
  /** POST dispatches: путь и тело запроса. */
  dispatches: Array<{ path: string; body: Record<string, unknown> }>;
  /** POST cancel: пути отменённых прогонов. */
  cancels: string[];
  /** Retry-комментарии к задачам. */
  retryComments: Array<{ issue: number; body: string }>;
  /** Тела audit-комментариев в issue #15. */
  auditBodies: string[];
  /** Все не-GET запросы к GitHub API (у гостя должен быть пуст). */
  nonGetRequests: string[];
  /** Authorization header чтений истории прогонов (у гостя undefined). */
  runsAuthHeaders: Array<string | undefined>;
  /** Мок состояния GitHub: после dispatch в истории появляется новый прогон. */
  dispatched: boolean;
  /** После cancel активный прогон становится завершённым. */
  cancelled: boolean;
}

function fulfillJson(route: Route, status: number, body: unknown): Promise<void> {
  return route.fulfill({
    status,
    contentType: 'application/json',
    body: JSON.stringify(body),
  });
}

/**
 * Поднимает мок GitHub API для раздела «Прогоны»: каталог workflow, права
 * оператора (или публичные права гостя), история, схемы inputs и мутирующие
 * endpoints. Всё остальное честно отвечает 404, как недоступные данные.
 */
async function mockGithub(
  page: Page,
  options: { operator: boolean },
): Promise<RunsMockState> {
  const state: RunsMockState = {
    dispatches: [],
    cancels: [],
    retryComments: [],
    auditBodies: [],
    nonGetRequests: [],
    runsAuthHeaders: [],
    dispatched: false,
    cancelled: false,
  };

  // Публичное хранилище шины событий: консоль читает его без токена.
  await page.route('https://raw.githubusercontent.com/free-autonomy-harness/fah-core/**', (route) =>
    route.fulfill({ status: 200, contentType: 'text/plain; charset=utf-8', body: '' }),
  );
  await page.route('https://free-autonomy-harness.github.io/fah-core/**', (route) =>
    route.fulfill({ status: 200, contentType: 'text/plain; charset=utf-8', body: '[]' }),
  );

  await page.route('https://api.github.com/**', async (route) => {
    const request = route.request();
    const { pathname } = new URL(request.url());
    const method = request.method();
    if (method !== 'GET') state.nonGetRequests.push(`${method} ${pathname}`);

    // Каталог workflow: target-манифесты core/work (work недоступен → note).
    if (pathname === `/repos/${CORE}/contents/targets/core.yml` && method === 'GET') {
      return route.fulfill({
        status: 200,
        contentType: 'text/plain; charset=utf-8',
        body: `alias: core\nrepo: ${CORE}\n`,
      });
    }
    if (pathname === `/repos/${CORE}/contents/targets/work.yml` && method === 'GET') {
      return fulfillJson(route, 404, { message: 'Not Found' });
    }
    if (pathname === `/repos/${CORE}/actions/workflows` && method === 'GET') {
      return fulfillJson(route, 200, { workflows: [DISPATCH_WORKFLOW, PUBLISH_WORKFLOW] });
    }

    // Права: оператору GitHub подтверждает push, гостю публичный ответ без прав.
    if (pathname === `/repos/${CORE}` && method === 'GET') {
      return fulfillJson(route, 200, {
        default_branch: 'main',
        permissions: options.operator
          ? { admin: false, push: true, pull: true }
          : { admin: false, push: false, pull: true },
      });
    }

    // История прогонов: после dispatch появляется новый run, после cancel
    // активный run становится завершённым — история честно перечитывается.
    if (pathname === `/repos/${CORE}/actions/runs` && method === 'GET') {
      state.runsAuthHeaders.push(request.headers()['authorization']);
      const runs = [runPayload()];
      if (state.dispatched) {
        runs.unshift(
          runPayload({
            id: 9500,
            run_number: 42,
            status: 'queued',
            conclusion: null,
            created_at: '2026-12-18T11:00:00Z',
          }),
        );
      }
      if (state.cancelled) {
        const index = runs.findIndex((run) => run.id === 9001);
        runs[index] = runPayload({ status: 'completed', conclusion: 'cancelled' });
      }
      return fulfillJson(route, 200, { workflow_runs: runs, total_count: runs.length });
    }

    // Схемы inputs из live-файлов workflow.
    if (pathname === `/repos/${CORE}/contents/.github/workflows/dispatch.yml` && method === 'GET') {
      return route.fulfill({
        status: 200,
        contentType: 'text/plain; charset=utf-8',
        body: workflowSource(DISPATCH_WORKFLOW.name),
      });
    }
    if (pathname === `/repos/${CORE}/contents/.github/workflows/publish.yml` && method === 'GET') {
      return route.fulfill({
        status: 200,
        contentType: 'text/plain; charset=utf-8',
        body: workflowSource(PUBLISH_WORKFLOW.name),
      });
    }

    // Мутации: dispatch, cancel, retry-комментарий и audit-пост.
    if (pathname === `/repos/${CORE}/actions/workflows/101/dispatches` && method === 'POST') {
      state.dispatches.push({
        path: pathname,
        body: JSON.parse(request.postData() ?? '{}') as Record<string, unknown>,
      });
      state.dispatched = true;
      return route.fulfill({ status: 204 });
    }
    if (pathname === `/repos/${CORE}/actions/runs/9001/cancel` && method === 'POST') {
      state.cancels.push(pathname);
      state.cancelled = true;
      return route.fulfill({ status: 202 });
    }
    if (pathname === `/repos/${CORE}/issues/${TASK_ISSUE}/comments` && method === 'POST') {
      const body = JSON.parse(request.postData() ?? '{}') as { body?: string };
      state.retryComments.push({ issue: TASK_ISSUE, body: body.body ?? '' });
      return fulfillJson(route, 201, {
        html_url: `https://github.com/${CORE}/issues/${TASK_ISSUE}#issuecomment-7001`,
      });
    }
    if (pathname === `/repos/${CORE}/issues/${AUDIT_ISSUE}/comments` && method === 'POST') {
      const body = JSON.parse(request.postData() ?? '{}') as { body?: string };
      state.auditBodies.push(body.body ?? '');
      return fulfillJson(route, 201, {
        html_url: `https://github.com/${CORE}/issues/${AUDIT_ISSUE}#issuecomment-7100`,
      });
    }
    if (pathname === `/repos/${CORE}/issues/${AUDIT_ISSUE}/comments` && method === 'GET') {
      return fulfillJson(route, 200, []);
    }
    if (pathname.endsWith('/issues') && method === 'GET') {
      return fulfillJson(route, 200, []);
    }
    if (pathname.startsWith(`/repos/${CORE}/contents/`) && method === 'GET') {
      return fulfillJson(route, 404, { message: 'Not Found' });
    }
    return fulfillJson(route, 404, { message: 'unmocked' });
  });

  return state;
}

async function seedSession(page: Page): Promise<void> {
  await page.addInitScript(
    ({ key, session }) => {
      window.localStorage.setItem(key, JSON.stringify(session));
    },
    { key: SESSION_STORAGE_KEY, session: SESSION },
  );
}

/** Карточка конкретного прогона по номеру run (run #41). */
function runItem(page: Page, runNumber: number): Locator {
  return page.locator('.run-item', { hasText: `run #${runNumber}` });
}

test('операторский цикл: dispatch → история обновилась, cancel активного, retry, audit', async ({
  page,
}) => {
  const mock = await mockGithub(page, { operator: true });
  await seedSession(page);

  await page.goto('/');
  const runs = page.locator('#section-runs');
  await expect(runs.locator('.runs-form')).toBeVisible();
  await expect(runs.locator('.run-item')).toHaveCount(1);
  await expect(runs.locator('.runs-operator-badge')).toHaveText('оператор');

  // 1. Dispatch: payload уходит в существующий workflow, история перечитывается.
  await page.locator('#runs-input-target').fill('console');
  await page.locator('#runs-input-issue').fill(String(TASK_ISSUE));
  await runs.getByRole('button', { name: 'Запустить прогон' }).click();
  await expect(runs.locator('.runs-action-ok')).toContainText('Запуск отправлен');
  await expect(runs.locator('.runs-action-ok')).toContainText('Audit-запись добавлена');
  await expect(runs.locator('.run-item')).toHaveCount(2);
  await expect(runItem(page, 42)).toBeVisible();
  expect(mock.dispatches).toEqual([
    {
      path: `/repos/${CORE}/actions/workflows/101/dispatches`,
      body: { ref: 'main', inputs: { target: 'console', issue: String(TASK_ISSUE) } },
    },
  ]);

  // 2. Cancel активного прогона: кнопка исчезает у завершённого run.
  await runItem(page, 41).getByRole('button', { name: 'Отменить' }).click();
  await expect(runs.locator('.runs-action-ok')).toContainText('Отмена запрошена');
  await expect(runItem(page, 41).getByRole('button', { name: 'Отменить' })).toHaveCount(0);
  expect(mock.cancels).toEqual([`/repos/${CORE}/actions/runs/9001/cancel`]);

  // 3. Retry: комментарий к задаче уходит в issue, а не в Actions.
  await runItem(page, 41).getByRole('button', { name: `Retry в #${TASK_ISSUE}` }).click();
  await expect(runs.locator('.runs-action-ok')).toContainText('Retry отправлен');
  expect(mock.retryComments).toEqual([{ issue: TASK_ISSUE, body: '/harness retry' }]);

  // 4. Audit: по записи на каждое действие, маркер и никаких токенов.
  expect(mock.auditBodies).toHaveLength(3);
  expect(mock.auditBodies[0]).toContain('<!-- console-audit v1 -->');
  expect(mock.auditBodies[0]).toContain('action=dispatch');
  expect(mock.auditBodies[1]).toContain('action=cancel');
  expect(mock.auditBodies[2]).toContain('action=retry');
  for (const body of mock.auditBodies) {
    expect(body).not.toContain(SESSION.accessToken);
  }
});

test('гостевой сценарий: только публичная история, 0 форм и кнопок, только GET', async ({
  page,
}) => {
  const mock = await mockGithub(page, { operator: false });

  await page.goto('/');
  const runs = page.locator('#section-runs');
  await expect(runs.locator('.run-item')).toHaveCount(1);
  await expect(runs.locator('.runs-operator-badge')).toHaveText('только чтение');
  await expect(runs.locator('.runs-intro')).toContainText('Публичная история');

  // Ноль операторских узлов: форма запуска, отмена и retry не рендерятся.
  await expect(runs.locator('.runs-form')).toHaveCount(0);
  await expect(runs.getByRole('button', { name: 'Запустить прогон' })).toHaveCount(0);
  await expect(runs.getByRole('button', { name: 'Отменить' })).toHaveCount(0);
  await expect(runs.getByRole('button', { name: /Retry в #/ })).toHaveCount(0);

  // Гость только читает: ни одного не-GET запроса, история без Authorization.
  expect(mock.nonGetRequests).toEqual([]);
  expect(mock.runsAuthHeaders.length).toBeGreaterThan(0);
  expect(mock.runsAuthHeaders.every((header) => header === undefined)).toBe(true);
});

test('guard wiring: гость без capability не вызывает мутации даже при mock push', async ({
  page,
}) => {
  // Синтетическое состояние: GitHub «подтверждает» push гостю. Реальный гость
  // push не получает; мок нужен, чтобы пройти первый (per-repo) гейт и дойти
  // до второго — capability writeRuns. Так тест пинит wiring guard'а в
  // обработчиках dispatch/cancel/retry: заглушка вместо гейта или удалённый
  // вызов не дадут AccessDeniedError и (для заглушки) уйдут в API.
  const mock = await mockGithub(page, { operator: true });
  const pageErrors: string[] = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));

  await page.goto('/');
  const runs = page.locator('#section-runs');
  await expect(runs.locator('.runs-form')).toBeVisible();
  await expect(runs.locator('.runs-operator-badge')).toHaveText('оператор');

  await page.locator('#runs-input-target').fill('console');
  await page.locator('#runs-input-issue').fill(String(TASK_ISSUE));
  await runs.getByRole('button', { name: 'Запустить прогон' }).click();
  await runItem(page, 41).getByRole('button', { name: 'Отменить' }).click();
  await runItem(page, 41).getByRole('button', { name: `Retry в #${TASK_ISSUE}` }).click();

  // Каждая мутация падает на requireCapability(writeRuns), а не уходит в API.
  await expect.poll(() => pageErrors.length).toBe(3);
  for (const message of pageErrors) expect(message).toContain('writeRuns');
  expect(mock.dispatches).toEqual([]);
  expect(mock.cancels).toEqual([]);
  expect(mock.retryComments).toEqual([]);
  expect(mock.auditBodies).toEqual([]);
  expect(mock.nonGetRequests).toEqual([]);
});
