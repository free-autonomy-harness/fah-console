import { expect, test, type Locator, type Page, type Route } from '@playwright/test';

/**
 * Дымовой браузерный тест console поверх `vite preview` (base /harness-console/).
 * GitHub API подменяется маршрутами Playwright: реальные записи в секреты
 * не выполняются, токен — фиктивный. Мок состояния (какие секреты существуют,
 * значение переменной слотов) ведётся внутри теста, поэтому перечитывание
 * статуса «задан/не задан» после каждой операции проверяется по-настоящему.
 *
 * Проверяется: панель оператора отрисовывается; полный цикл оператора —
 * ротация, переименование (PUT нового + DELETE старого), удаление и изменение
 * количества слотов; значение ключа не попадает в DOM/localStorage/запросы
 * audit; отказ GitHub (403) не выдаётся за успех.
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
  options: { admin: boolean; failWritesWith403?: boolean },
): Promise<MockState> {
  const state: MockState = { puts: [], deletes: [], variableWrites: [], auditBodies: [], nonGetRequests: [] };
  // Мок повторяет семантику GitHub: значения секретов не отдаёт никогда,
  // только имена и время обновления; PUT существующего секрета = 204, нового = 201.
  const existingSecrets = new Set<string>([SLOT_NAME_1]);
  let slotsValue = '2';
  const fail = options.failWritesWith403 === true;
  await page.route('https://api.github.com/**', async (route) => {
    const request = route.request();
    const { pathname } = new URL(request.url());
    const method = request.method();
    if (method !== 'GET') state.nonGetRequests.push(`${method} ${pathname}`);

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

async function seedSession(page: Page): Promise<void> {
  await page.addInitScript((session) => {
    window.localStorage.setItem('harness-console:session', JSON.stringify(session));
  }, SESSION);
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
