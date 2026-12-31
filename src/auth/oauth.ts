import { DEFAULT_FETCH_TIMEOUT_MS, fetchSignal, isTimeoutAbort } from './fetchTimeout';
import type { AuthResult, OAuthAppConfig, OAuthError, Session } from './types';

/**
 * GitHub Device Flow (RFC 8628 в реализации GitHub): вход без redirect/callback
 * и без client_secret во frontend. Консоль запрашивает код устройства, показывает
 * user_code, а токен получает поллингом — серверный exchange-прокси не нужен.
 * Из браузера поток заблокирован CORS (DEVICE_FLOW_CORS_NOTE), поэтому в консоли
 * это только явный запасной вариант; основной вход — web flow (webFlow.ts).
 * docs: https://docs.github.com/apps/oauth-apps/building-oauth-apps/authorizing-oauth-apps#device-flow
 */
export const GITHUB_DEVICE_CODE_URL = 'https://github.com/login/device/code';
export const GITHUB_TOKEN_URL = 'https://github.com/login/oauth/access_token';
export const GITHUB_USER_API_URL = 'https://api.github.com/user';

/** Профиль и создание задач в публичном fah-core; private repo access не запрашивается. */
export const OAUTH_SCOPE = 'read:user public_repo';

/**
 * Scope повторного входа оператора блока ключей: GitHub отвечает 403 на
 * Actions secrets/variables API без классического scope `repo`, поэтому
 * обычный вход его не запрашивает — только явное «войти с правами оператора».
 */
export const OPERATOR_OAUTH_SCOPE = `${OAUTH_SCOPE} repo`;

/** Grant type Device Flow по RFC 8628 / GitHub docs. */
export const DEVICE_GRANT_TYPE = 'urn:ietf:params:oauth:grant-type:device_code';

/**
 * Честное объяснение, почему Device Flow из браузера падает. GitHub не отдаёт
 * CORS-заголовки для github.com/login/device/code и access_token, поэтому
 * браузер блокирует запрос до отправки — fetch rejects с «Failed to fetch».
 * Поток рассчитан на устройства без браузера; из веб-консоли он остаётся
 * только явным запасным вариантом, основной вход — через серверный обменный
 * endpoint (web flow).
 */
export const DEVICE_FLOW_CORS_NOTE =
  'GitHub не отдаёт CORS-заголовки для github.com/login/device/code, поэтому браузер блокирует запрос (Failed to fetch). ' +
  'Device Flow рассчитан на устройства без браузера и из веб-консоли работает только как запасной вариант; ' +
  'основной вход — «Войти через GitHub» (Authorization Code Flow через серверный обменный endpoint).';

/** Ответ GitHub на успешный запрос кода устройства (шаг 1 Device Flow). */
export interface DeviceCodeInfo {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  /** Прямая ссылка с уже подставленным user_code, если GitHub её выдал. */
  verificationUriComplete: string | null;
  /** Через сколько секунд код устройства истечёт (обычно 900). */
  expiresInSeconds: number;
  /** Минимальный интервал опроса в секундах (обычно 5). */
  intervalSeconds: number;
}

export interface GitHubProfile {
  userId: number;
  login: string;
  name: string | null;
  avatarUrl: string | null;
}

export interface DeviceFlowOptions {
  /** Переопределение scope (например, операторский вход с `repo`). */
  scope?: string;
  fetchImpl?: typeof fetch;
  /** Пауза между попытками опроса (мс); подменяется в тестах. */
  sleep?: (ms: number) => Promise<void>;
  /** Вызывается один раз, когда user_code получен и его можно показать. */
  onDeviceCode?: (info: DeviceCodeInfo) => void;
  /** Отмена входа (кнопка или размонтирование страницы): опрос прекращается. */
  isCancelled?: () => boolean;
  /** Отмена всех сетевых запросов входа. */
  signal?: AbortSignal;
  /** Таймаут одного сетевого запроса, мс (по умолчанию DEFAULT_FETCH_TIMEOUT_MS). */
  timeoutMs?: number;
}

