import { DEFAULT_FETCH_TIMEOUT_MS, fetchSignal, isTimeoutAbort } from './auth/fetchTimeout';
import {
  KEY_VAULT_REPO,
  RUNBOOK_PATH_CANDIDATES,
  RUNBOOK_REPO,
  RUNBOOK_SECTION_TITLE,
} from './config';

const GITHUB_API_URL = 'https://api.github.com';

/** Одна строка инвентаря ручных касаний P4.3 из operator-runbook. */
export interface RunbookItem {
  /** Стабильный id (хеш текста «Действие»): переживает правки runbook. */
  id: string;
  action: string;
  when: string;
  why: string;
  instruction: string;
  status: string;
  statusKind: RunbookStatusKind;
  /** Номер строки таблицы в markdown-файле (1-based) для deep-link #L<n>. */
  line: number;
  /** Имена секретов/переменных (UPPER_CASE в backticks), упомянутые в пункте. */
  secrets: string[];
}

export type RunbookStatusKind = 'done' | 'open' | 'unknown';

export interface RunbookLoadResult {
  items: RunbookItem[];
  /** Путь файла внутри RUNBOOK_REPO, который реально отдал GitHub. */
  path: string;
}

export interface RunbookOptions {
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  /** Таймаут одного запроса, мс (по умолчанию DEFAULT_FETCH_TIMEOUT_MS). */
  timeoutMs?: number;
}

class RunbookRequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RunbookRequestError';
  }
}

/**
 * Разбирает секцию «Что остаётся руками» (инвентарь P4.3) runbook'а и
 * возвращает все строки её таблицы. Таблица — единственный источник:
 * каждая строка таблицы обязана стать пунктом, иначе бросаем ошибку.
 */
export function parseRunbookManualTouches(markdown: string): RunbookItem[] {
  const lines = markdown.replace(/^\uFEFF/, '').split(/\r?\n/);
  const section = findSection(lines, RUNBOOK_SECTION_TITLE);
  if (section === null) {
    throw new Error(`В runbook нет секции «${RUNBOOK_SECTION_TITLE}» (P4.3).`);
  }
  const table = findManualTouchesTable(lines, section.start, section.end);
  if (table === null) {
    throw new Error('В секции P4.3 нет таблицы с колонками «Действие» и «Статус».');
  }
  const header = splitTableRow(lines[table.headerLine]!);
  const columns = mapHeaderColumns(header);
  const items: RunbookItem[] = [];
  for (let index = table.headerLine + 1; index < table.end; index += 1) {
    const raw = lines[index]!;
    if (!raw.trimStart().startsWith('|')) continue;
    const cells = splitTableRow(raw);
    if (isSeparatorRow(cells)) continue;
    if (cells.length !== header.length) {
      throw new Error(
        `Строка ${index + 1} таблицы P4.3: ожидалось ${header.length} колонок, получено ${cells.length}.`,
      );
    }
    const action = cell(cells, columns.action);
    if (action === '') {
      throw new Error(`Строка ${index + 1} таблицы P4.3: пустая колонка «Действие».`);
    }
    const status = cell(cells, columns.status);
    const text = [action, cell(cells, columns.when), cell(cells, columns.why), cell(cells, columns.instruction), status].join('\n');
    const item: RunbookItem = {
      id: runbookItemId(action),
      action,
      when: cell(cells, columns.when),
      why: cell(cells, columns.why),
      instruction: cell(cells, columns.instruction),
      status,
      statusKind: classifyRunbookStatus(status),
      line: index + 1,
      secrets: extractSecretNames(text),
    };
    items.push(item);
  }
  if (items.length === 0) {
    throw new Error('Таблица P4.3 пуста: нет ни одного ручного пункта.');
  }
  return items;
}

interface Section {
  start: number;
  end: number;
  level: number;
}

