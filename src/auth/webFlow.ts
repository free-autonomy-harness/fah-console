import { BASE_PATH } from '../config';
import { fetchSignal, isTimeoutAbort, DEFAULT_FETCH_TIMEOUT_MS } from './fetchTimeout';
import type { KVStore } from './storage';
import { browserSessionStore, legacyMigratingPrefixedStore } from './storage';
import { fetchGitHubProfile, OAUTH_SCOPE } from './oauth';
import type { AuthResult, OAuthAppConfig, OAuthError, Session } from './types';

/**
 * GitHub Authorization Code Flow (web flow) — основной вход в консоль:
 * 1. Кнопка «Войти через GitHub» редиректит на
 *    github.com/login/oauth/authorize с client_id, redirect_uri, scope и
 *    одноразовым state (хранится в sessionStorage этого таба).
 * 2. GitHub возвращает пользователя на тот же адрес приложения с ?code=…&state=….
 * 3. Консоль сверяет state и отправляет code на серверный обменный endpoint
 *    (config.exchangeUrl) — он единственный владеет client_secret и меняет
 *    code на access token. Секрет не попадает в браузер, бандл и localStorage.
 * 4. Токеном запрашивается профиль GitHub (GET /user) — сессия привязывается
 *    к неизменяемому GitHub user id.
 * docs: https://docs.github.com/apps/oauth-apps/building-oauth-apps/authorizing-oauth-apps#web-application-flow
 */
export const GITHUB_AUTHORIZE_URL = 'https://github.com/login/oauth/authorize';

/** Ключ одноразового state в sessionStorage (с префиксом приложения). */
export const OAUTH_STATE_KEY = 'oauth:web-flow-state';

/**
 * Длина state в байтах случайности (16 байт → 32 hex-символа): перебор
 * невозможен, повторное использование исключается одноразовостью хранения.
 */
const STATE_RANDOM_BYTES = 16;

export interface WebFlowStartOptions {
  /** Переопределение scope (обычный вход — OAUTH_SCOPE из oauth.ts). */
  scope?: string;
  /** Куда GitHub вернёт пользователя; по умолчанию origin + base path приложения. */
  redirectUri?: string;
  /** Хранилище одноразового state; по умолчанию sessionStorage браузера. */
  stateStore?: KVStore;
  /** Куда редиректить (по умолчанию window.location.assign); подменяется в тестах. */
  redirect?: (url: string) => void;
  /** Источник случайности для state; по умолчанию crypto.getRandomValues. */
  randomBytes?: (size: number) => Uint8Array;
}

export type WebFlowStartResult =
  | { ok: true; authorizeUrl: string; state: string }
  | { ok: false; error: OAuthError };

/** Ошибка web flow с кодом, готовым к показу в UI как OAuthError. */
export class WebFlowError extends Error {
  readonly oauthCode: OAuthError['code'];

  constructor(oauthCode: OAuthError['code'], message: string) {
    super(message);
    this.name = 'WebFlowError';
    this.oauthCode = oauthCode;
  }
}

function defaultStateStore(): KVStore {
  // Та же одноразовая legacy-миграция префикса, что и для localStorage:
  // state, сохранённый до rename harness→fah посредине входа, не теряется.
  return legacyMigratingPrefixedStore(browserSessionStore());
}

function randomBytesDefault(size: number): Uint8Array {
  const crypto = globalThis.crypto;
  if (typeof crypto?.getRandomValues !== 'function') {
    throw new WebFlowError('web_flow_failed', 'crypto.getRandomValues недоступен в этом браузере');
  }
  const bytes = new Uint8Array(size);
  crypto.getRandomValues(bytes);
  return bytes;
}

function bytesToHex(bytes: Uint8Array): string {
  let hex = '';
  for (const byte of bytes) {
    hex += byte.toString(16).padStart(2, '0');
  }
  return hex;
}