export interface DevicePollOptions {
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  isCancelled?: () => boolean;
  /** Источник времени для проверки истечения; подменяется в тестах. */
  now?: () => number;
  /** Отмена сетевых запросов опроса. */
  signal?: AbortSignal;
  /** Таймаут одного сетевого запроса, мс. */
  timeoutMs?: number;
}

export { DEFAULT_FETCH_TIMEOUT_MS } from './fetchTimeout';

/** Ошибка Device Flow с кодом, готовым к показу в UI как OAuthError. */
export class DeviceFlowError extends Error {
  readonly oauthCode: OAuthError['code'];

  constructor(oauthCode: OAuthError['code'], message: string) {
    super(message);
    this.name = 'DeviceFlowError';
    this.oauthCode = oauthCode;
  }
}

/** GitHub по умолчанию просит опрашивать не чаще раза в 5 секунд. */
const DEFAULT_INTERVAL_SECONDS = 5;
/** GitHub docs: при `slow_down` интервал увеличивается на 5 секунд. */
const SLOW_DOWN_EXTRA_MS = 5000;
/** Запасной срок жизни кода устройства, если GitHub не прислал expires_in. */
const DEFAULT_EXPIRES_SECONDS = 900;

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/** Причина отмены внешнего AbortSignal (AbortError по умолчанию). */
function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException('The operation was aborted.', 'AbortError');
}

/**
 * Ждёт sleep, но немедленно просыпается с ошибкой отмены, если внешний
 * AbortSignal сработал во время паузы: размонтирование экрана не должно
 * держать поллинг до конца интервала.
 */
function sleepWithSignal(
  sleep: (ms: number) => Promise<void>,
  ms: number,
  signal: AbortSignal | undefined,
): Promise<void> {
  if (signal === undefined) return sleep(ms);
  if (signal.aborted) return Promise.reject(abortReason(signal));
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      reject(abortReason(signal));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    sleep(ms).then(
      () => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      },
      (cause: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(cause);
      },
    );
  });
}

function asMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function strField(json: unknown, key: string): string {
  if (typeof json !== 'object' || json === null || Array.isArray(json)) return '';
  const value = (json as Record<string, unknown>)[key];
  return typeof value === 'string' ? value : '';
}

function numField(json: unknown, key: string, fallback: number): number {
  if (typeof json !== 'object' || json === null || Array.isArray(json)) return fallback;
  const value = (json as Record<string, unknown>)[key];
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value;
  if (typeof value === 'string' && value !== '' && Number.isFinite(Number(value))) {
    return Number(value);
  }
  return fallback;
}

function errorDescription(json: Record<string, unknown>): string {
  const description = strField(json, 'error_description');
  const error = strField(json, 'error');
  if (description !== '' && error !== '') return `${error}: ${description}`;
  return description !== '' ? description : error;
}

/**
 * Шаг 1 Device Flow: запрос кода устройства. Тело — form-encoded, чтобы запрос
 * оставался CORS-simple (без preflight) с origin GitHub Pages.
 */
