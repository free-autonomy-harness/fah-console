import type { DashboardProjectResult, DashboardTask } from './dashboard';
import {
  extractTaskDetails,
  issueCommentCount,
  mapIssuesForProject,
  parseTargetManifest,
} from './dashboard';

const GITHUB_API_URL = 'https://api.github.com';
const CORE_REPO = 'free-autonomy-harness/harness-core';
const TARGETS_DIR = 'targets';
const PAGE_SIZE = 100;
const MAX_PAGES = 10;

/** Имя файла target-манифеста: `fain.yml` → алиас `fain`. */
const TARGET_FILE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]*\.yml$/;

export interface LoadDashboardOptions {
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
}

class DashboardRequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DashboardRequestError';
  }
}

/**
 * Разбирает листинг каталога targets (contents API) в список алиасов:
 * только файлы `*.yml`, алиас — имя файла без расширения, стабильная
 * сортировка. Посторонние записи (каталоги, README, `.yaml`) пропускаются.
 */
export function parseTargetAliases(payload: unknown): string[] {
  if (!Array.isArray(payload)) throw new Error('GitHub contents response must be an array');
  const aliases = new Set<string>();
  for (const entry of payload) {
    if (!isRecord(entry) || entry.type !== 'file' || typeof entry.name !== 'string') continue;
    if (!TARGET_FILE_PATTERN.test(entry.name)) continue;
    aliases.add(entry.name.slice(0, -'.yml'.length));
  }
  return [...aliases].sort((left, right) => left.localeCompare(right));
}

/** Только GET: токен существующей OAuth-сессии уходит лишь в Authorization header. */
export async function loadDashboard(
  accessToken: string,
  options: LoadDashboardOptions = {},
): Promise<DashboardProjectResult[]> {
  const fetchImpl = options.fetchImpl ?? fetch;
  // Список проектов читается из листинга каталога targets, а не из хардкода:
  // новый leaf-проект появляется в дашборде сам, без правки кода консоли.
  // Сбой листинга — ошибка всего дашборда (без списка нечего показывать);
  // локальная хроника и остальные блоки продолжают работать.
  const aliases = await listTargetAliases(accessToken, fetchImpl, options.signal);
  return Promise.all(
    aliases.map(async (alias): Promise<DashboardProjectResult> => {
      const [manifest, issues] = await Promise.all([
        loadManifest(alias, accessToken, fetchImpl, options.signal)
          .then((project) => ({ project, error: null }))
          .catch((cause: unknown) => {
            throwIfAborted(options.signal, cause);
            return { project: null, error: dashboardErrorMessage(cause) };
          }),
        loadTasks(alias, accessToken, fetchImpl, options.signal)
          .then((tasks) => ({ tasks, error: null }))
          .catch((cause: unknown) => {
            throwIfAborted(options.signal, cause);
            return { tasks: [], error: dashboardErrorMessage(cause) };
          }),
      ]);
      return {
        alias,
        project: manifest.project,
        manifestError: manifest.error,
        tasks: issues.tasks,
        issuesError: issues.error,
      };
    }),
  );
}

/** Листинг каталога targets в harness-core: единственный источник алиасов. */
async function listTargetAliases(
  accessToken: string,
  fetchImpl: typeof fetch,
  signal: AbortSignal | undefined,
): Promise<string[]> {
  const payload = await requestJson(
    `${GITHUB_API_URL}/repos/${CORE_REPO}/contents/${TARGETS_DIR}`,
    accessToken,
    fetchImpl,
    signal,
  );
  return parseTargetAliases(payload);
}

async function loadManifest(
  alias: string,
  accessToken: string,
  fetchImpl: typeof fetch,
  signal: AbortSignal | undefined,
) {
  const source = await requestText(
    `${GITHUB_API_URL}/repos/${CORE_REPO}/contents/targets/${alias}.yml`,
    accessToken,
    'application/vnd.github.raw+json',
    fetchImpl,
    signal,
  );
  return parseTargetManifest(source, alias);
}

