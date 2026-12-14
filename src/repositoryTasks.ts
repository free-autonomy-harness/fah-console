import { CORE_REPO } from './config';

export const REPOSITORY_NAME_PATTERN = /^harness-[a-z0-9_-]+$/;
export const REPOSITORY_TEMPLATES = ['vite', 'leaf'] as const;
export const MAX_REPOSITORY_NAME_LENGTH = 100;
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
      kind: 'validation' | 'github' | 'network' | 'response';
      message: string;
      status?: number;
      fieldErrors?: RepositoryTaskValidationErrors;
    };

export interface CreateRepositoryTaskOptions {
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
}

export function validateRepositoryName(name: string): string | null {
  if (!REPOSITORY_NAME_PATTERN.test(name)) {
    return 'Имя должно быть в формате harness-<slug>; slug: только a-z, 0-9, дефис и подчёркивание.';
  }
  if (name.length > MAX_REPOSITORY_NAME_LENGTH) {
    return `Имя репозитория не должно превышать ${MAX_REPOSITORY_NAME_LENGTH} символов.`;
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
    errors.template = 'Выберите template: vite или leaf.';
  }
  if (draft.description.trim() === '') {
    errors.description = 'Добавьте короткое описание задачи.';
  } else if (draft.description.trim().length > MAX_REPOSITORY_DESCRIPTION_LENGTH) {
    errors.description = `Описание не должно превышать ${MAX_REPOSITORY_DESCRIPTION_LENGTH} символов.`;
  }
  return errors;
}

/** Детерминированная create_repo-команда: labels для запуска не нужны. */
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
 * Создаёт только issue в harness-core OAuth-токеном пользователя.
 * Прямого вызова repo-new или API создания репозитория здесь нет.
 */
export async function createRepositoryTask(
  accessToken: string,
  draft: RepositoryTaskDraft,
  options: CreateRepositoryTaskOptions = {},
): Promise<CreateRepositoryTaskResult> {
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
  options.signal?.throwIfAborted();

  let response: Response;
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
      signal: options.signal,
    });
  } catch (cause) {
    if (options.signal?.aborted || (cause instanceof Error && cause.name === 'AbortError')) {
      throw cause;
    }
    const detail = cause instanceof Error && cause.message !== '' ? ` ${cause.message}` : '';
    return {
      ok: false,
      kind: 'network',
      message: `Не удалось создать issue: GitHub API недоступен.${detail}`,
    };
  }

  const responseText = await readResponseText(response);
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

  return {
    ok: true,
    issueNumber: record.number,
    issueUrl: record.html_url,
    repositoryName: input.name,
    repositoryUrl: `${FUTURE_REPOSITORY_URL}${input.name}`,
  };
}

async function readResponseText(response: Response): Promise<string> {
  try {
    return await response.text();
  } catch {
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
    message: 'GitHub не подтвердил создание issue: в ответе нет номера и ссылки. Проверьте harness-core перед повторной отправкой.',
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
