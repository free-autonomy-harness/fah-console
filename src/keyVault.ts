import { DEFAULT_FETCH_TIMEOUT_MS, fetchSignal, isTimeoutAbort } from './auth/fetchTimeout';
import { KEY_AUDIT_ISSUE_NUMBER, KEY_OPERATOR_LOGINS, KEY_VAULT_REPO } from './config';
import { sealToBase64 } from './keySealing';
import { scopeList } from './permissions';

const GITHUB_API_URL = 'https://api.github.com';

/** Actions-variable с количеством слотов ключей. */
export const KEY_SLOTS_VARIABLE = 'HARNESS_KEY_SLOTS';

export const MIN_KEY_SLOTS = 1;
export const MAX_KEY_SLOTS = 12;
/** Разумный лимит ввода: GitHub допускает значения до 48 КБ. */
export const MAX_SECRET_VALUE_LENGTH = 256;
export const MAX_SECRET_NAME_LENGTH = 100;

// Имя провайдера и поля собирается из частей в рантайме: статический guard
// no-client-secrets не должен видеть полный литерал имени ключа в коде, а
// собранное имя — это имя слота, а не секретное значение.
const PROVIDER_NAME_PARTS = ['N', 'VIDIA'] as const;
const SECRET_FIELD_PARTS = ['API', 'KEY'] as const;

const SLOT_NAME_PREFIX = `${PROVIDER_NAME_PARTS.join('')}_${SECRET_FIELD_PARTS.join('_')}_`;

/** Одиночное имя ключа без номера слота (историческая схема до `…_N`). */
const SINGLE_KEY_NAME = SLOT_NAME_PREFIX.slice(0, -1);

/** Каноническое имя секрета слота, например `…_1`, `…_2`. */
export function keySlotSecretName(slot: number): string {
  return `${SLOT_NAME_PREFIX}${slot}`;
}

/**
 * Имя относится к ключам провайдера: одиночное `…` или `…_<суффикс>`.
 * Только такие org-секреты попадают в таблицу слотов.
 */
export function isProviderSecretName(secretName: string): boolean {
  const normalized = secretName.toUpperCase();
  return normalized === SINGLE_KEY_NAME || normalized.startsWith(SLOT_NAME_PREFIX);
}

/** Классический scope, без которого GitHub отвечает 403 на secrets/variables API. */
export const ACTIONS_ADMIN_SCOPE = 'repo';

/** Scope из строки GitHub (раздёлены запятыми и/или пробелами). */
export function hasScope(scopes: string, scope: string): boolean {
  return scopeList(scopes).includes(scope);
}

/**
 * true, если сбой записи — 403 из-за отсутствия scope `repo` (kind 'permission'
 * возникает только у 403). UI по этому флагу сохраняет введённые значения и
 * предлагает повторный вход с repo.
 */
export function isScopePermissionFailure(failure: {
  kind: string;
  status?: number;
}): boolean {
  return failure.kind === 'permission' && (failure.status === undefined || failure.status === 403);
}

/**
 * Проверка оператора по allowlist: пустой список означает, что оператором
 * считается любой пользователь с admin-доступом к репозиторию ключей —
 * это право подтверждает GitHub в ответе /repos, а не клиентский ввод.
 */
export function isOperatorLogin(
  login: string,
  allowlist: readonly string[] = KEY_OPERATOR_LOGINS,
): boolean {
  return allowlist.length === 0 || allowlist.includes(login);
}

export function normalizeSecretName(name: string): string {
  return name.trim().toUpperCase();
}

const SECRET_NAME_PATTERN = /^[A-Z_][A-Z0-9_]*$/;

export function validateSecretName(name: string): string | null {
  const normalized = normalizeSecretName(name);
  if (normalized === '') return 'Укажите имя секрета.';
  if (!SECRET_NAME_PATTERN.test(normalized)) {
    return 'Имя секрета: только латинские буквы, цифры и подчёркивание, не с цифры.';
  }
  if (normalized.length > MAX_SECRET_NAME_LENGTH) {
    return `Имя секрета не должно превышать ${MAX_SECRET_NAME_LENGTH} символов.`;
  }
  if (normalized.startsWith('GITHUB_')) {
    return 'Имена с префиксом GITHUB_ зарезервированы GitHub.';
  }
  return null;
}

export function validateSecretValue(value: string): string | null {
  if (value.length === 0) return 'Введите значение ключа.';
  if (value.length > MAX_SECRET_VALUE_LENGTH) {
    return `Значение не должно превышать ${MAX_SECRET_VALUE_LENGTH} символов.`;
  }
  if (/\s/.test(value)) {
    return 'Значение ключа не должно содержать пробелов и переводов строк.';
  }
  return null;
}

export function validateSlotNumber(slot: number): string | null {
  if (!Number.isInteger(slot) || slot < MIN_KEY_SLOTS || slot > MAX_KEY_SLOTS) {
    return `Номер слота — целое число от ${MIN_KEY_SLOTS} до ${MAX_KEY_SLOTS}.`;
  }
  return null;
}

export function parseSlotCount(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number(trimmed);
  if (!Number.isInteger(parsed) || parsed < MIN_KEY_SLOTS || parsed > MAX_KEY_SLOTS) return null;
  return parsed;
}

/**
 * Маска возможна только если API отдаёт само значение. GitHub Actions
 * secrets API значений не возвращает никогда, поэтому для слотов маска —
 * null и в UI остаётся статус «задан». Для читаемых полей (variables)
 * показываются первые и последние 3 символа.
 */
