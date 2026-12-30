import type { AccessPolicy } from './access';
import { requireCapability } from './access';
import { DEFAULT_FETCH_TIMEOUT_MS, fetchSignal, isTimeoutAbort } from './auth/fetchTimeout';
import { CORE_REPO } from './config';
import { parseIssueUrl } from './dashboard';
import { REPO_SLUG_PATTERN } from './repoSlug';

/**
 * Создание issue в target-репозитории (C-4, fah-core#289 PR2).
 *
 * Консоль ходит в GitHub API напрямую OAuth-токеном пользователя: серверного
 * прокси и хранения токена здесь нет. Гость отсекается capability-guard'ом до
 * любой сети; используется та же операторская capability `createRepository`,
 * чтобы не расширять контракт из 5 capability (матрица живёт в access.ts).
 *
 * В localStorage ничего не пишется: ни токен, ни черновик, ни выбранные labels.
 * GET labels и POST issue идут с `cache: 'no-store'` — браузер не должен
 * подсунуть старый список labels или закешировать ответ создания.
 */

export const GITHUB_API_URL = 'https://api.github.com';

/** Лимиты GitHub для issue: title 256, body 65536, label 50 символов. */
export const MAX_ISSUE_TITLE_LENGTH = 256;
export const MAX_ISSUE_BODY_LENGTH = 65_536;
export const MAX_ISSUE_LABEL_LENGTH = 50;
export const MAX_ISSUE_LABELS = 20;

/** Префикс target-лейбла, по которому triage харнеса маршрутизирует issue. */
export const TARGET_LABEL_PREFIX = 'target:';

/** Реэкспорт общего строгого slug-валидатора (см. repoSlug.ts). */
export { REPO_SLUG_PATTERN };

export interface IssueTargetOption {
  alias: string;
  repo: string;
}

export interface IssueDraft {
  repo: string;
  title: string;
  body: string;
  labels: readonly string[];
  /** Алиас target'а: для issue в fah-core добавляет label `target:<alias>`. */
  targetAlias?: string | null;
}

export interface IssueValidationErrors {
  repo?: string;
  title?: string;
  body?: string;
  labels?: string;
}

/** Фаза отправки формы: после submitting/created повторная отправка запрещена. */
export type IssueSubmissionPhase = 'idle' | 'submitting' | 'error' | 'created';

/**
 * Форма блокируется на время запроса и после успеха: повторный submit не
 * должен создать вторую issue (двойной клик/Enter).
 */
export function isIssueSubmissionLocked(phase: IssueSubmissionPhase): boolean {
  return phase === 'submitting' || phase === 'created';
}

export function targetLabel(alias: string): string {
  return `${TARGET_LABEL_PREFIX}${alias.trim()}`;
}

/** Trim, отбрасывание пустых и дедупликация с сохранением порядка. */
export function normalizeLabels(labels: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of labels) {
    const label = raw.trim();
    if (label === '' || seen.has(label)) continue;
    seen.add(label);
    result.push(label);
  }
  return result;
}

/**
 * Итоговые labels issue: выбранные в форме плюс `target:<alias>`, если issue
 * создаётся в fah-core по выбранному target'у. Для issue в проектном
 * репозитории target-лейбл не добавляется: triage читает его только в core.
 */
export function buildIssueLabels(
  draft: Pick<IssueDraft, 'repo' | 'labels' | 'targetAlias'>,
): string[] {
  const labels = normalizeLabels(draft.labels);
  const alias = draft.targetAlias?.trim() ?? '';
  if (alias !== '' && draft.repo.trim() === CORE_REPO) {
    const label = targetLabel(alias);
    if (!labels.includes(label)) labels.push(label);
  }
  return labels;
}

function invalidLabel(labels: readonly string[]): string | null {
  if (labels.length > MAX_ISSUE_LABELS) {
    return `Не больше ${MAX_ISSUE_LABELS} labels на issue.`;
  }
  for (const label of labels) {
    if (label.length > MAX_ISSUE_LABEL_LENGTH) {
      return `Label «${label.slice(0, 20)}…» длиннее ${MAX_ISSUE_LABEL_LENGTH} символов.`;
    }
    // Управляющие символы (перевод строки и т.п.) сломали бы список labels.
    if (/[\u0000-\u001f\u007f]/.test(label)) {
      return `Label «${label.slice(0, 20)}» содержит управляющие символы.`;
    }
  }
  return null;
}

