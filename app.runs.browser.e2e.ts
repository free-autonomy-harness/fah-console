import { expect, test, type Locator, type Page, type Route } from '@playwright/test';

/**
 * E2E раздела «Прогоны» (P6.4 / C-6) поверх `vite preview` (base /fah-console/).
 * GitHub API подменяется маршрутами Playwright: реальные workflow не
 * запускаются, комментарии не публикуются, токен — фиктивный.
 *
 * Покрывается полный операторский цикл: dispatch существующего workflow (200 с
 * телом run) → история прогонов обновилась; отмена активного прогона;
 * retry-комментарий к задаче; audit-пост по каждому действию в issue #15
 * (маркер, без токена). Отдельно: история из двух репозиториев, read-only и
 * per-repo гейты, 422 dispatch и 409 cancel без audit, audit 403 — явное
 * предупреждение. Гостевой сценарий: только публичная история, ноль форм и
 * операторских кнопок, ноль не-GET запросов к GitHub.
 */

const CORE = 'free-autonomy-harness/fah-core';
const WORK = 'free-autonomy-harness/fah-work';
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

interface WorkflowPayload {
  id: number;
  name: string;
  path: string;
  state: string;
}

const DISPATCH_WORKFLOW: WorkflowPayload = {
  id: 101,
  name: 'core / dispatch',
  path: '.github/workflows/dispatch.yml',
  state: 'active',
};
const PUBLISH_WORKFLOW: WorkflowPayload = {
  id: 102,
  name: 'core / publish',
  path: '.github/workflows/publish.yml',
  state: 'active',
};
const AGENT_WORKFLOW: WorkflowPayload = {
  id: 201,
  name: 'work / agent',
  path: '.github/workflows/agent.yml',
  state: 'active',
};
const TEST_USER_WORKFLOW: WorkflowPayload = {
  id: 202,
  name: 'work / test-user',
  path: '.github/workflows/test-user.yml',
  state: 'active',
};

const WORKFLOWS_BY_REPO: Record<string, WorkflowPayload[]> = {
  [CORE]: [DISPATCH_WORKFLOW, PUBLISH_WORKFLOW],
  [WORK]: [AGENT_WORKFLOW, TEST_USER_WORKFLOW],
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

function workRunPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 8001,
    run_number: 7,
    name: AGENT_WORKFLOW.name,
    status: 'in_progress',
    conclusion: null,
    display_title: 'console #66',
    html_url: `https://github.com/${WORK}/actions/runs/8001`,
    created_at: '2026-12-18T09:00:00Z',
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
  /** Сколько раз история прогонов перечитывалась GET-запросами. */
  runsHistoryGets: number;
  /** Мок состояния GitHub: после dispatch в истории появляется новый прогон. */
  dispatched: boolean;
  /** После cancel активный прогон становится завершённым. */
  cancelled: boolean;
}

interface MockOptions {
  /** push в fah-core; для fah-work см. workPush. */
  operator: boolean;
  /** Подключить fah-work: target-манифест, его workflow и история. */
  workRepo?: boolean;
  /** push в fah-work; по умолчанию совпадает с operator. */
  workPush?: boolean;
  /** Статус ответа dispatch; по умолчанию 200 с телом run. */
  dispatchStatus?: number;
  /** Статус ответа cancel; по умолчанию 202. */
  cancelStatus?: number;
  /** Статус audit-комментария в issue #15; по умолчанию 201. */
  auditStatus?: number;
}

function fulfillJson(route: Route, status: number, body: unknown): Promise<void> {
  return route.fulfill({
    status,
    contentType: 'application/json',
    body: JSON.stringify(body),
  });
}

/**
 * Поднимает мок GitHub API для раздела «Прогоны»: каталог workflow,
 * права оператора по каждому репозиторию (или публичные права гостя), история
 * по репозиториям, схемы inputs и мутирующие endpoints. Всё остальное честно
 * отвечает 404, как недоступные данные.
 */
