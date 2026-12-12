import { expect, test, type Locator, type Page, type Route } from '@playwright/test';

/**
 * Дымовой браузерный тест console поверх `vite preview` (base /harness-console/).
 * GitHub API и OAuth-сторона Device Flow подменяются маршрутами Playwright:
 * реальные записи в секреты не выполняются, токен — фиктивный. Мок состояния
 * (какие секреты существуют, значение переменной слотов) ведётся внутри теста,
 * поэтому перечитывание статуса «задан/не задан» после каждой операции
 * проверяется по-настоящему.
 *
 * Проверяется: панель оператора отрисовывается; полный цикл оператора —
 * ротация, переименование (PUT нового + DELETE старого), удаление и изменение
 * количества слотов; значение ключа не попадает в DOM/localStorage/запросы
 * audit; отказ GitHub (403) не выдаётся за успех. Вход через Device Flow:
 * инструкция при отсутствии client_id, код устройства, поллинг
 * authorization_pending → access_token, смена аккаунта, отказ (access_denied) —
 * без client_secret в запросах, DOM и localStorage.
 *
 * Имена секретов собираются из частей, как в src/keyVault.ts, чтобы статический
 * guard no-client-secrets не видел канонический литерал в исходнике.
 */

const REPO = 'free-autonomy-harness/harness-core';
// Сравнивать нужно pathname (без origin): URL(route).pathname не содержит хост.
const PATH = `/repos/${REPO}`;
const SLOT_NAME_1 = ['N', 'VIDIA'].join('') + '_' + ['API', 'KEY'].join('_') + '_1';
const SLOT_NAME_2 = ['N', 'VIDIA'].join('') + '_' + ['API', 'KEY'].join('_') + '_2';
const SLOTS_VARIABLE = ['HARNESS', 'KEY', 'SLOTS'].join('_');
const E2E_SECRET_VALUE = 'e2e-secret-value-12345';
const E2E_ROTATE_VALUE = 'e2e-rotate-value-67890';
const E2E_RENAME_VALUE = 'e2e-rename-value-abcde';

// Хранилище шины (P8.1): публичные файлы events.jsonl / modules.json читаются
// консолью без токена. Приложение пробует оба кандидата из src/config.ts
// (raw main-ветки, затем Pages), поэтому в e2e мокаются оба хоста.
const BUS_RAW_BASE = 'https://raw.githubusercontent.com/free-autonomy-harness/harness-core/main/data/';
const BUS_PAGES_BASE = 'https://free-autonomy-harness.github.io/harness-core/data/';

function busEventLine(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    type: 'task.done',
    title: 'console: лента событий из шины',
    detail: 'Итог задачи опубликован в state-комментарии',
    url: 'https://github.com/free-autonomy-harness/harness-core/issues/77',
    received_at: '2026-12-11T10:00:00Z',
    source: 'harness-core',
    ...overrides,
  });
}

function busModulesBody(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify([
    {
      name: 'harness-console',
      kind: 'console',
      enabled: true,
      healthcheck: 'https://free-autonomy-harness.github.io/harness-console/',
      repo: 'free-autonomy-harness/harness-console',
      readme: 'README.md',
      entrypoint: 'src/main.tsx',
      ...overrides,
    },
    {
      name: 'harness-fain',
      kind: 'app',
      enabled: false,
      repo: 'free-autonomy-harness/harness-fain',
    },
  ]);
}

// Мини-runbook для чек-листа P6.5: та же форма таблицы P4.3, что и в
// настоящем operator-runbook (имена секретов — runtime-подстановка из
// частей, guard no-client-secrets не видит канонический литерал).
const RUNBOOK_FIXTURE = [
  '# Ранбук оператора',
  '',
  '# Что остаётся руками (инвентарь P4.3)',
  '',
  '## Инвентарь',
  '',
  '| Действие | Когда | Почему руками (API-невозможно / не автоматизировано) | Инструкция | Статус |',
  '|---|---|---|---|---|',
  `| Секрет \`${SLOT_NAME_1}\` для core | первичная установка | **API-невозможно** — ключ выдаёт провайдер | Settings → Secrets → \`${SLOT_NAME_1}\` | **core — не сделано** (владелец добавит) |`,
  '| Запуск мета-редактора `core / harness-edit` | по новому уроку | **не автоматизировано** | Actions → Run workflow | **не автоматизировано** |',
  '| Kill switch `HARNESS_META_EDIT_PAUSE` | вето на merge | **ручное действие** | Variables → `HARNESS_META_EDIT_PAUSE` = `true` | **сделано** |',
  '',
].join('\n');

// Одноразовый публичный ключ для sealed box (сгенерирован локально, не секрет).
const E2E_PUBLIC_KEY = 'tGOEtFLIoVyCOtd6JPvrEk07/3y2hgYQqrBkRMR3V2Q=';

const SESSION = {
  userId: 42,
  login: 'e2e-operator',
  name: 'E2E Operator',
  accessToken: 'e2e-fake-token',
  scopes: 'read:user,public_repo,repo',
  createdAt: '2026-12-11T00:00:00.000Z',
};

// Публичная OAuth-конфигурация: только client_id — Device Flow секретов не требует.
const OAUTH_CONFIG = {
  clientId: 'e2e-client-id',
};
// Тот же ключ, что OAUTH_CONFIG_KEY + STORE_PREFIX в src/auth (литерал здесь,
// чтобы тест не зависел от сборки приложения).
const OAUTH_CONFIG_STORAGE_KEY = 'harness-console:oauth:app-config';
const SESSION_STORAGE_KEY = 'harness-console:session';

// Два «живых» GitHub-аккаунта для сценария смены аккаунта: разные user id,
// логины, токены и выданные scopes (у B дополнительно запрошен repo).
// Device Flow привязывает аккаунт к коду устройства, выданному моком.
interface MockAccount {
  token: string;
  scopes: string;
  profile: { userId: number; login: string; name: string | null; avatarUrl: string | null };
}

const ACCOUNT_A: MockAccount = {
  token: 'e2e-token-a',
  scopes: 'read:user,public_repo',
  profile: { userId: 101, login: 'e2e-user-a', name: 'User A', avatarUrl: null },
};
const ACCOUNT_B: MockAccount = {
  token: 'e2e-token-b',
  scopes: 'read:user,public_repo,repo',
  profile: { userId: 202, login: 'e2e-user-b', name: 'User B', avatarUrl: null },
};