/** Адрес приложения, на который GitHub возвращает пользователя после входа. */
export function defaultRedirectUri(basePath: string = BASE_PATH): string {
  if (typeof window === 'undefined') return basePath;
  return `${window.location.origin}${basePath}`;
}

/**
 * Строит URL github.com/login/oauth/authorize. Только публичные параметры:
 * client_secret в authorize-запросе не участвует вовсе.
 */
export function buildAuthorizeUrl(
  config: OAuthAppConfig,
  parts: { redirectUri: string; state: string; scope: string },
): string {
  const url = new URL(GITHUB_AUTHORIZE_URL);
  url.searchParams.set('client_id', config.clientId.trim());
  url.searchParams.set('redirect_uri', parts.redirectUri);
  url.searchParams.set('scope', parts.scope);
  url.searchParams.set('state', parts.state);
  // Показывать форму подтверждения даже для уже авторизованного приложения:
  // пользователь должен видеть, куда входит (например, при смене аккаунта).
  url.searchParams.set('allow_signup', 'true');
  return url.toString();
}

/**
 * Старт входа: сохраняет одноразовый state в sessionStorage и редиректит на
 * github.com/login/oauth/authorize. Возвращает ошибку вместо перехода, если
 * web flow не настроен (нет client_id или адреса обменного endpoint).
 */
export function startWebFlowLogin(
  config: OAuthAppConfig,
  options: WebFlowStartOptions = {},
): WebFlowStartResult {
  if (config === null || config.clientId.trim() === '') {
    return {
      ok: false,
      error: {
        code: 'config_missing',
        message: 'OAuth-приложение не настроено: укажите client_id на странице входа.',
      },
    };
  }
  const exchangeUrl = (config.exchangeUrl ?? '').trim();
  if (exchangeUrl === '') {
    return {
      ok: false,
      error: {
        code: 'config_missing',
        message:
          'Не настроен адрес обменного endpoint: серверный обмен code на токен требует client_secret, который не хранится в браузере.',
      },
    };
  }
  let state: string;
  try {
    state = bytesToHex((options.randomBytes ?? randomBytesDefault)(STATE_RANDOM_BYTES));
  } catch (cause) {
    // Ошибка запуска web flow не должна ронять React-обработчик: возвращаем
    // такой же типизированный результат, как для отсутствующей конфигурации.
    if (cause instanceof WebFlowError) {
      return { ok: false, error: { code: cause.oauthCode, message: cause.message } };
    }
    throw cause;
  }
  const redirectUri = options.redirectUri ?? defaultRedirectUri();
  const authorizeUrl = buildAuthorizeUrl(config, {
    redirectUri,
    state,
    scope: options.scope ?? OAUTH_SCOPE,
  });
  const store = options.stateStore ?? defaultStateStore();
  store.set(OAUTH_STATE_KEY, state);
  (options.redirect ?? ((url: string) => window.location.assign(url)))(authorizeUrl);
  return { ok: true, authorizeUrl, state };
}

/** Параметры, с которыми GitHub вернул пользователя на приложение. */
export type OAuthCallbackParams =
  | { kind: 'none' }
  | { kind: 'error'; error: string; errorDescription: string }
  | { kind: 'callback'; code: string; state: string };

/**
 * Разбор query-параметров возврата GitHub. kind 'none' — обычная загрузка
 * приложения без callback (вход не продолжается).
 */
export function parseOAuthCallback(search: string): OAuthCallbackParams {
  if (search === '') return { kind: 'none' };
  const params = new URLSearchParams(search.startsWith('?') ? search.slice(1) : search);
  const error = params.get('error') ?? '';
  if (error !== '') {
    return {
      kind: 'error',
      error,
      errorDescription: params.get('error_description') ?? '',
    };
  }
  const code = params.get('code') ?? '';
  const state = params.get('state') ?? '';
  if (code === '' && state === '') return { kind: 'none' };
  if (code === '' || state === '') {
    // Неполный callback — обрабатываем как mismatch: сессию не создаём.
    return { kind: 'error', error: 'invalid_callback', errorDescription: '' };
  }
  return { kind: 'callback', code, state };
}

