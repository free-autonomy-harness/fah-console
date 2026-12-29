import { DEFAULT_FETCH_TIMEOUT_MS, fetchSignal, isTimeoutAbort } from './auth/fetchTimeout';
import { CORE_REPO } from './config';
import { HARNESS_BOT_LOGIN, HARNESS_STATE_MARKER, extractTaskDetails, parseIssueUrl } from './dashboard';

const GITHUB_API_URL = 'https://api.github.com';
const CORE_HTML_URL = `https://github.com/${CORE_REPO}`;
const REPO_OWNER = 'free-autonomy-harness';
const MAX_PAGES = 10;
const PAGE_SIZE = 100;

/** Базовый интервал опроса статуса issue, мс. */
export const POLL_BASE_INTERVAL_MS = 15_000;
/** Потолок backoff-опроса: статус может висеть в clarify сутки, чаще не нужно. */
export const POLL_MAX_INTERVAL_MS = 120_000;

/**
 * Фазы статуса создания репозитория. `unknown` — нейтральная: issue закрыт,
 * но харнес не подтвердил создание (нет harness:done и ссылки на репозиторий).
 */
export type CreateRepoPhase =
  | 'pending'
  | 'active'
  | 'done'
  | 'failed'
  | 'needs-approval'
  | 'unknown';

/** Опрос продолжается, пока фаза не терминальная: ждём только done или failed. */
export function isTerminalPhase(phase: CreateRepoPhase | null): boolean {
  return phase === 'done' || phase === 'failed';
}

/**
 * Задержка перед следующим опросом: экспоненциальный backoff с потолком.
 * needs-approval (clarify) ждёт вдвое дольше обычного: ответа может не быть
 * часами, частый опрос там бессмысленен.
 */
export function pollDelayMs(phase: CreateRepoPhase | null, attempt: number): number {
  const safeAttempt = Math.max(0, Math.floor(attempt));
  const base = POLL_BASE_INTERVAL_MS * 2 ** Math.min(safeAttempt, 8);
  const widened = phase === 'needs-approval' ? base * 2 : base;
  return Math.min(Math.max(POLL_BASE_INTERVAL_MS, widened), POLL_MAX_INTERVAL_MS);
}

export interface CreateRepoStatus {
  phase: CreateRepoPhase;
  /** Текст из state-комментария харнеса («Сделано: …» / summary), если есть. */
  reason: string | null;
  /** Ссылка на репозиторий: найденная в доверенном комментарии харнеса либо вычисленная по имени. */
  repositoryUrl: string | null;
  /** true — ссылка найдена в доверенном комментарии харнеса (state-маркер или бот); false — ссылка не подтверждена. */
  repositoryUrlConfirmed: boolean;
  issueUrl: string;
}

export type CreateRepoStatusResult =
  | { ok: true; status: CreateRepoStatus }
  | { ok: false; kind: 'github' | 'network' | 'response'; message: string; status?: number };

export interface CreateRepoStatusOptions {
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  /** Таймаут одного запроса (fetch + чтение тела), мс. */
  timeoutMs?: number;
}

/**
 * Читает состояние цепочки issue → triage → manage/repo-new по labels и
 * state-комментариям харнеса. Только GET: ничего не создаёт и не меняет.
 * Ложный success невозможен: «готово» возвращается только по harness:done /
 * закрытому issue, причина отказа — дословный текст ответа харнеса.
 */