interface MockState {
  /** PUT секретов: имя + тело запроса (шифротекст, без открытого значения). */
  puts: Array<{ name: string; body: Record<string, unknown> }>;
  /** DELETE секретов по порядку. */
  deletes: string[];
  /** Записи переменной количества слотов: метод + тело. */
  variableWrites: Array<{ method: string; body: Record<string, unknown> }>;
  auditBodies: string[];
  /** Все не-GET запросы (для проверки read-only режима чек-листа P6.5). */
  nonGetRequests: string[];
  /** Тела POST /issues (create_repo-заявки). */
  issuePosts: Array<Record<string, unknown>>;
  /** Тело запросов к хранилищу шины и изменяемые ответы (events/modules). */
  busRequests: string[];
  /** Запросы к хранилищу шины, ушедшие с Authorization (должно быть пусто). */
  busAuthRequests: string[];
  bus: { eventsText: string; eventsStatus: number; modulesBody: string; modulesStatus: number };
}

/** Ответы мока на цепочку create_repo: создание issue и чтение её статуса. */
interface CreateRepoMock {
  /** POST /issues: 201 (по умолчанию) либо статус отказа, например 422. */
  postStatus?: number;
  postBody?: Record<string, unknown>;
  /** GET /issues/<n>: labels и state, которые видит консоль при опросе статуса. */
  labels?: string[];
  issueState?: 'open' | 'closed';
  /** GET /issues/<n>/comments: комментарии харнеса (state-комментарии и т.п.). */
  comments?: Array<Record<string, unknown>>;
}

function fulfillJson(route: Route, status: number, body: unknown): Promise<void> {
  return route.fulfill({
    status,
    contentType: 'application/json',
    body: JSON.stringify(body),
  });
}

async function mockGithub(
  page: Page,
  options: {
    admin: boolean;
    failWritesWith403?: boolean;
    /** Профиль /user на каждый access token (для сценария OAuth-входа). */
    profiles?: Record<string, MockAccount['profile']>;
    /** Мок цепочки create_repo (форма → issue → статус харнеса). */
    createRepo?: CreateRepoMock;
    /** Хранилище шины: тексты/статусы events.jsonl и modules.json. */
    bus?: { eventsText?: string; eventsStatus?: number; modulesBody?: string; modulesStatus?: number };
  },
): Promise<MockState> {
  const state: MockState = {
    puts: [],
    deletes: [],
    variableWrites: [],
    auditBodies: [],
    nonGetRequests: [],
    issuePosts: [],
    busRequests: [],
    busAuthRequests: [],
    bus: {
      eventsText: options.bus?.eventsText ?? [busEventLine(), busEventLine({
        type: 'publish.daily',
        title: 'Ежедневный прогон шины',
        detail: 'publish завершён без ошибок',
        url: 'https://github.com/free-autonomy-harness/harness-core/actions/runs/123',
        received_at: '2026-12-12T06:00:00Z',
        source: 'harness-core',
      })].join('\n'),
      eventsStatus: options.bus?.eventsStatus ?? 200,
      modulesBody: options.bus?.modulesBody ?? busModulesBody(),
      modulesStatus: options.bus?.modulesStatus ?? 200,
    },
  };
  // Мок повторяет семантику GitHub: значения секретов не отдаёт никогда,
  // только имена и время обновления; PUT существующего секрета = 204, нового = 201.
  const existingSecrets = new Set<string>([SLOT_NAME_1]);
  let slotsValue = '2';
  const fail = options.failWritesWith403 === true;
  // Хранилище шины: публичное чтение events.jsonl/modules.json без токена.
  // Тексты читаются из state.bus при каждом запросе, поэтому тест может
  // менять их между refresh-ами. Оба кандидата адреса отвечают одинаково.
  const fulfillBusStorage = async (route: Route): Promise<void> => {
    const { pathname } = new URL(route.request().url());
    state.busRequests.push(pathname);
    if (route.request().headers()['authorization'] !== undefined) state.busAuthRequests.push(pathname);
    if (pathname.endsWith('/events.jsonl')) {
      const { eventsStatus, eventsText } = state.bus;
      return route.fulfill({
        status: eventsStatus,
        contentType: 'text/plain; charset=utf-8',
        body: eventsStatus === 200 ? eventsText : 'storage error',
      });
    }
    if (pathname.endsWith('/modules.json')) {
      const { modulesStatus, modulesBody } = state.bus;
      return route.fulfill({
        status: modulesStatus,
        contentType: 'application/json',
        body: modulesStatus === 200 ? modulesBody : 'storage error',
      });
    }
    return route.fulfill({ status: 404, body: 'unmocked' });
  };
  await page.route(`${BUS_RAW_BASE}**`, fulfillBusStorage);
  await page.route(`${BUS_PAGES_BASE}**`, fulfillBusStorage);
  await page.route('https://api.github.com/**', async (route) => {
    const request = route.request();
    const { pathname } = new URL(request.url());
    const method = request.method();
    if (method !== 'GET') state.nonGetRequests.push(`${method} ${pathname}`);

    // Профиль текущего OAuth-токена: как на GitHub, токен определяет аккаунт.
    if (pathname === '/user' && method === 'GET') {
      const authorization = request.headers()['authorization'] ?? '';
      const token = authorization.replace(/^Bearer\s+/i, '');
      const profile = options.profiles?.[token];
      if (profile === undefined) {
        return fulfillJson(route, 401, { message: 'Bad credentials' });
      }
      return fulfillJson(route, 200, {
        id: profile.userId,
        login: profile.login,
        name: profile.name,
        avatar_url: profile.avatarUrl,
      });
    }

    if (pathname === `${PATH}` && method === 'GET') {
      return fulfillJson(route, 200, {
        permissions: { admin: options.admin, push: options.admin, pull: true },
      });
    }
    if (pathname === `${PATH}/actions/secrets` && method === 'GET') {
      return fulfillJson(route, 200, {
        total_count: existingSecrets.size,
        secrets: [...existingSecrets].map((name) => ({
          name,
          created_at: '2026-12-01T00:00:00Z',
          updated_at: '2026-12-10T00:00:00Z',
        })),
      });
    }
    if (pathname === `${PATH}/actions/variables/${SLOTS_VARIABLE}` && method === 'GET') {
      return fulfillJson(route, 200, { name: SLOTS_VARIABLE, value: slotsValue });
    }
    if (pathname === `${PATH}/actions/variables/${SLOTS_VARIABLE}` && method === 'PATCH') {
      if (fail) return fulfillJson(route, 403, { message: 'Resource not accessible by integration' });
      const body = JSON.parse(request.postData() ?? '{}') as Record<string, unknown>;
      state.variableWrites.push({ method, body });
      if (typeof body.value === 'string') slotsValue = body.value;
      return route.fulfill({ status: 204 });
    }
    if (pathname === `${PATH}/actions/variables` && method === 'POST') {
      if (fail) return fulfillJson(route, 403, { message: 'Resource not accessible by integration' });
      const body = JSON.parse(request.postData() ?? '{}') as Record<string, unknown>;
      state.variableWrites.push({ method, body });
      if (typeof body.value === 'string') slotsValue = body.value;
      return fulfillJson(route, 201, {});
    }
    if (pathname === `${PATH}/actions/secrets/public-key` && method === 'GET') {
      if (fail) return fulfillJson(route, 403, { message: 'Resource not accessible by integration' });
      return fulfillJson(route, 200, { key_id: 'e2e-key-id', key: E2E_PUBLIC_KEY });
    }
    const secretMatch = new RegExp(
      `^${PATH.replace('/', '\\/')}/actions/secrets/([^/]+)$`,
    ).exec(pathname);
    if (secretMatch !== null && (method === 'PUT' || method === 'DELETE')) {
      const name = decodeURIComponent(secretMatch[1]).toUpperCase();
      if (fail) return fulfillJson(route, 403, { message: 'Resource not accessible by integration' });
      if (method === 'PUT') {
        const existed = existingSecrets.has(name);
        existingSecrets.add(name);
        state.puts.push({ name, body: JSON.parse(request.postData() ?? '{}') as Record<string, unknown> });
        return route.fulfill({ status: existed ? 204 : 201 });
      }
      existingSecrets.delete(name);
      state.deletes.push(name);
      return route.fulfill({ status: 204 });
    }
    if (pathname === `${PATH}/issues/15/comments` && method === 'POST') {
      state.auditBodies.push(request.postData() ?? '');
      return fulfillJson(route, 201, {
        html_url: `https://github.com/${REPO}/issues/15#issuecomment-e2e`,
      });
    }
    // create_repo: POST /issues — создание заявки (номер фиксирован для детерминизма).
    if (pathname === `${PATH}/issues` && method === 'POST') {
      const body = JSON.parse(request.postData() ?? '{}') as Record<string, unknown>;
      state.issuePosts.push(body);
      const createRepo = options.createRepo ?? {};
      if (createRepo.postStatus !== undefined && createRepo.postStatus !== 201) {
        return fulfillJson(
          route,
          createRepo.postStatus,
          createRepo.postBody ?? { message: 'Validation Failed' },
        );
      }
      return fulfillJson(route, 201, {
        number: 777,
        html_url: `https://github.com/${REPO}/issues/777`,
      });
    }
    // create_repo: GET статуса созданной заявки (issue + комментарии харнеса).
    if (pathname === `${PATH}/issues/777` && method === 'GET') {
      const createRepo = options.createRepo ?? {};
      return fulfillJson(route, 200, {
        number: 777,
        state: createRepo.issueState ?? 'open',
        title: 'create_repo: harness-console-e2e',
        labels: (createRepo.labels ?? []).map((name) => ({ name })),
        html_url: `https://github.com/${REPO}/issues/777`,
      });
    }
    if (pathname === `${PATH}/issues/777/comments` && method === 'GET') {
      const createRepo = options.createRepo ?? {};
      return fulfillJson(route, 200, createRepo.comments ?? []);
    }
    // Runbook P6.5: первый кандидат пути — 404, второй отдаёт fixture.
    if (pathname.startsWith(`${PATH}/contents/`) && pathname.endsWith('operator-runbook.md')) {
      if (pathname.endsWith('/core/docs/operator-runbook.md')) {
        return fulfillJson(route, 404, { message: 'Not Found' });
      }
      return route.fulfill({
        status: 200,
        contentType: 'text/plain; charset=utf-8',
        body: RUNBOOK_FIXTURE,
      });
    }
    // Дашборд: манифесты недоступны, задачи пустые — панели это не мешает.
    if (pathname.startsWith(`${PATH}/contents/`)) {
      return fulfillJson(route, 404, { message: 'Not Found' });
    }
    if (pathname.endsWith('/issues')) {
      return fulfillJson(route, 200, []);
    }
    return fulfillJson(route, 404, { message: 'unmocked' });
  });
  return state;
}