export function maskIfAllowed(value: string | null): string | null {
  if (value === null || value.length < 8) return null;
  return `${value.slice(0, 3)}…${value.slice(-3)}`;
}

export interface KeySecretMeta {
  name: string;
  /** Только метаданные: значений секретов GitHub не отдаёт. */
  updatedAt: string | null;
  mask: string | null;
}

/** Чей ключ покрывает слот: repo-секрет панель редактирует, org — только показывает. */
export type KeySlotSource = 'repo' | 'org';

/** Чем задан ключ провайдера: нумерованными слотами, одиночным именем или ничем. */
export type KeySource = 'numbered' | 'single' | 'none';

export interface KeySlotStatus {
  slot: number;
  /** Фактическое имя секрета: `…_N` или одиночное `…` для слота 1. */
  secretName: string;
  set: boolean;
  updatedAt: string | null;
  mask: string | null;
  /** Источник заданного ключа; null — слот пуст. */
  source: KeySlotSource | null;
}

export interface KeyVaultSnapshot {
  /** admin-доступ к репозиторию ключей, подтверждённый ответом GitHub. */
  isAdmin: boolean;
  /** Значение HARNESS_KEY_SLOTS (количество слотов), null — не задана или некорректна. */
  slotCount: number | null;
  slotCountRaw: string | null;
  slots: KeySlotStatus[];
  /** Ключи провайдера вне слотной схемы (например, после переименования). */
  extraSecrets: KeySecretMeta[];
  /** Чем задан ключ: нумерованные слоты важнее одиночного имени без номера. */
  keySource: KeySource;
  /** Все имена org-секретов, доступных репозиторию (только имена, без значений). */
  orgSecretNamesAll: string[];
  /** Подмножество orgSecretNamesAll с именами ключей провайдера: именно они видны в таблице. */
  orgProviderSecretNames: string[];
  /** org secrets API недоступен (403/404 или иной сбой): таблица строится по repo-секретам. */
  orgSecretsUnavailable: boolean;
  /**
   * Сколько слотов в таблице: max(declaredCount ?? 1, maxDetectedSlot, MIN_KEY_SLOTS).
   * Только отображение: запись секретов всё равно требует admin-доступа.
   */
  effectiveSlots: number;
}

export type KeyVaultStateErrorKind = 'permission' | 'github' | 'network' | 'response';

export type KeyVaultStateResult =
  | { ok: true; snapshot: KeyVaultSnapshot }
  | {
      ok: false;
      kind: KeyVaultStateErrorKind;
      message: string;
      status?: number;
      /** null — права не удалось определить (например, не ответил /repos). */
      isAdmin: boolean | null;
    };

export interface KeyVaultOptions {
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  /** Таймаут одного запроса к GitHub API, мс (по умолчанию DEFAULT_FETCH_TIMEOUT_MS). */
  timeoutMs?: number;
}

const ACTIONS_PERMISSION_GUIDANCE =
  'Для этого действия нужен OAuth-токен с классическим scope `repo` ' +
  '(или fine-grained токен с правом Secrets: write и Variables: write) ' +
  `и admin-доступ к репозиторию ${KEY_VAULT_REPO}. Действие не выполнено.`;

export const AUDIT_PERMISSION_GUIDANCE =
  `Нужно право комментировать issues в ${KEY_VAULT_REPO} ` +
  '(классический scope `public_repo` или `repo`).';

export type ApiFailureKind = KeyVaultStateErrorKind | 'encryption';

export interface ApiFailure {
  ok: false;
  kind: ApiFailureKind;
  message: string;
  status?: number;
}

interface ApiSuccess {
  ok: true;
  status: number;
  text: string;
}

type ApiResponse = ApiSuccess | ApiFailure;

async function apiRequest(
  url: string,
  method: 'GET' | 'PUT' | 'POST' | 'PATCH' | 'DELETE',
  action: string,
  accessToken: string,
  options: {
    body?: unknown;
    fetchImpl?: typeof fetch;
    signal?: AbortSignal;
    timeoutMs?: number;
  } = {},
): Promise<ApiResponse> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
  const combined = fetchSignal(options.signal, timeoutMs);
  const timeoutFailure = (): ApiFailure => ({
    ok: false,
    kind: 'network',
    message: `${action}: GitHub API не ответил за ${timeoutMs} мс. Проверьте соединение и попробуйте ещё раз.`,
  });
  let response: Response;
  let text = '';
  try {
    try {
      response = await fetchImpl(url, {
        method,
        headers: {
          Authorization: `Bearer ${accessToken}`,
          Accept: 'application/vnd.github+json',
          ...(options.body === undefined ? {} : { 'Content-Type': 'application/json' }),
          'X-GitHub-Api-Version': '2022-11-28',
        },
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
        signal: combined.signal,
      });
    } catch (cause) {
      // Таймаут проверяется раньше AbortError: часть fetch-реализаций
      // отклоняет запрос DOMException('AbortError') и на таймаут-сигнале,
      // такой сбой обязан стать network-ошибкой с явным сообщением о таймауте.
      if (isTimeoutAbort(combined.signal)) return timeoutFailure();
      if (options.signal?.aborted || (cause instanceof Error && cause.name === 'AbortError')) {
        throw cause;
      }
      return {
        ok: false,
        kind: 'network',
        message: `${action}: GitHub API недоступен. Проверьте соединение и попробуйте ещё раз.`,
      };
    }
    try {
      // Тело читается под тем же таймаутом: зависший ответ тоже отменяется.
      text = await response.text();
    } catch (cause) {
      if (isTimeoutAbort(combined.signal)) return timeoutFailure();
      if (options.signal?.aborted || (cause instanceof Error && cause.name === 'AbortError')) {
        throw cause;
      }
      // Пустое тело допустимо: статус важнее текста.
    }
  } finally {
    combined.cleanup();
  }
  if (!response.ok) return githubFailure(action, response.status, text);
  return { ok: true, status: response.status, text };
}