export function validateIssueDraft(draft: IssueDraft): IssueValidationErrors {
  const errors: IssueValidationErrors = {};
  const repo = draft.repo.trim();
  if (repo === '') {
    errors.repo = 'Выберите репозиторий.';
  } else if (!REPO_SLUG_PATTERN.test(repo)) {
    errors.repo = 'Репозиторий указывается как owner/name, например free-autonomy-harness/fah-core.';
  }
  const title = draft.title.trim();
  if (title === '') {
    errors.title = 'Добавьте заголовок issue.';
  } else if (title.length > MAX_ISSUE_TITLE_LENGTH) {
    errors.title = `Заголовок не должен превышать ${MAX_ISSUE_TITLE_LENGTH} символов.`;
  }
  if (draft.body.length > MAX_ISSUE_BODY_LENGTH) {
    errors.body = `Тело issue не должно превышать ${MAX_ISSUE_BODY_LENGTH} символов.`;
  }
  const labelError = invalidLabel(buildIssueLabels(draft));
  if (labelError !== null) errors.labels = labelError;
  return errors;
}

export interface CreateIssuePayload {
  title: string;
  body?: string;
  labels?: string[];
}

/** Тело отправляется как есть (markdown); пустые поля в payload не попадают. */
export function buildCreateIssuePayload(draft: IssueDraft): CreateIssuePayload {
  const payload: CreateIssuePayload = { title: draft.title.trim() };
  if (draft.body.trim() !== '') payload.body = draft.body;
  const labels = buildIssueLabels(draft);
  if (labels.length > 0) payload.labels = labels;
  return payload;
}

export type IssueErrorKind =
  | 'forbidden'
  | 'validation'
  | 'auth'
  | 'permission'
  | 'not-found'
  | 'invalid'
  | 'rate-limit'
  | 'github'
  | 'network'
  | 'response';

export type CreateIssueResult =
  | { ok: true; repo: string; issueNumber: number; issueUrl: string }
  | {
      ok: false;
      kind: IssueErrorKind;
      message: string;
      status?: number;
      fieldErrors?: IssueValidationErrors;
    };

export type LoadIssueLabelsResult =
  | { ok: true; labels: string[] }
  | { ok: false; kind: IssueErrorKind; message: string; status?: number };

export interface IssueRequestOptions {
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  /** Таймаут одного запроса (fetch + чтение тела), мс. */
  timeoutMs?: number;
  /** Контекст доступа вызывающего UI; гость отсекается до любой сети. */
  access?: AccessPolicy;
}

/**
 * Гостевой гейт до сети и до чтения черновика. Без access (чистый API-вызов)
 * проверка остаётся на вызывающем UI, как в repositoryTasks.
 */
function accessDenied(
  access: AccessPolicy | undefined,
): { kind: 'forbidden'; message: string } | null {
  if (access === undefined) return null;
  try {
    requireCapability(access, 'createRepository');
    return null;
  } catch (cause) {
    return {
      kind: 'forbidden',
      message: cause instanceof Error ? cause.message : 'Гостю создание issue недоступно.',
    };
  }
}