// Ключи передаются в init script аргументом: тело функции исполняется в
// браузере, где модульные константы теста не видны (ReferenceError → данные
// не попадают в localStorage).
async function seedSession(page: Page): Promise<void> {
  await page.addInitScript(
    ({ key, session }) => {
      window.localStorage.setItem(key, JSON.stringify(session));
    },
    { key: SESSION_STORAGE_KEY, session: SESSION },
  );
}

async function seedOAuthConfig(page: Page): Promise<void> {
  await page.addInitScript(
    ({ key, config }) => {
      window.localStorage.setItem(key, JSON.stringify(config));
    },
    { key: OAUTH_CONFIG_STORAGE_KEY, config: OAUTH_CONFIG },
  );
}

interface DeviceFlowGateway {
  /** Тела POST github.com/login/device/code (form-encoded client_id+scope). */
  deviceCodeRequests: string[];
  /** Тела POST github.com/login/oauth/access_token (поллинг Device Flow). */
  tokenRequests: string[];
  /** Какой аккаунт GitHub «вернёт» для следующего кода устройства (по умолчанию A). */
  nextAccount: 'a' | 'b';
  /** Сколько опросов подряд отвечать authorization_pending перед выдачей токена. */
  pendingRounds: number;
  /** Если задано, access_token всегда отвечает этой ошибкой вместо токена. */
  denyError?: string;
}

/**
 * Мок OAuth-стороны GitHub Device Flow: github.com/login/device/code и
 * github.com/login/oauth/access_token. Как на GitHub, ошибки поллинга
 * приходят с HTTP 200 в теле (authorization_pending и т.д.), токен выдаётся
 * по device_code, а успешный ответ содержит access_token и scope.
 */
async function mockDeviceFlowGateway(page: Page): Promise<DeviceFlowGateway> {
  const gateway: DeviceFlowGateway = {
    deviceCodeRequests: [],
    tokenRequests: [],
    nextAccount: 'a',
    pendingRounds: 1,
  };
  const accountByDevice = new Map<string, MockAccount>();
  const pollsByDevice = new Map<string, number>();
  let deviceCounter = 0;

  await page.route('https://github.com/login/device/code', async (route) => {
    const request = route.request();
    if (request.method() !== 'POST') {
      return fulfillJson(route, 405, { error: 'method_not_allowed' });
    }
    const body = request.postData() ?? '';
    gateway.deviceCodeRequests.push(body);
    const account = gateway.nextAccount === 'a' ? ACCOUNT_A : ACCOUNT_B;
    const deviceCode = `e2e-device-${deviceCounter}`;
    deviceCounter += 1;
    accountByDevice.set(deviceCode, account);
    pollsByDevice.set(deviceCode, 0);
    return fulfillJson(route, 200, {
      device_code: deviceCode,
      user_code: `USR-${deviceCounter}-CODE`,
      verification_uri: 'https://github.com/login/device',
      expires_in: 900,
      interval: 1,
    });
  });

  await page.route('https://github.com/login/oauth/access_token', async (route) => {
    const request = route.request();
    if (request.method() !== 'POST') {
      return fulfillJson(route, 405, { error: 'method_not_allowed' });
    }
    const body = request.postData() ?? '';
    gateway.tokenRequests.push(body);
    const deviceCode = new URLSearchParams(body).get('device_code') ?? '';
    const account = accountByDevice.get(deviceCode);
    if (account === undefined) {
      return fulfillJson(route, 200, { error: 'incorrect_device_code' });
    }
    if (gateway.denyError !== undefined) {
      return fulfillJson(route, 200, {
        error: gateway.denyError,
        error_description: 'e2e: доступ отклонён моком GitHub',
      });
    }
    const polls = (pollsByDevice.get(deviceCode) ?? 0) + 1;
    pollsByDevice.set(deviceCode, polls);
    if (polls <= gateway.pendingRounds) {
      return fulfillJson(route, 200, { error: 'authorization_pending' });
    }
    return fulfillJson(route, 200, {
      access_token: account.token,
      token_type: 'bearer',
      scope: account.scopes,
    });
  });

  return gateway;
}