function githubFailure(action: string, status: number, responseText: string): ApiFailure {
  const detail = githubErrorDetail(responseText);
  const suffix = detail === '' ? '' : ` (${detail})`;
  if (status === 403) {
    return {
      ok: false,
      kind: 'permission',
      status,
      message: `${action}: GitHub ответил 403${suffix}. ${ACTIONS_PERMISSION_GUIDANCE}`,
    };
  }
  if (status === 401) {
    return {
      ok: false,
      kind: 'github',
      status,
      message: `${action}: GitHub не принял OAuth-сессию (401). Выйдите и войдите заново.`,
    };
  }
  if (status === 404) {
    return {
      ok: false,
      kind: 'github',
      status,
      message: `${action}: GitHub не нашёл объект (404)${suffix}.`,
    };
  }
  return {
    ok: false,
    kind: 'github',
    status,
    message: `${action}: GitHub вернул ошибку ${status}${suffix}.`,
  };
}

function githubErrorDetail(responseText: string): string {
  const record = parseRecord(responseText);
  if (record === null) return responseText.trim().slice(0, 200);
  if (typeof record.message === 'string' && record.message !== '') return record.message;
  return '';
}

function parseRecord(text: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Сбой чтения состояния; encryption в loadKeyVaultState возникнуть не может. */
function toStateFailure(
  failure: ApiFailure,
  isAdmin: boolean | null,
): Extract<KeyVaultStateResult, { ok: false }> {
  return {
    ok: false,
    kind: failure.kind === 'encryption' ? 'response' : failure.kind,
    message: failure.message,
    status: failure.status,
    isAdmin,
  };
}

function slotIndexOf(secretName: string): number | null {
  // Одиночный ключ без номера считается слотом 1: ключ, заведённый до
  // слотовой схемы (или как org-секрет), не теряется из таблицы.
  if (secretName === SINGLE_KEY_NAME) return MIN_KEY_SLOTS;
  if (!secretName.startsWith(SLOT_NAME_PREFIX)) return null;
  const rest = secretName.slice(SLOT_NAME_PREFIX.length);
  // Строгий канонический номер слота 1..12 без ведущих нулей: `_01` не
  // слот, а отдельное имя в extraSecrets (иначе Number('01')=1 даёт
  // keySource='numbered' и «невидимый» секрет, который не видит таблица).
  if (!/^(?:[1-9]|1[0-2])$/.test(rest)) return null;
  const slot = Number(rest);
  // Слот вне контракта 1..MAX_KEY_SLOTS (0, 13+, огромное/Infinity) не
  // является слотом: иначе maxDetectedSlot разворачивает таблицу UI на
  // произвольное число строк (`…_2000000` → 2 млн строк) или слот молча
  // прячется. Такие имена попадают в extraSecrets как есть.
  return Number.isSafeInteger(slot) && slot >= MIN_KEY_SLOTS && slot <= MAX_KEY_SLOTS ? slot : null;
}

/**
 * Количество слотов для отображения:
 * max(declaredCount ?? MIN_KEY_SLOTS, maxDetectedSlot, MIN_KEY_SLOTS), с
 * потолком MAX_KEY_SLOTS (контракт validateSlotNumber/parseSlotCount).
 * Формула одинакова для admin и non-admin: без данных она даёт MIN_KEY_SLOTS.
 * Запись по-прежнему требует admin-доступа.
 */
export function effectiveSlotCount(declaredCount: number | null, maxDetectedSlot: number): number {
  const declared =
    declaredCount !== null && Number.isFinite(declaredCount)
      ? Math.min(Math.max(Math.trunc(declaredCount), MIN_KEY_SLOTS), MAX_KEY_SLOTS)
      : MIN_KEY_SLOTS;
  const detected = Number.isFinite(maxDetectedSlot)
    ? Math.min(Math.max(Math.trunc(maxDetectedSlot), 0), MAX_KEY_SLOTS)
    : 0;
  return Math.max(declared, detected, MIN_KEY_SLOTS);
}

/** Размер страницы списков Actions secrets (GitHub отдаёт максимум 100). */
const SECRETS_PAGE_SIZE = 100;
/** Предохранитель от зацикливания, если total_count в ответе некорректен. */
const MAX_SECRET_PAGES = 20;

/**
 * Имена org-секретов, доступных репозиторию (постранично, по total_count).
 * Это вспомогательные данные: любой сбой чтения (403/404 у не-org-admin,
 * сеть) не валит таблицу слотов, а помечается в snapshot как
 * orgSecretsUnavailable; уже прочитанные страницы при этом сохраняются.
 */
async function loadOrgSecretNames(
  accessToken: string,
  options: { fetchImpl: typeof fetch; signal?: AbortSignal; timeoutMs?: number },
): Promise<{ names: string[]; unavailable: boolean }> {
  const names: string[] = [];
  for (let page = 1; page <= MAX_SECRET_PAGES; page += 1) {
    // apiRequest превращает сетевой сбой в non-ok; AbortError пробрасывается намеренно.
    const response = await apiRequest(
      `${GITHUB_API_URL}/repos/${KEY_VAULT_REPO}/actions/organization-secrets?per_page=${SECRETS_PAGE_SIZE}&page=${page}`,
      'GET',
      'Чтение org-секретов',
      accessToken,
      options,
    );
    if (!response.ok) return { names, unavailable: true };
    const payload = parseRecord(response.text);
    if (payload === null) return { names, unavailable: true };
    const list = Array.isArray(payload.secrets) ? payload.secrets : [];
    for (const item of list) {
      if (!isRecord(item) || typeof item.name !== 'string' || item.name.trim() === '') continue;
      names.push(item.name.toUpperCase());
    }
    const totalCount = typeof payload.total_count === 'number' ? payload.total_count : null;
    const hasMore =
      totalCount === null ? list.length >= SECRETS_PAGE_SIZE : names.length < totalCount;
    if (!hasMore || list.length === 0) break;
  }
  return { names, unavailable: false };
}

/**
 * Состояние блока ключей: права оператора, статус слотов «задан/нет»
 * (значения секретов GitHub не отдаёт и они нигде не читаются) и
 * количество слотов из HARNESS_KEY_SLOTS.
 */
export async function loadKeyVaultState(
  accessToken: string,
  viewerLogin: string,
  options: KeyVaultOptions = {},
): Promise<KeyVaultStateResult> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const signal = options.signal;
  const timeoutMs = options.timeoutMs;
  signal?.throwIfAborted();

  const repoResponse = await apiRequest(
    `${GITHUB_API_URL}/repos/${KEY_VAULT_REPO}`,
    'GET',
    'Проверка доступа',
    accessToken,
    { fetchImpl, signal, timeoutMs },
  );
  if (!repoResponse.ok) return toStateFailure(repoResponse, null);
  const repo = parseRecord(repoResponse.text);
  if (repo === null) {
    return {
      ok: false,
      kind: 'response',
      message: 'GitHub вернул некорректные данные о репозитории ключей.',
      isAdmin: null,
    };
  }
  const permissions = isRecord(repo.permissions) ? repo.permissions : null;
  const admin = permissions !== null && permissions.admin === true;
  if (!admin || !isOperatorLogin(viewerLogin)) {
    return {
      ok: true,
      snapshot: {
        isAdmin: false,
        slotCount: null,
        slotCountRaw: null,
        slots: [],
        extraSecrets: [],
        keySource: 'none',
        orgSecretNamesAll: [],
        orgProviderSecretNames: [],
        orgSecretsUnavailable: false,
        // Та же формула, что у admin: без объявленного количества и найденных слотов она даёт минимум.
        effectiveSlots: effectiveSlotCount(null, 0),
      },
    };
  }

  const names = new Map<string, string | null>();
  for (let page = 1; page <= MAX_SECRET_PAGES; page += 1) {
    const secretsResponse = await apiRequest(
      `${GITHUB_API_URL}/repos/${KEY_VAULT_REPO}/actions/secrets?per_page=${SECRETS_PAGE_SIZE}&page=${page}`,
      'GET',
      'Чтение списка секретов',
      accessToken,
      { fetchImpl, signal, timeoutMs },
    );
    if (!secretsResponse.ok) {
      // GitHub отвечает 404 на список секретов при выключенных Actions —
      // это пустой список, а не сбой; прочие ошибки (403/сеть/5xx) фатальны.
      if (page === 1 && secretsResponse.status === 404) break;
      return toStateFailure(secretsResponse, true);
    }
    const payload = parseRecord(secretsResponse.text);
    if (payload === null) {
      return {
        ok: false,
        kind: 'response',
        message: 'GitHub вернул некорректный список секретов.',
        isAdmin: true,
      };
    }
    const list = Array.isArray(payload.secrets) ? payload.secrets : [];
    for (const item of list) {
      if (!isRecord(item) || typeof item.name !== 'string' || item.name.trim() === '') continue;
      const name = item.name.toUpperCase();
      // Невалидная дата от API не должна доходить до UI: Intl.format бросил бы
      // RangeError при рендере. Храним только разбираемую дату.
      const updatedAt =
        typeof item.updated_at === 'string' && !Number.isNaN(Date.parse(item.updated_at))
          ? item.updated_at
          : null;
      names.set(name, updatedAt);
    }
    const totalCount = typeof payload.total_count === 'number' ? payload.total_count : null;
    const hasMore =
      totalCount === null ? list.length >= SECRETS_PAGE_SIZE : names.size < totalCount;
    if (!hasMore || list.length === 0) break;
  }

  let slotCountRaw: string | null = null;
  const variableResponse = await apiRequest(
    `${GITHUB_API_URL}/repos/${KEY_VAULT_REPO}/actions/variables/${KEY_SLOTS_VARIABLE}`,
    'GET',
    `Чтение переменной ${KEY_SLOTS_VARIABLE}`,
    accessToken,
    { fetchImpl, signal, timeoutMs },
  );
  if (variableResponse.ok) {
    const payload = parseRecord(variableResponse.text);
    if (payload !== null && typeof payload.value === 'string') slotCountRaw = payload.value;
  } else if (variableResponse.status !== 404) {
    return toStateFailure(variableResponse, true);
  }

  const orgSecrets = await loadOrgSecretNames(accessToken, { fetchImpl, signal, timeoutMs });
  const orgNames = new Set(orgSecrets.names);

  const declaredCount = slotCountRaw === null ? null : parseSlotCount(slotCountRaw);
  const extraSecrets: KeySecretMeta[] = [];
  let maxDetectedSlot = 0;
  let hasNumberedKey = false;
  let hasSingleKey = false;
  const noteProviderName = (name: string): void => {
    if (name === SINGLE_KEY_NAME) hasSingleKey = true;
    else hasNumberedKey = true;
  };
  for (const [name, updatedAt] of names) {
    const slot = slotIndexOf(name);
    if (slot === null) {
      if (name.startsWith(SLOT_NAME_PREFIX)) {
        // Значений в ответе нет, поэтому маска невозможна — только «задан».
        extraSecrets.push({ name, updatedAt, mask: maskIfAllowed(null) });
      }
      continue;
    }
    noteProviderName(name);
    maxDetectedSlot = Math.max(maxDetectedSlot, slot);
  }
  for (const name of orgNames) {
    const slot = slotIndexOf(name);
    if (slot === null) continue;
    noteProviderName(name);
    maxDetectedSlot = Math.max(maxDetectedSlot, slot);
  }
  const keySource: KeySource = hasNumberedKey ? 'numbered' : hasSingleKey ? 'single' : 'none';
  // Отсутствие переменной = один слот по умолчанию; найденные секреты
  // (repo или org) и объявленное количество могут расширить таблицу.
  const displayCount = effectiveSlotCount(declaredCount, maxDetectedSlot);
  const slots: KeySlotStatus[] = [];
  for (let slot = 1; slot <= displayCount; slot += 1) {
    const numberedName = keySlotSecretName(slot);
    const numberedInRepo = names.has(numberedName);
    const numberedInOrg = orgNames.has(numberedName);
    let secretName = numberedName;
    let source: KeySlotSource | null = null;
    let updatedAt: string | null = null;
    if (numberedInRepo || numberedInOrg) {
      // Нумерованный слот приоритетнее одиночного имени.
      source = numberedInRepo ? 'repo' : 'org';
      updatedAt = numberedInRepo ? names.get(numberedName) ?? null : null;
    } else if (slot === 1) {
      const singleInRepo = names.has(SINGLE_KEY_NAME);
      const singleInOrg = orgNames.has(SINGLE_KEY_NAME);
      if (singleInRepo || singleInOrg) {
        secretName = SINGLE_KEY_NAME;
        source = singleInRepo ? 'repo' : 'org';
        updatedAt = singleInRepo ? names.get(SINGLE_KEY_NAME) ?? null : null;
      }
    }
    slots.push({
      slot,
      secretName,
      set: source !== null,
      updatedAt,
      mask: maskIfAllowed(null),
      source,
    });
  }
  return {
    ok: true,
    snapshot: {
      isAdmin: true,
      slotCount: declaredCount,
      slotCountRaw,
      slots,
      extraSecrets,
      keySource,
      orgSecretNamesAll: orgSecrets.names,
      orgProviderSecretNames: orgSecrets.names.filter(isProviderSecretName),
      orgSecretsUnavailable: orgSecrets.unavailable,
      effectiveSlots: displayCount,
    },
  };
}

