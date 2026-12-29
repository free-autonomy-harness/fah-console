export const APP_NAME = 'fah-console';

/** Base path приложения на GitHub Pages. */
export const BASE_PATH = '/fah-console/';

/** Итоговый URL после deploy-workflow. */
export const LIVE_URL = 'https://free-autonomy-harness.github.io/fah-console/';

/**
 * Единственное определение репозитория harness в консоли: issues/targets,
 * Actions secrets/variables, runbook, event-bus и audit-дневник живут здесь.
 * Остальные модули импортируют его отсюда, а не дублируют литерал.
 */
export const CORE_REPO = 'free-autonomy-harness/fah-core';

/**
 * Репозиторий, в Actions secrets/variables которого живут ключи провайдера
 * (слоты + HARNESS_KEY_SLOTS) и где ведётся issue-дневник harness.
 */
export const KEY_VAULT_REPO = CORE_REPO;

/**
 * Номер issue-дневника harness, в который пишутся audit-комментарии операций
 * с ключами и действиями оператора (единый audit-констант консоли).
 */
export const KEY_AUDIT_ISSUE_NUMBER = 15;

/**
 * Дополнительный allowlist логинов операторов блока ключей. Пустой список:
 * оператор — любой пользователь, чей admin-доступ к репозиторию ключей
 * подтверждает GitHub (GET /repos). Впишите логины, чтобы ограничить круг
 * дополнительно к admin-правам; настоящий enforcement всё равно на GitHub.
 */
export const KEY_OPERATOR_LOGINS: readonly string[] = [];

/**
 * Runbook оператора живёт в fah-docs — отдельный репозиторий документации,
 * НЕ key vault. Отдельная константа (не alias KEY_VAULT_REPO): после удаления
 * docs из fah-core (C2) runbook в core перестал бы существовать, и чек-лист
 * в консоли получал бы 404. Консоль runbook не дублирует — это единственный
 * источник ручных шагов P4.3.
 */
export const RUNBOOK_REPO = 'free-autonomy-harness/fah-docs';

/**
 * Кандидаты пути runbook внутри RUNBOOK_REPO: первое существующее
 * (не 404) выигрывает. Primary — `runbooks/operator-runbook.md` в fah-docs.
 * Legacy `core/docs/operator-runbook.md` оставлен вторым кандидатом: после
 * C2 файла в core нет, поэтому запрос по нему честно вернёт 404 и не
 * замаскирует primary — отсутствующий вторичный путь допустим.
 */
export const RUNBOOK_PATH_CANDIDATES = [
  'runbooks/operator-runbook.md',
  'core/docs/operator-runbook.md',
] as const;

/** Заголовок секции runbook с инвентарём ручных касаний P4.3. */
export const RUNBOOK_SECTION_TITLE = 'Что остаётся руками';

/**
 * Репозиторий-хранилище шины событий (P8.1): harness публикует туда
 * `data/events.jsonl` (лента) и `data/modules.json` (реестр модулей).
 * Консоль только читает эти публичные файлы, без токенов.
 */
export const EVENT_BUS_REPO = KEY_VAULT_REPO;

/**
 * Кандидаты базового URL публичного хранилища шины: сначала raw main-ветки,
 * затем GitHub Pages репозитория. Первое успешное чтение выигрывает — UI не
 * должен зависеть от того, как именно опубликовано хранилище (как в
 * RUNBOOK_PATH_CANDIDATES).
 */
export const EVENT_BUS_BASE_URL_CANDIDATES = [
  `https://raw.githubusercontent.com/${EVENT_BUS_REPO}/main/data/`,
  `https://free-autonomy-harness.github.io/fah-core/data/`,
] as const;

/** Имя файла ленты событий внутри хранилища шины. */
export const EVENT_FEED_FILE = 'events.jsonl';

/** Имя файла реестра модулей внутри хранилища шины. */
export const MODULE_REGISTRY_FILE = 'modules.json';

/** Сколько последних событий ленты показывает консоль. */
export const EVENT_FEED_LIMIT = 20;

/** Интервал автообновления блоков шины, мс. */
export const EVENT_BUS_REFRESH_INTERVAL_MS = 60_000;

/**
 * Результаты test-user (P6.5): сводки вердиктов ежедневного test-user
 * пишутся в дневник fah-core (тот же issue #15, что audit/дайджест) с
 * маркером `<!-- test-user:verdict -->` — каноничный источник дневного
 * дайджеста (`collect_test_user_verdicts` в fah-core). Отдельного
 * endpoint не выдумываем: консоль читает комментарии дневника и прогоны
 * существующего workflow `work / test-user` в fah-work.
 */
export const TEST_USER_DIARY_ISSUE_NUMBER = 15;

/** Репозиторий дневника и issue проекта (где живут маркеры вердиктов). */
export const TEST_USER_REPO = 'free-autonomy-harness/fah-core';

/** Сколько последних сводок вердиктов показывает раздел test-user. */
export const TEST_USER_VERDICT_LIMIT = 10;

