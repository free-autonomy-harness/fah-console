import type { DashboardProjectResult, DashboardTask } from './dashboard';
import { DEFAULT_FETCH_TIMEOUT_MS, fetchSignal, isTimeoutAbort } from './auth/fetchTimeout';
import { CORE_REPO } from './config';
import {
  extractTaskDetails,
  issueCommentCount,
  mapIssuesForProject,
  parseTargetManifest,
} from './dashboard';

const GITHUB_API_URL = 'https://api.github.com';
const TARGETS_DIR = 'targets';
const PAGE_SIZE = 100;
const MAX_PAGES = 10;

/** Максимум одновременных запросов комментариев: без залпов по всем задачам сразу. */
export const COMMENTS_CONCURRENCY = 4;

/** Имя файла target-манифеста: `fain.yml` → алиас `fain`. */
const TARGET_FILE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]*\.yml$/;

export interface LoadDashboardOptions {
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  /** Кеш комментариев (по умолчанию общий на страницу): ключ updated_at. */
  commentsCache?: CommentsCache;
  /** Таймаут одного запроса, мс (по умолчанию DEFAULT_FETCH_TIMEOUT_MS). */
  timeoutMs?: number;
}

export class DashboardRequestError extends Error {
  readonly status: number | undefined;

  constructor(message: string, status?: number) {
    super(message);
    this.name = 'DashboardRequestError';
    this.status = status;
  }
}

/** 401 означает мёртвую OAuth-сессию: пользователя надо выкинуть из залогиненных. */
export function isUnauthorizedError(cause: unknown): boolean {
  return cause instanceof DashboardRequestError && cause.status === 401;
}

/** Кеш комментариев: повторная загрузка того же issue с тем же updated_at не ходит в API. */
export interface CommentsCache {
  get(issueNumber: number, updatedAt: string): readonly unknown[] | null;
  set(issueNumber: number, updatedAt: string, comments: readonly unknown[]): void;
  clear(): void;
}

export function createCommentsCache(): CommentsCache {
  const entries = new Map<number, { updatedAt: string; comments: readonly unknown[] }>();
  return {
    get: (issueNumber, updatedAt) => {
      const hit = entries.get(issueNumber);
      return hit !== undefined && hit.updatedAt === updatedAt ? hit.comments : null;
    },
    set: (issueNumber, updatedAt, comments) => {
      entries.set(issueNumber, { updatedAt, comments });
    },
    clear: () => {
      entries.clear();
    },
  };
}

const defaultCommentsCache = createCommentsCache();

/** Сброс общего кеша (тесты и явное обновление после действий оператора). */
export function clearDashboardCommentsCache(): void {
  defaultCommentsCache.clear();
}

/**
 * Ограничитель конкурентности: задачи встают в FIFO-очередь, одновременно
 * выполняется не больше `limit`. Возвращает функцию-обёртку для async-задач.
 */
export function createTaskQueue(limit: number = COMMENTS_CONCURRENCY): <T>(task: () => Promise<T>) => Promise<T> {
  const max = Math.max(1, Math.floor(limit));
  let active = 0;
  const waiting: Array<() => void> = [];

  const pump = (): void => {
    while (active < max && waiting.length > 0) {
      const start = waiting.shift()!;
      start();
    }
  };

  return <T>(task: () => Promise<T>): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      waiting.push(() => {
        active += 1;
        let running: Promise<T>;
        try {
          running = task();
        } catch (cause) {
          // Синхронное исключение не должно навсегда занимать слот очереди.
          active -= 1;
          reject(cause);
          pump();
          return;
        }
        running
          .then(resolve, reject)
          .finally(() => {
            active -= 1;
            pump();
          });
      });
      pump();
    });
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

/**
 * Только GET. Токен существующей OAuth-сессии уходит лишь в Authorization header;
 * `null` — гостевой режим: запросы идут без Authorization к публичным данным
 * GitHub (лимит 60 запросов/час на IP, для приватных репозиториев вернётся 404).
 */