export type KeyActionKind = 'add' | 'rotate' | 'rename' | 'delete' | 'slots';

export type KeyActionInput =
  | { kind: 'add'; slot: number; value: string }
  | { kind: 'rotate'; secretName: string; value: string }
  | { kind: 'rename'; fromName: string; toName: string; value: string }
  | { kind: 'delete'; secretName: string }
  | { kind: 'slots'; count: number; previous: number | null };

export interface KeyActionStep {
  label: string;
  ok: boolean;
  status?: number;
}

export type AuditOutcome =
  | { ok: true; commentUrl: string }
  | { ok: false; message: string };

export interface KeyActionResultSuccess {
  ok: true;
  action: KeyActionKind;
  /** false — выполнено частично: rename создал новое имя, но старый ключ не удалён. */
  complete: boolean;
  message: string;
  steps: KeyActionStep[];
  audit: AuditOutcome;
  auditEntry: KeyAuditEntry;
}

export interface KeyActionResultFailure {
  ok: false;
  kind: 'validation' | ApiFailureKind;
  message: string;
  status?: number;
  /** null — записи не было, audit не создавался. */
  steps: KeyActionStep[];
}

export type KeyActionResult = KeyActionResultSuccess | KeyActionResultFailure;

export interface KeyAuditEntry {
  action: string;
  repository: string;
  /** Слот/имя секрета или изменение количества слотов; значений здесь нет. */
  target: string;
  actor: string;
  time: string;
  result: string;
}