export async function requestDeviceCode(
  config: OAuthAppConfig,
  scope: string = OAUTH_SCOPE,
  fetchImpl: typeof fetch = fetch,
  options: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<DeviceCodeInfo> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
  const combined = fetchSignal(options.signal, timeoutMs);
  let response: Response;
  let text: string;
  try {
    options.signal?.throwIfAborted();
    response = await fetchImpl(GITHUB_DEVICE_CODE_URL, {
      method: 'POST',
      headers: { Accept: 'application/json' },
      body: new URLSearchParams({ client_id: config.clientId.trim(), scope }),
      signal: combined.signal,
    });
    // Тело читается под тем же таймаутом: зависший ответ тоже отменяется.
    text = await response.text();
  } catch (cause) {
    // Отмена пользователем пробрасывается как есть; таймаут и сеть — OAuth-ошибка.
    if (options.signal?.aborted) throw cause;
    throw new DeviceFlowError(
      'device_flow_failed',
      isTimeoutAbort(combined.signal)
        ? `github.com/login/device/code не ответил за ${timeoutMs} мс: повторите вход.`
        : `Сетевой запрос к github.com/login/device/code не удался: ${asMessage(cause)}. ${DEVICE_FLOW_CORS_NOTE}`,
    );
  } finally {
    combined.cleanup();
  }
  let json: Record<string, unknown>;
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    throw new DeviceFlowError(
      'device_flow_failed',
      `github device/code вернул не-JSON ответ (status ${response.status})`,
    );
  }
  if (strField(json, 'error') !== '') {
    throw new DeviceFlowError(
      'device_flow_failed',
      `github device/code отклонил запрос: ${errorDescription(json)}`,
    );
  }
  if (!response.ok) {
    throw new DeviceFlowError(
      'device_flow_failed',
      `github device/code responded with status ${response.status}`,
    );
  }
  const deviceCode = strField(json, 'device_code');
  const userCode = strField(json, 'user_code');
  const verificationUri = strField(json, 'verification_uri');
  if (deviceCode === '' || userCode === '' || verificationUri === '') {
    throw new DeviceFlowError(
      'device_flow_failed',
      'github device/code вернул неполный payload (нет device_code/user_code/verification_uri)',
    );
  }
  // verification_uri*(...) попадают в <a href>: принимаем только канонический
  // https://github.com/login/device (для complete — с ?user_code=...), иначе
  // fail-closed, как для любого другого некорректного payload.
  if (!isDeviceVerificationUrl(verificationUri, false)) {
    throw new DeviceFlowError(
      'device_flow_failed',
      'github device/code вернул verification_uri не на github.com/login/device',
    );
  }
  const verificationUriComplete = strField(json, 'verification_uri_complete');
  if (verificationUriComplete !== '' && !isDeviceVerificationUrl(verificationUriComplete, true)) {
    throw new DeviceFlowError(
      'device_flow_failed',
      'github device/code вернул verification_uri_complete не на github.com/login/device',
    );
  }
  return {
    deviceCode,
    userCode,
    verificationUri,
    verificationUriComplete: verificationUriComplete === '' ? null : verificationUriComplete,
    expiresInSeconds: numField(json, 'expires_in', DEFAULT_EXPIRES_SECONDS),
    intervalSeconds: numField(json, 'interval', DEFAULT_INTERVAL_SECONDS),
  };
}

/** Канонический адрес подтверждения device flow на github.com. */
export const DEVICE_VERIFICATION_PATH = '/login/device';

/**
 * Whitelist-проверка verification_uri и verification_uri_complete: только
 * https://github.com/login/device без userinfo/порта; у complete — ровно
 * параметр user_code с непустым значением (формат GitHub:?user_code=XXXX-XXXX).
 */
export function isDeviceVerificationUrl(value: string, complete: boolean): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (
    url.protocol !== 'https:' ||
    url.hostname !== 'github.com' ||
    url.username !== '' ||
    url.password !== '' ||
    url.port !== '' ||
    url.pathname !== DEVICE_VERIFICATION_PATH ||
    url.hash !== ''
  ) {
    return false;
  }
  const keys = [...url.searchParams.keys()];
  if (!complete) return url.search === '';
  return (
    keys.length === 1 &&
    keys[0] === 'user_code' &&
    (url.searchParams.get('user_code') ?? '') !== ''
  );
}

/**
 * Шаг 3 Device Flow: поллинг access_token. Обрабатывает `authorization_pending`
 * (ждём interval), `slow_down` (+5 c), `expired_token`, `access_denied` и
 * неизвестные ошибки GitHub. Возвращает null, если вход отменён.
 */