async function loadTasks(
  alias: string,
  accessToken: string,
  fetchImpl: typeof fetch,
  signal: AbortSignal | undefined,
): Promise<DashboardTask[]> {
  const issues: unknown[] = [];
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const query = new URLSearchParams({
      state: 'all',
      labels: `target:${alias}`,
      sort: 'updated',
      direction: 'desc',
      per_page: String(PAGE_SIZE),
      page: String(page),
    });
    const payload = await requestJson(
      `${GITHUB_API_URL}/repos/${CORE_REPO}/issues?${query.toString()}`,
      accessToken,
      fetchImpl,
      signal,
    );
    if (!Array.isArray(payload)) throw new Error('unexpected issues payload');
    issues.push(...payload);
    if (payload.length < PAGE_SIZE) break;
  }

  const tasks = mapIssuesForProject(issues, alias);
  return Promise.all(
    tasks.map(async (task): Promise<DashboardTask> => {
      if (issueCommentCount(issues, task.number) === 0) return task;
      try {
        const comments = await loadComments(task.number, accessToken, fetchImpl, signal);
        const details = extractTaskDetails(comments);
        return { ...task, ...details };
      } catch (cause) {
        throwIfAborted(signal, cause);
        return { ...task, detailsError: dashboardErrorMessage(cause) };
      }
    }),
  );
}

async function loadComments(
  issueNumber: number,
  accessToken: string,
  fetchImpl: typeof fetch,
  signal: AbortSignal | undefined,
): Promise<unknown[]> {
  const comments: unknown[] = [];
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const query = new URLSearchParams({ per_page: String(PAGE_SIZE), page: String(page) });
    const payload = await requestJson(
      `${GITHUB_API_URL}/repos/${CORE_REPO}/issues/${issueNumber}/comments?${query.toString()}`,
      accessToken,
      fetchImpl,
      signal,
    );
    if (!Array.isArray(payload)) throw new Error('unexpected comments payload');
    comments.push(...payload);
    if (payload.length < PAGE_SIZE) break;
  }
  return comments;
}

async function requestJson(
  url: string,
  accessToken: string,
  fetchImpl: typeof fetch,
  signal: AbortSignal | undefined,
): Promise<unknown> {
  const response = await request(
    url,
    accessToken,
    'application/vnd.github+json',
    fetchImpl,
    signal,
  );
  try {
    return await response.json();
  } catch {
    throw new DashboardRequestError('GitHub вернул некорректный JSON.');
  }
}

async function requestText(
  url: string,
  accessToken: string,
  accept: string,
  fetchImpl: typeof fetch,
  signal: AbortSignal | undefined,
): Promise<string> {
  const response = await request(url, accessToken, accept, fetchImpl, signal);
  try {
    return await response.text();
  } catch {
    throw new DashboardRequestError('Не удалось прочитать ответ GitHub.');
  }
}

async function request(
  url: string,
  accessToken: string,
  accept: string,
  fetchImpl: typeof fetch,
  signal: AbortSignal | undefined,
): Promise<Response> {
  signal?.throwIfAborted();
  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: accept,
        'X-GitHub-Api-Version': '2022-11-28',
      },
      signal,
    });
  } catch (cause) {
    throwIfAborted(signal, cause);
    throw new DashboardRequestError('GitHub API недоступен. Проверьте соединение и обновите страницу.');
  }
  if (!response.ok) throw new DashboardRequestError(statusMessage(response.status));
  return response;
}

function statusMessage(status: number): string {
  if (status === 401) {
    return 'GitHub не принял OAuth-сессию (401). Выйдите и войдите снова; сессия не удалена автоматически.';
  }
  if (status === 403) {
    return 'GitHub ограничил доступ (403): проверьте права репозитория или лимит API.';
  }
  if (status === 404) {
    return 'Данные проекта недоступны этому пользователю или не найдены (404).';
  }
  return `GitHub API вернул ошибку ${status}. Остальные проекты загружаются независимо.`;
}

/** Текст ошибки дашборда для UI: сбой листинга целиком или одной карточки. */
export function dashboardErrorMessage(cause: unknown): string {
  if (cause instanceof DashboardRequestError) return cause.message;
  return 'GitHub вернул неожиданные данные.';
}

function throwIfAborted(signal: AbortSignal | undefined, cause: unknown): void {
  if (signal?.aborted || (cause instanceof Error && cause.name === 'AbortError')) {
    throw cause instanceof Error ? cause : new DOMException('Aborted', 'AbortError');
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