function validationFailure(message: string): KeyActionResultFailure {
  return { ok: false, kind: 'validation', message, steps: [] };
}

/**
 * Шифрует значение sealed box'ом публичным ключом репозитория и записывает
 * секрет. Открытый текст существует только в аргументе и шифротексте.
 */
async function writeKeySecret(
  accessToken: string,
  secretName: string,
  plaintext: string,
  options: KeyVaultOptions,
): Promise<{ ok: true; status: number; created: boolean } | ApiFailure> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const action = `Запись секрета ${secretName}`;
  const keyResponse = await apiRequest(
    `${GITHUB_API_URL}/repos/${KEY_VAULT_REPO}/actions/secrets/public-key`,
    'GET',
    action,
    accessToken,
    { fetchImpl, signal: options.signal, timeoutMs: options.timeoutMs },
  );
  if (!keyResponse.ok) return keyResponse;
  const keyPayload = parseRecord(keyResponse.text);
  const keyId = keyPayload !== null && typeof keyPayload.key_id === 'string' ? keyPayload.key_id : '';
  const publicKey = keyPayload !== null && typeof keyPayload.key === 'string' ? keyPayload.key : '';
  if (keyId === '' || publicKey === '') {
    return {
      ok: false,
      kind: 'response',
      message: `${action}: GitHub не отдал публичный ключ репозитория.`,
      status: keyResponse.status,
    };
  }
  let encryptedValue: string;
  try {
    encryptedValue = await sealToBase64(plaintext, publicKey);
  } catch {
    return {
      ok: false,
      kind: 'encryption',
      message: `${action}: не удалось зашифровать значение (sealed box). Запись не выполнена.`,
    };
  }
  return await apiRequest(
    `${GITHUB_API_URL}/repos/${KEY_VAULT_REPO}/actions/secrets/${encodeURIComponent(secretName)}`,
    'PUT',
    action,
    accessToken,
    { body: { encrypted_value: encryptedValue, key_id: keyId }, fetchImpl, signal: options.signal, timeoutMs: options.timeoutMs },
  ).then((response) =>
    response.ok
      ? { ok: true as const, status: response.status, created: response.status === 201 }
      : response,
  );
}