export async function loadDashboard(
  accessToken: string | null,
  options: LoadDashboardOptions = {},
): Promise<DashboardProjectResult[]> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const commentsCache = options.commentsCache ?? defaultCommentsCache;
  const timeoutMs = options.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
  // Одна очередь на весь дашборд: конкурентность ограничена суммарно, а не
  // отдельно на каждый проект.
  const commentsQueue = createTaskQueue(COMMENTS_CONCURRENCY);
  // Список проектов читается из листинга каталога targets, а не из хардкода:
  // новый leaf-проект появляется в дашборде сам, без правки кода консоли.
  // Сбой листинга — ошибка всего дашборда (без списка нечего показывать);
  // локальная хроника и остальные блоки продолжают работать.
  const aliases = await listTargetAliases(accessToken, fetchImpl, options.signal, timeoutMs);
  return Promise.all(
    aliases.map(async (alias): Promise<DashboardProjectResult> => {
      const [manifest, issues] = await Promise.all([
        loadManifest(alias, accessToken, fetchImpl, options.signal, timeoutMs)
          .then((project) => ({ project, error: null }))
          .catch((cause: unknown) => {
            throwIfAborted(options.signal, cause);
            return { project: null, error: dashboardErrorMessage(cause) };
          }),
        loadTasks(alias, accessToken, fetchImpl, options.signal, timeoutMs, commentsQueue, commentsCache)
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

/** Листинг каталога targets в fah-core: единственный источник алиасов. */
async function listTargetAliases(
  accessToken: string | null,
  fetchImpl: typeof fetch,
  signal: AbortSignal | undefined,
  timeoutMs: number,
): Promise<string[]> {
  const payload = await requestJson(
    `${GITHUB_API_URL}/repos/${CORE_REPO}/contents/${TARGETS_DIR}`,
    accessToken,
    fetchImpl,
    signal,
    timeoutMs,
  );
  return parseTargetAliases(payload);
}

async function loadManifest(
  alias: string,
  accessToken: string | null,
  fetchImpl: typeof fetch,
  signal: AbortSignal | undefined,
  timeoutMs: number,
) {
  const source = await requestText(
    `${GITHUB_API_URL}/repos/${CORE_REPO}/contents/targets/${alias}.yml`,
    accessToken,
    'application/vnd.github.raw+json',
    fetchImpl,
    signal,
    timeoutMs,
  );
  return parseTargetManifest(source, alias);
}

async function loadTasks(
  alias: string,
  accessToken: string | null,
  fetchImpl: typeof fetch,
  signal: AbortSignal | undefined,
  timeoutMs: number,
  commentsQueue: <T>(task: () => Promise<T>) => Promise<T>,
  commentsCache: CommentsCache,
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
      timeoutMs,
    );
    if (!Array.isArray(payload)) throw new Error('unexpected issues payload');
    issues.push(...payload);
    if (payload.length < PAGE_SIZE) break;
  }

  const tasks = mapIssuesForProject(issues, alias);
  return Promise.all(
    tasks.map(async (task): Promise<DashboardTask> => {
      if (issueCommentCount(issues, task.number) === 0) return task;
      const cached = commentsCache.get(task.number, task.updatedAt);
      if (cached !== null) {
        try {
          return { ...task, ...extractTaskDetails(cached) };
        } catch {
          // Битый кеш не должен ломать карточку: перечитываем из API.
        }
      }
      try {
        // Комментарии грузятся через общую очередь, а не залпом по всем задачам.
        const comments = await commentsQueue(() =>
          loadComments(task.number, accessToken, fetchImpl, signal, timeoutMs),
        );
        commentsCache.set(task.number, task.updatedAt, comments);
        const details = extractTaskDetails(comments);
        return { ...task, ...details };
      } catch (cause) {
        throwIfAborted(signal, cause);
        return { ...task, detailsError: dashboardErrorMessage(cause) };
      }
    }),
  );
}

function commentsPageUrl(issueNumber: number, page: number): string {
  const query = new URLSearchParams({ per_page: String(PAGE_SIZE), page: String(page) });
  return `${GITHUB_API_URL}/repos/${CORE_REPO}/issues/${issueNumber}/comments?${query.toString()}`;
}

/**
 * Комментарии issue читаются с конца: GitHub отдаёт их от старых к новым,
 * а свежий harness-state/PR-комментарий — в хвосте. Первая страница решает,
 * нужен ли хвост; последняя страница берётся из Link rel="last" (последние
 * MAX_PAGES страниц, dedupe по id, как в createRepoStatus). Без Link после
 * MAX_PAGES полных страниц проверяется следующая: короткая/пустая — конец
 * списка, полная — молчаливого усечения нет, ошибка response.
 */
async function loadComments(
  issueNumber: number,
  accessToken: string | null,
  fetchImpl: typeof fetch,
  signal: AbortSignal | undefined,
  timeoutMs: number,
): Promise<unknown[]> {
  type Page = { items: unknown[]; link: string | null };
  const fetchPage = async (page: number): Promise<Page> => {
    const { payload, link } = await requestJsonWithLink(
      commentsPageUrl(issueNumber, page),
      accessToken,
      fetchImpl,
      signal,
      timeoutMs,
    );
    if (!Array.isArray(payload)) throw new Error('unexpected comments payload');
    return { items: payload, link };
  };
  const dedupe = (entries: unknown[]): unknown[] => {
    const seen = new Set<string>();
    const out: unknown[] = [];
    for (const entry of entries) {
      const id = isRecord(entry) ? entry.id : undefined;
      if (typeof id === 'number' || typeof id === 'string') {
        const key = String(id);
        if (seen.has(key)) continue;
        seen.add(key);
      }
      out.push(entry);
    }
    return out;
  };

  const first = await fetchPage(1);
  if (first.items.length < PAGE_SIZE) return dedupe(first.items);

  const lastPage = parseLastPageFromLinkHeader(first.link);
  if (lastPage !== null && lastPage > 1) {
    const startPage = Math.max(1, lastPage - MAX_PAGES + 1);
    const items = startPage === 1 ? [...first.items] : [];
    for (let page = Math.max(2, startPage); page <= lastPage; page += 1) {
      const next = await fetchPage(page);
      items.push(...next.items);
      if (next.items.length < PAGE_SIZE) break;
    }
    return dedupe(items);
  }

  const items = [...first.items];
  for (let page = 2; page <= MAX_PAGES; page += 1) {
    const next = await fetchPage(page);
    items.push(...next.items);
    if (next.items.length < PAGE_SIZE) return dedupe(items);
  }
  const overflow = await fetchPage(MAX_PAGES + 1);
  if (overflow.items.length < PAGE_SIZE) {
    items.push(...overflow.items);
    return dedupe(items);
  }
  throw new Error(`GitHub вернул больше ${MAX_PAGES * PAGE_SIZE} комментариев без Link rel="last".`);
}

/** Последняя страница из Link-заголовка GitHub (`rel="last"`); null — нет/битый. */
function parseLastPageFromLinkHeader(linkHeader: string | null): number | null {
  if (linkHeader === null || linkHeader === '') return null;
  for (const segment of linkHeader.split(',')) {
    if (!/;\s*rel="last"/.test(segment)) continue;
    const match = /<([^>]+)>/.exec(segment);
    if (match === null) continue;
    try {
      const page = Number(new URL(match[1]!).searchParams.get('page'));
      if (Number.isInteger(page) && page > 0) return page;
    } catch {
      continue;
    }
  }
  return null;
}

async function requestJson(
  url: string,
  accessToken: string | null,
  fetchImpl: typeof fetch,
  signal: AbortSignal | undefined,
  timeoutMs: number,
): Promise<unknown> {
  return (await requestJsonWithLink(url, accessToken, fetchImpl, signal, timeoutMs)).payload;
}

async function requestJsonWithLink(
  url: string,
  accessToken: string | null,
  fetchImpl: typeof fetch,
  signal: AbortSignal | undefined,
  timeoutMs: number,
): Promise<{ payload: unknown; link: string | null }> {
  const combined = fetchSignal(signal, timeoutMs);
  try {
    const response = await request(
      url,
      accessToken,
      'application/vnd.github+json',
      fetchImpl,
      combined.signal,
      signal,
      timeoutMs,
    );
    const link = response.headers?.get?.('link') ?? response.headers?.get?.('Link') ?? null;
    try {
      // Тело читается под тем же таймаутом: зависший ответ тоже отменяется.
      return { payload: await response.json(), link };
    } catch (cause) {
      throwBodyReadError(
        `GitHub вернул некорректный JSON${errorDetail(cause)}.`,
        response.status,
        cause,
        signal,
        combined.signal,
        timeoutMs,
      );
    }
  } finally {
    combined.cleanup();
  }
}

async function requestText(
  url: string,
  accessToken: string | null,
  accept: string,
  fetchImpl: typeof fetch,
  signal: AbortSignal | undefined,
  timeoutMs: number,
): Promise<string> {
  const combined = fetchSignal(signal, timeoutMs);
  try {
    const response = await request(
      url,
      accessToken,
      accept,
      fetchImpl,
      combined.signal,
      signal,
      timeoutMs,
    );
    try {
      // Тело читается под тем же таймаутом: зависший ответ тоже отменяется.
      return await response.text();
    } catch (cause) {
      throwBodyReadError(
        `Не удалось прочитать ответ GitHub${errorDetail(cause)}.`,
        response.status,
        cause,
        signal,
        combined.signal,
        timeoutMs,
      );
    }
  } finally {
    combined.cleanup();
  }
}

/** Детали причины сохраняются в тексте ошибки, а не теряются в generic-сообщении. */
function errorDetail(cause: unknown): string {
  return cause instanceof Error && cause.message !== '' ? `: ${cause.message}` : '';
}

function timeoutMessage(timeoutMs: number): string {
  return `GitHub API не ответил за ${timeoutMs} мс. Проверьте соединение и обновите страницу.`;
}

/**
 * Отмена пользовательским signal пробрасывается как есть, таймаут становится
 * DashboardRequestError с понятным текстом, остальное — ошибка чтения тела.
 */
function throwBodyReadError(
  parseMessage: string,
  status: number,
  cause: unknown,
  userSignal: AbortSignal | undefined,
  combined: AbortSignal,
  timeoutMs: number,
): never {
  // Внешняя отмена важнее таймаута; таймаут — раньше generic AbortError,
  // который часть fetch-реализаций отдаёт на abort составного сигнала.
  if (userSignal?.aborted) throwIfAborted(userSignal, cause);
  if (isTimeoutAbort(combined)) throw new DashboardRequestError(timeoutMessage(timeoutMs), status);
  if (cause instanceof Error && cause.name === 'AbortError') throw cause;
  throw new DashboardRequestError(parseMessage, status);
}

async function request(
  url: string,
  accessToken: string | null,
  accept: string,
  fetchImpl: typeof fetch,
  combined: AbortSignal,
  userSignal: AbortSignal | undefined,
  timeoutMs: number,
): Promise<Response> {
  userSignal?.throwIfAborted();
  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: 'GET',
      headers: {
        ...(accessToken !== null ? { Authorization: `Bearer ${accessToken}` } : {}),
        Accept: accept,
        'X-GitHub-Api-Version': '2022-11-28',
      },
      signal: combined,
    });
  } catch (cause) {
    // Внешняя отмена важнее таймаута; таймаут — раньше generic AbortError,
    // который часть fetch-реализаций отдаёт на abort составного сигнала
    // (иначе таймаут пролетал бы сырым AbortError мимо DashboardRequestError
    // и валил весь дашборд вместо понятной ошибки «не ответил за N мс»).
    if (userSignal?.aborted) throwIfAborted(userSignal, cause);
    if (isTimeoutAbort(combined)) throw new DashboardRequestError(timeoutMessage(timeoutMs));
    if (cause instanceof Error && cause.name === 'AbortError') {
      throw cause;
    }
    // Причина сети сохраняется в тексте: без cause.message диагностика в UI
    // сводится к общему «недоступен» и не отличает CORS от обрыва связи.
    throw new DashboardRequestError(
      `GitHub API недоступен${errorDetail(cause)}. Проверьте соединение и обновите страницу.`,
    );
  }
  if (!response.ok) throw new DashboardRequestError(statusMessage(response.status), response.status);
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
