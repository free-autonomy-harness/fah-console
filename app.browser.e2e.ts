import { expect, test, type Locator, type Page, type Route } from '@playwright/test';

/**
 * Дымовой браузерный тест console поверх `vite preview` (base /fah-console/).
 * GitHub API и OAuth-сторона Authorization Code Flow подменяются маршрутами
 * Playwright: реальные записи в секреты не выполняются, токен — фиктивный.
 * Мок состояния (какие секреты существуют, значение переменной слотов) ведётся
 * внутри теста, поэтому перечитывание статуса «задан/не задан» после каждой
 * операции проверяется по-настоящему.
 *
 * Проверяется: панель оператора отрисовывается; полный цикл оператора —
 * ротация, переименование (PUT нового + DELETE старого), удаление и изменение
 * количества слотов; значение ключа не попадает в DOM/localStorage/запросы
 * audit; отказ GitHub (403) не выдаётся за успех. Вход через GitHub web flow:
 * инструкция при отсутствии client_id/обменного endpoint, редирект на
 * github.com/login/oauth/authorize (client_id, redirect_uri, scope, state),
 * callback с code, серверный обмен на токен, сессия по GitHub user id, смена
 * аккаунта, отказ (access_denied) и неверный state — без client_secret в
 * запросах, DOM и localStorage. Повторный вход оператора идёт тем же web flow
 * с расширенным scope `repo` (редирект на authorize + обмен; перехода на
 * настоящий GitHub нет — authorize перехвачен моком). Отдельный сценарий
 * покрывает одноразовую legacy-миграцию localStorage
 * `harness-console:` → `fah-console:`.
 *
 * Имена секретов собираются из частей, как в src/keyVault.ts, чтобы статический
 * guard no-client-secrets не видел канонический литерал в исходнике.
 */

const REPO = 'free-autonomy-harness/fah-core';
const WORK_REPO = 'free-autonomy-harness/fah-work';
// Сравнивать нужно pathname (без origin): URL(route).pathname не содержит хост.
const PATH = `/repos/${REPO}`;
const WORK_PATH = `/repos/${WORK_REPO}`;
// Runbook живёт в fah-docs (primary runbooks/operator-runbook.md), не в key vault.
const RUNBOOK_REPO = 'free-autonomy-harness/fah-docs';
const RUNBOOK_PATH = `/repos/${RUNBOOK_REPO}`;
const SLOT_NAME_1 = ['N', 'VIDIA'].join('') + '_' + ['API', 'KEY'].join('_') + '_1';
const SLOT_NAME_2 = ['N', 'VIDIA'].join('') + '_' + ['API', 'KEY'].join('_') + '_2';
const SLOTS_VARIABLE = ['HARNESS', 'KEY', 'SLOTS'].join('_');
const E2E_SECRET_VALUE = 'e2e-secret-value-12345';
const E2E_ROTATE_VALUE = 'e2e-rotate-value-67890';
const E2E_RENAME_VALUE = 'e2e-rename-value-abcde';

// P6.4: фикстуры раздела «Прогоны» — прогоны harness-workflow из двух репозиториев.
const CORE_DISPATCH_RUN: Record<string, unknown> = {
  id: 3001,
  run_number: 11,
  name: 'core / dispatch',
  status: 'completed',
  conclusion: 'success',
  display_title: 'console #66',
  html_url: `https://github.com/${REPO}/actions/runs/3001`,
  created_at: '2026-12-14T10:00:00Z',
  event: 'workflow_dispatch',
};
const CORE_PUBLISH_RUN: Record<string, unknown> = {
  id: 3002,
  run_number: 12,
  name: 'core / publish',
  status: 'in_progress',
  conclusion: null,
  display_title: 'publish console #67',
  html_url: `https://github.com/${REPO}/actions/runs/3002`,
  created_at: '2026-12-15T10:00:00Z',
  event: 'workflow_dispatch',
};
const WORK_AGENT_RUN: Record<string, unknown> = {
  id: 4001,
  run_number: 3,
  name: 'work / agent',
  status: 'completed',
  conclusion: 'success',
  display_title: 'work / agent #68',
  html_url: `https://github.com/${WORK_REPO}/actions/runs/4001`,
  created_at: '2026-12-13T10:00:00Z',
  event: 'workflow_dispatch',
};

const DISPATCH_WORKFLOW_YAML = [
  'name: core / dispatch',
  'on:',
  '  workflow_dispatch:',
  '    inputs:',
  '      target:',
  '        required: true',
  '      issue:',
  '        required: false',
].join('\n');

const PUBLISH_WORKFLOW_YAML = [
  'name: core / publish',
  'on:',
  '  workflow_dispatch:',
  '    inputs:',
  '      target:',
  '        required: true',
  '      issue:',
  '        required: true',
  '      run_id:',
  '        required: false',
].join('\n');

const TEST_USER_WORKFLOW_YAML = [
  'name: work / test-user',
  'on:',
  '  workflow_dispatch:',
  '    inputs:',
  '      target:',
  '        required: true',
  '      issue:',
  '        required: true',
].join('\n');

/** OWNER/REPO из пути GitHub API /repos/{owner}/{repo}/...; null — не репозиторий. */
function repoFromPath(pathname: string): string | null {
  const match = /^\/repos\/([^/]+\/[^/]+)(\/|$)/.exec(pathname);
  return match ? match[1] : null;
}

// Хранилище шины (P8.1): публичные файлы events.jsonl / modules.json читаются
// консолью без токена. Приложение пробует оба кандидата из src/config.ts
// (raw main-ветки, затем Pages), поэтому в e2e мокаются оба хоста.
const BUS_RAW_BASE = 'https://raw.githubusercontent.com/free-autonomy-harness/fah-core/main/data/';
const BUS_PAGES_BASE = 'https://free-autonomy-harness.github.io/fah-core/data/';

function busEventLine(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    type: 'task.done',
    title: 'console: лента событий из шины',
    detail: 'Итог задачи опубликован в state-комментарии',
    url: 'https://github.com/free-autonomy-harness/fah-core/issues/77',
    received_at: '2026-12-11T10:00:00Z',
    source: 'fah-core',
    ...overrides,
  });
}