export async function pollForAccessToken(
  config: OAuthAppConfig,
  device: DeviceCodeInfo,
  options: DevicePollOptions = {},
): Promise<{ accessToken: string; scopes: string } | null> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const sleep = options.sleep ?? defaultSleep;
  const now = options.now ?? Date.now;
  const expiresAt = now() + Math.max(device.expiresInSeconds, 0) * 1000;
  let intervalMs = Math.max(device.intervalSeconds, 1) * 1000;

  while (true) {
    if (options.signal?.aborted) throw abortReason(options.signal);
    if (options.isCancelled?.() === true) return null;
    const timeoutMs = options.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
    const combined = fetchSignal(options.signal, timeoutMs);
    let response: Response;
    let text: string;
    try {
      options.signal?.throwIfAborted();
      response = await fetchImpl(GITHUB_TOKEN_URL, {
        method: 'POST',
        headers: { Accept: 'application/json' },
        body: new URLSearchParams({
          client_id: config.clientId.trim(),
          device_code: device.deviceCode,
          grant_type: DEVICE_GRANT_TYPE,
        }),
        signal: combined.signal,
      });
      text = await response.text();
    } catch (cause) {
      if (options.signal?.aborted) throw cause;
      throw new DeviceFlowError(
        'device_flow_failed',
        isTimeoutAbort(combined.signal)
          ? `github.com/login/oauth/access_token не ответил за ${timeoutMs} мс: повторите вход.`
          : `Сетевой запрос к github.com/login/oauth/access_token не удался: ${asMessage(cause)}. ${DEVICE_FLOW_CORS_NOTE}`,
      );
    } finally {
      combined.cleanup();
    }
    let json: Record<string, unknown>;
    try {
      json = JSON.parse(text) as Record<string, unknown>;
    } catch {
      throw new DeviceFlowError(
        'device_flow_failed',
        `github access_token вернул не-JSON ответ (status ${response.status})`,
      );
    }
    const error = strField(json, 'error');
    if (error === 'authorization_pending') {
      // Код ещё не введён: ждём интервал и опрашиваем снова.
    } else if (error === 'slow_down') {
      intervalMs += SLOW_DOWN_EXTRA_MS;
    } else if (error === 'expired_token') {
      throw new DeviceFlowError(
        'device_code_expired',
        `Код устройства истёк до подтверждения: ${errorDescription(json) || 'начните вход заново'}.`,
      );
    } else if (error === 'access_denied') {
      throw new DeviceFlowError(
        'access_denied',
        errorDescription(json) || 'Вход отклонён на github.com (access_denied).',
      );
    } else if (error !== '') {
      throw new DeviceFlowError(
        'device_flow_failed',
        `github access_token отклонил запрос: ${errorDescription(json)}`,
      );
    } else if (!response.ok) {
      throw new DeviceFlowError(
        'device_flow_failed',
        `github access_token responded with status ${response.status}`,
      );
    } else {
      const accessToken = strField(json, 'access_token');
      if (accessToken === '') {
        throw new DeviceFlowError(
          'device_flow_failed',
          'github access_token response has no access_token',
        );
      }
      return { accessToken, scopes: strField(json, 'scope') };
    }
    if (now() >= expiresAt) {
      throw new DeviceFlowError(
        'device_code_expired',
        'Код устройства истёк до подтверждения: начните вход заново.',
      );
    }
    await sleepWithSignal(sleep, intervalMs, options.signal);
  }
}