export async function fetchCreateRepoStatus(
  accessToken: string,
  issueNumber: number,
  repositoryName: string,
  options: CreateRepoStatusOptions = {},
): Promise<CreateRepoStatusResult> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const signal = options.signal;
  const timeoutMs = options.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;

  const issueResult = await requestJson(
    `${GITHUB_API_URL}/repos/${CORE_REPO}/issues/${issueNumber}`,
    accessToken,
    fetchImpl,
    signal,
    timeoutMs,
  );
  if (!issueResult.ok) return issueResult;

  const issue = issueResult.payload;
  if (!isRecord(issue) || 'pull_request' in issue) {
    return malformed('GitHub вернул неожиданный payload issue (ожидался объект issue).');
  }
  const labels = labelNames(issue.labels);
  const issueState = issue.state === 'closed' ? 'closed' : issue.state === 'open' ? 'open' : null;
  if (issueState === null) {
    return malformed('GitHub issue без корректного state (open/closed).');
  }
  // issueUrl рендерится как <a href>: берём html_url только если это настоящий
  // issue-URL этого номера на github.com, иначе вычисленный canonical-адрес.
  const rawIssueUrl = typeof issue.html_url === 'string' ? issue.html_url.trim() : '';
  const issueUrl =
    parseIssueUrl(rawIssueUrl, issueNumber) ?? `${CORE_HTML_URL}/issues/${issueNumber}`;

  const commentsResult = await requestAllPages(
    `${GITHUB_API_URL}/repos/${CORE_REPO}/issues/${issueNumber}/comments`,
    accessToken,
    fetchImpl,
    signal,
    timeoutMs,
  );
  if (!commentsResult.ok) return commentsResult;

  const details = extractTaskDetails(commentsResult.items);
  const confirmedUrl = findRepositoryUrl(commentsResult.items, repositoryName);
  const phase = phaseFrom(labels, issueState, confirmedUrl);
  const expectedUrl = `https://github.com/${REPO_OWNER}/${repositoryName}`;

  return {
    ok: true,
    status: {
      phase,
      reason: details.summary,
      repositoryUrl:
        confirmedUrl ?? (phase === 'done' ? expectedUrl : null),
      repositoryUrlConfirmed: confirmedUrl !== null,
      issueUrl,
    },
  };
}

/**
 * Порядок важен: явные сигналы харнеса (failed/needs-approval) сильнее
 * активности, активность сильнее done. `done` нельзя вывести из закрытого
 * issue: только harness:done или ссылка на репозиторий в доверенном
 * комментарии харнеса подтверждают создание. Закрытый issue без
 * подтверждения — нейтральный `unknown`, а не ложный success.
 */
function phaseFrom(
  labels: ReadonlySet<string>,
  issueState: 'open' | 'closed',
  confirmedUrl: string | null,
): CreateRepoPhase {
  if (labels.has('harness:failed') || labels.has('harness:blocked')) return 'failed';
  if (labels.has('harness:needs-approval')) return 'needs-approval';
  if (labels.has('harness:active') || labels.has('harness:continue')) return 'active';
  if (labels.has('harness:done')) return 'done';
  if (issueState === 'closed') return confirmedUrl !== null ? 'done' : 'unknown';
  return 'pending';
}

function labelNames(payload: unknown): Set<string> {
  const labels = new Set<string>();
  if (!Array.isArray(payload)) return labels;
  for (const label of payload) {
    if (typeof label === 'string') {
      labels.add(label.toLowerCase());
    } else if (isRecord(label) && typeof label.name === 'string') {
      labels.add(label.name.toLowerCase());
    }
  }
  return labels;
}

/**
 * Ищет в доверенных комментариях харнеса упоминание созданного репозитория —
 * полной ссылкой (github.com/owner/name) или голым `owner/name`. Возвращает
 * канонический URL; совпадение внутри issue/pull-ссылок (…/issues/N)
 * исключено границей.
 */
function findRepositoryUrl(comments: readonly unknown[], repositoryName: string): string | null {
  const escaped = repositoryName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(
    `(?:https://github\\.com/)?${REPO_OWNER}/${escaped}(?=$|[\\s)\\]}>,.;\`])`,
  );
  const canonical = `https://github.com/${REPO_OWNER}/${repositoryName}`;
  for (const comment of comments) {
    if (!isRecord(comment) || typeof comment.body !== 'string') continue;
    if (!isTrustedHarnessComment(comment, comment.body)) continue;
    if (pattern.test(comment.body)) return canonical;
  }
  return null;
}

