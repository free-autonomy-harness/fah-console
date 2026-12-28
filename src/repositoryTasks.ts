import type { AccessPolicy } from './access';
import { requireCapability } from './access';
import { DEFAULT_FETCH_TIMEOUT_MS, fetchSignal, isTimeoutAbort } from './auth/fetchTimeout';
import { CORE_REPO } from './config';
import { parseIssueUrl } from './dashboard';

/**
 * Slug имени нового репозитория — зеркало AUTO_SLUG_RE из core/scripts/dispatch.py:
 * произвольное имя без обязательного префикса `harness-`/`fah-` (build_repo_name
 * использует его как есть). Подчёркивания core превращает в дефисы, поэтому
 * принимаем только дефисы — заявленное имя совпадает с созданным.
 */
export const REPOSITORY_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{1,30}$/;
export const REPOSITORY_TEMPLATES = ['vite'] as const;
export const MAX_REPOSITORY_NAME_LENGTH = 31;
export const MAX_REPOSITORY_DESCRIPTION_LENGTH = 280;

const CREATE_ISSUE_URL = `https://api.github.com/repos/${CORE_REPO}/issues`;
const FUTURE_REPOSITORY_URL = 'https://github.com/free-autonomy-harness/';

export type RepositoryTemplate = (typeof REPOSITORY_TEMPLATES)[number];

export interface RepositoryTaskDraft {
  name: string;
  template: string;
  description: string;
  /** Issue-источник (открытая задача дашборда), если заявка создаётся из неё. */
  sourceIssue?: number | null;
}

export interface RepositoryTaskInput {
  name: string;
  template: RepositoryTemplate;
  description: string;
  sourceIssue?: number | null;
}

/** Фаза отправки формы: после submitting/sent повторная отправка запрещена. */
export type RepositorySubmissionPhase = 'idle' | 'submitting' | 'error' | 'sent';

/**
 * Форма блокируется на время запроса и после успеха: повторный submit не
 * должен создать второй issue (двойной клик/Enter).
 */
export function isRepositorySubmissionLocked(phase: RepositorySubmissionPhase): boolean {
  return phase === 'submitting' || phase === 'sent';
}

export interface RepositoryTaskValidationErrors {
  name?: string;
  template?: string;
  description?: string;
}

export interface CreateRepoIssuePayload {
  title: string;
  body: string;
}

export type CreateRepositoryTaskResult =
  | {
      ok: true;
      issueNumber: number;
      issueUrl: string;
      repositoryName: string;
      repositoryUrl: string;
    }
  | {
      ok: false;
      kind: 'forbidden' | 'validation' | 'github' | 'network' | 'response';
      message: string;
      status?: number;
      fieldErrors?: RepositoryTaskValidationErrors;
    };

export interface CreateRepositoryTaskOptions {
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  /** Таймаут одного запроса (fetch + чтение тела), мс. */
  timeoutMs?: number;
  /** Контекст доступа вызывающего UI; гость отсекается до любой сети. */
  access?: AccessPolicy;
}

export function validateRepositoryName(name: string): string | null {
  if (!REPOSITORY_NAME_PATTERN.test(name)) {
    return 'Имя — slug 2–31 символа: только a-z, 0-9 и дефис, начинается с буквы или цифры. ' +
      'Префикс harness- не обязателен; подчёркивания замените на дефис.';
  }
  return null;
}

export function validateRepositoryTask(
  draft: RepositoryTaskDraft,
): RepositoryTaskValidationErrors {
  const errors: RepositoryTaskValidationErrors = {};
  const nameError = validateRepositoryName(draft.name);
  if (nameError !== null) errors.name = nameError;
  if (!REPOSITORY_TEMPLATES.includes(draft.template as RepositoryTemplate)) {
    errors.template = 'Выберите template: vite.';
  }
  if (draft.description.trim() === '') {
    errors.description = 'Добавьте короткое описание задачи.';
  } else if (draft.description.trim().length > MAX_REPOSITORY_DESCRIPTION_LENGTH) {
    errors.description = `Описание не должно превышать ${MAX_REPOSITORY_DESCRIPTION_LENGTH} символов.`;
  }
  return errors;
}

/**
 * Детерминированный текст заявки: фраза-маркер create_repo + имя в коде +
 * явная целая строка `template: …`. Честно о текущем контуре: triage пока не
 * читает `template:`, а `_dispatch_repo_new` всегда создаёт vite-репозиторий;
 * leaf (служебный лист) консолью не создаётся вовсе — только ручным trusted
 * dispatch. Запуск задачи делает triage харнеса по labels (target:<alias>,
 * harness:task и т.п.), которые он вешает сам; создание репозитория —
 * доверенный workflow manage/repo-new, а не консоль и не браузер.
 */