/** Профиль GitHub по access token; даёт неизменяемый user id. */
export async function fetchGitHubProfile(
  accessToken: string,
  fetchImpl: typeof fetch = fetch,
  options: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<GitHubProfile> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
  const combined = fetchSignal(options.signal, timeoutMs);
  let json: Record<string, unknown>;
  try {
    options.signal?.throwIfAborted();
    const response = await fetchImpl(GITHUB_USER_API_URL, {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
      },
      signal: combined.signal,
    });
    if (!response.ok) {
      throw new Error(`github /user responded with status ${response.status}`);
    }
    json = (await response.json()) as Record<string, unknown>;
  } catch (cause) {
    if (options.signal?.aborted) throw cause;
    if (isTimeoutAbort(combined.signal)) {
      throw new Error(`github /user не ответил за ${timeoutMs} мс`);
    }
    if (cause instanceof Error && cause.message.startsWith('github /user')) throw cause;
    throw new Error(`github /user request failed: ${asMessage(cause)}`);
  } finally {
    combined.cleanup();
  }
  if (typeof json !== 'object' || json === null || Array.isArray(json)) {
    throw new Error('github /user returned unexpected payload');
  }
  const userId = typeof json.id === 'number' ? json.id : Number.NaN;
  const login = typeof json.login === 'string' ? json.login : '';
  if (!Number.isFinite(userId) || login === '') {
    throw new Error('github /user returned unexpected payload');
  }
  return {
    userId,
    login,
    name: typeof json.name === 'string' ? json.name : null,
    avatarUrl: typeof json.avatar_url === 'string' ? json.avatar_url : null,
  };
}

/**
 * Полный вход через Device Flow: код устройства → показ user_code → поллинг
 * токена → профиль GitHub → сессия. Ошибки возвращаются как AuthResult,
 * а не бросаются: UI показывает их на странице входа.
 */
export async function runDeviceFlow(
  config: OAuthAppConfig | null,
  options: DeviceFlowOptions = {},
): Promise<AuthResult> {
  const fail = (code: OAuthError['code'], message: string): AuthResult => ({
    ok: false,
    error: { code, message },
  });
  if (config === null || config.clientId.trim() === '') {
    return fail(
      'config_missing',
      'OAuth-приложение не настроено: укажите client_id на странице входа.',
    );
  }
  const fetchImpl = options.fetchImpl ?? fetch;
  const sleep = options.sleep ?? defaultSleep;
  const timeoutMs = options.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
  const signal = options.signal;

  let device: DeviceCodeInfo;
  try {
    device = await requestDeviceCode(config, options.scope ?? OAUTH_SCOPE, fetchImpl, {
      signal,
      timeoutMs,
    });
  } catch (cause) {
    // Внешняя отмена (unmount): пробрасываем AbortError, а не OAuth-ошибку.
    if (signal?.aborted) throw cause;
    if (cause instanceof DeviceFlowError) return fail(cause.oauthCode, cause.message);
    return fail('device_flow_failed', `Не удалось запросить код устройства: ${asMessage(cause)}`);
  }
  try {
    options.onDeviceCode?.(device);
  } catch {
    // Колбэк UI (показ user_code) не часть входа: его сбой не отменяет OAuth.
  }

  let token: { accessToken: string; scopes: string } | null;
  try {
    token = await pollForAccessToken(config, device, {
      fetchImpl,
      sleep,
      isCancelled: options.isCancelled,
      signal,
      timeoutMs,
    });
  } catch (cause) {
    if (signal?.aborted) throw cause;
    if (cause instanceof DeviceFlowError) return fail(cause.oauthCode, cause.message);
    return fail('device_flow_failed', `Опрос access token не удался: ${asMessage(cause)}`);
  }
  if (token === null) {
    return fail('cancelled', 'Вход отменён: код устройства больше не опрашивается.');
  }
  try {
    const profile = await fetchGitHubProfile(token.accessToken, fetchImpl, { signal, timeoutMs });
    const session: Session = {
      userId: profile.userId,
      login: profile.login,
      name: profile.name,
      avatarUrl: profile.avatarUrl,
      accessToken: token.accessToken,
      scopes: token.scopes,
      createdAt: new Date().toISOString(),
    };
    return { ok: true, session };
  } catch (cause) {
    if (signal?.aborted) throw cause;
    return fail('profile_failed', `Не удалось получить профиль GitHub: ${asMessage(cause)}`);
  }
}