export interface WebFlowCallbackOptions {
  /** Куда GitHub вернул пользователя; передаётся обменному endpoint как есть. */
  redirectUri: string;
  /** Хранилище одноразового state; по умолчанию sessionStorage браузера. */
  stateStore?: KVStore;
  fetchImpl?: typeof fetch;
  /** Тесты подменяют время создания сессии. */
  now?: () => Date;
  /** Отмена входа (размонтирование страницы, закрытие таба): обмен и профиль прерываются. */
  signal?: AbortSignal;
  /** Таймаут одного сетевого запроса, мс (по умолчанию DEFAULT_FETCH_TIMEOUT_MS). */
  timeoutMs?: number;
}

export interface ExchangeTokenResult {
  accessToken: string;
  scopes: string;
}

function asMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function strField(json: unknown, key: string): string {
  if (typeof json !== 'object' || json === null || Array.isArray(json)) return '';
  const value = (json as Record<string, unknown>)[key];
  return typeof value === 'string' ? value : '';
}

function errorText(json: unknown): string {
  const description = strField(json, 'error_description');
  const error = strField(json, 'error');
  if (description !== '' && error !== '') return `${error}: ${description}`;
  return description !== '' ? description : error;
}

/**
 * Шаг 3 web flow: обмен code на access token через серверный обменный
 * endpoint. Тело form-encoded (CORS-simple, без preflight), в запросе нет
 * client_secret — он есть только на сервере. Ответ endpoint: 200 с
 * {access_token, token_type?, scope?} либо 4xx/5xx с {error, error_description?}.
 * Запрос ограничен таймаутом (как в oauth.ts): зависший endpoint не держит
 * страницу входа вечно, таймаут — явная ошибка, а не молчаливый ретрай
 * (одноразовый code повторно использовать нельзя).
 */
export async function exchangeCodeForToken(
  config: OAuthAppConfig,
  code: string,
  redirectUri: string,
  fetchImpl: typeof fetch = fetch,
  options: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<ExchangeTokenResult> {
  const exchangeUrl = (config.exchangeUrl ?? '').trim();
  if (exchangeUrl === '') {
    throw new WebFlowError(
      'config_missing',
      'Не настроен адрес обменного endpoint: серверный обмен code на токен требует client_secret, который не хранится в браузере.',
    );
  }
  let target: URL;
  try {
    target = new URL(exchangeUrl);
  } catch {
    throw new WebFlowError('config_missing', `Адрес обменного endpoint некорректен: ${exchangeUrl}`);
  }
  const isLocalhost =
    target.hostname === 'localhost' ||
    target.hostname.endsWith('.localhost') ||
    target.hostname === '127.0.0.1' ||
    target.hostname === '[::1]' ||
    target.hostname === '::1';
  // Обмен code на токен несёт одноразовый секрет: только https. Исключение —
  // локальная разработка на localhost, где http не выходит за пределы машины.
  if (target.protocol !== 'https:' && !(target.protocol === 'http:' && isLocalhost)) {
    throw new WebFlowError(
      'config_missing',
      `Адрес обменного endpoint должен быть https:// (http допустим только для localhost): ${exchangeUrl}`,
    );
  }
  const timeoutMs = options.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
  const combined = fetchSignal(options.signal, timeoutMs);
  let response: Response;
  let text: string;
  try {
    options.signal?.throwIfAborted();
    response = await fetchImpl(target.toString(), {
      method: 'POST',
      headers: { Accept: 'application/json' },
      body: new URLSearchParams({ code, redirect_uri: redirectUri }),
      signal: combined.signal,
    });
    // Тело читается под тем же таймаутом: зависший ответ тоже отменяется.
    text = await response.text();
  } catch (cause) {
    // Отмена пользователем пробрасывается как есть; таймаут и сеть — явная ошибка.
    if (options.signal?.aborted) throw cause;
    throw new WebFlowError(
      'token_exchange_failed',
      isTimeoutAbort(combined.signal)
        ? `Обменный endpoint не ответил за ${timeoutMs} мс: повторите вход.`
        : `Запрос к обменному endpoint не удался: ${asMessage(cause)}`,
    );
  } finally {
    combined.cleanup();
  }
  let json: Record<string, unknown>;
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    throw new WebFlowError(
      'token_exchange_failed',
      `Обменный endpoint вернул не-JSON ответ (status ${response.status})`,
    );
  }
  const accessToken = strField(json, 'access_token');
  if (accessToken !== '') {
    return { accessToken, scopes: strField(json, 'scope') };
  }
  if (strField(json, 'error') !== '') {
    throw new WebFlowError('token_exchange_failed', `Обмен code на токен отклонён: ${errorText(json)}`);
  }
  throw new WebFlowError(
    'token_exchange_failed',
    `Обменный endpoint responded with status ${response.status} без access_token`,
  );
}