function authHeaders(accessToken: string): Record<string, string> {
  return {
    Authorization: `Bearer ${accessToken}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
  };
}

export async function createIssue(
  accessToken: string,
  draft: IssueDraft,
  options: IssueRequestOptions = {},
): Promise<CreateIssueResult> {
  const denied = accessDenied(options.access);
  if (denied !== null) return { ok: false, ...denied };

  const fieldErrors = validateIssueDraft(draft);
  const firstError = fieldErrors.repo ?? fieldErrors.title ?? fieldErrors.body ?? fieldErrors.labels;
  if (firstError !== undefined) {
    return { ok: false, kind: 'validation', message: firstError, fieldErrors };
  }

  const repo = draft.repo.trim();
  const payload = buildCreateIssuePayload(draft);
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
  options.signal?.throwIfAborted();
  const combined = fetchSignal(options.signal, timeoutMs);
  const timeoutFailure = (): CreateIssueResult => ({
    ok: false,
    kind: 'network',
    message: `Не удалось создать issue: GitHub API не ответил за ${timeoutMs} мс.`,
  });

  let response: Response;
  let responseText: string;
  try {
    try {
      response = await fetchImpl(`${GITHUB_API_URL}/repos/${repo}/issues`, {
        method: 'POST',
        headers: {
          ...authHeaders(accessToken),
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
        cache: 'no-store',
        signal: combined.signal,
      });
    } catch (cause) {
      if (options.signal?.aborted) throw cause;
      if (isTimeoutAbort(combined.signal)) return timeoutFailure();
      if (cause instanceof Error && cause.name === 'AbortError') throw cause;
      const detail = cause instanceof Error && cause.message !== '' ? ` ${cause.message}` : '';
      return {
        ok: false,
        kind: 'network',
        message: `Не удалось создать issue: GitHub API недоступен.${detail}`,
      };
    }

    try {
      responseText = await readResponseText(response, combined.signal);
    } catch (cause) {
      if (options.signal?.aborted) throw cause;
      if (isTimeoutAbort(combined.signal)) return timeoutFailure();
      throw cause;
    }
  } finally {
    combined.cleanup();
  }

  if (!response.ok) {
    return { ok: false, ...statusFailure(response.status, responseText, response.headers) };
  }

  const payloadJson = parseJson(responseText);
  if (typeof payloadJson !== 'object' || payloadJson === null || Array.isArray(payloadJson)) {
    return malformedIssueResponse();
  }
  const record = payloadJson as Record<string, unknown>;
  if (
    typeof record.number !== 'number' ||
    !Number.isInteger(record.number) ||
    record.number <= 0 ||
    typeof record.html_url !== 'string' ||
    record.html_url === ''
  ) {
    return malformedIssueResponse();
  }
  // html_url попадает в <a href>: принимаем только настоящий issue-URL этого
  // номера в запрошенном репозитории на github.com (https, тот же фильтр, что
  // в dashboard + сверка owner/repo с черновиком, как в repositoryTasks) — иначе
  // fail-closed, как для любого другого malformed ответа: чужой репозиторий в
  // теле ответа не должен рендериться как ссылка на созданную issue.
  const parsedIssueUrl = parseIssueUrl(record.html_url, record.number);
  if (parsedIssueUrl === null) {
    return malformedIssueResponse();
  }
  const parts = new URL(parsedIssueUrl).pathname.split('/').filter(Boolean);
  if (`${parts[0]}/${parts[1]}`.toLowerCase() !== repo.toLowerCase()) {
    return malformedIssueResponse();
  }

  return {
    ok: true,
    repo,
    issueNumber: record.number,
    issueUrl: `https://github.com/${repo}/issues/${record.number}`,
  };
}

/** Размер страницы labels и предел страниц: 10×100 = 1000 labels. */
export const LABELS_PER_PAGE = 100;
export const MAX_LABEL_PAGES = 10;

/**
 * Следующая страница из Link-заголовка GitHub (`<url>; rel="next"`).
 * Возвращается только URL: проверку origin делает вызывающий, чтобы чужой хост
 * из заголовка не получил Authorization-токен.
 */
export function nextLabelsPageUrl(linkHeader: string | null): string | null {
  if (linkHeader === null) return null;
  const match = /<([^>]+)>\s*;\s*rel="next"/.exec(linkHeader);
  return match === null ? null : match[1];
}

/**
 * Labels репозитория для multi-select. Публичный список можно читать и без
 * токена, но форма операторская: тот же гостевой гейт и no-store.
 *
 * Страницы читаются по Link-заголовку до конца, но не больше MAX_LABEL_PAGES:
 * усечённый список молча не отдаётся (в форме выбрали бы несуществующий label),
 * вместо этого возвращается честная ошибка. Следующая страница запрашивается
 * только на том же API-origin.
 */