/** Ищет заголовок секции по подстроке; секция длится до следующего заголовка того же или высшего уровня. */
function findSection(lines: string[], title: string): Section | null {
  const needle = title.toLowerCase();
  for (let index = 0; index < lines.length; index += 1) {
    const match = /^(#{1,6})\s+(.*)$/.exec(lines[index]!.trim());
    if (match === null) continue;
    if (!match[2]!.toLowerCase().includes(needle)) continue;
    const level = match[1]!.length;
    let end = lines.length;
    for (let next = index + 1; next < lines.length; next += 1) {
      const nextMatch = /^(#{1,6})\s+/.exec(lines[next]!.trim());
      if (nextMatch !== null && nextMatch[1]!.length <= level) {
        end = next;
        break;
      }
    }
    return { start: index, end, level };
  }
  return null;
}

interface Table {
  headerLine: number;
  end: number;
}

/** Первая таблица секции, в шапке которой есть колонки «Действие» и «Статус». */
function findManualTouchesTable(lines: string[], start: number, end: number): Table | null {
  let index = start + 1;
  while (index < end) {
    if (!lines[index]!.trimStart().startsWith('|')) {
      index += 1;
      continue;
    }
    const headerLine = index;
    const header = splitTableRow(lines[headerLine]!);
    const names = header.map((name) => normalizeHeader(name));
    if (names.some((name) => name.startsWith('действие')) && names.some((name) => name === 'статус')) {
      let tableEnd = headerLine + 1;
      while (tableEnd < end && lines[tableEnd]!.trimStart().startsWith('|')) tableEnd += 1;
      return { headerLine, end: tableEnd };
    }
    // Не та таблица: пропускаем весь блок подряд идущих строк '|'.
    while (index < end && lines[index]!.trimStart().startsWith('|')) index += 1;
  }
  return null;
}

interface ColumnMap {
  action: number;
  when: number;
  why: number;
  instruction: number;
  status: number;
}

function mapHeaderColumns(header: string[]): ColumnMap {
  const find = (test: (name: string) => boolean): number => {
    const index = header.findIndex((name) => test(normalizeHeader(name)));
    if (index < 0) throw new Error('В шапке таблицы P4.3 нет обязательной колонки.');
    return index;
  };
  return {
    action: find((name) => name.startsWith('действие')),
    when: find((name) => name.startsWith('когда')),
    why: find((name) => name.startsWith('почему')),
    instruction: find((name) => name.startsWith('инструкция')),
    status: find((name) => name === 'статус'),
  };
}

function normalizeHeader(name: string): string {
  return name.trim().toLowerCase().replace(/[*_`]/g, '');
}

function cell(cells: string[], index: number): string {
  return (cells[index] ?? '').trim();
}

/** Разбивает строку таблицы по неэкранированным `|`. */
export function splitTableRow(line: string): string[] {
  const trimmed = line.trim();
  const body = trimmed.startsWith('|') ? trimmed.slice(1) : trimmed;
  const raw = body.endsWith('|') && !body.endsWith('\\|') ? body.slice(0, -1) : body;
  const cells: string[] = [];
  let current = '';
  for (let index = 0; index < raw.length; index += 1) {
    const char = raw[index]!;
    if (char === '\\' && raw[index + 1] === '|') {
      current += '|';
      index += 1;
    } else if (char === '|') {
      cells.push(current);
      current = '';
    } else {
      current += char;
    }
  }
  cells.push(current);
  return cells.map((value) => value.trim());
}

function isSeparatorRow(cells: string[]): boolean {
  return cells.length > 0 && cells.every((value) => /^:?-{3,}:?$/.test(value));
}

/**
 * Статус из runbook: «сделано» сворачивается, явные маркеры невыполненности
 * («не сделано», «частично сделано», «пока ручной», «ещё не …», «добавит»)
 * оставляют пункт активным. Порядок проверок важен: «не сделано» тоже
 * содержит подстроку «сделано».
 */
export function classifyRunbookStatus(status: string): RunbookStatusKind {
  const text = status.toLowerCase();
  if (
    /не\s+сделано|не\s+автоматизировано|частично\s+сделано|пока\s+ручн|ещё\s+не|добавит|ручной\s+шаг|впереди/.test(
      text,
    )
  ) {
    return 'open';
  }
  if (/сделано/.test(text)) return 'done';
  return 'unknown';
}

/**
 * Имена секретов/переменных из backtick-токенов вида UPPER_SNAKE (имена,
 * не значения). Фильтруем кодовые константы вида `BASE_PATH`/`OAUTH_SCOPE`/
 * одиночные глаголы вроде `PUT`: там нет подчёркивания или явный суффикс
 * пути/scope. Имена появляются только из runtime-текста runbook, поэтому
 * статический guard no-client-secrets не видит настоящие имена в коде.
 */
export function extractSecretNames(text: string): string[] {
  const names = new Set<string>();
  for (const match of text.matchAll(/`([^`\n]+)`/g)) {
    const token = match[1]!.trim();
    if (!/^[A-Z][A-Z0-9_]{4,}$/.test(token)) continue;
    if (!token.includes('_')) continue;
    if (/_(PATH|URL|SCOPE)$/.test(token)) continue;
    names.add(token);
  }
  return [...names];
}

/** Стабильный короткий id пункта: djb2-хеш нормализованного текста «Действие». */
export function runbookItemId(action: string): string {
  const normalized = action.replace(/\s+/g, ' ').trim().toLowerCase();
  let hash = 5381;
  for (let index = 0; index < normalized.length; index += 1) {
    hash = ((hash << 5) + hash + normalized.charCodeAt(index)) >>> 0;
  }
  return `rb-${hash.toString(16)}`;
}

export function runbookBlobUrl(repo: string, path: string, line: number): string {
  return `https://github.com/${repo}/blob/main/${path}#L${line}`;
}

export function repositorySecretsUrl(repo: string): string {
  return `https://github.com/${repo}/settings/secrets/actions`;
}

/**
 * Читает runbook из RUNBOOK_REPO через contents API (только GET, токен
 * сессии — лишь в Authorization header) и парсит таблицу P4.3. Пробует
 * все кандидаты пути по порядку: первый не-404 считается источником.
 */
export async function loadRunbook(
  accessToken: string,
  options: RunbookOptions = {},
): Promise<RunbookLoadResult> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const signal = options.signal;
  const timeoutMs = options.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
  const errors: string[] = [];
  for (const path of RUNBOOK_PATH_CANDIDATES) {
    const url = `${GITHUB_API_URL}/repos/${RUNBOOK_REPO}/contents/${path}`;
    const combined = fetchSignal(signal, timeoutMs);
    let response: Response;
    let markdown: string;
    try {
      signal?.throwIfAborted();
      response = await fetchImpl(url, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          Accept: 'application/vnd.github.raw+json',
          'X-GitHub-Api-Version': '2022-11-28',
        },
        signal: combined.signal,
      });
      if (response.status === 404) {
        errors.push(`${path}: 404`);
        continue;
      }
      if (!response.ok) {
        throw new RunbookRequestError(runbookStatusMessage(response.status));
      }
      // Тело читается под тем же таймаутом: зависший ответ тоже отменяется.
      markdown = await response.text();
    } catch (cause) {
      if (signal?.aborted) throw cause;
      if (isTimeoutAbort(combined.signal)) {
        throw new RunbookRequestError(
          `GitHub API не ответил за ${timeoutMs} мс при чтении runbook. Проверьте соединение и обновите страницу.`,
        );
      }
      if (cause instanceof RunbookRequestError) throw cause;
      if (cause instanceof Error && cause.name === 'AbortError') throw cause;
      throw new RunbookRequestError('GitHub API недоступен. Проверьте соединение и обновите страницу.');
    } finally {
      combined.cleanup();
    }
    if (markdown.trim() === '') {
      errors.push(`${path}: пустой файл`);
      continue;
    }
    try {
      return { items: parseRunbookManualTouches(markdown), path };
    } catch (cause) {
      throw new RunbookRequestError(
        cause instanceof Error ? cause.message : 'Runbook имеет неожиданный формат.',
      );
    }
  }
  throw new RunbookRequestError(
    `Runbook не найден в ${RUNBOOK_REPO} ни по одному из путей: ${errors.join('; ') || RUNBOOK_PATH_CANDIDATES.join(', ')}.`,
  );
}

function runbookStatusMessage(status: number): string {
  if (status === 401) return 'GitHub не принял OAuth-сессию (401). Выйдите и войдите снова.';
  if (status === 403) return 'GitHub ограничил доступ к runbook (403): проверьте права или лимит API.';
  return `GitHub API вернул ошибку ${status} при чтении runbook.`;
}

export interface RunbookViewerContext {
  /** admin-доступ к KEY_VAULT_REPO, подтверждённый ответом GitHub; null — не удалось определить. */
  isAdmin: boolean | null;
  /** Имена Actions secrets в KEY_VAULT_REPO (значений GitHub не отдаёт); null — список недоступен. */
  secretNames: Set<string> | null;
}

/**
 * Read-only контекст зрителя чек-листа: admin ли он в KEY_VAULT_REPO (это
 * решает, «его» ли ручные шаги) и какие секреты там заданы. Права и секреты
 * живут в key vault, а не в RUNBOOK_REPO: runbook лишь читается из fah-docs.
 * Любая ошибка здесь — не падение чек-листа: контекст просто становится
 * «неизвестен».
 */
export async function loadRunbookViewerContext(
  accessToken: string,
  options: RunbookOptions = {},
): Promise<RunbookViewerContext> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const signal = options.signal;
  const timeoutMs = options.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
  const headers = {
    Authorization: `Bearer ${accessToken}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
  };

  let repoResponse: Response;
  let repo: unknown;
  const repoCombined = fetchSignal(signal, timeoutMs);
  try {
    signal?.throwIfAborted();
    repoResponse = await fetchImpl(`${GITHUB_API_URL}/repos/${KEY_VAULT_REPO}`, {
      method: 'GET',
      headers,
      signal: repoCombined.signal,
    });
    if (repoResponse.ok) repo = await repoResponse.json();
  } catch (cause) {
    if (signal?.aborted) throw cause;
    if (isTimeoutAbort(repoCombined.signal)) return { isAdmin: null, secretNames: null };
    if (cause instanceof Error && cause.name === 'AbortError') throw cause;
    return { isAdmin: null, secretNames: null };
  } finally {
    repoCombined.cleanup();
  }
  if (!repoResponse.ok) return { isAdmin: null, secretNames: null };
  if (repo === undefined) return { isAdmin: null, secretNames: null };
  const permissions =
    typeof repo === 'object' && repo !== null ? (repo as Record<string, unknown>).permissions : null;
  const isAdmin =
    typeof permissions === 'object' && permissions !== null
      ? (permissions as Record<string, unknown>).admin === true
      : false;
  if (!isAdmin) return { isAdmin: false, secretNames: null };

  // Только чтение списка имён секретов; значения GitHub не отдаёт никогда.
  // Страницы читаются по Link rel="next" до конца (как в keyVault): при >100
  // repo-секретах ключ со 2-й страницы иначе выглядел бы «нет в репозитории».
  const secretNames = await loadViewerSecretNames(fetchImpl, headers, signal, timeoutMs);
  return { isAdmin: true, secretNames };
}

/** Сколько страниц repo-секретов максимум читает контекст (100 × 20 = 2000). */
export const VIEWER_SECRETS_PAGE_SIZE = 100;
export const VIEWER_SECRETS_MAX_PAGES = 20;

/**
 * Читает имена repo-секретов постранично по Link rel="next". Любая ошибка,
 * чужая/повторяющаяся ссылка пагинации или превышение лимита страниц
 * возвращают null («список неизвестен»), а не усечённый набор: иначе UI
 * показывал бы «нет в репозитории» для существующих секретов.
 */
async function loadViewerSecretNames(
  fetchImpl: typeof fetch,
  headers: Record<string, string>,
  signal: AbortSignal | undefined,
  timeoutMs: number,
): Promise<Set<string> | null> {
  const names = new Set<string>();
  const visited = new Set<string>();
  let nextUrl: string | null =
    `${GITHUB_API_URL}/repos/${KEY_VAULT_REPO}/actions/secrets?per_page=${VIEWER_SECRETS_PAGE_SIZE}`;
  for (let page = 1; nextUrl !== null; page += 1) {
    if (page > VIEWER_SECRETS_MAX_PAGES || visited.has(nextUrl)) return null;
    visited.add(nextUrl);
    const combined = fetchSignal(signal, timeoutMs);
    try {
      signal?.throwIfAborted();
      const response = await fetchImpl(nextUrl, {
        method: 'GET',
        headers,
        signal: combined.signal,
      });
      if (!response.ok) return null;
      const payload: unknown = await response.json();
      const list =
        typeof payload === 'object' && payload !== null && Array.isArray((payload as Record<string, unknown>).secrets)
          ? (payload as { secrets: unknown[] }).secrets
          : [];
      for (const item of list) {
        if (typeof item === 'object' && item !== null) {
          const name = (item as Record<string, unknown>).name;
          if (typeof name === 'string' && name.trim() !== '') names.add(name.toUpperCase());
        }
      }
      const link = response.headers?.get?.('link') ?? response.headers?.get?.('Link') ?? null;
      const next = nextSecretsPageUrl(link);
      if (next !== null && !next.startsWith(`${GITHUB_API_URL}/repos/${KEY_VAULT_REPO}/actions/secrets?`)) {
        return null;
      }
      nextUrl = next;
    } catch (cause) {
      if (signal?.aborted) throw cause;
      if (isTimeoutAbort(combined.signal)) return null;
      if (cause instanceof Error && cause.name === 'AbortError') throw cause;
      return null;
    } finally {
      combined.cleanup();
    }
  }
  return names;
}

/** Следующая страница из Link-заголовка GitHub (`<url>; rel="next"`). */
function nextSecretsPageUrl(linkHeader: string | null): string | null {
  if (linkHeader === null || linkHeader === '') return null;
  for (const segment of linkHeader.split(',')) {
    if (!/;\s*rel="next"/.test(segment)) continue;
    const match = /<([^>]+)>/.exec(segment);
    if (match !== null) return match[1]!;
  }
  return null;
}