/**
 * Доверенным считается комментарий бота harness; при отсутствии автора
 * (legacy-фикстуры/ответ без user) — только с state-маркером, как раньше.
 * Комментарий с известным чужим автором не доверенный даже с маркером:
 * маркер не является аутентификацией (та же семантика, что в dashboard).
 */
function isTrustedHarnessComment(comment: Record<string, unknown>, body: string): boolean {
  const author =
    isRecord(comment.user) && typeof comment.user.login === 'string'
      ? comment.user.login
      : null;
  if (author === HARNESS_BOT_LOGIN) return true;
  if (author === null) return body.includes(HARNESS_STATE_MARKER);
  return false;
}

type JsonOutcome =
  | { ok: true; payload: unknown; link: string | null }
  | { ok: false; kind: 'github' | 'network' | 'response'; message: string; status?: number };

type PagesOutcome =
  | { ok: true; items: unknown[] }
  | { ok: false; kind: 'github' | 'network' | 'response'; message: string; status?: number };

/**
 * Последняя страница из Link-заголовка GitHub (`rel="last"`); null — нет
 * заголовка или он не распарсился.
 */
function parseLastPageFromLinkHeader(linkHeader: string | null): number | null {
  if (linkHeader === null || linkHeader === '') return null;
  for (const segment of linkHeader.split(',')) {
    if (!/;\s*rel="last"/.test(segment)) continue;
    const urlMatch = /<([^>]+)>/.exec(segment);
    if (urlMatch === null) continue;
    try {
      const page = Number(new URL(urlMatch[1]!).searchParams.get('page'));
      if (Number.isInteger(page) && page > 0) return page;
    } catch {
      continue;
    }
  }
  return null;
}

/**
 * Читает комментарии issue. Страница 1 — всегда; если она полная, хвост
 * докачивается по `Link rel="last"` (последние MAX_PAGES страниц, как в
 * testUser.fetchAllComments): подтверждение харнеса на 11-й+ странице не
 * должно теряться. Если последней страницы не видно ни из Link, ни из
 * неполной страницы за MAX_PAGES — fail-closed ошибка `response`, а не
 * молчаливое `ok:true` с обрезанным списком.
 */
