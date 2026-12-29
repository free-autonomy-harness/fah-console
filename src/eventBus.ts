import { DEFAULT_FETCH_TIMEOUT_MS, fetchSignal, isTimeoutAbort } from './auth/fetchTimeout';
import { REPO_SLUG_PATTERN } from './repoSlug';
import {
  EVENT_BUS_BASE_URL_CANDIDATES,
  EVENT_FEED_FILE,
  EVENT_FEED_LIMIT,
  MODULE_REGISTRY_FILE,
} from './config';

/**
 * Чтение публичного хранилища шины событий (P8.1): лента `events.jsonl` и
 * реестр модулей `modules.json`. Только GET без Authorization: файлы
 * публикуются в открытом raw/Pages-хранилище, никаких токенов шины в
 * клиенте нет и быть не должно.
 *
 * Контракт ленты (append-only JSONL, новые строки дописываются в конец).
 * Каноническая запись несёт ровно одну схему — `fah-event/v1` (P4.2):
 *   {"schema":"fah-event/v1","type":"task.done","title":"...","detail":"...",
 *    "url":"https://...","received_at":"2026-12-11T10:00:00Z",
 *    "source":"fah-core","run_id":"...","id":"..."}
 * Для canonical обязательны непустые type и title; запись без schema —
 * legacy и читается по прежним правилам (fallback title/detail, терпимость).
 * Запись с чужой schema отбрасывается построчно и учитывается в
 * malformedCount — одна плохая строка не роняет весь feed.
 * Контракт реестра — JSON-массив объектов:
 *   {"name":"fah-console","kind":"console","enabled":true,
 *    "healthcheck":"https://...","repo":"owner/name",
 *    "readme":"README.md","entrypoint":"src/main.tsx"}
 */

/** Единственная каноническая схема записи ленты (второй не вводится). */
export const EVENT_FEED_SCHEMA = 'fah-event/v1';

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
  /** run_id записи (`run_id` в JSONL); не теряется при разборе ленты. */
  runId: string | null;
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
  /** Таймаут одного запроса (fetch + чтение тела), мс. */
  timeoutMs?: number;
  baseUrlCandidates?: readonly string[];
}

/**
 * Разбирает текст ленты. Пустой/пробельный файл — валидная пустая лента;
 * отдельные malformed-строки пропускаются с подсчётом. Ошибка формата — только
 * когда ни одна строка не оказалась JSON-объектом: валидный JSON без type/title
 * (или с чужой schema) не фатален — строка уходит в malformedCount.
 */
export function parseEventFeed(text: string): ParsedEventFeed {
  const events: BusEvent[] = [];
  let malformedCount = 0;
  let total = 0;
  let parsedObjects = 0;
  const seenIds = new Map<string, number>();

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
    parsedObjects += 1;
    // Чужая schema: строка отбрасывается с подсчётом, лента продолжает жить.
    const schema = payload.schema;
    if (schema !== undefined && schema !== EVENT_FEED_SCHEMA) {
      malformedCount += 1;
      continue;
    }
    const canonical = schema === EVENT_FEED_SCHEMA;
    const type = optionalNonEmptyString(payload.type);
    const title = canonical
      ? optionalNonEmptyString(payload.title)
      : (optionalNonEmptyString(payload.title) ?? optionalNonEmptyString(payload.detail));
    // Canonical требует оба непустых поля; legacy терпим к одному из них
    // (fallback title/detail, type как заголовок).
    const missingRequired = canonical ? type === null || title === null : type === null && title === null;
    if (missingRequired) {
      // Валидный JSON-объект без обязательных полей: пропускаем строку, но
      // файл не считаем битым.
      malformedCount += 1;
      continue;
    }
    events.push({
      id: eventId(payload.id, total, seenIds),
      type: type ?? 'unknown',
      title: title ?? type ?? 'событие',
      detail: optionalNonEmptyString(payload.detail),
      url: optionalHttpsUrl(payload.url),
      receivedAt: optionalTimestamp(payload.received_at),
      source: optionalNonEmptyString(payload.source),
      runId: optionalNonEmptyString(payload.run_id),
    });
  }

  if (total > 0 && parsedObjects === 0) {
    throw new Error('все строки ленты событий некорректны (ожидался JSONL: объект в каждой строке)');
  }
  return { events, malformedCount };
}

/**
 * Устойчивый ключ события: id из самой записи, если он есть, иначе позиция
 * строки в append-only файле. Повторный id получает суффикс позиции, чтобы
 * React-key оставался уникальным и события не схлопывались.
 */