/**
 * Полный обработчик возврата GitHub: сверяет state, меняет code на токен,
 * запрашивает профиль и создаёт сессию. Ошибки возвращаются как AuthResult,
 * а не бросаются: UI показывает их на экране завершения входа.
 */
export async function runWebFlowCallback(
  config: OAuthAppConfig | null,
  params: OAuthCallbackParams,
  options: WebFlowCallbackOptions,
): Promise<AuthResult> {
  const fail = (code: OAuthError['code'], message: string) => ({ ok: false as const, error: { code, message } });
  if (config === null || config.clientId.trim() === '') {
    return fail('config_missing', 'OAuth-приложение не настроено: укажите client_id на странице входа.');
  }
  if (params.kind === 'none') {
    return fail('state_mismatch', 'Возврат из GitHub без параметров входа: начните вход заново.');
  }
  if (params.kind === 'error') {
    return params.error === 'access_denied'
      ? fail(
          'access_denied',
          params.errorDescription !== ''
            ? `Вход отклонён на github.com: ${params.errorDescription}`
            : 'Вход отклонён на github.com (access_denied).',
        )
      : fail(
          'token_exchange_failed',
          params.errorDescription !== ''
            ? `GitHub вернул ошибку входа (${params.error}): ${params.errorDescription}`
            : `GitHub вернул ошибку входа: ${params.error}`,
        );
  }

  const store = options.stateStore ?? defaultStateStore();
  const storedState = store.get(OAUTH_STATE_KEY);
  store.remove(OAUTH_STATE_KEY);
  if (storedState === null || storedState === '' || storedState !== params.state) {
    return fail(
      'state_mismatch',
      'Параметр state не совпал со значением, сохранённым при старте входа: возможна подмена callback. Начните вход заново.',
    );
  }

  let token: ExchangeTokenResult;
  try {
    token = await exchangeCodeForToken(config, params.code, options.redirectUri, options.fetchImpl, {
      signal: options.signal,
      timeoutMs: options.timeoutMs,
    });
  } catch (cause) {
    // Внешняя отмена (unmount): пробрасываем AbortError, а не OAuth-ошибку.
    if (options.signal?.aborted) throw cause;
    if (cause instanceof WebFlowError) return fail(cause.oauthCode, cause.message);
    return fail('token_exchange_failed', `Обмен code на токен не удался: ${asMessage(cause)}`);
  }
  try {
    const profile = await fetchGitHubProfile(token.accessToken, options.fetchImpl ?? fetch, {
      signal: options.signal,
      timeoutMs: options.timeoutMs,
    });
    const session: Session = {
      userId: profile.userId,
      login: profile.login,
      name: profile.name,
      avatarUrl: profile.avatarUrl,
      accessToken: token.accessToken,
      scopes: token.scopes,
      createdAt: (options.now ?? (() => new Date()))().toISOString(),
    };
    return { ok: true, session };
  } catch (cause) {
    if (options.signal?.aborted) throw cause;
    return fail('profile_failed', `Не удалось получить профиль GitHub: ${asMessage(cause)}`);
  }
}