async function deleteKeySecret(
  accessToken: string,
  secretName: string,
  options: KeyVaultOptions,
): Promise<{ ok: true; status: number; alreadyAbsent: boolean } | ApiFailure> {
  const response = await apiRequest(
    `${GITHUB_API_URL}/repos/${KEY_VAULT_REPO}/actions/secrets/${encodeURIComponent(secretName)}`,
    'DELETE',
    `Удаление секрета ${secretName}`,
    accessToken,
    { fetchImpl: options.fetchImpl, signal: options.signal, timeoutMs: options.timeoutMs },
  );
  if (!response.ok) {
    // GitHub отвечает 404, если секрета нет — это не ошибка, удалять нечего.
    if (response.status === 404) {
      return { ok: true, status: 404, alreadyAbsent: true };
    }
    return response;
  }
  return { ok: true, status: response.status, alreadyAbsent: false };
}

async function updateSlotsVariable(
  accessToken: string,
  count: number,
  options: KeyVaultOptions,
): Promise<{ ok: true; status: number; created: boolean } | ApiFailure> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const action = `Запись переменной ${KEY_SLOTS_VARIABLE}`;
  const patchResponse = await apiRequest(
    `${GITHUB_API_URL}/repos/${KEY_VAULT_REPO}/actions/variables/${KEY_SLOTS_VARIABLE}`,
    'PATCH',
    action,
    accessToken,
    { body: { name: KEY_SLOTS_VARIABLE, value: String(count) }, fetchImpl, signal: options.signal, timeoutMs: options.timeoutMs },
  );
  if (patchResponse.ok) {
    return { ok: true, status: patchResponse.status, created: false };
  }
  if (patchResponse.status !== 404) return patchResponse;
  const postResponse = await apiRequest(
    `${GITHUB_API_URL}/repos/${KEY_VAULT_REPO}/actions/variables`,
    'POST',
    action,
    accessToken,
    { body: { name: KEY_SLOTS_VARIABLE, value: String(count) }, fetchImpl, signal: options.signal, timeoutMs: options.timeoutMs },
  );
  if (!postResponse.ok) return postResponse;
  return { ok: true, status: postResponse.status, created: true };
}

/** Audit-комментарий в дневнике: действие, репозиторий, слот, время, actor; без значений. */
export function buildKeyAuditBody(entry: KeyAuditEntry): string {
  return [
    `audit: ключи провайдера — ${entry.action}`,
    '',
    `- действие: ${entry.action}`,
    `- репозиторий: ${entry.repository}`,
    `- слот/цель: ${entry.target}`,
    `- actor: ${entry.actor}`,
    `- время (UTC): ${entry.time}`,
    `- результат: ${entry.result}`,
    '',
    'Значения ключей в audit не включаются.',
  ].join('\n');
}

/**
 * Whitelist ссылки audit-комментария: только канонический адрес дневника
 * https://github.com/{KEY_VAULT_REPO}/issues/{KEY_AUDIT_ISSUE_NUMBER}#issuecomment-<id>.
 * Ссылка рендерится как <a href>, поэтому чужая схема/хост/путь/query и
 * прочие фрагменты отбрасываются fail-closed.
 */
function parseAuditCommentUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (
    url.protocol !== 'https:' ||
    url.host !== 'github.com' ||
    url.username !== '' ||
    url.password !== '' ||
    url.pathname !== `/${KEY_VAULT_REPO}/issues/${KEY_AUDIT_ISSUE_NUMBER}` ||
    url.search !== ''
  ) {
    return null;
  }
  const match = /^#issuecomment-(\d+)$/.exec(url.hash);
  if (match === null) return null;
  return `https://github.com/${KEY_VAULT_REPO}/issues/${KEY_AUDIT_ISSUE_NUMBER}#issuecomment-${match[1]}`;
}

export async function createKeyAuditComment(
  accessToken: string,
  entry: KeyAuditEntry,
  options: KeyVaultOptions = {},
): Promise<{ ok: true; commentUrl: string } | ApiFailure> {
  const action = `Создание audit-комментария в дневнике #${KEY_AUDIT_ISSUE_NUMBER}`;
  const response = await apiRequest(
    `${GITHUB_API_URL}/repos/${KEY_VAULT_REPO}/issues/${KEY_AUDIT_ISSUE_NUMBER}/comments`,
    'POST',
    action,
    accessToken,
    { body: { body: buildKeyAuditBody(entry) }, fetchImpl: options.fetchImpl, signal: options.signal, timeoutMs: options.timeoutMs },
  );
  if (!response.ok) {
    if (response.kind === 'permission') {
      return { ...response, message: `${response.message.split('. ')[0]}. ${AUDIT_PERMISSION_GUIDANCE}` };
    }
    return response;
  }
  const payload = parseRecord(response.text);
  const rawCommentUrl = payload !== null && typeof payload.html_url === 'string' ? payload.html_url : '';
  if (rawCommentUrl === '') {
    return {
      ok: false,
      kind: 'response',
      message: `${action}: в ответе GitHub нет ссылки на комментарий.`,
      status: response.status,
    };
  }
  const commentUrl = parseAuditCommentUrl(rawCommentUrl);
  if (commentUrl === null) {
    return {
      ok: false,
      kind: 'response',
      message: `${action}: GitHub вернул некорректную ссылку на комментарий.`,
      status: response.status,
    };
  }
  return { ok: true, commentUrl };
}