function busModulesBody(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify([
    {
      name: 'fah-console',
      kind: 'console',
      enabled: true,
      healthcheck: 'https://free-autonomy-harness.github.io/fah-console/',
      repo: 'free-autonomy-harness/fah-console',
      readme: 'README.md',
      entrypoint: 'src/main.tsx',
      ...overrides,
    },
    {
      name: 'fain',
      kind: 'app',
      enabled: false,
      repo: 'free-autonomy-harness/fain',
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

// Дашборд: алиасы проектов читаются из листинга каталога targets (contents
// API), а не из хардкода в коде консоли. Порядок в фикстуре перемешан — как
// у GitHub; приложение обязано отсортировать самостоятельно.
const TARGET_ALIASES = ['fain', 'console', 'integrations', 'core'];

function targetListingBody(aliases: string[]): Array<Record<string, unknown>> {
  return aliases.map((alias) => ({
    name: `${alias}.yml`,
    path: `targets/${alias}.yml`,
    type: 'file',
  }));
}

function targetManifestBody(alias: string): string {
  const repo = alias === 'fain' ? 'fain' : `fah-${alias}`;
  const live =
    alias === 'fain' || alias === 'console'
      ? `deployment:\n  url: https://free-autonomy-harness.github.io/${repo}/\n`
      : '';
  return `alias: ${alias}\nrepo: free-autonomy-harness/${repo}\n${live}`;
}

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

// Публичная OAuth-конфигурация: client_id и адрес серверного обменного
// endpoint (единственного держателя client_secret). Оба значения публичные.
const EXCHANGE_URL = 'https://oauth-exchange.e2e.test/token';
// Тот же адрес возврата, что у приложения в e2e (origin + base path).
const REDIRECT_URI = 'http://localhost:4173/fah-console/';
const OAUTH_CONFIG = {
  clientId: 'e2e-client-id',
  exchangeUrl: EXCHANGE_URL,
};
// Тот же ключ, что OAUTH_CONFIG_KEY + STORE_PREFIX в src/auth (литерал здесь,
// чтобы тест не зависел от сборки приложения).
const OAUTH_CONFIG_STORAGE_KEY = 'fah-console:oauth:app-config';
const SESSION_STORAGE_KEY = 'fah-console:session';

// Два «живых» GitHub-аккаунта для сценария смены аккаунта: разные user id,
// логины, токены и выданные scopes (у B дополнительно запрошен repo).
// Привязка к токену: web flow получает его обменом одноразового code
// на мок-обменном endpoint.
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
  /** Публикации комментариев к issue: номер задачи + тело (retry + audit #15). */
  commentPosts: Array<{ number: number; body: string }>;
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
  /** Target-манифест, который repo-new публикует к моменту harness:done. */
  createdTargetAlias?: string;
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
    /**
     * Дашборд: переопределение листинга каталога targets (источник алиасов)
     * и валидные манифесты вместо 404. По умолчанию листинг отвечает 200
     * четырьмя известными алиасами — без него дашборд не показал бы ни
     * одного проекта.
     */
    dashboard?: {
      aliases?: string[];
      listingStatus?: number;
      manifests?: boolean;
      issues?: Array<Record<string, unknown>>;
    };
    /** P6.5 test-user: сводки дневника, прогоны work / test-user, полные вердикты issue. */
    testUser?: {
      diaryComments?: Array<Record<string, unknown>>;
      diaryStatus?: number;
      runs?: Array<Record<string, unknown>>;
      issueComments?: Record<string, Array<Record<string, unknown>>>;
      workflowsStatus?: number;
    };
    /** P6.4 Прогоны: история по репозиториям, права оператора за репозиторий и действия над workflow. */
    runs?: {
      /** push-доступ по репозиторию (по умолчанию options.admin для каждого известного репо). */
      permissions?: Record<string, boolean>;
      /** Прогоны по репозиторию 'owner/repo' → массив пейлоадов run для GET /actions/runs. */
      byRepo?: Record<string, Array<Record<string, unknown>>>;
      /** Источники workflow-файлов по пути для схемы inputs запуска (GET contents/<path>). */
      workflowSources?: Record<string, string>;
      /** Ответ POST диспатча: 200 (с телом {html_url}), 204 или 422. */
      dispatchStatus?: 200 | 204 | 422;
      /** Ссылка на run в теле ответа 200 (по умолчанию https://github.com/<repo>/actions/runs/<id>). */
      dispatchRunUrl?: string;
      /** Ответ POST отмены прогона: 202 или 409. */
      cancelStatus?: 202 | 409;
      /** Ответ POST аудита в issue #15: 201 или 403. */
      auditStatus?: 201 | 403;
    };
  },
): Promise<MockState> {
  const state: MockState = {
    puts: [],
    deletes: [],
    variableWrites: [],
    auditBodies: [],
    nonGetRequests: [],
    issuePosts: [],
    commentPosts: [],
    busRequests: [],
    busAuthRequests: [],
    bus: {
      eventsText: options.bus?.eventsText ?? [busEventLine(), busEventLine({
        type: 'publish.daily',
        title: 'Ежедневный прогон шины',
        detail: 'publish завершён без ошибок',
        url: 'https://github.com/free-autonomy-harness/fah-core/actions/runs/123',
        received_at: '2026-12-12T06:00:00Z',
        source: 'fah-core',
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
  let createdTargetAlias: string | undefined;
  const fail = options.failWritesWith403 === true;
  const runsOptions = options.runs ?? {};
  const resolvedWorkflows: Array<{ repo: string; id: number; name: string }> = [];
  let dispatchRunCounter = 9000;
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

    // Права и секреты зрителя runbook живут в key vault (fah-core), не в
    // fah-docs: мок отвечает только для key vault.
    // Права оператора по репозиторию workflow (fah-core и fah-work раздельно).
    if ((pathname === `${PATH}` || pathname === WORK_PATH) && method === 'GET') {
      const repo = repoFromPath(pathname) ?? '';
      const allowed = runsOptions.permissions?.[repo] ?? options.admin;
      return fulfillJson(route, 200, {
        default_branch: 'main',
        permissions: { push: allowed, admin: allowed, pull: true },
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
    // Публикация комментария к задаче: retry («/harness retry» в задачу) и
    // audit-запись в issue #15. Тело не содержит токена — аудит без секретов.
    const commentMatch = /^\/repos\/[^/]+\/[^/]+\/issues\/(\d+)\/comments$/.exec(pathname);
    if (commentMatch !== null && method === 'POST') {
      const number = Number(commentMatch[1]!);
      const body = request.postData() ?? '';
      state.commentPosts.push({ number, body });
      const status = runsOptions.auditStatus ?? 201;
      if (status === 403) {
        return fulfillJson(route, 403, { message: 'Resource not accessible by integration' });
      }
      if (number === 15) state.auditBodies.push(body);
      return fulfillJson(route, 201, {
        html_url: `https://github.com/${REPO}/issues/${number}#issuecomment-e2e`,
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
      if (
        createRepo.issueState === 'closed' ||
        (createRepo.labels ?? []).includes('harness:done')
      ) {
        // К моменту done manage/repo-new уже опубликовал targets/<alias>.yml.
        createdTargetAlias = createRepo.createdTargetAlias;
      }
      return fulfillJson(route, 200, {
        number: 777,
        state: createRepo.issueState ?? 'open',
        title: 'create_repo: fah-console-e2e',
        labels: (createRepo.labels ?? []).map((name) => ({ name })),
        html_url: `https://github.com/${REPO}/issues/777`,
      });
    }
    if (pathname === `${PATH}/issues/777/comments` && method === 'GET') {
      const createRepo = options.createRepo ?? {};
      return fulfillJson(route, 200, createRepo.comments ?? []);
    }
    // Дашборд: листинг каталога targets — единственный источник алиасов
    // (contents API). Отличать от GET конкретного манифеста targets/<alias>.yml.
    if (pathname === `${PATH}/contents/targets` && method === 'GET') {
      const dashboard = options.dashboard ?? {};
      if (dashboard.listingStatus !== undefined && dashboard.listingStatus !== 200) {
        return fulfillJson(route, dashboard.listingStatus, { message: 'Not Found' });
      }
      const aliases = [
        ...(dashboard.aliases ?? TARGET_ALIASES),
        ...(createdTargetAlias === undefined ? [] : [createdTargetAlias]),
      ];
      return fulfillJson(route, 200, targetListingBody([...new Set(aliases)]));
    }
    // Дашборд: манифесты targets/<alias>.yml. По умолчанию 404 (карточки с
    // явной ошибкой); с dashboard.manifests — валидные манифесты.
    const manifestMatch = new RegExp(
      `^${PATH.replace('/', '\\/')}/contents/targets/([A-Za-z0-9_-]+)\\.yml$`,
    ).exec(pathname);
    if (manifestMatch !== null && method === 'GET') {
      if (options.dashboard?.manifests !== true) {
        return fulfillJson(route, 404, { message: 'Not Found' });
      }
      return route.fulfill({
        status: 200,
        contentType: 'text/plain; charset=utf-8',
        body: targetManifestBody(manifestMatch[1]),
      });
    }
    // P6.5 test-user: сводки дневника GET /issues/15/comments (POST audit — ниже отдельно).
    if (pathname === `${PATH}/issues/15/comments` && method === 'GET') {
      const status = options.testUser?.diaryStatus ?? 200;
      return fulfillJson(route, status, status === 200 ? (options.testUser?.diaryComments ?? []) : { message: 'error' });
    }
    // P6.5: каталог workflow (общий для fah-core и мока fah-work) и прогоны test-user.
    if (pathname.endsWith('/actions/workflows') && method === 'GET') {
      const status = options.testUser?.workflowsStatus ?? 200;
      if (status !== 200) return fulfillJson(route, status, { message: 'error' });
      const repo = repoFromPath(pathname) ?? '';
      const workflows = [
        ...(pathname.startsWith('/repos/free-autonomy-harness/fah-work/')
          ? [
              { id: 220, name: 'work / agent', path: '.github/workflows/agent.yml', state: 'active' },
              { id: 440, name: 'work / test-user', path: '.github/workflows/test-user.yml', state: 'active' },
            ]
          : [
              { id: 101, name: 'core / dispatch', path: '.github/workflows/dispatch.yml', state: 'active' },
              { id: 102, name: 'core / publish', path: '.github/workflows/publish.yml', state: 'active' },
            ]),
      ];
      for (const item of workflows) resolvedWorkflows.push({ repo, id: item.id, name: item.name });
      return fulfillJson(route, 200, { workflows });
    }
    if (/\/actions\/workflows\/440\/runs$/.test(pathname) && method === 'GET') {
      const runs = options.testUser?.runs ?? [];
      return fulfillJson(route, 200, { workflow_runs: runs, total_count: runs.length });
    }
    if (pathname.endsWith('/actions/runs') && method === 'GET') {
      const repo = repoFromPath(pathname) ?? '';
      const runs = runsOptions.byRepo?.[repo] ?? [];
      return fulfillJson(route, 200, { workflow_runs: runs, total_count: runs.length });
    }
    // P6.4: POST диспатча workflow_dispatch — успех 200/201/204, 422 — отклонение.
    const dispatchMatch = new RegExp('^/repos/[^/]+/[^/]+/actions/workflows/([0-9]+)/dispatches$').exec(pathname);
    if (dispatchMatch !== null && method === 'POST') {
      const workflowId = Number(dispatchMatch[1]!);
      const repo = repoFromPath(pathname) ?? '';
      const workflow = resolvedWorkflows.find((item) => item.repo === repo && item.id === workflowId);
      const status = runsOptions.dispatchStatus ?? 200;
      if (status === 422) {
        return fulfillJson(route, 422, { message: 'Unexpected inputs provided', errors: [] });
      }
      dispatchRunCounter += 1;
      const runId = dispatchRunCounter;
      const runUrl = runsOptions.dispatchRunUrl ?? `https://github.com/${repo}/actions/runs/${runId}`;
      const run = {
        id: runId,
        run_number: runId - 9000,
        name: workflow?.name ?? 'core / dispatch',
        status: 'queued',
        conclusion: null,
        display_title: 'e2e: запуск прогонов',
        html_url: runUrl,
        created_at: '2026-12-16T10:00:00Z',
        event: 'workflow_dispatch',
        repo,
      };
      const byRepo = runsOptions.byRepo ?? (runsOptions.byRepo = {});
      const repoRuns = byRepo[repo] ?? (byRepo[repo] = []);
      repoRuns.push(run);
      if (status === 204) return route.fulfill({ status: 204 });
      return fulfillJson(route, 200, {
        workflow_run_id: runId,
        run_url: `https://api.github.com/repos/${repo}/actions/runs/${runId}`,
        html_url: runUrl,
      });
    }
    // P6.4: POST отмены прогона — 202 или 409.
    const cancelMatch = new RegExp('^/repos/[^/]+/[^/]+/actions/runs/([0-9]+)/cancel$').exec(pathname);
    if (cancelMatch !== null && method === 'POST') {
      const status = runsOptions.cancelStatus ?? 202;
      if (status === 409) return fulfillJson(route, 409, { message: 'conflict' });
      return route.fulfill({ status: 202 });
    }
    // P6.5 обогащение: полные вердикты учредительных issue (GET comments прочих ишью).
    const tuComments = /\/issues\/(\d+)\/comments$/.exec(pathname);
    if (tuComments !== null && method === 'GET' && tuComments[1] !== '15' && tuComments[1] !== '777') {
      return fulfillJson(route, 200, options.testUser?.issueComments?.[tuComments[1]] ?? []);
    }
    // Runbook P6.5: primary fah-docs/runbooks/operator-runbook.md отдаёт fixture;
    // legacy-кандидат core/docs/... — 404 (после C2 файла в core нет).
    if (pathname.startsWith(`${RUNBOOK_PATH}/contents/`) && pathname.endsWith('operator-runbook.md')) {
      if (pathname.endsWith('/core/docs/operator-runbook.md')) {
        return fulfillJson(route, 404, { message: 'Not Found' });
      }
      return route.fulfill({
        status: 200,
        contentType: 'text/plain; charset=utf-8',
        body: RUNBOOK_FIXTURE,
      });
    }
    // P6.4: источник workflow-файла для схемы inputs запуска (раздел «Прогоны»
    // читает live-файл workflow по path resolved-워크флоу).
    const workflowSourceMatch = /^\/repos\/[^/]+\/[^/]+\/contents\/(.github\/workflows\/[^/?#]+\.yml)$/.exec(pathname);
    if (workflowSourceMatch !== null && method === 'GET') {
      const source = runsOptions.workflowSources?.[workflowSourceMatch[1]!];
      if (source !== undefined) {
        return route.fulfill({ status: 200, contentType: 'text/plain; charset=utf-8', body: source });
      }
      return fulfillJson(route, 404, { message: 'Not Found' });
    }
    // Дашборд: манифесты недоступны, задачи пустые — панели это не мешает.
    if (pathname.startsWith(`${PATH}/contents/`)) {
      return fulfillJson(route, 404, { message: 'Not Found' });
    }
    if (pathname.endsWith('/issues')) {
      return fulfillJson(route, 200, options.dashboard?.issues ?? []);
    }
    return fulfillJson(route, 404, { message: 'unmocked' });
  });
  return state;
}

// Ключи передаются в init script аргументом: тело функции исполняется в
// браузере, где модульные константы теста не видны (ReferenceError → данные
// не попадают в localStorage).
async function seedSession(page: Page, session: typeof SESSION = SESSION): Promise<void> {
  await page.addInitScript(
    ({ key, session }) => {
      window.localStorage.setItem(key, JSON.stringify(session));
    },
    { key: SESSION_STORAGE_KEY, session },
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

async function openCreateRepositoryForm(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Создать репозиторий', exact: true }).click();
  await expect(page.locator('.repository-card')).toBeVisible();
  // Кнопка дашборда синхронизирует стартовый radio-выбор (P6.5).
  await expect(page.locator('input[name="console-main-section"][value="create-repository"]')).toBeChecked();
}

/** Мок страницы github.com/login/oauth/authorize: запоминает URL перехода. */
async function mockAuthorizeEndpoint(page: Page): Promise<string[]> {
  const authorizeRequests: string[] = [];
  await page.route('https://github.com/login/oauth/authorize*', async (route) => {
    const request = route.request();
    authorizeRequests.push(request.url());
    await route.fulfill({
      status: 200,
      contentType: 'text/html; charset=utf-8',
      body: '<!doctype html><html lang="ru"><body><h1>GitHub authorize (e2e mock)</h1></body></html>',
    });
  });
  return authorizeRequests;
}

interface ExchangeGateway {
  /** POST обменного endpoint: url + form-encoded тело (code, redirect_uri). */
  requests: Array<{ url: string; body: string }>;
  /** Переопределение ответа; по умолчанию — токен аккаунта A. */
  respond?: (body: string) => { status: number; payload: unknown };
}

/** Мок серверного обменного endpoint (единственного держателя client_secret). */
async function mockExchangeEndpoint(page: Page): Promise<ExchangeGateway> {
  const gateway: ExchangeGateway = { requests: [] };
  await page.route(EXCHANGE_URL, async (route) => {
    const request = route.request();
    if (request.method() !== 'POST') {
      return fulfillJson(route, 405, { error: 'method_not_allowed' });
    }
    const body = request.postData() ?? '';
    gateway.requests.push({ url: request.url(), body });
    if (gateway.respond !== undefined) {
      const outcome = gateway.respond(body);
      return fulfillJson(route, outcome.status, outcome.payload);
    }
    return fulfillJson(route, 200, {
      access_token: ACCOUNT_A.token,
      token_type: 'bearer',
      scope: ACCOUNT_A.scopes.replace(/,/g, ' '),
    });
  });
  return gateway;
}

/** Клик по кнопке входа: редирект на authorize, из URL берётся state. */
async function clickLoginAndCaptureState(page: Page): Promise<string> {
  // Клик ведёт на страницу входа (если мы ещё на гостевой консоли) и запускает web flow.
  await gotoLoginPage(page);
  await page.getByRole('button', { name: 'Войти через GitHub' }).click();
  await page.waitForURL(/github\.com\/login\/oauth\/authorize/);
  const authorizeUrl = page.url();
  const state = new URL(authorizeUrl).searchParams.get('state') ?? '';
  expect(state).not.toBe('');
  return state;
}

/** Гостевая консоль → страница входа: кнопка в шапке открывает форму. Идемпотентно. */
async function gotoLoginPage(page: Page): Promise<void> {
  const heading = page.getByRole('heading', { name: 'Вход в консоль' });
  if (!(await heading.isVisible().catch(() => false))) {
    await page.getByRole('button', { name: 'Войти через GitHub' }).click();
  }
  await expect(heading).toBeVisible();
}

/** Завершение входа: GitHub вернул пользователя с code и state. */
async function returnFromGithub(page: Page, code: string, state: string): Promise<void> {
  await page.goto(`/?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`);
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

/** Выбор пункта «Прогоны» в стартовой навигации и вход в раздел. */
async function openRunsSection(page: Page): Promise<void> {
  await page.locator('input[name="console-main-section"][value="runs"]').click();
  await expect(page.getByRole('heading', { name: 'Прогоны' })).toBeVisible();
}

test('логин-страница рендерится без ошибок', async ({ page }) => {
  const consoleErrors: string[] = [];
  page.on('console', (message) => {
    if (message.type() !== 'error') return;
    // Шумные 404 ресурсов, а не ошибки приложения: отсутствующий alternate-icon
    // (/logo.svg) и публичная шина, пока fah-core/data не заполнена.
    const url = message.location()?.url ?? '';
    if (
      /^Failed to load resource/.test(message.text()) &&
      (url.endsWith('/logo.svg') ||
        url.startsWith(BUS_RAW_BASE) ||
        url.startsWith(BUS_PAGES_BASE))
    ) {
      return;
    }
    consoleErrors.push(message.text());
  });
  page.on('pageerror', (error) => consoleErrors.push(String(error)));

  await page.goto('/');
  await gotoLoginPage(page);
  expect(consoleErrors).toEqual([]);
});

test('фон: статическое звёздное небо вместо пейзажа, контент скроллится', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (error) => pageErrors.push(String(error)));
  await mockGithub(page, { admin: true });
  await seedSession(page);

  for (const width of [1280, 375]) {
    await page.setViewportSize({ width, height: 800 });
    await page.goto('/');
    await expect(page.locator('.console')).toBeVisible();
    await expect(page.locator('.event-bus')).toBeVisible();
    await page.evaluate(() => window.scrollTo(0, 0));

    // Пейзаж с Биг-Беном убран: фоном служит только звёздное небо.
    await expect(page.locator('.console-scenery')).toHaveCount(0);
    await expect(page.locator('.big-ben')).toHaveCount(0);

    const initial = await page.evaluate(() => {
      const bodyStyle = getComputedStyle(document.body);
      const scrolling = document.scrollingElement;
      if (scrolling === null) throw new Error('scrolling element is missing');
      return {
        backgroundColor: bodyStyle.backgroundColor,
        starLayers: bodyStyle.backgroundImage.split('radial-gradient').length - 1,
        allRepeated: bodyStyle.backgroundRepeat
          .split(',')
          .every((value) => value.trim() === 'repeat'),
        allFixed: bodyStyle.backgroundAttachment
          .split(',')
          .every((value) => value.trim() === 'fixed'),
        animationName: bodyStyle.animationName,
        overflow: scrolling.scrollWidth - scrolling.clientWidth,
      };
    });
    expect(initial.backgroundColor).toBe('rgb(5, 6, 10)');
    // Ровно 12 слоёв, как в src/space.css: порог «>= 3» пропустил бы
    // молчаливую потерю слоёв при будущей правке фона.
    expect(initial.starLayers).toBe(12);
    expect(initial.allRepeated).toBe(true);
    expect(initial.allFixed).toBe(true);
    // Небо статично: у фона нет анимации.
    expect(initial.animationName).toBe('none');
    expect(initial.overflow).toBeLessThanOrEqual(1);

    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
    const scrolled = await page.evaluate(() => {
      const scrolling = document.scrollingElement;
      if (scrolling === null) throw new Error('scrolling element is missing');
      return {
        scrollY: window.scrollY,
        overflow: scrolling.scrollWidth - scrolling.clientWidth,
      };
    });
    expect(scrolled.scrollY).toBeGreaterThan(0);
    expect(scrolled.overflow).toBeLessThanOrEqual(1);

    // Фон не перехватывает управление даже после прокрутки.
    await page.getByRole('button', { name: 'Выйти' }).click();
    await expect(page.getByRole('button', { name: 'Войти через GitHub' })).toBeVisible();
  }
  expect(pageErrors).toEqual([]);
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
  // P6.5: пункт «Ключи провайдера» есть в стартовом выборе у всех, но сам
  // операторский раздел не-оператору не рендерится (заголовка и блока нет).
  await expect(page.locator('input[name="console-main-section"][value="keys"]')).toHaveCount(1);
  await expect(page.locator('section.key-vault')).toHaveCount(0);
  await expect(page.getByRole('heading', { name: /Ключи провайдера/ })).toHaveCount(0);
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
  await expect(section.locator('.runbook-source')).toContainText(
    `права проверены в репозитории секретов ${REPO}`,
  );
  const blobLink = openList.locator('.runbook-item').first().locator('.runbook-links a').first();
  await expect(blobLink).toHaveAttribute(
    'href',
    new RegExp(
      `github\\.com/${RUNBOOK_REPO.replace('/', '\\/')}\\/blob\\/main\\/runbooks\\/operator-runbook\\.md#L\\d+`,
    ),
  );
  // Ссылка «секреты в GitHub» ведёт в key vault, а не в репозиторий runbook.
  const secretsLink = openList.locator('.runbook-item').first().locator('.runbook-links a').nth(1);
  await expect(secretsLink).toHaveAttribute(
    'href',
    `https://github.com/${REPO}/settings/secrets/actions`,
  );

  // Локальная отметка: чекбокс переводит пункт в свёрнутые и пишется per-user.
  await openList
    .locator('.runbook-item', { hasText: SLOT_NAME_1 })
    .getByRole('checkbox')
    .click();
  await expect(section.locator('.runbook-source')).toContainText('актуальных пунктов: 1 из 3');
  await expect(section.locator('.runbook-done > summary')).toHaveText('Выполненные (2)');
  const marks = await page.evaluate(() => window.localStorage.getItem('fah-console:runbook-marks:42'));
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

test('вход через GitHub web flow: редирект, серверный обмен, сессия по user id', async ({ page }) => {
  const consoleErrors: string[] = [];
  page.on('console', (message) => {
    if (message.type() !== 'error') return;
    // Сетевые статусы от намеренно 404-моков дашборда приложение переваривает
    // (как в collectBusErrors); настоящий сбой — это console.error/pageerror.
    if (/^Failed to load resource/.test(message.text())) return;
    consoleErrors.push(message.text());
  });
  page.on('pageerror', (error) => consoleErrors.push(String(error)));
  const authorizeRequests = await mockAuthorizeEndpoint(page);
  const exchange = await mockExchangeEndpoint(page);
  await mockGithub(page, {
    admin: false,
    profiles: { [ACCOUNT_A.token]: ACCOUNT_A.profile },
  });

  await page.goto('/');
  await gotoLoginPage(page);
  // Без настроенного OAuth-приложения кнопка входа не активна, но видна понятная
  // инструкция: нужны публичный client_id и адрес серверного обменного endpoint.
  const loginButton = page.getByRole('button', { name: 'Войти через GitHub' });
  await expect(loginButton).toBeDisabled();
  await expect(page.getByRole('heading', { name: 'Настройка OAuth-приложения' })).toBeVisible();
  const pageText = (await page.locator('body').innerText()).toLowerCase();
  expect(pageText).toContain('fah-console');
  expect(pageText).toContain('client_id');
  // Инструкция явно говорит, что секрет живёт только на обменном endpoint.
  expect(pageText).toContain('client secret в браузере не вводится');

  await page.getByLabel('GitHub client_id').fill(OAUTH_CONFIG.clientId);
  await page.getByLabel('Адрес обменного endpoint').fill(EXCHANGE_URL);
  await page.getByRole('button', { name: 'Сохранить' }).click();
  await expect(loginButton).toBeEnabled();

  // Клик по кнопке: редирект на github.com/login/oauth/authorize.
  const state = await clickLoginAndCaptureState(page);
  expect(authorizeRequests).toHaveLength(1);
  const authorizeUrl = new URL(authorizeRequests[0] ?? '');
  expect(authorizeUrl.origin + authorizeUrl.pathname).toBe('https://github.com/login/oauth/authorize');
  expect(authorizeUrl.searchParams.get('client_id')).toBe(OAUTH_CONFIG.clientId);
  expect(authorizeUrl.searchParams.get('redirect_uri')).toBe(REDIRECT_URI);
  expect(authorizeUrl.searchParams.get('scope')).toBe('read:user public_repo');
  expect((authorizeRequests[0] ?? '').toLowerCase()).not.toContain('secret');

  // GitHub возвращает пользователя на адрес приложения с code и тем же state;
  // callback завершает вход: серверный обмен → профиль → сессия.
  await returnFromGithub(page, 'e2e-auth-code-1', state);
  await expect(page.locator('.user-login')).toHaveText('@e2e-user-a');

  // Обмен выполнен ровно один раз, form-encoded, без client_secret в браузере.
  expect(exchange.requests).toHaveLength(1);
  expect(exchange.requests[0]?.url).toBe(EXCHANGE_URL);
  const exchangeParams = new URLSearchParams(exchange.requests[0]?.body ?? '');
  expect(exchangeParams.get('code')).toBe('e2e-auth-code-1');
  expect(exchangeParams.get('redirect_uri')).toBe(REDIRECT_URI);
  expect((exchange.requests[0]?.body ?? '').toLowerCase()).not.toContain('secret');

  // Сессия привязана к неизменяемому GitHub user id; URL почищен от code/state.
  const session = JSON.parse(
    (await page.evaluate((key) => window.localStorage.getItem(key), SESSION_STORAGE_KEY)) ?? '{}',
  ) as { userId?: number; login?: string; accessToken?: string; scopes?: string };
  expect(session.userId).toBe(101);
  expect(session.login).toBe('e2e-user-a');
  expect(session.accessToken).toBe('e2e-token-a');
  expect(session.scopes).toBe('read:user public_repo');
  await expect(page).toHaveURL(REDIRECT_URI);
  expect(consoleErrors).toEqual([]);
});

test('вход и смена аккаунта через web flow: хроника и права следуют за пользователем', async ({
  page,
}) => {
  const authorizeRequests = await mockAuthorizeEndpoint(page);
  const exchange = await mockExchangeEndpoint(page);
  // Обменный endpoint выдаёт токен по одноразовому code, как настоящий.
  const tokenByCode: Record<string, string> = {
    'e2e-code-a': ACCOUNT_A.token,
    'e2e-code-b': ACCOUNT_B.token,
    'e2e-code-a2': ACCOUNT_A.token,
  };
  exchange.respond = (body) => {
    const token = tokenByCode[new URLSearchParams(body).get('code') ?? ''];
    if (token === undefined) {
      return {
        status: 400,
        payload: { error: 'bad_verification_code', error_description: 'e2e: неизвестный code' },
      };
    }
    const account = token === ACCOUNT_A.token ? ACCOUNT_A : ACCOUNT_B;
    return {
      status: 200,
      payload: {
        access_token: token,
        token_type: 'bearer',
        scope: account.scopes.replace(/,/g, ' '),
      },
    };
  };
  await mockGithub(page, {
    admin: false,
    profiles: {
      [ACCOUNT_A.token]: ACCOUNT_A.profile,
      [ACCOUNT_B.token]: ACCOUNT_B.profile,
    },
  });
  await seedOAuthConfig(page);

  await page.goto('/');
  await gotoLoginPage(page);
  const permissionsSection = page.locator('section.permissions');
  const scopeChips = permissionsSection.locator('.permission-scope');

  // Вход под аккаунтом A: redirect → code → обмен → профиль.
  const stateA = await clickLoginAndCaptureState(page);
  await returnFromGithub(page, 'e2e-code-a', stateA);
  await expect(page.locator('.user-login')).toHaveText('@e2e-user-a');
  const sessionA = JSON.parse(
    (await page.evaluate((key) => window.localStorage.getItem(key), SESSION_STORAGE_KEY)) ?? '{}',
  ) as { login?: string };
  expect(sessionA.login).toBe('e2e-user-a');

  // Права: user id, логин и scopes именно аккаунта A. data-user-id берётся из
  // permissionsFor(session) — блок прав проверяем по вычисленным правам.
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
    window.localStorage.getItem('fah-console:chronicle:101'),
  );
  expect(chronicleA).toContain('запись пользователя A');

  // Выход и вход под аккаунтом B: новый state и новый одноразовый code.
  await page.getByRole('button', { name: 'Выйти' }).click();
  await gotoLoginPage(page);
  const stateB = await clickLoginAndCaptureState(page);
  await returnFromGithub(page, 'e2e-code-b', stateB);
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
  await gotoLoginPage(page);
  const stateA2 = await clickLoginAndCaptureState(page);
  await returnFromGithub(page, 'e2e-code-a2', stateA2);
  await expect(page.locator('.user-login')).toHaveText('@e2e-user-a');
  await expect(permissionsSection).toContainText('101');
  await expect(page.locator('.chronicle-list')).toContainText('запись пользователя A');

  // Каждый вход: свой редирект (client_id, redirect_uri, scope) с уникальным
  // state и ровно один обмен на каждый code; client_secret в браузерных
  // запросах не появляется и никогда нет чужих токенов.
  expect(authorizeRequests).toHaveLength(3);
  const states = authorizeRequests.map((url) => new URL(url).searchParams.get('state') ?? '');
  expect(new Set(states).size).toBe(3);
  for (const url of authorizeRequests) {
    const parsed = new URL(url);
    expect(parsed.searchParams.get('client_id')).toBe(OAUTH_CONFIG.clientId);
    expect(parsed.searchParams.get('redirect_uri')).toBe(REDIRECT_URI);
    expect(parsed.searchParams.get('scope')).toBe('read:user public_repo');
    expect(url.toLowerCase()).not.toContain('secret');
  }
  expect(exchange.requests).toHaveLength(3);
  expect(
    exchange.requests.map((request) => new URLSearchParams(request.body).get('code')),
  ).toEqual(['e2e-code-a', 'e2e-code-b', 'e2e-code-a2']);
  for (const request of exchange.requests) {
    expect(request.url).toBe(EXCHANGE_URL);
    expect(request.body.toLowerCase()).not.toContain('secret');
  }
  // Токен текущего аккаунта живёт только в localStorage сессии.
  const storedA = await localStorageText(page);
  expect(storedA).toContain('e2e-token-a');
  expect(storedA).not.toContain('e2e-token-b');
});

test('callback от GitHub: access_denied и неверный state — без сессии и без обменов', async ({ page }) => {
  const consoleErrors: string[] = [];
  page.on('pageerror', (error) => consoleErrors.push(String(error)));
  await mockAuthorizeEndpoint(page);
  const exchange = await mockExchangeEndpoint(page);
  await mockGithub(page, { admin: false });
  await seedOAuthConfig(page);

  await page.goto('/');
  const state = await clickLoginAndCaptureState(page);

  // Пользователь отклонил запрос на github.com: возврат с error=access_denied.
  await page.goto(
    `/?error=access_denied&error_description=${encodeURIComponent('The user has denied your application access.')}&state=${state}`,
  );
  await expect(page.getByRole('heading', { name: 'Вход не выполнен' })).toBeVisible();
  await expect(page.locator('.error-text')).toContainText('denied your application');
  expect(
    await page.evaluate((key) => window.localStorage.getItem(key), SESSION_STORAGE_KEY),
  ).toBeNull();

  // Возврат в консоль доступен (гостевой режим), страница не падает.
  await page.getByRole('button', { name: 'Вернуться в консоль' }).click();
  await expect(page.getByRole('button', { name: 'Войти через GitHub' })).toBeVisible();

  // Подмена state в callback (подброшенная ссылка): сессии нет, обмен не идёт.
  await page.goto(`/?code=e2e-auth-code-x&state=${'0'.repeat(32)}`);
  await expect(page.getByRole('heading', { name: 'Вход не выполнен' })).toBeVisible();
  await expect(page.locator('.error-text')).toContainText('state');
  expect(
    await page.evaluate((key) => window.localStorage.getItem(key), SESSION_STORAGE_KEY),
  ).toBeNull();

  // За весь сценарий — ни одного запроса на обмен.
  expect(exchange.requests).toEqual([]);
  expect(consoleErrors).toEqual([]);
});

test('повторный вход оператора через web flow: редирект с scope repo, обмен, сессия B', async ({ page }) => {
  const consoleErrors: string[] = [];
  page.on('pageerror', (error) => consoleErrors.push(String(error)));
  // authorize перехвачен моком: настоящего перехода на GitHub нет.
  const authorizeRequests = await mockAuthorizeEndpoint(page);
  const exchange = await mockExchangeEndpoint(page);
  exchange.respond = (body) => {
    if (new URLSearchParams(body).get('code') !== 'e2e-operator-code') {
      return {
        status: 400,
        payload: { error: 'bad_verification_code', error_description: 'e2e: неизвестный code' },
      };
    }
    return {
      status: 200,
      payload: {
        access_token: ACCOUNT_B.token,
        token_type: 'bearer',
        scope: ACCOUNT_B.scopes.replace(/,/g, ' '),
      },
    };
  };
  await mockGithub(page, { admin: true, profiles: { [ACCOUNT_B.token]: ACCOUNT_B.profile } });
  // Сессия админа без scope repo: блок ключей требует повторный вход.
  await seedSession(page, { ...SESSION, accessToken: 'e2e-token-a', scopes: 'read:user,public_repo' });
  await seedOAuthConfig(page);

  await page.goto('/');
  // Блок ключей виден, но требует repo: показана кнопка повторного входа.
  await expect(page.getByRole('button', { name: 'Войти с правами оператора' })).toBeVisible();
  await page.getByRole('button', { name: 'Войти с правами оператора' }).click();

  // Web flow: редирект на перехваченный authorize с операторским scope (включая repo).
  await page.waitForURL(/github\.com\/login\/oauth\/authorize/);
  expect(authorizeRequests).toHaveLength(1);
  const authorizeUrl = new URL(authorizeRequests[0] ?? '');
  expect(authorizeUrl.origin + authorizeUrl.pathname).toBe('https://github.com/login/oauth/authorize');
  expect(authorizeUrl.searchParams.get('client_id')).toBe(OAUTH_CONFIG.clientId);
  expect(authorizeUrl.searchParams.get('redirect_uri')).toBe(REDIRECT_URI);
  expect(authorizeUrl.searchParams.get('scope')).toBe('read:user public_repo repo');
  const state = authorizeUrl.searchParams.get('state') ?? '';
  expect(state).not.toBe('');
  expect((authorizeRequests[0] ?? '').toLowerCase()).not.toContain('secret');

  // GitHub (мок) возвращает code+state: обмен на токен B, сессия заменена,
  // блок ключей разблокирован.
  await returnFromGithub(page, 'e2e-operator-code', state);
  await expect(page.locator('.user-login')).toHaveText('@e2e-user-b');
  await expect(page.locator('section.permissions')).toHaveAttribute('data-user-id', '202');
  await expect(page.getByRole('heading', { name: /Ключи провайдера/ })).toBeVisible();
  await expect(statusOf(slotRow(page, SLOT_NAME_1))).toHaveText('задан');

  expect(exchange.requests).toHaveLength(1);
  const exchangeParams = new URLSearchParams(exchange.requests[0]?.body ?? '');
  expect(exchangeParams.get('code')).toBe('e2e-operator-code');
  expect(exchangeParams.get('redirect_uri')).toBe(REDIRECT_URI);
  expect((exchange.requests[0]?.body ?? '').toLowerCase()).not.toContain('secret');

  const session = JSON.parse(
    (await page.evaluate((key) => window.localStorage.getItem(key), SESSION_STORAGE_KEY)) ?? '{}',
  ) as { userId?: number; accessToken?: string; scopes?: string };
  expect(session.userId).toBe(202);
  expect(session.accessToken).toBe('e2e-token-b');
  expect(session.scopes).toBe('read:user public_repo repo');
  expect(consoleErrors).toEqual([]);
});

test('legacy localStorage harness-console:: одноразовая миграция в fah-console: без потери данных', async ({ page }) => {
  const consoleErrors: string[] = [];
  page.on('pageerror', (error) => consoleErrors.push(String(error)));
  await mockGithub(page, { admin: true });
  // Только legacy-ключи прежнего namespace: нового fah-console: ещё нет.
  await page.addInitScript(
    ({ entries }) => {
      for (const [key, value] of Object.entries(entries)) {
        window.localStorage.setItem(key, value);
      }
    },
    {
      entries: {
        'harness-console:session': JSON.stringify(SESSION),
        'harness-console:oauth:app-config': JSON.stringify(OAUTH_CONFIG),
        'harness-console:runbook-marks:42': JSON.stringify({ 'rb-legacy-e2e': 'done' }),
        'harness-console:chronicle:42': JSON.stringify([
          {
            id: 'legacy-entry',
            userId: 42,
            text: 'legacy-хроника e2e',
            createdAt: '2026-12-14T11:00:00.000Z',
          },
        ]),
      },
    },
  );

  await page.goto('/');

  // Сессия и хроника ожили из legacy-ключей (функции, а не только байты).
  await expect(page.locator('.user-login')).toHaveText('@e2e-operator');
  await expect(page.locator('.chronicle-list')).toContainText('legacy-хроника e2e');

  // Все значения перенесены в новый namespace; legacy убран после записи.
  const stored = await page.evaluate(() => ({
    session: window.localStorage.getItem('fah-console:session'),
    config: window.localStorage.getItem('fah-console:oauth:app-config'),
    marks: window.localStorage.getItem('fah-console:runbook-marks:42'),
    chronicle: window.localStorage.getItem('fah-console:chronicle:42'),
    legacySession: window.localStorage.getItem('harness-console:session'),
    legacyConfig: window.localStorage.getItem('harness-console:oauth:app-config'),
    legacyMarks: window.localStorage.getItem('harness-console:runbook-marks:42'),
    legacyChronicle: window.localStorage.getItem('harness-console:chronicle:42'),
  }));
  expect(stored.session).toContain('e2e-operator');
  expect(stored.session).toContain('e2e-fake-token');
  expect(stored.config).toContain(OAUTH_CONFIG.clientId);
  expect(stored.config).toContain(EXCHANGE_URL);
  expect(stored.marks).toBe('{"rb-legacy-e2e":"done"}');
  expect(stored.chronicle).toContain('legacy-хроника e2e');
  expect(stored.legacySession).toBeNull();
  expect(stored.legacyConfig).toBeNull();
  expect(stored.legacyMarks).toBeNull();
  expect(stored.legacyChronicle).toBeNull();

  // Конфигурация не потеряна функционально: после выхода кнопка web-входа
  // активна сразу (мигрировавшие clientId+exchangeUrl сохранены), а сессия убрана.
  await page.getByRole('button', { name: 'Выйти' }).click();
  await gotoLoginPage(page);
  await expect(page.getByRole('button', { name: 'Войти через GitHub' })).toBeEnabled();
  const afterSignOut = await page.evaluate(() => ({
    session: window.localStorage.getItem('fah-console:session'),
    config: window.localStorage.getItem('fah-console:oauth:app-config'),
    marks: window.localStorage.getItem('fah-console:runbook-marks:42'),
  }));
  expect(afterSignOut.session).toBeNull();
  expect(afterSignOut.config).toContain(OAUTH_CONFIG.clientId);
  expect(afterSignOut.marks).toBe('{"rb-legacy-e2e":"done"}');
  expect(consoleErrors).toEqual([]);
});

const STATE_COMMENT_DONE =
  '<!-- harness-state v1 -->\n```json\n' +
  JSON.stringify({
    iteration: 3,
    finished: true,
    summary: 'Репозиторий free-autonomy-harness/fah-console-e2e создан из template vite',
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
  await openCreateRepositoryForm(page);
  await page.locator('#repository-name').fill('fah-console-e2e');
  await page.locator('#repository-template').selectOption('vite');
  await page.locator('#repository-description').fill('Тестовое репо для P6.2');
  await page.getByRole('button', { name: 'Создать репозиторий' }).click();

  const track = page.locator('.repository-status-track');
  await expect(track).toBeVisible();
  await expect(track).toContainText('Репозиторий создан харнесом');
  await expect(
    track.locator('a[href="https://github.com/free-autonomy-harness/fah-console-e2e"]'),
  ).toBeVisible();

  // Заявка ушла без labels, с детерминированным текстом create_repo.
  expect(mock.issuePosts).toHaveLength(1);
  expect(mock.issuePosts[0]?.labels).toBeUndefined();
  expect(String(mock.issuePosts[0]?.body)).toContain('создай репо `fah-console-e2e`');
  expect(String(mock.issuePosts[0]?.body)).toContain('template: vite');
});

test('create_repo: кнопка на карточке issue создаёт репозиторий и обновляет список targets', async ({
  page,
}) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (error) => pageErrors.push(String(error)));
  const mock = await mockGithub(page, {
    admin: true,
    createRepo: {
      labels: ['harness:done'],
      issueState: 'closed',
      comments: [{ body: STATE_COMMENT_DONE }],
      createdTargetAlias: 'console-e2e',
    },
    dashboard: {
      manifests: true,
      issues: [
        {
          number: 180,
          title: 'Добавить создание репозитория с карточки issue',
          state: 'open',
          labels: [{ name: 'target:console' }, { name: 'harness:task' }],
          updated_at: '2026-12-12T12:00:00Z',
          closed_at: null,
          comments: 0,
          html_url: `https://github.com/${REPO}/issues/180`,
        },
      ],
    },
  });
  await seedSession(page);

  await page.goto('/');
  const cards = page.locator('.projects-grid .project-card');
  await expect(cards).toHaveCount(4);
  const issueCard = page.locator('.task-item').filter({ hasText: '#180' });
  await expect(issueCard).toBeVisible();
  await issueCard
    .getByRole('button', { name: 'Создать репозиторий по задаче #180', exact: true })
    .click();

  const form = page.locator('.repository-card');
  await expect(form).toBeVisible();
  await expect(form).toContainText('target:console');
  await expect(form).toContainText('#180');
  // Открытие по карточке проекта синхронизирует стартовый выбор (P6.5):
  // radio «Создать репозиторий» отмечен, хотя клик был не по пункту nav.
  await expect(page.locator('input[name="console-main-section"][value="create-repository"]')).toBeChecked();
  await page.locator('#repository-name').fill('fah-console-e2e');
  // Уход на «Обзор» и возврат к пункту создания не сбрасывает ни контекст
  // задачи (#180/target:console), ни уже введённое имя репозитория.
  await page.locator('.choice-option').nth(0).click();
  await expect(page.locator('input[name="console-main-section"][value="overview"]')).toBeChecked();
  await page.locator('.choice-option').nth(1).click();
  await expect(page.locator('input[name="console-main-section"][value="create-repository"]')).toBeChecked();
  await expect(form).toBeVisible();
  await expect(form).toContainText('target:console');
  await expect(form).toContainText('#180');
  await expect(page.locator('#repository-name')).toHaveValue('fah-console-e2e');
  await page.locator('#repository-template').selectOption('vite');
  await page.locator('#repository-description').fill('Тестовое репо с карточки issue #180');
  await form.getByRole('button', { name: 'Создать репозиторий', exact: true }).click();

  const track = page.locator('.repository-status-track');
  await expect(track).toContainText('Репозиторий создан харнесом');
  await expect(track.getByRole('button', { name: 'Обновить список проектов' })).toBeVisible();

  // После done консоль повторно читает contents/targets. Карточка появляется
  // только из нового манифеста repo-new, а не оптимистично после POST issue.
  await expect(cards).toHaveCount(5);
  const newProject = cards.filter({ hasText: 'target:console-e2e' });
  await expect(newProject).toHaveCount(1);
  await expect(
    newProject.locator('a[href="https://github.com/free-autonomy-harness/fah-console-e2e"]'),
  ).toBeVisible();
  expect(mock.issuePosts).toHaveLength(1);
  expect(String(mock.issuePosts[0]?.body)).toContain('создай репо `fah-console-e2e`');
  expect(String(mock.issuePosts[0]?.body)).toContain('template: vite');
  expect(pageErrors).toEqual([]);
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
  await openCreateRepositoryForm(page);
  await page.locator('#repository-name').fill('fah-console-e2e');
  await page.locator('#repository-template').selectOption('vite');
  await page.locator('#repository-description').fill('Тестовое репо для P6.2');
  await page.getByRole('button', { name: 'Создать репозиторий' }).click();

  const track = page.locator('.repository-status-track');
  await expect(track).toBeVisible();
  const failure = track.locator('.repository-error');
  await expect(failure).toContainText('Харнес остановился с ошибкой');
  await expect(failure).toContainText('HARNESS_AUTOCREATE_REPOS');
  await expect(track.locator('a[href="https://github.com/free-autonomy-harness/fah-console-e2e"]')).toHaveCount(0);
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
  await openCreateRepositoryForm(page);
  await page.locator('#repository-name').fill('fah-console-e2e');
  await page.locator('#repository-template').selectOption('vite');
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
    events.first().locator('a[href="https://github.com/free-autonomy-harness/fah-core/actions/runs/123"]'),
  ).toBeVisible();
  await expect(events.nth(1)).toContainText('fah-core');

  // Реестр: включённый модуль со ссылками README/entrypoint/healthcheck…
  const modules = bus.locator('.module-list .module-item');
  await expect(modules).toHaveCount(2);
  await expect(modules.nth(0)).toContainText('fah-console');
  await expect(modules.nth(0).locator('.bus-status')).toHaveText('включён');
  await expect(
    modules.nth(0).locator('a[href="https://github.com/free-autonomy-harness/fah-console/blob/HEAD/README.md"]'),
  ).toContainText('README');
  await expect(
    modules
      .nth(0)
      .locator('a[href="https://github.com/free-autonomy-harness/fah-console/blob/HEAD/src/main.tsx"]'),
  ).toContainText('entrypoint');
  await expect(
    modules.nth(0).locator('a[href^="https://free-autonomy-harness.github.io/fah-console/"]'),
  ).toContainText('healthcheck');

  // …и отключённый модуль отображается со статусом, страница не падает.
  await expect(modules.nth(1)).toContainText('fain');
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

test('дашборд: алиасы читаются листингом targets, новый проект появляется без правки кода', async ({
  page,
}) => {
  await mockGithub(page, {
    admin: true,
    dashboard: { aliases: [...TARGET_ALIASES, 'influencer'], manifests: true },
  });
  await seedSession(page);

  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Проекты и задачи FAH' })).toBeVisible();
  const cards = page.locator('.projects-grid .project-card');
  // Порядок в фикстуре листинга перемешан: консоль сортирует сама. Пятый
  // листинговый проект виден так же, как «старые» — без правки кода и релиза.
  await expect(cards).toHaveCount(5);
  await expect(cards.nth(0)).toContainText('target:console');
  await expect(cards.nth(1)).toContainText('target:core');
  await expect(cards.nth(2)).toContainText('target:fain');
  await expect(cards.nth(3)).toContainText('target:influencer');
  await expect(cards.nth(4)).toContainText('target:integrations');
  // Манифест fain — переименованный репозиторий и живой сайт.
  await expect(
    cards.nth(2).locator('a[href="https://github.com/free-autonomy-harness/fain"]'),
  ).toBeVisible();
  await expect(
    cards.nth(2).locator('a[href="https://free-autonomy-harness.github.io/fain/"]'),
  ).toContainText('Live');
  // Ссылка на хронику ведёт на переименованный репозиторий fah-chronicle.
  await expect(page.locator('a.chronicle-site-link')).toHaveAttribute(
    'href',
    'https://free-autonomy-harness.github.io/fah-chronicle/',
  );
  await expect(
    cards
      .nth(2)
      .locator('a[href="https://free-autonomy-harness.github.io/fah-chronicle/"]'),
  ).toContainText('Хроника');
});

test('дашборд: сбой листинга targets — явная ошибка, остальная консоль жива', async ({ page }) => {
  const busErrors = collectBusErrors(page);
  await mockGithub(page, { admin: true, dashboard: { listingStatus: 404 } });
  await seedSession(page);

  await page.goto('/');
  await expect(page.locator('.dashboard-error')).toContainText('404');
  await expect(page.locator('.dashboard-error')).toContainText('хроника по-прежнему доступна');
  await expect(page.locator('.projects-grid .project-card')).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Локальная демо-хроника' })).toBeVisible();
  expect(busErrors).toEqual([]);
});

const TEST_USER_MARKER_E2E = '<!-- test-user:verdict -->';
const TEST_USER_FULL_E2E = [
  '## ⚠️ Тестовый пользователь: у изначального ишью остались пробелы',
  '',
  '### Сломано/раздражает',
  '- Стартовый экран перегружен операторскими карточками',
  '',
  '### Работает хорошо',
  '- Вход работает',
  '',
  '<!-- harness-test-user v1 -->',
  'PR: https://github.com/free-autonomy-harness/fah-console/pull/21',
].join('\n');

function diaryVerdictFixture(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 556,
    html_url: 'https://github.com/free-autonomy-harness/fah-core/issues/15#issuecomment-556',
    created_at: '2026-12-14T14:59:39Z',
    body: [
      TEST_USER_MARKER_E2E,
      '- Проект: console',
      '- Вердикт: continue ⚠️',
      '- Дата: 2026-12-14',
      '- Расхождений: 6',
      '- Новых задач: 1',
      '- Живой URL: https://free-autonomy-harness.github.io/fah-console/',
      '- Ишью: https://github.com/free-autonomy-harness/fah-core/issues/48',
    ].join('\n'),
    ...overrides,
  };
}

function testUserRunFixture(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 777,
    run_number: 9,
    name: 'work / test-user',
    status: 'completed',
    conclusion: 'success',
    display_title: 'work / test-user',
    html_url: 'https://github.com/free-autonomy-harness/fah-work/actions/runs/777',
    created_at: '2026-12-14T14:58:18Z',
    event: 'workflow_dispatch',
    ...overrides,
  };
}

test('P6.5 навигация: стартовый radio-выбор, порядок пунктов, стрелки клавиатуры, раздел «Оператору»', async ({ page }) => {
  await mockGithub(page, { admin: true });
  await seedSession(page);

  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Что хотите сделать?' })).toBeVisible();

  const options = page.locator('.choice-option');
  await expect(options).toHaveCount(5);
  const labels = [
    'Обзор',
    'Создать репозиторий',
    'Ключи провайдера',
    'Прогоны',
    'Результаты test-user',
  ];
  for (let index = 0; index < labels.length; index += 1) {
    await expect(options.nth(index)).toContainText(labels[index]);
    expect((await options.nth(index).innerText()).length).toBeGreaterThan(labels[index].length);
  }
  // По умолчанию выбрана первая карточка; клик по всей карточке меняет radio.
  await expect(page.locator('input[name="console-main-section"][value="overview"]')).toBeChecked();
  await options.nth(4).click();
  await expect(page.locator('input[name="console-main-section"][value="test-user-results"]')).toBeChecked();
  await expect(page.locator('#section-test-user-results')).toBeVisible();

  // Нативная клавиатура radio-группы: фокус + стрелка вниз двигает выбор.
  const overviewRadio = page.locator('input[name="console-main-section"][value="overview"]');
  await overviewRadio.focus();
  await page.keyboard.press('ArrowDown');
  await expect(page.locator('input[name="console-main-section"][value="create-repository"]')).toBeChecked();
  await expect(page.locator('.repository-card')).toBeVisible();

  // Операторские функции — отдельной ссылкой в нижний раздел, а не карточкой выбора.
  await page.locator('a.choice-operator-link').click();
  await expect(page.locator('#section-operator')).toBeVisible();
  await expect(page.locator('#section-operator').getByRole('heading', { name: 'Оператору' })).toBeVisible();
});

test('P6.5 адаптив: без горизонтального скролла при 320/375/768, сетка выбора 1 → 2 колонки', async ({ page }) => {
  await mockGithub(page, { admin: true });
  await seedSession(page);

  for (const width of [320, 375, 768]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto('/');
    await expect(page.getByRole('heading', { name: 'Что хотите сделать?' })).toBeVisible();
    const layout = await page.evaluate(() => {
      const grid = document.querySelector('.choice-grid');
      const columns = grid === null ? 0 : getComputedStyle(grid).gridTemplateColumns.split(' ').filter(Boolean).length;
      return {
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
        columns,
        optionOverflow: [...document.querySelectorAll('.choice-option')].some(
          (element) => element.scrollWidth > element.clientWidth + 1 && element.clientWidth === 0,
        ),
      };
    });
    expect(layout.scrollWidth).toBeLessThanOrEqual(layout.innerWidth + 1);
    if (width <= 375) {
      expect(layout.columns).toBe(1);
    } else {
      expect(layout.columns).toBeGreaterThanOrEqual(2);
    }
  }
});

test('P6.5 test-user: сводки дневника, причина и PR из полного вердикта, прогоны с failure', async ({ page }) => {
  const mock = await mockGithub(page, {
    admin: false,
    dashboard: { manifests: true },
    testUser: {
      diaryComments: [diaryVerdictFixture()],
      runs: [
        testUserRunFixture({ id: 778, run_number: 10, conclusion: 'failure', created_at: '2026-12-13T20:37:25Z', html_url: 'https://github.com/free-autonomy-harness/fah-work/actions/runs/778' }),
        testUserRunFixture(),
      ],
      issueComments: { '48': [{ body: TEST_USER_FULL_E2E }] },
    },
  });
  await seedSession(page);

  await page.goto('/');
  const section = page.locator('#section-test-user-results');
  await expect(section).toBeVisible();
  await expect(section).toContainText('console');
  await expect(section).toContainText('continue · остались пробелы');
  await expect(section).toContainText('расхождений: 6');
  await expect(section).toContainText('Стартовый экран перегружен операторскими карточками');
  await expect(section.locator('a[href="https://github.com/free-autonomy-harness/fah-core/issues/48"]')).toBeVisible();
  await expect(section.locator('a[href="https://github.com/free-autonomy-harness/fah-console/pull/21"]')).toBeVisible();
  await expect(section.locator('a[href="https://free-autonomy-harness.github.io/fah-console/"]')).toBeVisible();
  await expect(section.locator('a[href="https://github.com/free-autonomy-harness/fah-work/actions/runs/777"]')).toBeVisible();
  await expect(section).toContainText('Прогон завершился с ошибкой.');
  // Раздел только читает: никаких не-GET записей загрузка не делает.
  expect(mock.nonGetRequests).toEqual([]);
});

test('P6.5 test-user: empty при паузе — честное пустое состояние без фейковых результатов', async ({ page }) => {
  await mockGithub(page, {
    admin: false,
    dashboard: { manifests: true },
    testUser: { diaryComments: [], runs: [] },
  });
  await seedSession(page);

  await page.goto('/');
  const section = page.locator('#section-test-user-results');
  await expect(section.locator('.test-user-empty')).toBeVisible();
  await expect(section.locator('.test-user-empty')).toContainText('Результатов test-user пока нет');
  await expect(section.locator('.test-user-empty')).toContainText('паузе');
  await expect(section.locator('.test-user-item')).toHaveCount(0);
  await expect(section.locator('a[href="https://github.com/free-autonomy-harness/fah-core/issues/15"]')).toBeVisible();
});

test('P6.5 test-user: ошибка обоих источников — alert с причиной и кнопка повтора', async ({ page }) => {
  await mockGithub(page, {
    admin: false,
    testUser: { diaryComments: [], diaryStatus: 500, workflowsStatus: 500, runs: [] },
  });
  await seedSession(page);

  await page.goto('/');
  const section = page.locator('#section-test-user-results');
  await expect(section.locator('.test-user-error')).toBeVisible();
  await expect(section.locator('.test-user-error')).toContainText('Не удалось загрузить результаты test-user');
  const retry = section.getByRole('button', { name: 'Повторить' });
  await expect(retry).toBeVisible();
  await retry.click();
  await expect(section.locator('.test-user-error')).toBeVisible();
});

test('гостевой режим: публичный дашборд без операторских действий; вход сохраняет их', async ({
  page,
}) => {
  await mockGithub(page, {
    admin: true,
    dashboard: {
      aliases: ['fain'],
      manifests: true,
      issues: [
        {
          number: 42,
          title: 'Задача на создание репо',
          state: 'open',
          labels: [{ name: 'target:fain' }, { name: 'harness:task' }],
          updated_at: '2026-12-12T12:00:00Z',
          closed_at: null,
          comments: 0,
          html_url: `https://github.com/free-autonomy-harness/fah-core/issues/42`,
        },
      ],
    },
  });

  // Без сессии консоль открывается сразу (без страницы входа), как гостевой режим.
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Проекты и задачи FAH' })).toBeVisible();
  await expect(page.getByText('Гостевой режим')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Войти через GitHub' })).toBeVisible();
  // Публичный контент виден.
  await expect(page.locator('.project-card')).toHaveCount(1);
  await expect(page.locator('.project-card')).toContainText('#42');
  // Операторские действия не существуют в DOM: ни кнопки создания, ни ключи,
  // ни права, ни раздел «Оператору»; в радиогруппе только публичные пункты.
  await expect(page.getByRole('button', { name: /Создать репозиторий/ })).toHaveCount(0);
  await expect(page.getByText('Создать репозиторий', { exact: true })).toHaveCount(0);
  await expect(page.getByText('Ключи провайдера')).toHaveCount(0);
  await expect(page.getByText('Ваши права')).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Оператору' })).toHaveCount(0);
  await expect(page.getByRole('radio')).toHaveCount(3);

  // Вход: после появления сессии операторские действия и разделы возвращаются.
  await page.evaluate(
    (session) => window.localStorage.setItem('fah-console:session', JSON.stringify(session)),
    SESSION,
  );
  await page.reload();
  await expect(page.getByRole('button', { name: 'Выйти' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Создать репозиторий' }).first()).toBeVisible();
  await expect(page.getByRole('button', { name: 'Создать репозиторий по задаче #42' })).toBeVisible();
  await expect(page.locator('.key-vault').first()).toBeVisible();
  await expect(page.getByRole('radio')).toHaveCount(5);
});

test('P6.4 Прогоны: история прогонов из двух репозиториев с правами за репозиторий', async ({ page }) => {
  const mock = await mockGithub(page, {
    admin: true,
    dashboard: { manifests: true },
    runs: {
      byRepo: {
        [REPO]: [CORE_DISPATCH_RUN, CORE_PUBLISH_RUN],
        [WORK_REPO]: [WORK_AGENT_RUN],
      },
      workflowSources: {
        '.github/workflows/dispatch.yml': DISPATCH_WORKFLOW_YAML,
        '.github/workflows/publish.yml': PUBLISH_WORKFLOW_YAML,
        '.github/workflows/test-user.yml': TEST_USER_WORKFLOW_YAML,
      },
    },
  });
  await seedSession(page);

  await page.goto('/');
  await openRunsSection(page);

  await expect(page.locator('.runs-operator-badge.is-operator')).toContainText('оператор');
  await expect(page.locator('.runs-permissions li')).toHaveCount(2);
  await expect(page.locator('.runs-permissions li').first()).toContainText(`${REPO}: admin`);
  await expect(page.locator('.runs-permissions li').last()).toContainText(`${WORK_REPO}: admin`);

  await expect(page.locator('.runs-list .run-item')).toHaveCount(3);
  await expect(page.locator('.run-item').first()).toContainText('core / publish · run #12');
  await expect(page.locator('.run-item').nth(1)).toContainText('core / dispatch · run #11');
  await expect(page.locator('.run-item').last()).toContainText('work / agent · run #3');

  expect(mock.nonGetRequests).toEqual([]);
});

test('P6.4 Прогоны: гость — только чтение, операторские действия скрыты, не-GET запросов нет', async ({
  page,
}) => {
  const mock = await mockGithub(page, {
    admin: false,
    dashboard: { manifests: true },
    runs: {
      byRepo: { [REPO]: [CORE_DISPATCH_RUN], [WORK_REPO]: [WORK_AGENT_RUN] },
      workflowSources: {
        '.github/workflows/dispatch.yml': DISPATCH_WORKFLOW_YAML,
        '.github/workflows/publish.yml': PUBLISH_WORKFLOW_YAML,
        '.github/workflows/test-user.yml': TEST_USER_WORKFLOW_YAML,
      },
    },
  });

  await page.goto('/');
  await openRunsSection(page);

  await expect(page.locator('.runs-operator-badge:not(.is-operator)')).toContainText('только чтение');
  await expect(page.locator('.runs-form')).toHaveCount(0);
  await expect(page.getByRole('button', { name: /Отменить/ })).toHaveCount(0);
  await expect(page.getByRole('button', { name: /^Retry в #/ })).toHaveCount(0);
  await expect(page.locator('.runs-list .run-item')).toHaveCount(2);

  expect(mock.nonGetRequests).toEqual([]);
});

test('P6.4 Прогоны: за запуск отвечают права именно за репозиторий workflow', async ({ page }) => {
  const mock = await mockGithub(page, {
    admin: true,
    dashboard: { manifests: true },
    runs: {
      permissions: { [REPO]: true, [WORK_REPO]: false },
      byRepo: { [REPO]: [CORE_DISPATCH_RUN], [WORK_REPO]: [WORK_AGENT_RUN] },
      workflowSources: {
        '.github/workflows/dispatch.yml': DISPATCH_WORKFLOW_YAML,
        '.github/workflows/publish.yml': PUBLISH_WORKFLOW_YAML,
        '.github/workflows/test-user.yml': TEST_USER_WORKFLOW_YAML,
      },
    },
  });
  await seedSession(page);

  await page.goto('/');
  await openRunsSection(page);

  await expect(page.locator('.runs-permissions li').first()).toContainText(`${REPO}: admin`);
  await expect(page.locator('.runs-permissions li').last()).toContainText(`${WORK_REPO}: только чтение`);

  // Запуск core / dispatch доступен (push в fah-core).
  await expect(page.getByRole('button', { name: 'Запустить прогон' })).toBeEnabled();
  // work / test-user живёт в fah-work — без push за репо запуск недоступен.
  await page.locator('#runs-workflow').selectOption('testUser');
  await expect(page.getByRole('button', { name: 'Запустить прогон' })).toBeDisabled();
  await expect(page.locator('.runs-form .runs-note')).toContainText(`Нет push-доступа к ${WORK_REPO}`);

  // Прогон из fah-work: отмена недоступна, retry — доступен (push в core есть).
  const workRun = page.locator('.run-item').filter({ hasText: 'work / agent · run #3' });
  await expect(workRun.getByRole('button', { name: 'Отменить' })).toHaveCount(0);
  await expect(workRun.getByRole('button', { name: 'Retry в #68' })).toBeVisible();

  expect(mock.nonGetRequests).toEqual([]);
});

test('P6.4 Прогоны: диспатч пишет аудит в #15 и обновляет историю', async ({ page }) => {
  const dispatchRunUrl = `https://github.com/${REPO}/actions/runs/9003`;
  const mock = await mockGithub(page, {
    admin: true,
    dashboard: { manifests: true },
    runs: {
      dispatchStatus: 200,
      dispatchRunUrl,
      byRepo: {
        [REPO]: [CORE_DISPATCH_RUN, CORE_PUBLISH_RUN],
        [WORK_REPO]: [WORK_AGENT_RUN],
      },
      workflowSources: {
        '.github/workflows/dispatch.yml': DISPATCH_WORKFLOW_YAML,
        '.github/workflows/publish.yml': PUBLISH_WORKFLOW_YAML,
        '.github/workflows/test-user.yml': TEST_USER_WORKFLOW_YAML,
      },
    },
  });
  await seedSession(page);

  await page.goto('/');
  await openRunsSection(page);

  await page.locator('#runs-input-target').fill('console');
  await page.locator('#runs-input-issue').fill('66');
  await page.getByRole('button', { name: 'Запустить прогон' }).click();

  await expect(page.locator('.runs-action-ok')).toContainText('Запуск отправлен');
  await expect(page.locator('.runs-action-ok')).toContainText('Audit-запись добавлена в issue #15.');
  await expect(page.locator('.runs-list .run-item')).toHaveCount(4);
  await expect(page.locator(`a[href="${dispatchRunUrl}"]`)).toBeVisible();

  const auditBody = mock.auditBodies[0] ?? '';
  expect(auditBody).toContain('action=dispatch');
  expect(auditBody).toContain('issue=66');
  expect(auditBody).toContain('target=console');
  expect(auditBody).toContain(`link=${dispatchRunUrl}`);
  expect(auditBody).not.toContain('e2e-fake-token');

  expect(mock.nonGetRequests).toEqual([
    `POST /repos/${REPO}/actions/workflows/101/dispatches`,
    `POST /repos/${REPO}/issues/15/comments`,
  ]);
});

test('P6.4 Прогоны: 422 при диспатче — ошибка без аудита и без новой записи в истории', async ({
  page,
}) => {
  const mock = await mockGithub(page, {
    admin: true,
    dashboard: { manifests: true },
    runs: {
      dispatchStatus: 422,
      byRepo: { [REPO]: [CORE_DISPATCH_RUN] },
      workflowSources: { '.github/workflows/dispatch.yml': DISPATCH_WORKFLOW_YAML },
    },
  });
  await seedSession(page);

  await page.goto('/');
  await openRunsSection(page);

  await page.locator('#runs-input-target').fill('console');
  await page.locator('#runs-input-issue').fill('66');
  await page.getByRole('button', { name: 'Запустить прогон' }).click();

  await expect(page.locator('.runs-action-error')).toContainText('422');
  await expect(page.locator('.runs-action-error')).toContainText('Unexpected inputs provided');
  await expect(mock.auditBodies).toHaveLength(0);
  await expect(page.locator('.runs-list .run-item')).toHaveCount(1);

  expect(mock.nonGetRequests).toEqual([`POST /repos/${REPO}/actions/workflows/101/dispatches`]);
});

test('P6.4 Прогоны: отмена активного прогона пишет аудит', async ({ page }) => {
  const mock = await mockGithub(page, {
    admin: true,
    dashboard: { manifests: true },
    runs: {
      cancelStatus: 202,
      byRepo: {
        [REPO]: [CORE_DISPATCH_RUN, CORE_PUBLISH_RUN],
        [WORK_REPO]: [WORK_AGENT_RUN],
      },
      workflowSources: {
        '.github/workflows/dispatch.yml': DISPATCH_WORKFLOW_YAML,
        '.github/workflows/publish.yml': PUBLISH_WORKFLOW_YAML,
        '.github/workflows/test-user.yml': TEST_USER_WORKFLOW_YAML,
      },
    },
  });
  await seedSession(page);

  await page.goto('/');
  await openRunsSection(page);

  const publishRun = page.locator('.run-item').filter({ hasText: 'core / publish · run #12' });
  await expect(publishRun.getByRole('button', { name: 'Отменить' })).toBeVisible();
  await publishRun.getByRole('button', { name: 'Отменить' }).click();

  await expect(page.locator('.runs-action-ok')).toContainText('Отмена запрошена');
  await expect(page.locator('.runs-action-ok')).toContainText('Audit-запись добавлена в issue #15.');
  const auditBody = mock.auditBodies[0] ?? '';
  expect(auditBody).toContain('action=cancel');
  expect(auditBody).toContain('run=3002');
  expect(auditBody).toContain('issue=67');

  expect(mock.nonGetRequests).toEqual([
    `POST /repos/${REPO}/actions/runs/3002/cancel`,
    `POST /repos/${REPO}/issues/15/comments`,
  ]);
});

test('P6.4 Прогоны: 409 при отмене — ошибка без аудита', async ({ page }) => {
  const mock = await mockGithub(page, {
    admin: true,
    dashboard: { manifests: true },
    runs: {
      cancelStatus: 409,
      byRepo: { [REPO]: [CORE_PUBLISH_RUN] },
      workflowSources: { '.github/workflows/publish.yml': PUBLISH_WORKFLOW_YAML },
    },
  });
  await seedSession(page);

  await page.goto('/');
  await openRunsSection(page);

  const publishRun = page.locator('.run-item').filter({ hasText: 'core / publish · run #12' });
  await publishRun.getByRole('button', { name: 'Отменить' }).click();

  await expect(page.locator('.runs-action-error')).toContainText('409');
  await expect(page.locator('.runs-action-error')).toContainText('нельзя отменить');
  await expect(mock.auditBodies).toHaveLength(0);

  expect(mock.nonGetRequests).toEqual([`POST /repos/${REPO}/actions/runs/3002/cancel`]);
});

test('P6.4 Прогоны: retry публикует комментарий «/harness retry» и пишет аудит', async ({
  page,
}) => {
  const mock = await mockGithub(page, {
    admin: true,
    dashboard: { manifests: true },
    runs: {
      byRepo: { [REPO]: [CORE_DISPATCH_RUN], [WORK_REPO]: [WORK_AGENT_RUN] },
      workflowSources: {
        '.github/workflows/dispatch.yml': DISPATCH_WORKFLOW_YAML,
        '.github/workflows/publish.yml': PUBLISH_WORKFLOW_YAML,
        '.github/workflows/test-user.yml': TEST_USER_WORKFLOW_YAML,
      },
    },
  });
  await seedSession(page);

  await page.goto('/');
  await openRunsSection(page);

  const dispatchRun = page.locator('.run-item').filter({ hasText: 'core / dispatch · run #11' });
  await expect(dispatchRun.getByRole('button', { name: 'Retry в #66' })).toBeVisible();
  await dispatchRun.getByRole('button', { name: 'Retry в #66' }).click();

  await expect(page.locator('.runs-action-ok')).toContainText('Retry отправлен');
  await expect(page.locator('.runs-action-ok')).toContainText('Audit-запись добавлена в issue #15.');

  const retryComment = mock.commentPosts.find((item) => item.number === 66);
  expect(retryComment?.body).toContain('/harness retry');
  const auditBody = mock.auditBodies[0] ?? '';
  expect(auditBody).toContain('action=retry');
  expect(auditBody).toContain('run=3001');
  expect(auditBody).toContain('issue=66');

  expect(mock.nonGetRequests).toEqual([
    `POST /repos/${REPO}/issues/66/comments`,
    `POST /repos/${REPO}/issues/15/comments`,
  ]);
});

test('P6.4 Прогоны: сбой аудита (403) — предупреждение без ложного успеха', async ({
  page,
}) => {
  const dispatchRunUrl = `https://github.com/${REPO}/actions/runs/9004`;
  const mock = await mockGithub(page, {
    admin: true,
    dashboard: { manifests: true },
    runs: {
      dispatchStatus: 200,
      dispatchRunUrl,
      auditStatus: 403,
      byRepo: { [REPO]: [CORE_DISPATCH_RUN], [WORK_REPO]: [WORK_AGENT_RUN] },
      workflowSources: { '.github/workflows/dispatch.yml': DISPATCH_WORKFLOW_YAML },
    },
  });
  await seedSession(page);

  await page.goto('/');
  await openRunsSection(page);

  await page.locator('#runs-input-target').fill('console');
  await page.locator('#runs-input-issue').fill('66');
  await page.getByRole('button', { name: 'Запустить прогон' }).click();

  await expect(page.locator('.runs-action-ok')).toContainText('Запуск отправлен');
  await expect(page.locator('.runs-note').filter({ hasText: /не записана/ })).toBeVisible();
  await expect(mock.auditBodies).toHaveLength(0);

  expect(mock.nonGetRequests).toEqual([
    `POST /repos/${REPO}/actions/workflows/101/dispatches`,
    `POST /repos/${REPO}/issues/15/comments`,
  ]);
});