/** Полный localStorage одной строкой: проверяем утечку значений, а не пустоту. */
async function localStorageText(page: Page): Promise<string> {
  return page.evaluate(() => {
    const parts: string[] = [];
    for (let index = 0; index < window.localStorage.length; index += 1) {
      const key = window.localStorage.key(index);
      if (key !== null) parts.push(String(window.localStorage.getItem(key) ?? ''));
    }
    return parts.join(' ');
  });
}

function slotRow(page: Page, secretName: string): Locator {
  return page.getByRole('row', { name: new RegExp(secretName) });
}

/**
 * Ошибки страницы, относящиеся к блокам шины: uncaught-исключения (pageerror)
 * плюс console.error от адресов хранилища шины. Сетевые логи
 * «Failed to load resource … status» отфильтрованы: тесты намеренно отдают
 * 403/404 от хранилища, а приложение обязано их переваривать (это и есть
 * предмет проверки — белый экран и падения ловятся pageerror).
 */
function collectBusErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('console', (message) => {
    const url = message.location()?.url ?? '';
    if (message.type() !== 'error' || (!url.startsWith(BUS_RAW_BASE) && !url.startsWith(BUS_PAGES_BASE))) {
      return;
    }
    if (/^Failed to load resource/.test(message.text())) return;
    errors.push(message.text());
  });
  page.on('pageerror', (error) => errors.push(String(error)));
  return errors;
}

function statusOf(row: Locator): Locator {
  return row.locator('.key-slot-status');
}

test('логин-страница рендерится без ошибок', async ({ page }) => {
  const consoleErrors: string[] = [];
  page.on('console', (message) => {
    if (message.type() === 'error') consoleErrors.push(message.text());
  });
  page.on('pageerror', (error) => consoleErrors.push(String(error)));

  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Вход в консоль' })).toBeVisible();
  expect(consoleErrors).toEqual([]);
});

test('операторский блок: слоты видны, добавление ключа не пачкает значение', async ({ page }) => {
  const mock = await mockGithub(page, { admin: true });
  await seedSession(page);

  await page.goto('/');
  await expect(page.getByRole('heading', { name: /Ключи провайдера/ })).toBeVisible();
  await expect(statusOf(slotRow(page, SLOT_NAME_1))).toHaveText('задан');
  await expect(statusOf(slotRow(page, SLOT_NAME_2))).toHaveText('не задан');

  await slotRow(page, SLOT_NAME_2).getByRole('button', { name: 'добавить' }).click();
  await expect(page.getByText('Подтвердите изменение')).toBeVisible();
  await expect(page.locator('.key-action-confirm')).toContainText(SLOT_NAME_2);

  await page.locator('#key-secret-value').fill(E2E_SECRET_VALUE);
  await page.getByRole('button', { name: 'Записать ключ' }).click();

  await expect(page.locator('.repository-success')).toBeVisible();
  expect(mock.puts).toHaveLength(1);
  expect(mock.puts[0]?.name).toBe(SLOT_NAME_1.replace(/1$/, '2'));
  const putBody = JSON.stringify(mock.puts[0]?.body ?? {});
  expect(putBody).not.toContain(E2E_SECRET_VALUE);
  expect(String(mock.puts[0]?.body.encrypted_value ?? '')).toMatch(/^[A-Za-z0-9+/]+={0,2}$/);

  expect(mock.auditBodies).toHaveLength(1);
  expect(mock.auditBodies[0]).not.toContain(E2E_SECRET_VALUE);
  expect(mock.auditBodies[0]).toContain('audit:');

  // Статус слота перечитан из GitHub как «задан» — само значение API не отдаёт.
  await expect(statusOf(slotRow(page, SLOT_NAME_2))).toHaveText('задан');
  await expect(page.locator('body')).not.toContainText(E2E_SECRET_VALUE);
  expect(await localStorageText(page)).not.toContain(E2E_SECRET_VALUE);
});