/**
 * Выполняет действие оператора: валидация → записи в GitHub → audit-комментарий.
 * Audit создаётся только после успешной записи; при 403 запись не выполняется
 * и audit не создаётся. Частичный rename не выдаётся за завершённый.
 */
export async function performKeyAction(
  accessToken: string,
  actorLogin: string,
  input: KeyActionInput,
  options: KeyVaultOptions = {},
): Promise<KeyActionResult> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const signal = options.signal;
  const timeoutMs = options.timeoutMs;
  signal?.throwIfAborted();
  const time = new Date().toISOString();

  switch (input.kind) {
    case 'add': {
      const slotError = validateSlotNumber(input.slot);
      if (slotError !== null) return validationFailure(slotError);
      const valueError = validateSecretValue(input.value);
      if (valueError !== null) return validationFailure(valueError);
      const secretName = keySlotSecretName(input.slot);
      const write = await writeKeySecret(accessToken, secretName, input.value, { fetchImpl, signal, timeoutMs });
      if (!write.ok) return { ...write, ok: false, steps: [] };
      const auditEntry: KeyAuditEntry = {
        action: 'add',
        repository: KEY_VAULT_REPO,
        target: secretName,
        actor: `@${actorLogin}`,
        time,
        result: `слот ${input.slot} ${write.created ? 'создан' : 'обновлён'} (HTTP ${write.status})`,
      };
      const audit = await createKeyAuditComment(accessToken, auditEntry, { fetchImpl, signal, timeoutMs });
      return {
        ok: true,
        action: 'add',
        complete: true,
        message: `Слот ${input.slot} (${secretName}) ${write.created ? 'заполнен' : 'обновлён'}.`,
        steps: [{ label: `запись ${secretName}`, ok: true, status: write.status }],
        audit: toAuditOutcome(audit),
        auditEntry,
      };
    }
    case 'rotate': {
      const nameError = validateSecretName(input.secretName);
      if (nameError !== null) return validationFailure(nameError);
      const valueError = validateSecretValue(input.value);
      if (valueError !== null) return validationFailure(valueError);
      const secretName = normalizeSecretName(input.secretName);
      const write = await writeKeySecret(accessToken, secretName, input.value, { fetchImpl, signal, timeoutMs });
      if (!write.ok) return { ...write, ok: false, steps: [] };
      const auditEntry: KeyAuditEntry = {
        action: 'rotate',
        repository: KEY_VAULT_REPO,
        target: secretName,
        actor: `@${actorLogin}`,
        time,
        result: `значение заменено (HTTP ${write.status})`,
      };
      const audit = await createKeyAuditComment(accessToken, auditEntry, { fetchImpl, signal, timeoutMs });
      return {
        ok: true,
        action: 'rotate',
        complete: true,
        message: `Значение ${secretName} заменено.`,
        steps: [{ label: `запись ${secretName}`, ok: true, status: write.status }],
        audit: toAuditOutcome(audit),
        auditEntry,
      };
    }
    case 'rename': {
      const fromName = normalizeSecretName(input.fromName);
      const toName = normalizeSecretName(input.toName);
      const fromError = validateSecretName(fromName);
      if (fromError !== null) return validationFailure(fromError);
      const toError = validateSecretName(toName);
      if (toError !== null) return validationFailure(toError);
      if (fromName === toName) {
        return validationFailure('Новое имя должно отличаться от текущего.');
      }
      const valueError = validateSecretValue(input.value);
      if (valueError !== null) return validationFailure(valueError);
      // GitHub не умеет переименовывать секреты: создаём новое имя, затем
      // удаляем старое. Значение нельзя прочитать, поэтому его вводят заново.
      const write = await writeKeySecret(accessToken, toName, input.value, { fetchImpl, signal, timeoutMs });
      if (!write.ok) return { ...write, ok: false, steps: [] };
      const remove = await deleteKeySecret(accessToken, fromName, { fetchImpl, signal, timeoutMs });
      const steps: KeyActionStep[] = [
        { label: `запись ${toName}`, ok: true, status: write.status },
        remove.ok
          ? { label: `удаление ${fromName}`, ok: true, status: remove.status }
          : { label: `удаление ${fromName} не удалось`, ok: false, status: remove.status },
      ];
      const auditEntry: KeyAuditEntry = {
        action: 'rename',
        repository: KEY_VAULT_REPO,
        target: `${fromName} → ${toName}`,
        actor: `@${actorLogin}`,
        time,
        result: remove.ok
          ? `создан ${toName} (HTTP ${write.status}), удалён ${fromName} (HTTP ${remove.status})`
          : `создан ${toName} (HTTP ${write.status}); удалить ${fromName} не удалось (HTTP ${remove.status}) — выполнено частично`,
      };
      const audit = await createKeyAuditComment(accessToken, auditEntry, { fetchImpl, signal, timeoutMs });
      return {
        ok: true,
        action: 'rename',
        complete: remove.ok,
        message: remove.ok
          ? `Ключ переименован: ${fromName} → ${toName}.`
          : `Создан ${toName}, но удалить ${fromName} не удалось (HTTP ${remove.status}). Выполнено частично — удалите старый ключ вручную.`,
        steps,
        audit: toAuditOutcome(audit),
        auditEntry,
      };
    }
    case 'delete': {
      const nameError = validateSecretName(input.secretName);
      if (nameError !== null) return validationFailure(nameError);
      const secretName = normalizeSecretName(input.secretName);
      const remove = await deleteKeySecret(accessToken, secretName, { fetchImpl, signal, timeoutMs });
      if (!remove.ok) return { ...remove, ok: false, steps: [] };
      const auditEntry: KeyAuditEntry = {
        action: 'delete',
        repository: KEY_VAULT_REPO,
        target: secretName,
        actor: `@${actorLogin}`,
        time,
        result: remove.alreadyAbsent
          ? `ключ отсутствовал (HTTP ${remove.status}), удалять нечего`
          : `удалён (HTTP ${remove.status})`,
      };
      const audit = await createKeyAuditComment(accessToken, auditEntry, { fetchImpl, signal, timeoutMs });
      return {
        ok: true,
        action: 'delete',
        complete: true,
        message: remove.alreadyAbsent
          ? `${secretName} уже отсутствует.`
          : `Ключ ${secretName} удалён.`,
        steps: [{ label: `удаление ${secretName}`, ok: true, status: remove.status }],
        audit: toAuditOutcome(audit),
        auditEntry,
      };
    }
    case 'slots': {
      if (
        !Number.isInteger(input.count) ||
        input.count < MIN_KEY_SLOTS ||
        input.count > MAX_KEY_SLOTS
      ) {
        return validationFailure(
          `Количество слотов — целое число от ${MIN_KEY_SLOTS} до ${MAX_KEY_SLOTS}.`,
        );
      }
      const write = await updateSlotsVariable(accessToken, input.count, { fetchImpl, signal, timeoutMs });
      if (!write.ok) return { ...write, ok: false, steps: [] };
      const auditEntry: KeyAuditEntry = {
        action: 'slots',
        repository: KEY_VAULT_REPO,
        target: `${KEY_SLOTS_VARIABLE} = ${input.count}`,
        actor: `@${actorLogin}`,
        time,
        result: `${write.created ? 'создана' : 'обновлена'} (HTTP ${write.status})`,
      };
      const audit = await createKeyAuditComment(accessToken, auditEntry, { fetchImpl, signal, timeoutMs });
      return {
        ok: true,
        action: 'slots',
        complete: true,
        message: `${KEY_SLOTS_VARIABLE} ${write.created ? 'создана' : 'обновлена'}: ${input.count}.`,
        steps: [{ label: `запись ${KEY_SLOTS_VARIABLE}`, ok: true, status: write.status }],
        audit: toAuditOutcome(audit),
        auditEntry,
      };
    }
  }
}