function eventId(value: unknown, index: number, seen: Map<string, number>): string {
  const id = optionalNonEmptyString(value);
  if (id === null) return `event-${index}`;
  const count = seen.get(id) ?? 0;
  seen.set(id, count + 1);
  return count === 0 ? id : `${id}#${index}`;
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
 * Разбирает реестр модулей. Не-массив — ошибка формата; отдельные плохие
 * записи (не объект, без name) пропускаются с подсчётом, чтобы один
 * отключённый/битый модуль не ломал всю страницу.
 */
export function parseModuleRegistry(text: string): ParsedModuleRegistry {
  let payload: unknown;
  try {
    payload = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch {
    throw new Error('реестр модулей — некорректный JSON (ожидался массив объектов)');
  }
  if (!Array.isArray(payload)) {
    throw new Error('реестр модулей должен быть JSON-массивом');
  }

  const modules: BusModule[] = [];
  let malformedCount = 0;
  for (const entry of payload) {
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
  return fetchBusFile(EVENT_FEED_FILE, options, parseEventFeed, () => ({ events: [], malformedCount: 0 }));
}

/** Читает реестр модулей (семантика ошибок — как у fetchEventFeed). */
export async function fetchModuleRegistry(
  options: BusFetchOptions = {},
): Promise<BusFetchResult<ParsedModuleRegistry>> {
  return fetchBusFile(MODULE_REGISTRY_FILE, options, parseModuleRegistry, () => ({
    modules: [],
    malformedCount: 0,
  }));
}

async function fetchBusFile<T>(
  file: string,
  options: BusFetchOptions,
  parse: (text: string) => T,
  empty: () => T,
): Promise<BusFetchResult<T>> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const signal = options.signal;
  const timeoutMs = options.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
  const candidates = options.baseUrlCandidates ?? EVENT_BUS_BASE_URL_CANDIDATES;

  let lastError: BusFetchResult<never> | null = null;
  let sawNotFound = false;
  for (const base of candidates) {
    signal?.throwIfAborted();
    const combined = fetchSignal(signal, timeoutMs);
    const timeoutFailure = (): BusFetchResult<never> => ({
      ok: false,
      kind: 'network',
      message: `Хранилище шины недоступно (${file}): нет ответа за ${timeoutMs} мс.`,
    });
    let response: Response;
    let text: string;
    try {
      try {
        response = await fetchImpl(new URL(file, base).toString(), {
          method: 'GET',
          headers: { Accept: 'application/json, text/plain' },
          // Лента append-only: кеш браузера/CDN не должен отдавать старый хвост.
          cache: 'no-store',
          signal: combined.signal,
        });
      } catch (cause) {
        if (signal?.aborted) throw cause;
        if (isTimeoutAbort(combined.signal)) {
          lastError = timeoutFailure();
          continue;
        }
        if (cause instanceof Error && cause.name === 'AbortError') throw cause;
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

      try {
        text = await readText(response, combined.signal);
      } catch (cause) {
        if (signal?.aborted) throw cause;
        if (isTimeoutAbort(combined.signal)) {
          lastError = timeoutFailure();
          continue;
        }
        // Сбой чтения тела — не пустой ответ: не отдаём ok:true с пустой
        // лентой, а честно сообщаем network-ошибку (и пробуем следующего
        // кандидата, как при сбое fetch).
        lastError = {
          ok: false,
          kind: 'network',
          message: `Хранилище шины недоступно (${file}): не удалось прочитать ответ.`,
        };
        continue;
      }
    } finally {
      combined.cleanup();
    }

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

async function readText(response: Response, signal: AbortSignal): Promise<string> {
  try {
    return await response.text();
  } catch (cause) {
    // Отмена/таймаут чтения тела не маскируются под пустой ответ.
    if (signal.aborted || (cause instanceof Error && (cause.name === 'AbortError' || cause.name === 'TimeoutError'))) {
      throw cause;
    }
    // Прочие сбои чтения тоже не превращаются в '' (иначе parseEventFeed('')
    // даёт ok:true и UI «Шина пока не публиковала событий» вместо ошибки).
    throw new Error('Не удалось прочитать тело ответа хранилища шины.', { cause });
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
  const slug = raw.trim();
  if (!REPO_SLUG_PATTERN.test(slug)) return null;
  return `https://github.com/${slug}`;
}

/**
 * Безопасный относительный путь внутри репозитория: без dot-сегментов
 * (`.`/`..`), обратных слэшей и закодированных разделителей/точек, иначе
 * URL-нормализация уведёт ссылку в чужой путь (encodeURIComponent('..') === '..').
 */
function isSafeRepoPath(raw: string): boolean {
  if (raw.includes('://') || raw.startsWith('/') || raw.includes('\\')) return false;
  for (const segment of raw.split('/')) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      return false;
    }
    if (decoded === '.' || decoded === '..') return false;
    if (decoded.includes('/') || decoded.includes('\\') || decoded.includes('\0')) return false;
  }
  return true;
}

/** https-ссылка — как есть; путь в модуле-репозитории — ссылка на blob HEAD. */
function fileUrl(value: unknown, repo: unknown): string | null {
  const asHttps = optionalHttpsUrl(value);
  if (asHttps !== null) return asHttps;
  const raw = optionalNonEmptyString(value);
  const repoSlug = optionalNonEmptyString(repo);
  if (raw === null || repoSlug === null) return null;
  if (!REPO_SLUG_PATTERN.test(repoSlug.trim())) return null;
  if (!isSafeRepoPath(raw)) return null;
  return `https://github.com/${repoSlug.trim()}/blob/HEAD/${raw
    .split('/')
    .map(encodeURIComponent)
    .join('/')}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