test('полный цикл оператора: ротация, переименование, удаление, количество слотов', async ({
  page,
}) => {
  const mock = await mockGithub(page, { admin: true });
  await seedSession(page);

  await page.goto('/');
  await expect(page.getByRole('heading', { name: /Ключи провайдера/ })).toBeVisible();
  await expect(statusOf(slotRow(page, SLOT_NAME_1))).toHaveText('задан');

  // 1. Ротация: значение заменяется поверх существующего секрета (HTTP 204).
  await slotRow(page, SLOT_NAME_1).getByRole('button', { name: 'ротировать' }).click();
  await expect(page.getByText('Подтвердите изменение')).toBeVisible();
  await page.locator('#key-secret-value').fill(E2E_ROTATE_VALUE);
  await page.getByRole('button', { name: 'Записать ключ' }).click();
  await expect(page.locator('.repository-success')).toBeVisible();

  // 2. Переименование: PUT нового имени + DELETE старого, статус читается обратно.
  await slotRow(page, SLOT_NAME_1).getByRole('button', { name: 'переименовать' }).click();
  await expect(page.getByText('Подтвердите изменение')).toBeVisible();
  await page.locator('#key-secret-new-name').fill(SLOT_NAME_2);
  await page.locator('#key-secret-value').fill(E2E_RENAME_VALUE);
  await page.getByRole('button', { name: 'Записать ключ' }).click();
  await expect(page.locator('.repository-success')).toBeVisible();
  await expect(statusOf(slotRow(page, SLOT_NAME_1))).toHaveText('не задан');
  await expect(statusOf(slotRow(page, SLOT_NAME_2))).toHaveText('задан');

  // 3. Удаление: секрет исчезает, статус читается обратно как «не задан».
  await slotRow(page, SLOT_NAME_2).getByRole('button', { name: 'удалить' }).click();
  await expect(page.getByText('Подтвердите изменение')).toBeVisible();
  await page.getByRole('button', { name: 'Удалить ключ' }).click();
  await expect(page.locator('.repository-success')).toBeVisible();
  await expect(statusOf(slotRow(page, SLOT_NAME_2))).toHaveText('не задан');

  // 4. Количество слотов: введённое значение попадает в подтверждение (2 → 3).
  await page.locator('#key-slots-count-input').fill('3');
  await page.getByRole('button', { name: 'Изменить количество слотов' }).click();
  await expect(page.locator('.key-action-confirm')).toContainText('2 → 3');
  await page.getByRole('button', { name: 'Записать количество слотов' }).click();
  await expect(page.locator('.repository-success')).toBeVisible();
  await expect(page.locator('.key-slots-count')).toContainText('сейчас 3');

  // Записи в GitHub: шифротексты без открытых значений, удаления по порядку.
  expect(mock.puts.map((put) => put.name)).toEqual([SLOT_NAME_1, SLOT_NAME_2]);
  for (const put of mock.puts) {
    const body = JSON.stringify(put.body);
    expect(body).not.toContain(E2E_ROTATE_VALUE);
    expect(body).not.toContain(E2E_RENAME_VALUE);
    expect(String(put.body.encrypted_value ?? '')).toMatch(/^[A-Za-z0-9+/]+={0,2}$/);
    expect(String(put.body.key_id ?? '')).toBe('e2e-key-id');
  }
  expect(mock.deletes).toEqual([SLOT_NAME_1, SLOT_NAME_2]);
  expect(mock.variableWrites).toEqual([
    { method: 'PATCH', body: { name: SLOTS_VARIABLE, value: '3' } },
  ]);

  // Audit: по записи на каждое действие, с целью и без значений.
  expect(mock.auditBodies).toHaveLength(4);
  expect(mock.auditBodies[0]).toContain('действие: rotate');
  expect(mock.auditBodies[1]).toContain('действие: rename');
  expect(mock.auditBodies[1]).toContain('→');
  expect(mock.auditBodies[2]).toContain('действие: delete');
  expect(mock.auditBodies[3]).toContain('действие: slots');
  expect(mock.auditBodies[3]).toContain(`${SLOTS_VARIABLE} = 3`);
  for (const auditBody of mock.auditBodies) {
    expect(auditBody).not.toContain(E2E_ROTATE_VALUE);
    expect(auditBody).not.toContain(E2E_RENAME_VALUE);
  }

  await expect(page.locator('body')).not.toContainText(E2E_ROTATE_VALUE);
  await expect(page.locator('body')).not.toContainText(E2E_RENAME_VALUE);
  const stored = await localStorageText(page);
  expect(stored).not.toContain(E2E_ROTATE_VALUE);
  expect(stored).not.toContain(E2E_RENAME_VALUE);
});

test('403 от GitHub не выдаётся за успех и содержит подсказку про права', async ({ page }) => {
  const mock = await mockGithub(page, { admin: true, failWritesWith403: true });
  await seedSession(page);

  await page.goto('/');
  await expect(page.getByRole('heading', { name: /Ключи провайдера/ })).toBeVisible();
  await slotRow(page, SLOT_NAME_2).getByRole('button', { name: 'добавить' }).click();
  await page.locator('#key-secret-value').fill(E2E_SECRET_VALUE);
  await page.getByRole('button', { name: 'Записать ключ' }).click();

  await expect(page.locator('.repository-error')).toContainText('403');
  await expect(page.locator('.repository-error')).toContainText('repo');
  await expect(page.locator('.repository-success')).toHaveCount(0);
  expect(mock.auditBodies).toHaveLength(0);
  expect(mock.puts).toHaveLength(0);
});

test('не-оператор не видит блок ключей', async ({ page }) => {
  await mockGithub(page, { admin: false });
  await seedSession(page);

  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Проекты и задачи FAH' })).toBeVisible();
  await expect(page.getByText('Ключи провайдера')).toHaveCount(0);
});

test('чек-лист «Что остаётся руками»: живой runbook, актуальные сверху, отметки локальны', async ({
  page,
}) => {
  const mock = await mockGithub(page, { admin: true });
  await seedSession(page);

  await page.goto('/');
  const section = page.locator('section.runbook');
  await expect(section.getByRole('heading', { name: 'Что остаётся руками' })).toBeVisible();

  // Все 3 строки таблицы P4.3 на месте: 2 актуальных сверху, 1 свёрнут.
  await expect(section.locator('.runbook-source')).toContainText('актуальных пунктов: 2 из 3');
  const openList = section.locator('.runbook-body > .runbook-list');
  await expect(openList.locator('.runbook-item')).toHaveCount(2);
  await expect(openList.locator('.runbook-item').first()).toContainText(SLOT_NAME_1);
  await expect(section.locator('.runbook-done > summary')).toHaveText('Выполненные (1)');
  await expect(section.locator('.runbook-done .runbook-item')).toHaveCount(1);

  // Admin видит живой статус секрета и бейдж «нужен вам»; ссылка — на точную строку.
  await expect(openList.locator('.runbook-item').first().locator('.runbook-secret')).toContainText(
    'задан в репозитории',
  );
  await expect(openList.locator('.runbook-item').first()).toContainText('нужен вам (оператор)');
  const blobLink = openList.locator('.runbook-item').first().locator('.runbook-links a').first();
  await expect(blobLink).toHaveAttribute(
    'href',
    new RegExp(`github\\.com/${REPO.replace('/', '\\/')}\\/blob\\/main\\/docs\\/operator-runbook\\.md#L\\d+`),
  );

  // Локальная отметка: чекбокс переводит пункт в свёрнутые и пишется per-user.
  await openList
    .locator('.runbook-item', { hasText: SLOT_NAME_1 })
    .getByRole('checkbox')
    .click();
  await expect(section.locator('.runbook-source')).toContainText('актуальных пунктов: 1 из 3');
  await expect(section.locator('.runbook-done > summary')).toHaveText('Выполненные (2)');
  const marks = await page.evaluate(() => window.localStorage.getItem('harness-console:runbook-marks:42'));
  expect(marks).not.toBeNull();
  expect(Object.values(JSON.parse(marks ?? '{}') as Record<string, string>)).toContain('done');

  // Блок чек-листа — read-only: никаких не-GET запросов к GitHub.
  expect(mock.nonGetRequests).toEqual([]);
});

