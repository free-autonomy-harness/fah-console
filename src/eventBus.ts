import {
  EVENT_BUS_BASE_URL_CANDIDATES,
  EVENT_FEED_FILE,
  EVENT_FEED_LIMIT,
  MODULE_REGISTRY_BASE_URL_CANDIDATES,
  MODULE_REGISTRY_FILE,
} from './config';

/**
 * Чтение публичного хранилища шины событий (P8.1): лента `events.jsonl` и
 * реестр модулей `modules.json`. Только GET без Authorization: файлы
 * публикуются в открытом raw/Pages-хранилище, никаких токенов шины в
 * клиенте нет и быть не должно.
 *
 * Контракт ленты (append-only JSONL, новые строки дописываются в конец):
 *   {"type":"task.done","title":"...","detail":"...","url":"https://...",
 *    "received_at":"2026-12-11T10:00:00Z","source":"harness-core"}
 * Контракт реестра (обе формы поддержаны):
 *   UI-массив: [{"name":"harness-console","kind":"console","enabled":true,
 *    "healthcheck":"https://...","repo":"owner/name",
 *    "readme":"README.md","entrypoint":"src/main.tsx"}]
 *   fah-connection: {"version":1,"modules":[{"name":"console","kind":"ui",
 *    "entrypoint":"fah_connection.console:consume",
 *    "healthcheck":"fah_connection.console:healthcheck","enabled":true}]}
 */

export interface BusEvent {
  /** Устойчивый ключ для React: индекс строки в файле. */
  id: string;
  type: string;
  title: string;
  detail: string | null;
  /** Только https-ссылки (issue/run/PR); прочие значения отбрасываются. */
  url: string | null;
  /** ISO-строка received_at, если поле присутствует и парсится как дата. */
  receivedAt: string | null;
  source: string | null;
}

export interface BusModule {
  name: string;
  kind: string | null;
  /** Отсутствие поля трактуется как включённый модуль. */
  enabled: boolean;
  /** healthcheck: https-ссылка (кликабельна) либо произвольная строка. */
  healthcheck: string | null;
  healthcheckUrl: string | null;
  repoUrl: string | null;
  readmeUrl: string | null;
  entrypointUrl: string | null;
}

export interface ParsedEventFeed {
  events: BusEvent[];
  /** Некорректные строки, которые удалось пропустить (файл не падает). */
  malformedCount: number;
}

export interface ParsedModuleRegistry {
  modules: BusModule[];
  /** Записи без имени или не-объекты, пропущенные парсером. */
  malformedCount: number;
}

export type BusFetchResult<T> =
  | { ok: true; value: T }
  | { ok: false; kind: 'http' | 'network' | 'format'; message: string; status?: number };

export interface BusFetchOptions {
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  baseUrlCandidates?: readonly string[];
}

/**
 * Разбирает текст ленты. Пустой/пробельный файл — валидная пустая лента;
 * отдельные malformed-строки пропускаются с подсчётом; файл, в котором нет
 * ни одной корректной строки (и была хотя бы одна непустая), — ошибка формата.
 */
export function parseEventFeed(text: string): ParsedEventFeed {
  const events: BusEvent[] = [];
  let malformedCount = 0;
  let total = 0;

  for (const rawLine of text.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === '') continue;
    total += 1;
    let payload: unknown;
    try {
      payload = JSON.parse(line);
    } catch {
      malformedCount += 1;
      continue;
    }
    if (!isRecord(payload)) {
      malformedCount += 1;
      continue;
    }
    const title = optionalNonEmptyString(payload.title) ?? optionalNonEmptyString(payload.detail);
    const type = optionalNonEmptyString(payload.type);
    if (title === null && type === null) {
      // Строка без типа и заголовка не несёт смысла для ленты.
      malformedCount += 1;
      continue;
    }
    events.push({
      id: `event-${total}`,
      type: type ?? 'unknown',
      title: title ?? type ?? 'событие',
      detail: optionalNonEmptyString(payload.detail),
      url: optionalHttpsUrl(payload.url),
      receivedAt: optionalTimestamp(payload.received_at),
      source: optionalNonEmptyString(payload.source),
    });
  }

  if (total > 0 && events.length === 0) {
    throw new Error('все строки ленты событий некорректны (ожидался JSONL: объект в каждой строке)');
  }
  return { events, malformedCount };
}