async function requestAllPages(
  url: string,
  accessToken: string,
  fetchImpl: typeof fetch,
  signal: AbortSignal | undefined,
  timeoutMs: number,
): Promise<PagesOutcome> {
  const fetchPage = async (
    page: number,
  ): Promise<
    | { ok: true; items: unknown[]; link: string | null }
    | { ok: false; kind: 'github' | 'network' | 'response'; message: string; status?: number }
  > => {
    const query = new URLSearchParams({
      per_page: String(PAGE_SIZE),
      page: String(page),
    });
    const result = await requestJson(
      `${url}?${query.toString()}`,
      accessToken,
      fetchImpl,
      signal,
      timeoutMs,
    );
    if (!result.ok) return result;
    if (!Array.isArray(result.payload)) {
      return {
        ok: false,
        kind: 'response',
        message: 'GitHub вернул неожиданный payload комментариев (ожидался массив).',
      };
    }
    return { ok: true, items: result.payload, link: result.link };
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
  if (!first.ok) return first;
  if (first.items.length < PAGE_SIZE) return { ok: true, items: first.items };

  const lastPage = parseLastPageFromLinkHeader(first.link);
  if (lastPage !== null && lastPage > 1) {
    const startPage = Math.max(1, lastPage - MAX_PAGES + 1);
    const items = startPage === 1 ? [...first.items] : [];
    for (let page = Math.max(2, startPage); page <= lastPage; page += 1) {
      const next = await fetchPage(page);
      if (!next.ok) return next;
      items.push(...next.items);
      if (next.items.length < PAGE_SIZE) break;
    }
    return { ok: true, items: dedupe(items) };
  }

  const items = [...first.items];
  for (let page = 2; page <= MAX_PAGES; page += 1) {
    const next = await fetchPage(page);
    if (!next.ok) return next;
    items.push(...next.items);
    if (next.items.length < PAGE_SIZE) return { ok: true, items };
  }
  // Все MAX_PAGES страниц полные, а хвост из Link неизвестен. Пробуем
  // следующую страницу: пустая/неполная — список полный; полная — данных
  // больше, чем можно молча отдать, поэтому fail-closed ошибка `response`.
  const overflow = await fetchPage(MAX_PAGES + 1);
  if (!overflow.ok) return overflow;
  if (overflow.items.length < PAGE_SIZE) {
    items.push(...overflow.items);
    return { ok: true, items: dedupe(items) };
  }
  return {
    ok: false,
    kind: 'response',
    message: `GitHub вернул больше ${MAX_PAGES * PAGE_SIZE} комментариев без Link rel="last": полный список недоступен.`,
  };
}

async function requestJson(
  url: string,
  accessToken: string,
  fetchImpl: typeof fetch,
  signal: AbortSignal | undefined,
  timeoutMs: number,
): Promise<JsonOutcome> {
  signal?.throwIfAborted();
  const combined = fetchSignal(signal, timeoutMs);
  const timeoutFailure = (): JsonOutcome => ({
    ok: false,
    kind: 'network',
    message: `GitHub API не ответил за ${timeoutMs} мс, статус create_repo не получен.`,
  });
  let response: Response;
  let text: string;
  try {
    try {
      response = await fetchImpl(url, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
        },
        signal: combined.signal,
      });
    } catch (cause) {
      if (signal?.aborted) throw cause;
      if (isTimeoutAbort(combined.signal)) return timeoutFailure();
      if (cause instanceof Error && cause.name === 'AbortError') throw cause;
      const detail = cause instanceof Error && cause.message !== '' ? ` ${cause.message}` : '';
      return {
        ok: false,
        kind: 'network',
        message: `GitHub API недоступен, статус create_repo не получен.${detail}`,
      };
    }

    try {
      // Тело читается под тем же таймаутом: зависший ответ тоже отменяется.
      text = await readText(response, combined.signal);
    } catch (cause) {
      if (signal?.aborted) throw cause;
      if (isTimeoutAbort(combined.signal)) return timeoutFailure();
      throw cause;
    }
  } finally {
    combined.cleanup();
  }

  if (!response.ok) {
    return { ok: false, kind: 'github', status: response.status, message: statusMessage(response.status, text) };
  }
  try {
    return {
      ok: true,
      payload: JSON.parse(text) as unknown,
      link: response.headers?.get?.('link') ?? response.headers?.get?.('Link') ?? null,
    };
  } catch {
    return { ok: false, kind: 'response', message: 'GitHub вернул некорректный JSON.' };
  }
}

async function readText(
  response: Response,
  signal: AbortSignal | undefined,
): Promise<string> {
  try {
    return await response.text();
  } catch (cause) {
    // Отмена/таймаут чтения тела не маскируются под пустой ответ: причина
    // пробрасывается, вызывающий отличает внешний abort от таймаута.
    if (
      signal?.aborted ||
      (cause instanceof Error && (cause.name === 'AbortError' || cause.name === 'TimeoutError'))
    ) {
      throw cause;
    }
    return '';
  }
}

function statusMessage(status: number, body: string): string {
  if (status === 401) {
    return 'GitHub не принял OAuth-сессию (401). Выйдите и войдите снова.';
  }
  if (status === 403) {
    return 'GitHub ограничил доступ (403): нет прав на чтение fah-core или исчерпан лимит API.';
  }
  if (status === 404) {
    return 'Issue не найдена (404): она могла быть удалена; проверьте fah-core вручную.';
  }
  const detail = body.trim();
  return detail === ''
    ? `GitHub API вернул ошибку ${status}.`
    : `GitHub API вернул ошибку ${status}: ${detail.slice(0, 200)}`;
}

function malformed(message: string): CreateRepoStatusResult {
  return { ok: false, kind: 'response', message };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