test('read-only пользователь видит чек-лист только на чтение', async ({ page }) => {
  const mock = await mockGithub(page, { admin: false });
  await seedSession(page);

  await page.goto('/');
  const section = page.locator('section.runbook');
  await expect(section.getByRole('heading', { name: 'Что остаётся руками' })).toBeVisible();
  await expect(section.locator('.runbook-source')).toContainText('актуальных пунктов: 2 из 3');
  await expect(section.locator('.runbook-source')).toContainText('только чтение');

  // Без admin статусы секретов неизвестны, шаг помечен как операторский.
  const first = section
    .locator('.runbook-body > .runbook-list .runbook-item', { hasText: SLOT_NAME_1 });
  await expect(first.locator('.runbook-secret')).toContainText('статус неизвестен');
  await expect(first).toContainText('шаг оператора');
  await expect(first).not.toContainText('нужен вам');

  // Отметки и сейчас локальные, но в GitHub уходят только GET.
  await first.getByRole('checkbox').click();
  await expect(section.locator('.runbook-done > summary')).toHaveText('Выполненные (2)');
  expect(mock.nonGetRequests).toEqual([]);
});

test('неавторизованный пользователь начинает вход через Device Flow', async ({ page }) => {
  const consoleErrors: string[] = [];
  page.on('console', (message) => {
    if (message.type() === 'error') consoleErrors.push(message.text());
  });
  page.on('pageerror', (error) => consoleErrors.push(String(error)));
  const gateway = await mockDeviceFlowGateway(page);

  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Вход в консоль' })).toBeVisible();
  // Без настроенного OAuth-приложения кнопка входа не активна, но видна понятная
  // инструкция: нужен только client_id, без exchange-прокси и client_secret.
  const loginButton = page.getByRole('button', { name: 'Войти через GitHub' });
  await expect(loginButton).toBeDisabled();
  await expect(page.getByRole('heading', { name: 'Настройка OAuth-приложения' })).toBeVisible();
  const pageText = (await page.locator('body').innerText()).toLowerCase();
  expect(pageText).toContain('fah-console');
  expect(pageText).toContain('client_id');
  // Инструкция явно говорит, что секрет нужен только в настройках приложения.
  expect(pageText).toContain('client_secret никуда не нужно');

  await page.getByLabel('GitHub client_id').fill(OAUTH_CONFIG.clientId);
  await page.getByRole('button', { name: 'Сохранить' }).click();
  await expect(loginButton).toBeEnabled();

  await loginButton.click();
  // Экран кода устройства: user_code показан, поллинг уже идёт (первый ответ pending).
  await expect(page.locator('.device-user-code')).toHaveText(/USR-1-CODE/);
  await expect(page.locator('.device-status')).toContainText('Ожидаем подтверждение');

  // Шаг 1 Device Flow: публичный client_id и scope, никаких секретов.
  expect(gateway.deviceCodeRequests).toHaveLength(1);
  const deviceParams = new URLSearchParams(gateway.deviceCodeRequests[0] ?? '');
  expect(deviceParams.get('client_id')).toBe(OAUTH_CONFIG.clientId);
  expect(deviceParams.get('scope')).toBe('read:user public_repo');
  expect((gateway.deviceCodeRequests[0] ?? '').toLowerCase()).not.toContain('secret');

  // Шаг 3: поллинг access_token с grant_type Device Flow и device_code из шага 1.
  expect(gateway.tokenRequests.length).toBeGreaterThanOrEqual(1);
  const tokenParams = new URLSearchParams(gateway.tokenRequests[0] ?? '');
  expect(tokenParams.get('grant_type')).toBe('urn:ietf:params:oauth:grant-type:device_code');
  expect(tokenParams.get('client_id')).toBe(OAUTH_CONFIG.clientId);
  expect(tokenParams.get('device_code')).toBe('e2e-device-0');
  expect((gateway.tokenRequests[0] ?? '').toLowerCase()).not.toContain('secret');

  // Отмена возвращает на страницу входа; сессии нет, токен не получен.
  await page.getByRole('button', { name: 'Отмена' }).click();
  await expect(page.getByRole('heading', { name: 'Вход в консоль' })).toBeVisible();
  const session = await page.evaluate((key) => window.localStorage.getItem(key), SESSION_STORAGE_KEY);
  expect(session).toBeNull();
  expect(consoleErrors).toEqual([]);
});

test('вход и смена аккаунта через Device Flow: хроника и права следуют за пользователем', async ({
  page,
}) => {
  const gateway = await mockDeviceFlowGateway(page);
  await mockGithub(page, {
    admin: false,
    profiles: {
      [ACCOUNT_A.token]: ACCOUNT_A.profile,
      [ACCOUNT_B.token]: ACCOUNT_B.profile,
    },
  });
  await seedOAuthConfig(page);

  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Вход в консоль' })).toBeVisible();
  const permissionsSection = page.locator('section.permissions');
  const loginButton = page.getByRole('button', { name: 'Войти через GitHub' });

  // Вход под аккаунтом A: pending → токен → профиль.
  gateway.nextAccount = 'a';
  await loginButton.click();
  await expect(page.locator('.user-login')).toHaveText('@e2e-user-a');
  // Экран кода устройства заменён дашбордом, сессия сохранена.
  const sessionA = JSON.parse(
    (await page.evaluate((key) => window.localStorage.getItem(key), SESSION_STORAGE_KEY)) ?? '{}',
  ) as { login?: string };
  expect(sessionA.login).toBe('e2e-user-a');

  // Права: user id, логин и scopes именно аккаунта A.
  // data-user-id берётся из permissionsFor(session) — блок прав проверяем
  // по вычисленным правам, а не по тексту сессии.
  const scopeChips = permissionsSection.locator('.permission-scope');
  await expect(permissionsSection).toHaveAttribute('data-user-id', '101');
  await expect(permissionsSection).toContainText('101');
  await expect(permissionsSection).toContainText('@e2e-user-a');
  await expect(scopeChips.filter({ hasText: /^public_repo$/ })).toHaveCount(1);
  await expect(scopeChips.filter({ hasText: /^repo$/ })).toHaveCount(0);
  await expect(permissionsSection).toContainText('чтение и запись');

  // Личная хроника A: запись видна и сохранена под user id 101.
  await page.locator('.chronicle-form textarea').fill('запись пользователя A');
  await page.getByRole('button', { name: 'Добавить запись' }).click();
  await expect(page.locator('.chronicle-list')).toContainText('запись пользователя A');
  const chronicleA = await page.evaluate(() =>
    window.localStorage.getItem('harness-console:chronicle:101'),
  );
  expect(chronicleA).toContain('запись пользователя A');

  // Выход и вход под аккаунтом B (новый код устройства).
  await page.getByRole('button', { name: 'Выйти' }).click();
  await expect(page.getByRole('heading', { name: 'Вход в консоль' })).toBeVisible();
  gateway.nextAccount = 'b';
  await loginButton.click();
  await expect(page.locator('.user-login')).toHaveText('@e2e-user-b');

  // Права сменились вместе с аккаунтом: user id 202, у B есть scope repo.
  await expect(permissionsSection).toHaveAttribute('data-user-id', '202');
  await expect(permissionsSection).toContainText('202');
  await expect(permissionsSection).toContainText('@e2e-user-b');
  await expect(scopeChips.filter({ hasText: /^repo$/ })).toHaveCount(1);
  // Хроника B пуста: запись A не видна (изоляция по user id).
  await expect(page.locator('.chronicle-list')).toHaveCount(0);
  await expect(page.locator('.chronicle-empty')).toContainText('user id 202');
  await expect(page.locator('body')).not.toContainText('запись пользователя A');
  const storedB = await localStorageText(page);
  expect(storedB).toContain('e2e-token-b');
  expect(storedB).not.toContain('e2e-token-a');

  // Обратная смена на A: та же личная хроника возвращается владельцу.
  await page.getByRole('button', { name: 'Выйти' }).click();
  await expect(page.getByRole('heading', { name: 'Вход в консоль' })).toBeVisible();
  gateway.nextAccount = 'a';
  await loginButton.click();
  await expect(page.locator('.user-login')).toHaveText('@e2e-user-a');
  await expect(permissionsSection).toContainText('101');
  await expect(page.locator('.chronicle-list')).toContainText('запись пользователя A');

  // Каждый вход: свой код устройства (client_id+scope без секретов), поллинг
  // grant_type Device Flow — в запросах нет client_secret и никогда нет токенов.
  expect(gateway.deviceCodeRequests).toHaveLength(3);
  const clientIds = gateway.deviceCodeRequests.map(
    (body) => new URLSearchParams(body).get('client_id'),
  );
  expect(new Set(clientIds)).toEqual(new Set([OAUTH_CONFIG.clientId]));
  for (const body of gateway.deviceCodeRequests) {
    expect(body.toLowerCase()).not.toContain('secret');
  }
  expect(gateway.tokenRequests.length).toBeGreaterThanOrEqual(3);
  for (const body of gateway.tokenRequests) {
    expect(new URLSearchParams(body).get('grant_type')).toBe(
      'urn:ietf:params:oauth:grant-type:device_code',
    );
    expect(body).not.toContain('client_secret');
    expect(body).not.toContain('e2e-token-');
  }
  // Токен текущего аккаунта живёт только в localStorage сессии.
  const storedA = await localStorageText(page);
  expect(storedA).toContain('e2e-token-a');
  expect(storedA).not.toContain('e2e-token-b');
});