/**
 * Последние `limit` событий: файл — append-only лог, хвост — самые новые;
 * возвращает их в порядке «новые сверху» для отображения.
 */
export function latestEvents(events: readonly BusEvent[], limit = EVENT_FEED_LIMIT): BusEvent[] {
  const bounded = Math.max(0, Math.floor(limit));
  if (bounded === 0) return [];
  return events.slice(-bounded).reverse();
}

/**
 * Разбирает реестр модулей в обеих формах: UI-массив и объект
 * fah-connection {version, modules:[...]}. Иное — ошибка формата; отдельные
 * плохие записи (не объект, без name) пропускаются с подсчётом, чтобы один
 * отключённый/битый модуль не ломал всю страницу.
 */
export function parseModuleRegistry(text: string): ParsedModuleRegistry {
  let payload: unknown;
  try {
    payload = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch {
    throw new Error('реестр модулей — некорректный JSON (ожидался массив или {version, modules})');
  }
  let entries: unknown[];
  if (Array.isArray(payload)) {
    entries = payload;
  } else if (isRecord(payload) && Array.isArray(payload.modules)) {
    entries = payload.modules;
  } else {
    throw new Error('реестр модулей должен быть JSON-массивом или объектом {version, modules}');
  }

  const modules: BusModule[] = [];
  let malformedCount = 0;
  for (const entry of entries) {
    if (!isRecord(entry) || optionalNonEmptyString(entry.name) === null) {
      malformedCount += 1;
      continue;
    }
    const name = entry.name as string;
    const healthcheck = optionalNonEmptyString(entry.healthcheck);
    modules.push({
      name,
      kind: optionalNonEmptyString(entry.kind),
      enabled: entry.enabled === undefined ? true : entry.enabled === true,
      healthcheck,
      healthcheckUrl: optionalHttpsUrl(healthcheck),
      repoUrl: repoUrl(entry.repo),
      readmeUrl: fileUrl(entry.readme, entry.repo),
      entrypointUrl: fileUrl(entry.entrypoint, entry.repo),
    });
  }
  return { modules, malformedCount };
}

/**
 * Читает ленту событий: перебирает кандидатов базового URL, пока один не
 * ответит данными; 404 означает «файл ещё не публиковали» — если ни один
 * кандидат его не отдал, это пустое состояние, а не ошибка. Остальные
 * HTTP/сетевые ошибки и ошибки формата — { ok: false }.
 */
export async function fetchEventFeed(options: BusFetchOptions = {}): Promise<BusFetchResult<ParsedEventFeed>> {
  return fetchBusFile(
    EVENT_FEED_FILE,
    options,
    parseEventFeed,
    () => ({ events: [], malformedCount: 0 }),
    EVENT_BUS_BASE_URL_CANDIDATES,
  );
}

/** Читает реестр модулей (семантика ошибок — как у fetchEventFeed). */
export async function fetchModuleRegistry(
  options: BusFetchOptions = {},
): Promise<BusFetchResult<ParsedModuleRegistry>> {
  return fetchBusFile(
    MODULE_REGISTRY_FILE,
    options,
    parseModuleRegistry,
    () => ({ modules: [], malformedCount: 0 }),
    MODULE_REGISTRY_BASE_URL_CANDIDATES,
  );
}

async function fetchBusFile<T>(
  file: string,
  options: BusFetchOptions,
  parse: (text: string) => T,
  empty: () => T,
  defaultCandidates: readonly string[],
): Promise<BusFetchResult<T>> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const signal = options.signal;
  const candidates = options.baseUrlCandidates ?? defaultCandidates;

  let lastError: BusFetchResult<never> | null = null;
  let sawNotFound = false;
  for (const base of candidates) {
    let response: Response;
    try {
      signal?.throwIfAborted();
      response = await fetchImpl(new URL(file, base).toString(), {
        method: 'GET',
        headers: { Accept: 'application/json, text/plain' },
        signal,
      });
    } catch (cause) {
      if (signal?.aborted || (cause instanceof Error && cause.name === 'AbortError')) throw cause;
      lastError = {
        ok: false,
        kind: 'network',
        message: `Хранилище шины недоступно (${file}). Показаны последние сохранённые данные, когда связь вернётся.`,
      };
      continue;
    }

    if (response.status === 404) {
      // Файла нет у этого кандидата — проверяем следующий; если 404 у всех,
      // шина ничего не публиковала: пустое состояние, а не ошибка.
      sawNotFound = true;
      continue;
    }

    const text = await readText(response);
    if (!response.ok) {
      lastError = {
        ok: false,
        kind: 'http',
        status: response.status,
        message:
          response.status === 403
            ? `Хранилище шины отказало в доступе (403) к ${file}.`
            : `Хранилище шины вернуло ошибку ${response.status} для ${file}.`,
      };
      continue;
    }

    try {
      return { ok: true, value: parse(text) };
    } catch (cause) {
      lastError = {
        ok: false,
        kind: 'format',
        message: cause instanceof Error && cause.message !== '' ? cause.message : `Некорректный формат ${file}.`,
      };
    }
  }
  if (lastError === null && sawNotFound) return { ok: true, value: empty() };
  return (
    lastError ?? {
      ok: false,
      kind: 'network',
      message: `Хранилище шины недоступно (${file}).`,
    }
  );
}