export async function loadRepositoryLabels(
  accessToken: string,
  repo: string,
  options: IssueRequestOptions = {},
): Promise<LoadIssueLabelsResult> {
  const denied = accessDenied(options.access);
  if (denied !== null) return { ok: false, ...denied };

  const slug = repo.trim();
  if (!REPO_SLUG_PATTERN.test(slug)) {
    return {
      ok: false,
      kind: 'validation',
      message: 'Репозиторий указывается как owner/name, например free-autonomy-harness/fah-core.',
    };
  }

  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
  options.signal?.throwIfAborted();

  const labels: string[] = [];
  const seen = new Set<string>();
  const visited = new Set<string>();
  let nextUrl: string | null = `${GITHUB_API_URL}/repos/${slug}/labels?per_page=${LABELS_PER_PAGE}`;

  for (let page = 1; nextUrl !== null; page += 1) {
    if (page > MAX_LABEL_PAGES) {
      return {
        ok: false,
        kind: 'response',
        message:
          `В репозитории больше ${MAX_LABEL_PAGES * LABELS_PER_PAGE} labels: ` +
          'список не загружен целиком, чтобы не усекать его молча.',
      };
    }
    if (visited.has(nextUrl)) {
      return {
        ok: false,
        kind: 'response',
        message: 'GitHub вернул повторяющуюся страницу labels: загрузка остановлена.',
      };
    }
    visited.add(nextUrl);
    options.signal?.throwIfAborted();
    const combined = fetchSignal(options.signal, timeoutMs);
    const timeoutFailure = (): LoadIssueLabelsResult => ({
      ok: false,
      kind: 'network',
      message: `Не удалось загрузить labels: GitHub API не ответил за ${timeoutMs} мс.`,
    });

    let response: Response;
    let responseText: string;
    try {
      try {
        response = await fetchImpl(nextUrl, {
          method: 'GET',
          headers: authHeaders(accessToken),
          cache: 'no-store',
          signal: combined.signal,
        });
      } catch (cause) {
        if (options.signal?.aborted) throw cause;
        if (isTimeoutAbort(combined.signal)) return timeoutFailure();
        if (cause instanceof Error && cause.name === 'AbortError') throw cause;
        const detail = cause instanceof Error && cause.message !== '' ? ` ${cause.message}` : '';
        return {
          ok: false,
          kind: 'network',
          message: `Не удалось загрузить labels: GitHub API недоступен.${detail}`,
        };
      }

      try {
        responseText = await readResponseText(response, combined.signal);
      } catch (cause) {
        if (options.signal?.aborted) throw cause;
        if (isTimeoutAbort(combined.signal)) return timeoutFailure();
        throw cause;
      }
    } finally {
      combined.cleanup();
    }

    if (!response.ok) {
      return { ok: false, ...statusFailure(response.status, responseText, response.headers) };
    }

    const payloadJson = parseJson(responseText);
    if (!Array.isArray(payloadJson)) {
      return {
        ok: false,
        kind: 'response',
        message: 'GitHub вернул неожиданный ответ вместо списка labels. Повторите позже.',
      };
    }
    for (const item of payloadJson) {
      if (typeof item !== 'object' || item === null || Array.isArray(item)) continue;
      const name = (item as Record<string, unknown>).name;
      if (typeof name !== 'string') continue;
      const label = name.trim();
      if (label === '' || seen.has(label)) continue;
      seen.add(label);
      labels.push(label);
    }

    const next = nextLabelsPageUrl(response.headers.get('link'));
    if (next !== null && !next.startsWith(`${GITHUB_API_URL}/`)) {
      return {
        ok: false,
        kind: 'response',
        message:
          'GitHub вернул ссылку пагинации на чужой хост: следующая страница labels не запрашивалась.',
      };
    }
    nextUrl = next;
  }
  return { ok: true, labels };
}