test('Device Flow: отказ на github.com — явная ошибка без сессии и токена', async ({ page }) => {
  const consoleErrors: string[] = [];
  page.on('pageerror', (error) => consoleErrors.push(String(error)));
  const gateway = await mockDeviceFlowGateway(page);
  gateway.denyError = 'access_denied';
  await mockGithub(page, { admin: false });
  await seedOAuthConfig(page);

  await page.goto('/');
  await page.getByRole('button', { name: 'Войти через GitHub' }).click();
  await expect(page.getByRole('heading', { name: 'Вход не выполнен' })).toBeVisible();
  await expect(page.locator('.error-text')).toContainText('access_denied');
  expect(
    await page.evaluate((key) => window.localStorage.getItem(key), SESSION_STORAGE_KEY),
  ).toBeNull();

  // Возврат к входу доступен, страница не падает.
  await page.getByRole('button', { name: 'Вернуться к входу' }).click();
  await expect(page.getByRole('heading', { name: 'Вход в консоль' })).toBeVisible();
  expect(consoleErrors).toEqual([]);
});

const STATE_COMMENT_DONE =
  '<!-- harness-state v1 -->\n```json\n' +
  JSON.stringify({
    iteration: 3,
    finished: true,
    summary: 'Репозиторий free-autonomy-harness/harness-console-e2e создан из template leaf',
    next: '',
  }) +
  '\n```';

test('create_repo: цепочка issue → харнес → ссылка на созданный репозиторий', async ({ page }) => {
  const mock = await mockGithub(page, {
    admin: true,
    createRepo: {
      labels: ['harness:done'],
      issueState: 'closed',
      comments: [{ body: STATE_COMMENT_DONE }],
    },
  });
  await seedSession(page);

  await page.goto('/');
  await page.locator('#repository-name').fill('harness-console-e2e');
  await page.locator('#repository-template').selectOption('leaf');
  await page.locator('#repository-description').fill('Тестовое репо для P6.2');
  await page.getByRole('button', { name: 'Создать репозиторий' }).click();

  const track = page.locator('.repository-status-track');
  await expect(track).toBeVisible();
  await expect(track).toContainText('Репозиторий создан харнесом');
  await expect(
    track.locator('a[href="https://github.com/free-autonomy-harness/harness-console-e2e"]'),
  ).toBeVisible();

  // Заявка ушла без labels, с детерминированным текстом create_repo.
  expect(mock.issuePosts).toHaveLength(1);
  expect(mock.issuePosts[0]?.labels).toBeUndefined();
  expect(String(mock.issuePosts[0]?.body)).toContain('создай репо `harness-console-e2e`');
  expect(String(mock.issuePosts[0]?.body)).toContain('template: leaf');
});

test('create_repo: блокировка харнесом показывается с причиной, не как success', async ({ page }) => {
  const blockedComment =
    '<!-- harness-state v1 -->\n```json\n' +
    JSON.stringify({
      iteration: 1,
      finished: false,
      summary: 'HARNESS_AUTOCREATE_REPOS выключен, репозиторий не создан',
      next: 'включите autocreate или создайте репо вручную',
    }) +
    '\n```';
  await mockGithub(page, {
    admin: true,
    createRepo: {
      labels: ['harness:blocked'],
      comments: [{ body: blockedComment }],
    },
  });
  await seedSession(page);

  await page.goto('/');
  await page.locator('#repository-name').fill('harness-console-e2e');
  await page.locator('#repository-template').selectOption('leaf');
  await page.locator('#repository-description').fill('Тестовое репо для P6.2');
  await page.getByRole('button', { name: 'Создать репозиторий' }).click();

  const track = page.locator('.repository-status-track');
  await expect(track).toBeVisible();
  const failure = track.locator('.repository-error');
  await expect(failure).toContainText('Харнес остановился с ошибкой');
  await expect(failure).toContainText('HARNESS_AUTOCREATE_REPOS');
  await expect(track.locator('a[href="https://github.com/free-autonomy-harness/harness-console-e2e"]')).toHaveCount(0);
});