async function mockGithub(page: Page, options: MockOptions): Promise<RunsMockState> {
  const workRepo = options.workRepo === true;
  const workPush = options.workPush ?? options.operator;
  const state: RunsMockState = {
    dispatches: [],
    cancels: [],
    retryComments: [],
    auditBodies: [],
    nonGetRequests: [],
    runsAuthHeaders: [],
    runsHistoryGets: 0,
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

    // Каталог workflow: target-манифесты core/work.
    if (pathname === `/repos/${CORE}/contents/targets/core.yml` && method === 'GET') {
      return route.fulfill({
        status: 200,
        contentType: 'text/plain; charset=utf-8',
        body: `alias: core\nrepo: ${CORE}\n`,
      });
    }
    if (pathname === `/repos/${CORE}/contents/targets/work.yml` && method === 'GET') {
      if (!workRepo) return fulfillJson(route, 404, { message: 'Not Found' });
      return route.fulfill({
        status: 200,
        contentType: 'text/plain; charset=utf-8',
        body: `alias: work\nrepo: ${WORK}\n`,
      });
    }

    // Каталог workflow каждого включённого репозитория.
    for (const [repo, workflows] of Object.entries(WORKFLOWS_BY_REPO)) {
      if (repo === WORK && !workRepo) continue;
      if (pathname === `/repos/${repo}/actions/workflows` && method === 'GET') {
        return fulfillJson(route, 200, { workflows });
      }
    }

    // Права: по каждому репозиторию раздельно (push/admin именно там).
    if (pathname === `/repos/${CORE}` && method === 'GET') {
      return fulfillJson(route, 200, {
        default_branch: 'main',
        permissions: options.operator
          ? { admin: false, push: true, pull: true }
          : { admin: false, push: false, pull: true },
      });
    }
    if (workRepo && pathname === `/repos/${WORK}` && method === 'GET') {
      return fulfillJson(route, 200, {
        default_branch: 'main',
        permissions: workPush
          ? { admin: false, push: true, pull: true }
          : { admin: false, push: false, pull: true },
      });
    }

    // История прогонов по репозиториям: после dispatch появляется новый run,
    // после cancel активный run становится завершённым.
    if (pathname === `/repos/${CORE}/actions/runs` && method === 'GET') {
      state.runsHistoryGets += 1;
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
    if (workRepo && pathname === `/repos/${WORK}/actions/runs` && method === 'GET') {
      state.runsHistoryGets += 1;
      state.runsAuthHeaders.push(request.headers()['authorization']);
      return fulfillJson(route, 200, {
        workflow_runs: [workRunPayload()],
        total_count: 1,
      });
    }

    // Схемы inputs из live-файлов workflow.
    for (const [repo, workflows] of Object.entries(WORKFLOWS_BY_REPO)) {
      if (repo === WORK && !workRepo) continue;
      for (const workflow of workflows) {
        if (pathname === `/repos/${repo}/contents/${workflow.path}` && method === 'GET') {
          return route.fulfill({
            status: 200,
            contentType: 'text/plain; charset=utf-8',
            body: workflowSource(workflow.name),
          });
        }
      }
    }

    // Мутации: dispatch, cancel, retry-комментарий и audit-пост.
    const dispatchMatch = /^\/repos\/([^/]+\/[^/]+)\/actions\/workflows\/(\d+)\/dispatches$/.exec(pathname);
    if (dispatchMatch !== null && method === 'POST') {
      const repo = dispatchMatch[1]!;
      state.dispatches.push({
        path: pathname,
        body: JSON.parse(request.postData() ?? '{}') as Record<string, unknown>,
      });
      if (options.dispatchStatus !== undefined) {
        return fulfillJson(route, options.dispatchStatus, {
          message: 'Unexpected inputs provided',
          errors: [],
        });
      }
      if (repo === CORE) state.dispatched = true;
      const runId = repo === CORE ? 9500 : 9600;
      return fulfillJson(route, 200, {
        workflow_run_id: runId,
        run_url: `https://api.github.com/repos/${repo}/actions/runs/${runId}`,
        html_url: `https://github.com/${repo}/actions/runs/${runId}`,
      });
    }
    const cancelMatch = /^\/repos\/([^/]+\/[^/]+)\/actions\/runs\/(\d+)\/cancel$/.exec(pathname);
    if (cancelMatch !== null && method === 'POST') {
      state.cancels.push(pathname);
      if (options.cancelStatus !== undefined) {
        return fulfillJson(route, options.cancelStatus, { message: 'Conflict' });
      }
      if (cancelMatch[2] === '9001') state.cancelled = true;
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
      if (options.auditStatus !== undefined) {
        return fulfillJson(route, options.auditStatus, { message: 'Resource not accessible' });
      }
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

async function fillDispatchForm(page: Page): Promise<void> {
  await page.locator('#runs-input-target').fill('console');
  await page.locator('#runs-input-issue').fill(String(TASK_ISSUE));
}

test('операторский цикл: dispatch (200 с телом) → история обновилась, cancel активного, retry, audit', async ({
  page,
}) => {
  const mock = await mockGithub(page, { operator: true });
  await seedSession(page);

  await page.goto('/#runs');
  const runs = page.locator('#section-runs');
  await expect(runs.locator('.runs-form')).toBeVisible();
  await expect(runs.locator('.run-item')).toHaveCount(1);
  await expect(runs.locator('.runs-operator-badge')).toHaveText('оператор');

  // 1. Dispatch: payload уходит в существующий workflow, история перечитывается.
  //    GitHub отвечает 200 с телом run: ссылка действия и audit — точный run.
  await fillDispatchForm(page);
  await runs.getByRole('button', { name: 'Запустить прогон' }).click();
  await expect(runs.locator('.runs-action-ok')).toContainText('Запуск отправлен');
  await expect(runs.locator('.runs-action-ok')).toContainText('run 9500');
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

  // 4. Audit: по записи на каждое действие, маркер, точный run-линк dispatch,
  //    никаких токенов.
  expect(mock.auditBodies).toHaveLength(3);
  expect(mock.auditBodies[0]).toContain('<!-- console-audit v1 -->');
  expect(mock.auditBodies[0]).toContain('action=dispatch');
  expect(mock.auditBodies[0]).toContain('run=9500');
  expect(mock.auditBodies[0]).toContain(`link=https://github.com/${CORE}/actions/runs/9500`);
  expect(mock.auditBodies[1]).toContain('action=cancel');
  expect(mock.auditBodies[2]).toContain('action=retry');
  for (const body of mock.auditBodies) {
    expect(body).not.toContain(SESSION.accessToken);
    expect(body).not.toContain('Bearer');
  }
});

test('история из двух repo: прогоны fah-core и fah-work, права показаны раздельно', async ({
  page,
}) => {
  await mockGithub(page, { operator: true, workRepo: true });
  await seedSession(page);

  await page.goto('/#runs');
  const runs = page.locator('#section-runs');
  await expect(runs.locator('.run-item')).toHaveCount(2);
  await expect(runItem(page, 41)).toBeVisible();
  await expect(runItem(page, 7)).toBeVisible();
  await expect(runItem(page, 7)).toContainText('work / agent');

  const permissions = runs.locator('.runs-permissions');
  await expect(permissions).toContainText(CORE);
  await expect(permissions).toContainText(WORK);
  await expect(permissions.locator('li', { hasText: CORE })).toContainText('push');
  await expect(permissions.locator('li', { hasText: WORK })).toContainText('push');
});

test('per-repo гейт: push только в fah-core → запуск test-user закрыт, cancel work-прогона скрыт', async ({
  page,
}) => {
  await mockGithub(page, { operator: true, workRepo: true, workPush: false });
  await seedSession(page);

  await page.goto('/#runs');
  const runs = page.locator('#section-runs');
  await expect(runs.locator('.runs-form')).toBeVisible();
  await expect(runs.locator('.runs-permissions li', { hasText: WORK })).toContainText('только чтение');

  // test-user живёт в fah-work: без push именно там кнопка запуска закрыта.
  await page.locator('#runs-workflow').selectOption('testUser');
  await expect(runs.getByRole('button', { name: 'Запустить прогон' })).toBeDisabled();
  await expect(runs.locator('.runs-form .runs-note')).toContainText(`Нет push-доступа к ${WORK}`);

  // dispatch в fah-core доступен.
  await page.locator('#runs-workflow').selectOption('dispatch');
  await expect(runs.getByRole('button', { name: 'Запустить прогон' })).toBeEnabled();

  // Активный work-прогон: cancel скрыт без push в fah-work, retry в core доступен.
  await expect(runItem(page, 7).getByRole('button', { name: 'Отменить' })).toHaveCount(0);
  await expect(runItem(page, 7).getByRole('button', { name: `Retry в #${TASK_ISSUE}` })).toBeVisible();
  await expect(runItem(page, 41).getByRole('button', { name: 'Отменить' })).toBeVisible();
});

test('read-only authenticated: только история, без форм и кнопок, ноль не-GET', async ({ page }) => {
  const mock = await mockGithub(page, { operator: false });
  await seedSession(page);

  await page.goto('/#runs');
  const runs = page.locator('#section-runs');
  await expect(runs.locator('.run-item')).toHaveCount(1);
  await expect(runs.locator('.runs-operator-badge')).toHaveText('только чтение');
  await expect(runs.locator('.runs-form')).toHaveCount(0);
  await expect(runs.getByRole('button', { name: 'Отменить' })).toHaveCount(0);
  await expect(runs.getByRole('button', { name: /Retry в #/ })).toHaveCount(0);
  await expect(runs.locator('.runs-note', { hasText: 'Действия доступны только оператору' })).toBeVisible();
  expect(mock.nonGetRequests).toEqual([]);
});

test('dispatch 422: ошибка показана, audit не пишется, история не обновилась', async ({ page }) => {
  const mock = await mockGithub(page, { operator: true, dispatchStatus: 422 });
  await seedSession(page);

  await page.goto('/#runs');
  const runs = page.locator('#section-runs');
  await expect(runs.locator('.run-item')).toHaveCount(1);
  const historyGetsAfterLoad = mock.runsHistoryGets;
  expect(historyGetsAfterLoad).toBeGreaterThan(0);
  await fillDispatchForm(page);
  await runs.getByRole('button', { name: 'Запустить прогон' }).click();

  await expect(runs.locator('.runs-action-error')).toContainText('422');
  await expect(runs.locator('.runs-action-error')).toContainText('Unexpected inputs provided');
  expect(mock.dispatches).toHaveLength(1);
  expect(mock.auditBodies).toEqual([]);
  await expect(runs.locator('.run-item')).toHaveCount(1);
  // История не перечитывалась: счётчик GET не вырос после неудачного dispatch.
  await expect.poll(() => mock.runsHistoryGets).toBe(historyGetsAfterLoad);
});

test('cancel 409: ошибка показана, audit не пишется, прогон остаётся активным', async ({ page }) => {
  const mock = await mockGithub(page, { operator: true, cancelStatus: 409 });
  await seedSession(page);

  await page.goto('/#runs');
  const runs = page.locator('#section-runs');
  await runItem(page, 41).getByRole('button', { name: 'Отменить' }).click();

  await expect(runs.locator('.runs-action-error')).toContainText('нельзя отменить');
  expect(mock.cancels).toHaveLength(1);
  expect(mock.auditBodies).toEqual([]);
  await expect(runItem(page, 41).getByRole('button', { name: 'Отменить' })).toBeVisible();
});

test('audit 403: действие выполнено, предупреждение об audit, история обновилась', async ({ page }) => {
  const mock = await mockGithub(page, { operator: true, auditStatus: 403 });
  await seedSession(page);

  await page.goto('/#runs');
  const runs = page.locator('#section-runs');
  await fillDispatchForm(page);
  await runs.getByRole('button', { name: 'Запустить прогон' }).click();

  await expect(runs.locator('.runs-action-ok')).toContainText('Запуск отправлен');
  await expect(runs.locator('.runs-action-ok')).not.toContainText('Audit-запись добавлена');
  await expect(runs.getByRole('alert')).toContainText('audit-запись в issue #15 не записана');
  await expect(runs.getByRole('alert')).toContainText('403');
  expect(mock.auditBodies).toHaveLength(1);
  await expect(runs.locator('.run-item')).toHaveCount(2);
});

test('гостевой сценарий: только публичная история, 0 форм и кнопок, только GET', async ({
  page,
}) => {
  const mock = await mockGithub(page, { operator: false });

  await page.goto('/#runs');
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

  await page.goto('/#runs');
  const runs = page.locator('#section-runs');
  await expect(runs.locator('.runs-form')).toBeVisible();
  await expect(runs.locator('.runs-operator-badge')).toHaveText('оператор');

  await fillDispatchForm(page);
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