async function readResponseText(response: Response, signal: AbortSignal): Promise<string> {
  try {
    return await response.text();
  } catch (cause) {
    // Отмена/таймаут чтения тела не маскируются под пустой ответ: причина
    // пробрасывается, вызывающий отличает внешний abort от таймаута.
    if (signal.aborted || (cause instanceof Error && (cause.name === 'AbortError' || cause.name === 'TimeoutError'))) {
      throw cause;
    }
    return '';
  }
}

function parseJson(source: string): unknown {
  try {
    return JSON.parse(source) as unknown;
  } catch {
    return null;
  }
}

function malformedIssueResponse(): CreateIssueResult {
  return {
    ok: false,
    kind: 'response',
    message:
      'GitHub не подтвердил создание issue: в ответе нет номера и ссылки. Проверьте репозиторий перед повторной отправкой.',
  };
}

interface StatusFailure {
  kind: IssueErrorKind;
  status: number;
  message: string;
}

/**
 * Человеческий текст по статусу GitHub без секретов: в сообщение попадает
 * только ответ API, никогда не токен запроса.
 */
function statusFailure(status: number, responseText: string, headers?: Headers): StatusFailure {
  switch (status) {
    case 401:
      return {
        kind: 'auth',
        status,
        message: 'GitHub не принял токен (401): сессия истекла. Войдите через GitHub заново.',
      };
    case 403: {
      const remaining = headers?.get('x-ratelimit-remaining') ?? null;
      const retryAfter = headers?.get('retry-after') ?? null;
      if (remaining === '0') {
        return {
          kind: 'rate-limit',
          status,
          message: `GitHub ограничил запросы (403): лимит исчерпан.${retryAfterHint(headers) || ' Подождите и повторите.'}`,
        };
      }
      // Secondary rate limit: GitHub отвечает 403 без исчерпанного primary
      // лимита, но с Retry-After — это троттлинг, а не отсутствие прав.
      if (retryAfter !== null && retryAfter.trim() !== '') {
        return {
          kind: 'rate-limit',
          status,
          message: `GitHub ограничил частоту запросов (403).${retryAfterHint(headers) || ' Подождите и повторите.'}`,
        };
      }
      return {
        kind: 'permission',
        status,
        message:
          'GitHub запретил действие (403): у токена или аккаунта нет прав в этом репозитории.',
      };
    }
    case 404:
      return {
        kind: 'not-found',
        status,
        message: 'Репозиторий не найден (404) или недоступен токену. Проверьте owner/name и права.',
      };
    case 422:
      return {
        kind: 'invalid',
        status,
        message: `GitHub отклонил данные issue (422): ${githubMessage(responseText)}`,
      };
    case 429:
      return {
        kind: 'rate-limit',
        status,
        message: `Слишком много запросов к GitHub (429).${retryAfterHint(headers) || ' Подождите минуту и повторите.'}`,
      };
    default:
      return {
        kind: 'github',
        status,
        message: `GitHub ответил ошибкой ${status}: ${githubMessage(responseText)}`,
      };
  }
}

/**
 * Подсказка из Retry-After (только числовые секунды). HTTP-дату не разбираем:
 * не показываем оператору сырое значение заголовка и не считаем время наугад.
 */
function retryAfterHint(headers?: Headers): string {
  const raw = headers?.get('retry-after')?.trim() ?? '';
  if (raw === '') return '';
  const seconds = Number(raw);
  if (!Number.isFinite(seconds) || seconds <= 0) return '';
  return ` Повторите примерно через ${Math.ceil(seconds)} с.`;
}

function githubMessage(responseText: string): string {
  const payload = parseJson(responseText);
  if (typeof payload === 'object' && payload !== null && !Array.isArray(payload)) {
    const record = payload as Record<string, unknown>;
    const parts: string[] = [];
    if (typeof record.message === 'string' && record.message !== '') {
      parts.push(record.message);
    }
    if (record.errors !== undefined) {
      parts.push(JSON.stringify(record.errors));
    }
    if (parts.length > 0) {
      return parts.join(' — ');
    }
  }
  const detail = responseText.trim();
  return detail === '' ? 'пустой ответ' : detail;
}