export function buildCreateRepoIssue(input: RepositoryTaskInput): CreateRepoIssuePayload {
  const lines = [
    `создай репо \`${input.name}\``,
    '',
    `template: ${input.template}`,
  ];
  const sourceIssue = input.sourceIssue;
  if (
    sourceIssue !== undefined &&
    sourceIssue !== null &&
    Number.isInteger(sourceIssue) &&
    sourceIssue > 0
  ) {
    lines.push('', `source_issue: #${sourceIssue}`);
  }
  lines.push('', `Описание: ${input.description.trim()}`);
  return {
    title: `create_repo: ${input.name}`,
    body: lines.join('\n'),
  };
}

/**
 * Создаёт только issue в fah-core OAuth-токеном пользователя.
 * Прямого вызова repo-new или API создания репозитория здесь нет.
 */
export async function createRepositoryTask(
  accessToken: string,
  draft: RepositoryTaskDraft,
  options: CreateRepositoryTaskOptions = {},
): Promise<CreateRepositoryTaskResult> {
  if (options.access !== undefined) {
    try {
      requireCapability(options.access, 'createRepository');
    } catch (cause) {
      return {
        ok: false,
        kind: 'forbidden',
        message: cause instanceof Error ? cause.message : 'Гостю создание репозитория недоступно.',
      };
    }
  }
  const fieldErrors = validateRepositoryTask(draft);
  const firstError = fieldErrors.name ?? fieldErrors.template ?? fieldErrors.description;
  if (firstError !== undefined) {
    return { ok: false, kind: 'validation', message: firstError, fieldErrors };
  }

  const input: RepositoryTaskInput = {
    name: draft.name,
    template: draft.template as RepositoryTemplate,
    description: draft.description,
    sourceIssue: draft.sourceIssue ?? null,
  };
  const issue = buildCreateRepoIssue(input);
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
  options.signal?.throwIfAborted();
  const combined = fetchSignal(options.signal, timeoutMs);
  const timeoutFailure = (): CreateRepositoryTaskResult => ({
    ok: false,
    kind: 'network',
    message: `Не удалось создать issue: GitHub API не ответил за ${timeoutMs} мс.`,
  });

  let response: Response;
  let responseText: string;
  try {
    try {
      response = await fetchImpl(CREATE_ISSUE_URL, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          Accept: 'application/vnd.github+json',
          'Content-Type': 'application/json',
          'X-GitHub-Api-Version': '2022-11-28',
        },
        body: JSON.stringify(issue),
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
      // Тело читается под тем же таймаутом: зависший ответ тоже отменяется.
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
    return {
      ok: false,
      kind: 'github',
      status: response.status,
      message: formatGitHubError(response.status, responseText),
    };
  }

  const payload = parseJson(responseText);
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    return malformedIssueResponse();
  }
  const record = payload as Record<string, unknown>;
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
  // номера в fah-core на github.com (https, без userinfo/чужих путей) и
  // возвращаем канонический адрес. Иначе — fail-closed malformed, как для
  // любого другого некорректного подтверждения создания issue.
  const parsedIssueUrl = parseIssueUrl(record.html_url, record.number);
  if (
    parsedIssueUrl === null ||
    new URL(parsedIssueUrl).pathname !== `/${CORE_REPO}/issues/${record.number}`
  ) {
    return malformedIssueResponse();
  }

  return {
    ok: true,
    issueNumber: record.number,
    issueUrl: `https://github.com/${CORE_REPO}/issues/${record.number}`,
    repositoryName: input.name,
    repositoryUrl: `${FUTURE_REPOSITORY_URL}${input.name}`,
  };
}

async function readResponseText(
  response: Response,
  signal: AbortSignal | undefined,
): Promise<string> {
  try {
    return await response.text();
  } catch (cause) {
    // Отмена/таймаут чтения тела не маскируются под пустой ответ:
    // причина пробрасывается, вызывающий отличает внешний abort от таймаута.
    if (
      signal?.aborted ||
      (cause instanceof Error && (cause.name === 'AbortError' || cause.name === 'TimeoutError'))
    ) {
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

function malformedIssueResponse(): CreateRepositoryTaskResult {
  return {
    ok: false,
    kind: 'response',
    message: 'GitHub не подтвердил создание issue: в ответе нет номера и ссылки. Проверьте fah-core перед повторной отправкой.',
  };
}

function formatGitHubError(status: number, responseText: string): string {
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
      return `GitHub не создал issue (${status}): ${parts.join(' — ')}`;
    }
  }
  const detail = responseText.trim() === '' ? 'пустой ответ' : responseText.trim();
  return `GitHub не создал issue (${status}): ${detail}`;
}