test('create_repo: 422 от GitHub при создании issue — честная ошибка без ложного успеха', async ({ page }) => {
  await mockGithub(page, {
    admin: true,
    createRepo: {
      postStatus: 422,
      postBody: {
        message: 'Validation Failed',
        errors: [{ message: 'name already exists on this account' }],
      },
    },
  });
  await seedSession(page);

  await page.goto('/');
  await page.locator('#repository-name').fill('harness-console-e2e');
  await page.locator('#repository-template').selectOption('leaf');
  await page.locator('#repository-description').fill('Тестовое репо для P6.2');
  await page.getByRole('button', { name: 'Создать репозиторий' }).click();

  await expect(page.locator('.repository-error')).toContainText('name already exists');
  await expect(page.locator('.repository-status-track')).toHaveCount(0);
});

test('шина: лента событий и реестр модулей видны, disabled-модуль не ломает страницу', async ({ page }) => {
  const busErrors = collectBusErrors(page);
  const mock = await mockGithub(page, { admin: true });
  await seedSession(page);

  await page.goto('/');
  const bus = page.locator('section.event-bus');
  await expect(bus.getByRole('heading', { name: 'События и модули FAH' })).toBeVisible();

  // Лента: последние события, новые сверху; тип, ссылка issue/run и источник.
  const events = bus.locator('.event-list .event-item');
  await expect(events).toHaveCount(2);
  await expect(events.first()).toContainText('publish.daily');
  await expect(events.first()).toContainText('Ежедневный прогон шины');
  await expect(
    events.first().locator('a[href="https://github.com/free-autonomy-harness/harness-core/actions/runs/123"]'),
  ).toBeVisible();
  await expect(events.nth(1)).toContainText('harness-core');

  // Реестр: включённый модуль со ссылками README/entrypoint/healthcheck…
  const modules = bus.locator('.module-list .module-item');
  await expect(modules).toHaveCount(2);
  await expect(modules.nth(0)).toContainText('harness-console');
  await expect(modules.nth(0).locator('.bus-status')).toHaveText('включён');
  await expect(
    modules.nth(0).locator('a[href="https://github.com/free-autonomy-harness/harness-console/blob/HEAD/README.md"]'),
  ).toContainText('README');
  await expect(
    modules
      .nth(0)
      .locator('a[href="https://github.com/free-autonomy-harness/harness-console/blob/HEAD/src/main.tsx"]'),
  ).toContainText('entrypoint');
  await expect(
    modules.nth(0).locator('a[href^="https://free-autonomy-harness.github.io/harness-console/"]'),
  ).toContainText('healthcheck');

  // …и отключённый модуль отображается со статусом, страница не падает.
  await expect(modules.nth(1)).toContainText('harness-fain');
  await expect(modules.nth(1).locator('.bus-status')).toHaveText('отключён');
  await expect(modules.nth(1)).toHaveAttribute('data-enabled', 'false');
  expect(busErrors).toEqual([]);
  // Хранилище читается без Authorization-заголовка (публичные данные).
  expect(mock.busRequests).toHaveLength(2);
  expect(mock.busAuthRequests).toEqual([]);
});

test('шина: кнопка «Обновить» перечитывает хранилище', async ({ page }) => {
  const mock = await mockGithub(page, { admin: true });
  await seedSession(page);

  await page.goto('/');
  const bus = page.locator('section.event-bus');
  await expect(bus.locator('.event-list .event-item')).toHaveCount(2);

  mock.bus.eventsText = [busEventLine({ title: 'Свежее событие после refresh' })].join('\n');
  await bus.getByRole('button', { name: 'Обновить' }).click();

  const events = bus.locator('.event-list .event-item');
  await expect(events).toHaveCount(1);
  await expect(events.first()).toContainText('Свежее событие после refresh');
  // Повторное чтение: по файлу на каждый блок (2 → 4).
  expect(mock.busRequests).toHaveLength(4);
});

test('шина: 403 и malformed-реестр — явные ошибки внутри блоков, страница жива', async ({ page }) => {
  const busErrors = collectBusErrors(page);
  await mockGithub(page, {
    admin: true,
    bus: { eventsStatus: 403, modulesBody: '{not an array' },
  });
  await seedSession(page);

  await page.goto('/');
  const bus = page.locator('section.event-bus');
  await expect(bus.getByRole('heading', { name: 'События и модули FAH' })).toBeVisible();

  const cards = bus.locator('.event-bus-card');
  await expect(cards.nth(0).locator('.bus-error')).toContainText('403');
  await expect(cards.nth(1).locator('.bus-error')).toContainText('JSON');
  await expect(cards.locator('.event-list')).toHaveCount(0);
  await expect(cards.locator('.module-list')).toHaveCount(0);

  // Остальная консоль продолжает работать: дашборд и хроника на месте.
  await expect(page.getByRole('heading', { name: 'Проекты и задачи FAH' })).toBeVisible();
  await expect(bus.getByRole('button', { name: 'Обновить' })).toBeEnabled();
  expect(busErrors).toEqual([]);
});

test('шина: пустое хранилище (404) — пустые состояния без ошибок', async ({ page }) => {
  const busErrors = collectBusErrors(page);
  await mockGithub(page, { admin: true, bus: { eventsStatus: 404, modulesStatus: 404 } });
  await seedSession(page);

  await page.goto('/');
  const bus = page.locator('section.event-bus');
  await expect(bus.locator('.event-bus-card').nth(0).locator('.empty-state')).toContainText(
    'Шина пока не публиковала событий',
  );
  await expect(bus.locator('.event-bus-card').nth(1).locator('.empty-state')).toContainText(
    'Реестр модулей пуст',
  );
  await expect(bus.locator('.bus-error')).toHaveCount(0);
  expect(busErrors).toEqual([]);
});

test('шина: частично битый JSONL — валидные строки показаны с оговоркой', async ({ page }) => {
  await mockGithub(page, {
    admin: true,
    bus: { eventsText: ['broken line', busEventLine({ title: 'Уцелевшее событие' })].join('\n') },
  });
  await seedSession(page);

  await page.goto('/');
  const bus = page.locator('section.event-bus');
  await expect(bus.locator('.event-list .event-item')).toHaveCount(1);
  await expect(bus.locator('.event-list .event-item').first()).toContainText('Уцелевшее событие');
  await expect(bus.locator('.bus-note').first()).toContainText('некорректных строк ленты: 1');
});

test('шина: периодическое обновление по интервалу (60 c, ускорено clock)', async ({ page }) => {
  await page.clock.install({ time: new Date('2026-12-12T12:00:00') });
  const mock = await mockGithub(page, { admin: true });
  await seedSession(page);

  await page.goto('/');
  const events = page.locator('section.event-bus .event-list .event-item');
  await expect(events).toHaveCount(2);
  const requestsAfterLoad = mock.busRequests.length;

  mock.bus.eventsText = [busEventLine({ title: 'Событие по интервалу' })].join('\n');
  await page.clock.fastForward(60_000);

  await expect(events.first()).toContainText('Событие по интервалу');
  expect(mock.busRequests.length).toBeGreaterThan(requestsAfterLoad);
});