async function readText(response: Response): Promise<string> {
  try {
    return await response.text();
  } catch {
    return '';
  }
}

function optionalNonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value : null;
}

function optionalTimestamp(value: unknown): string | null {
  const raw = optionalNonEmptyString(value);
  if (raw === null || !Number.isFinite(Date.parse(raw))) return null;
  return raw;
}

function optionalHttpsUrl(value: unknown): string | null {
  const raw = optionalNonEmptyString(value);
  if (raw === null) return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:' || url.username !== '' || url.password !== '') return null;
    return url.toString();
  } catch {
    return null;
  }
}

function repoUrl(value: unknown): string | null {
  const raw = optionalNonEmptyString(value);
  if (raw === null) return null;
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(raw.trim())) return null;
  return `https://github.com/${raw.trim()}`;
}

/**
 * https-ссылка — как есть; путь в модуле-репозитории — ссылка на blob HEAD.
 * Python-идентификаторы fah-connection (`package.module:function`) файлами не
 * являются и в URL не превращаются.
 */
function fileUrl(value: unknown, repo: unknown): string | null {
  const asHttps = optionalHttpsUrl(value);
  if (asHttps !== null) return asHttps;
  const raw = optionalNonEmptyString(value);
  const repoSlug = optionalNonEmptyString(repo);
  if (raw === null || repoSlug === null) return null;
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repoSlug.trim())) return null;
  if (!looksLikeFilePath(raw)) return null;
  return `https://github.com/${repoSlug.trim()}/blob/HEAD/${raw
    .split('/')
    .map(encodeURIComponent)
    .join('/')}`;
}

/** Отличает путь к файлу от произвольной строки (entrypoint модуля и т.п.). */
function looksLikeFilePath(value: string): boolean {
  if (value.includes('://') || value.startsWith('/')) return false;
  // package.module:function или прочий идентификатор с двоеточием — не файл.
  if (value.includes(':')) return false;
  return value.includes('/') || /\.[A-Za-z0-9]+$/.test(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