/** Сколько последних прогонов `work / test-user` показывает раздел. */
export const TEST_USER_RUNS_LIMIT = 5;

/**
 * Раздел «Конфиг»: снимок shared-карты главного конфига
 * (fah-manage-settings/fah.config.yml) на момент сборки консоли.
 * Источник правды — тот файл: правки из консоли уходят issue в CORE_REPO,
 * харнес применяет их в manage, а config-sync разносит по репо
 * (scripts/config_sync.py в manage). Значений секретов здесь нет:
 * только имена семейств ключей, диапазоны индексов и имена моделей.
 */
export const SHARED_REPO_OWNER = 'free-autonomy-harness';

/** Роль -> bare-имя репо (каноническая карта owner/repos из главного конфига). */
export const SHARED_REPOS: Readonly<Record<string, string>> = {
  core: 'fah-core',
  manage: 'fah-manage-settings',
  verify: 'fah-verify',
  work: 'fah-work',
  shell: 'fah-shell',
  docs: 'fah-docs',
  connection: 'fah-connection',
  console: 'fah-console',
};

/** Шаблон поиска ключей: кандидаты [family, family_from..family_to]. */
export interface ApiKeyTemplate {
  family: string;
  from: number;
  to: number;
  /** Как выбирать из присутствующих: случайно (не первый — размазать нагрузку). */
  selection: 'random';
}

export const API_KEY_TEMPLATES: readonly ApiKeyTemplate[] = [
  { family: 'NVIDIA_API_KEY', from: 1, to: 16, selection: 'random' },
];

/** Шаблон модели: алиас -> провайдер + id + семейство ключа. */
export interface ModelTemplate {
  alias: string;
  provider: string;
  model: string;
  apiKeyFamily: string;
}

export const MODEL_TEMPLATES: readonly ModelTemplate[] = [
  {
    alias: 'nemotron',
    provider: 'nvidia',
    model: 'nvidia/nemotron-3.5-super-vl-120b-a12b',
    apiKeyFamily: 'NVIDIA_API_KEY',
  },
];

/**
 * Раздел «Бенчи»: реальные результаты Harness2 bench из живых прогонов
 * агента. Источник — прогоны workflow `work / agent` (репозиторий work) и
 * шаг с именем, начинающимся с `BENCH_STEP_PREFIX` в jobs прогона; ничего
 * не выдумывается. Репозиторий берётся из канонической карты SHARED_REPOS
 * (роль work), а не дублируется литералом.
 */
export const WORK_REPO = `${SHARED_REPO_OWNER}/${SHARED_REPOS.work}`;

/** Ключ workflow агента в WORKFLOW_NAMES (runs.ts): «work / agent». */
export const BENCH_WORKFLOW_KEY = 'agent' as const;

/** Человеческое имя workflow агента (как в GitHub Actions UI). */
export const BENCH_WORKFLOW_NAME = 'work / agent';

/** Префикс имени шага бенча Harness2 в jobs прогона (post-publish). */
export const BENCH_STEP_PREFIX = 'Bench report';

/** Сколько последних прогонов агента показывает раздел «Бенчи». */
export const BENCH_RUNS_LIMIT = 10;

/**
 * Второй источник «Бенчей» — лаборатория Harness² в fah-shell: workflow
 * `fah-shell / harness2-lab` (workflow_dispatch, режимы check/setup/demo/run/
 * bench). Репозиторий берётся из канонической карты SHARED_REPOS (роль
 * shell), а не дублируется литералом.
 */
export const SHELL_REPO = `${SHARED_REPO_OWNER}/${SHARED_REPOS.shell}`;

/**
 * Workflow лаборатории определяется по имени файла: каталог workflow (runs.ts)
 * резолвит только WORKFLOW_NAMES (core/work), а GitHub API принимает имя
 * файла workflow как workflow_id в /actions/workflows/{workflow_id}/runs.
 */
export const BENCH_LAB_WORKFLOW_FILE = 'harness2-lab.yml';

/** Человеческое имя workflow лаборатории (как в GitHub Actions UI). */
export const BENCH_LAB_WORKFLOW_NAME = 'fah-shell / harness2-lab';

/** Префикс шага A/B benchmark в jobs прогона лаборатории (mode=bench). */
export const BENCH_LAB_STEP_PREFIX = 'A/B benchmark';

/**
 * Префикс шага model run лаборатории (mode=run). В workflow шаг называется
 * «Harness² lab model run», поэтому префикс матчится по вхождению без учёта
 * регистра, а не только с начала имени шага.
 */
export const BENCH_LAB_RUN_STEP_PREFIX = 'lab model run';

/** Сколько последних прогонов лаборатории запрашивает раздел «Бенчи». */
export const BENCH_LAB_RUNS_LIMIT = BENCH_RUNS_LIMIT;

/**
 * Общий лимит записей «Бенчей» после слияния источников (agent + lab вместе):
 * итоговый список сортируется по createdAt desc и обрезается до этого лимита.
 */
export const BENCH_ENTRIES_LIMIT = BENCH_RUNS_LIMIT;