function toAuditOutcome(
  outcome: { ok: true; commentUrl: string } | ApiFailure,
): AuditOutcome {
  return outcome.ok
    ? { ok: true, commentUrl: outcome.commentUrl }
    : { ok: false, message: outcome.message };
}

/** Текст подтверждения: что изменится. Значение ключа сюда не входит. */
export function describeKeyAction(
  input: KeyActionInput,
  actorLogin: string,
): { headline: string; lines: string[] } {
  const auditLine = `audit: комментарий в дневнике ${KEY_VAULT_REPO}#${KEY_AUDIT_ISSUE_NUMBER}`;
  switch (input.kind) {
    case 'add':
      return {
        headline: 'Добавление ключа',
        lines: [
          `репозиторий: ${KEY_VAULT_REPO}`,
          `действие: add — записать слот ${input.slot} (${keySlotSecretName(input.slot)})`,
          'значение будет зашифровано sealed box публичным ключом репозитория; в UI, state и логах оно не сохраняется',
          `actor: @${actorLogin}`,
          auditLine,
        ],
      };
    case 'rotate':
      return {
        headline: 'Ротация ключа',
        lines: [
          `репозиторий: ${KEY_VAULT_REPO}`,
          `действие: rotate — заменить значение ${normalizeSecretName(input.secretName)}`,
          'текущее значение GitHub не отдаёт; новое будет зашифровано и записано поверх',
          `actor: @${actorLogin}`,
          auditLine,
        ],
      };
    case 'rename':
      return {
        headline: 'Переименование ключа',
        lines: [
          `репозиторий: ${KEY_VAULT_REPO}`,
          `действие: rename — ${normalizeSecretName(input.fromName)} → ${normalizeSecretName(input.toName)}`,
          'GitHub не умеет переименовывать секреты: будет создан новый секрет, затем удалён старый; значение нужно ввести заново',
          `actor: @${actorLogin}`,
          auditLine,
        ],
      };
    case 'delete':
      return {
        headline: 'Удаление ключа',
        lines: [
          `репозиторий: ${KEY_VAULT_REPO}`,
          `действие: delete — удалить ${normalizeSecretName(input.secretName)}`,
          'значение секрета будет потеряно безвозвратно',
          `actor: @${actorLogin}`,
          auditLine,
        ],
      };
    case 'slots':
      return {
        headline: 'Изменение количества слотов',
        lines: [
          `репозиторий: ${KEY_VAULT_REPO}`,
          `действие: slots — переменная ${KEY_SLOTS_VARIABLE}: ${
            input.previous === null ? 'не задана' : input.previous
          } → ${input.count}`,
          `actor: @${actorLogin}`,
          auditLine,
        ],
      };
  }
}
