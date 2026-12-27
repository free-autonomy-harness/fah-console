import { describe, expect, it } from 'vitest';
import {
  buildAuthorizeUrl,
  defaultRedirectUri,
  exchangeCodeForToken,
  GITHUB_AUTHORIZE_URL,
  OAUTH_STATE_KEY,
  parseOAuthCallback,
  runWebFlowCallback,
  startWebFlowLogin,
  WebFlowError,
} from './webFlow';
import { memoryStore } from './storage';
import type { KVStore } from './storage';
import type { OAuthAppConfig } from './types';

const config: OAuthAppConfig = {
  clientId: 'client-123',
  exchangeUrl: 'https://exchange.example/token',
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function urlOf(input: string | URL | Request): string {
  return typeof input === 'string' ? input : String(input);
}

/** fetch-мок, вызывающий обработчик по URL и накапливающий запросы. */
interface RecordedRequest {
  url: string;
  method: string;
  body: string;
  headers: Record<string, string>;
}

function recordingFetch(
  handle: (url: string, request: RecordedRequest) => Response | Promise<Response>,
): { fetchImpl: typeof fetch; requests: RecordedRequest[] } {
  const requests: RecordedRequest[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = urlOf(input);
    const headers: Record<string, string> = {};
    const rawHeaders = init?.headers;
    if (rawHeaders instanceof Headers) {
      rawHeaders.forEach((value, key) => {
        headers[key.toLowerCase()] = value;
      });
    } else if (Array.isArray(rawHeaders)) {
      for (const [key, value] of rawHeaders) headers[key.toLowerCase()] = value;
    } else if (rawHeaders !== undefined) {
      for (const [key, value] of Object.entries(rawHeaders)) headers[key.toLowerCase()] = value;
    }
    const rawBody: unknown = init?.body;
    const request: RecordedRequest = {
      url,
      method: init?.method ?? 'GET',
      // Тело запроса — URLSearchParams (form-encoded, как в приложении).
      body: rawBody instanceof URLSearchParams ? rawBody.toString() : String(rawBody ?? ''),
      headers,
    };
    requests.push(request);
    return handle(url, request);
  }) as typeof fetch;
  return { fetchImpl, requests };
}

/** Запоминающий редирект вместо window.location.assign. */
function recordingRedirect(): { redirects: string[]; redirect: (url: string) => void } {
  const redirects: string[] = [];
  return { redirects, redirect: (url: string) => redirects.push(url) };
}

function deterministicRandom(seed: number): (size: number) => Uint8Array {
  return (size: number) => {
    const bytes = new Uint8Array(size);
    bytes.fill(seed);
    return bytes;
  };
}

describe('buildAuthorizeUrl', () => {
  it('ведёт на github.com/login/oauth/authorize с публичными параметрами и без секретов', () => {
    const url = buildAuthorizeUrl(config, {
      redirectUri: 'https://free-autonomy-harness.github.io/fah-console/',
      state: 'abc123',
      scope: 'read:user public_repo',
    });
    expect(url.startsWith(`${GITHUB_AUTHORIZE_URL}?`)).toBe(true);
    const parsed = new URL(url);
    expect(parsed.origin + parsed.pathname).toBe(GITHUB_AUTHORIZE_URL);
    expect(parsed.searchParams.get('client_id')).toBe('client-123');
    expect(parsed.searchParams.get('redirect_uri')).toBe(
      'https://free-autonomy-harness.github.io/fah-console/',
    );
    expect(parsed.searchParams.get('scope')).toBe('read:user public_repo');
    expect(parsed.searchParams.get('state')).toBe('abc123');
    expect(parsed.searchParams.get('allow_signup')).toBe('true');
    // В authorize-запросе секрету взяться неоткуда.
    expect(url.toLowerCase()).not.toContain('secret');
  });

  it('кодирует спецсимволы в state и redirect_uri', () => {
    const url = new URL(
      buildAuthorizeUrl(config, {
        redirectUri: 'https://app.example/cb?a=1',
        state: 'a&b=c d',
        scope: 'read:user',
      }),
    );
    expect(url.searchParams.get('state')).toBe('a&b=c d');
    expect(url.searchParams.get('redirect_uri')).toBe('https://app.example/cb?a=1');
  });
});

describe('startWebFlowLogin', () => {
  it('сохраняет одноразовый state и редиректит на authorize', () => {
    const store = memoryStore();
    const { redirects, redirect } = recordingRedirect();
    const result = startWebFlowLogin(config, {
      redirectUri: 'https://app.example/cb',
      stateStore: store,
      redirect,
      randomBytes: deterministicRandom(0xab),
    });
    if (!result.ok) throw new Error(`ожидался успех, получено: ${JSON.stringify(result)}`);
    expect(redirects).toHaveLength(1);
    expect(redirects[0]).toBe(result.authorizeUrl);
    const parsed = new URL(result.authorizeUrl);
    expect(parsed.searchParams.get('client_id')).toBe('client-123');
    expect(parsed.searchParams.get('scope')).toBe('read:user public_repo');
    // 16 байт случайности → 32 hex-символа (0xab повторён).
    expect(result.state).toBe('ab'.repeat(16));
    expect(parsed.searchParams.get('state')).toBe(result.state);
    expect(store.get(OAUTH_STATE_KEY)).toBe(result.state);
  });

  it('без client_id даёт config_missing и ничего не сохраняет', () => {
    const store = memoryStore();
    const { redirects, redirect } = recordingRedirect();
    const result = startWebFlowLogin({ clientId: '  ', exchangeUrl: config.exchangeUrl }, {
      stateStore: store,
      redirect,
    });
    expect(result).toEqual({
      ok: false,
      error: { code: 'config_missing', message: expect.any(String) },
    });
    expect(redirects).toEqual([]);
    expect(store.get(OAUTH_STATE_KEY)).toBeNull();
  });

  it('без адреса обменного endpoint даёт config_missing: секрет не хранится в браузере', () => {
    const store = memoryStore();
    const { redirects, redirect } = recordingRedirect();
    const result = startWebFlowLogin({ clientId: 'client-123', exchangeUrl: '' }, {
      stateStore: store,
      redirect,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('config_missing');
      expect(result.error.message).toContain('обменн');
    }
    expect(redirects).toEqual([]);
    expect(store.get(OAUTH_STATE_KEY)).toBeNull();
  });

  it('WebFlowError при старте возвращается как ошибка без редиректа и записи state', () => {
    const store = memoryStore();
    const { redirects, redirect } = recordingRedirect();
    const result = startWebFlowLogin(config, {
      stateStore: store,
      redirect,
      randomBytes: () => {
        throw new WebFlowError('web_flow_failed', 'криптослучайность недоступна');
      },
    });

    expect(result).toEqual({
      ok: false,
      error: { code: 'web_flow_failed', message: 'криптослучайность недоступна' },
    });
    expect(redirects).toEqual([]);
    expect(store.get(OAUTH_STATE_KEY)).toBeNull();
  });

  it('два старта входа дают разные state (случайность)', () => {
    const store = memoryStore();
    const { redirect } = recordingRedirect();
    const first = startWebFlowLogin(config, { stateStore: store, redirect });
    const second = startWebFlowLogin(config, { stateStore: store, redirect });
    expect(first.ok && second.ok).toBe(true);
    if (first.ok && second.ok) {
      expect(first.state).not.toBe(second.state);
      expect(second.state).toMatch(/^[0-9a-f]{32}$/);
    }
    // Хранится только последний state: предыдущий не может завершить вход.
    expect(store.get(OAUTH_STATE_KEY)).toBe(second.ok ? second.state : null);
  });
});

describe('defaultRedirectUri', () => {
  it('вне браузера возвращает base path (без падения в тестах)', () => {
    expect(defaultRedirectUri('/fah-console/')).toBe('/fah-console/');
  });
});

describe('parseOAuthCallback', () => {
  it('code+state разбирается как callback', () => {
    expect(parseOAuthCallback('?code=abc&state=xyz')).toEqual({
      kind: 'callback',
      code: 'abc',
      state: 'xyz',
    });
  });

  it('работает и без ведущего ? (location.search нормализован)', () => {
    expect(parseOAuthCallback('code=abc&state=xyz')).toEqual({
      kind: 'callback',
      code: 'abc',
      state: 'xyz',
    });
  });

  it('error от GitHub (отказ пользователя) разбирается с описанием', () => {
    expect(
      parseOAuthCallback('?error=access_denied&error_description=The+user+has+denied+your+application+access.'),
    ).toEqual({
      kind: 'error',
      error: 'access_denied',
      errorDescription: 'The user has denied your application access.',
    });
  });

  it('code без state — неполный callback, сессию не создаём', () => {
    expect(parseOAuthCallback('?code=abc')).toEqual({
      kind: 'error',
      error: 'invalid_callback',
      errorDescription: '',
    });
    expect(parseOAuthCallback('?state=xyz')).toEqual({
      kind: 'error',
      error: 'invalid_callback',
      errorDescription: '',
    });
  });

  it('пустой search и посторонние параметры — не callback', () => {
    expect(parseOAuthCallback('')).toEqual({ kind: 'none' });
    expect(parseOAuthCallback('?utm_source=github')).toEqual({ kind: 'none' });
  });
});

describe('exchangeCodeForToken', () => {
  it('шлёт form-encoded code и redirect_uri без client_secret, разбирает access_token', async () => {
    const { fetchImpl, requests } = recordingFetch((url) => {
      expect(url).toBe('https://exchange.example/token');
      return jsonResponse({ access_token: 'gho_token', token_type: 'bearer', scope: 'read:user,public_repo' });
    });

    const token = await exchangeCodeForToken(config, 'one-time-code', 'https://app.example/cb', fetchImpl);

    expect(token).toEqual({ accessToken: 'gho_token', scopes: 'read:user,public_repo' });
    expect(requests).toHaveLength(1);
    expect(requests[0]?.method).toBe('POST');
    expect(requests[0]?.headers['accept']).toBe('application/json');
    const params = new URLSearchParams(requests[0]?.body ?? '');
    expect(params.get('code')).toBe('one-time-code');
    expect(params.get('redirect_uri')).toBe('https://app.example/cb');
    // Секрет не покидает сервер: в клиентском запросе его нет и не может быть.
    expect(requests[0]?.body.toLowerCase()).not.toContain('secret');
  });

  it('scope в ответе необязателен', async () => {
    const { fetchImpl } = recordingFetch(() => jsonResponse({ access_token: 'tok' }));
    const token = await exchangeCodeForToken(config, 'c', 'https://app.example/cb', fetchImpl);
    expect(token).toEqual({ accessToken: 'tok', scopes: '' });
  });

  it('ошибка endpoint (4xx с error) отдаётся как token_exchange_failed с текстом', async () => {
    const { fetchImpl } = recordingFetch(() =>
      jsonResponse({ error: 'bad_verification_code', error_description: 'код истёк' }, 400),
    );
    const promise = exchangeCodeForToken(config, 'c', 'https://app.example/cb', fetchImpl);
    await expect(promise).rejects.toMatchObject({
      oauthCode: 'token_exchange_failed',
      message: expect.stringContaining('bad_verification_code'),
    });
  });

  it('не-JSON ответ endpoint — token_exchange_failed', async () => {
    const { fetchImpl } = recordingFetch(() => new Response('<html>boom</html>', { status: 502 }));
    await expect(
      exchangeCodeForToken(config, 'c', 'https://app.example/cb', fetchImpl),
    ).rejects.toMatchObject({ oauthCode: 'token_exchange_failed' });
  });

  it('сетевой сбой — token_exchange_failed', async () => {
    const fetchImpl = (async () => {
      throw new TypeError('Failed to fetch');
    }) as typeof fetch;
    await expect(
      exchangeCodeForToken(config, 'c', 'https://app.example/cb', fetchImpl),
    ).rejects.toMatchObject({ oauthCode: 'token_exchange_failed', message: expect.stringContaining('Failed to fetch') });
  });

  it('2xx без access_token и без error — token_exchange_failed', async () => {
    const { fetchImpl } = recordingFetch(() => jsonResponse({ ok: true }));
    await expect(
      exchangeCodeForToken(config, 'c', 'https://app.example/cb', fetchImpl),
    ).rejects.toMatchObject({ oauthCode: 'token_exchange_failed', message: expect.stringContaining('200') });
  });

  it('пустой и некорректный адрес endpoint — config_missing без сети', async () => {
    const fetchImpl = (async () => {
      throw new Error('сеть не должна вызываться');
    }) as typeof fetch;
    await expect(
      exchangeCodeForToken({ clientId: 'c', exchangeUrl: '' }, 'code', 'https://app.example/cb', fetchImpl),
    ).rejects.toMatchObject({ oauthCode: 'config_missing' });
    await expect(
      exchangeCodeForToken({ clientId: 'c', exchangeUrl: 'not a url' }, 'code', 'https://app.example/cb', fetchImpl),
    ).rejects.toMatchObject({ oauthCode: 'config_missing' });
    await expect(
      exchangeCodeForToken({ clientId: 'c', exchangeUrl: 'ftp://exchange.example' }, 'code', 'https://app.example/cb', fetchImpl),
    ).rejects.toMatchObject({ oauthCode: 'config_missing' });
  });

  it('http-обменник допускается только для localhost', async () => {
    const localFetch = (async (input: RequestInfo | URL) => {
      expect(String(input)).toBe('http://localhost:8787/token');
      return jsonResponse({ access_token: 'tok-local' });
    }) as typeof fetch;
    await expect(
      exchangeCodeForToken(
        { clientId: 'c', exchangeUrl: 'http://localhost:8787/token' },
        'code',
        'https://app.example/cb',
        localFetch,
      ),
    ).resolves.toEqual({ accessToken: 'tok-local', scopes: '' });

    const noNetwork = (async () => {
      throw new Error('сеть не должна вызываться');
    }) as typeof fetch;
    await expect(
      exchangeCodeForToken(
        { clientId: 'c', exchangeUrl: 'http://exchange.example/token' },
        'code',
        'https://app.example/cb',
        noNetwork,
      ),
    ).rejects.toMatchObject({ oauthCode: 'config_missing' });
  });

  it('зависший endpoint отменяется таймаутом — token_exchange_failed, а не вечное ожидание', async () => {
    const hangingFetch = ((_input: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
      })) as typeof fetch;

    await expect(
      exchangeCodeForToken(config, 'c', 'https://app.example/cb', hangingFetch, { timeoutMs: 5 }),
    ).rejects.toMatchObject({
      oauthCode: 'token_exchange_failed',
      message: expect.stringContaining('5 мс'),
    });
  });

  it('fetch получает AbortSignal, а внешний signal отменяет обмен (AbortError пробрасывается)', async () => {
    const controller = new AbortController();
    const seenSignals: AbortSignal[] = [];
    const hangingFetch = ((_input: RequestInfo | URL, init?: RequestInit) => {
      const signal = init?.signal ?? undefined;
      if (signal !== undefined) seenSignals.push(signal);
      return new Promise<Response>((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(signal.reason));
      });
    }) as typeof fetch;

    const promise = exchangeCodeForToken(config, 'c', 'https://app.example/cb', hangingFetch, {
      signal: controller.signal,
    });
    controller.abort(new DOMException('aborted by user', 'AbortError'));

    await expect(promise).rejects.toMatchObject({ name: 'AbortError' });
    // Signal реально передан в fetch (иначе отмена не дошла бы до запроса).
    expect(seenSignals).toHaveLength(1);
    expect(seenSignals[0]?.aborted).toBe(true);
  });
});

describe('runWebFlowCallback', () => {
  const redirectUri = 'https://free-autonomy-harness.github.io/fah-console/';

  function storeWithState(state: string): KVStore {
    const store = memoryStore();
    store.set(OAUTH_STATE_KEY, state);
    return store;
  }

  it('полный путь: state сверён → обмен → профиль → сессия по GitHub user id', async () => {
    const store = storeWithState('state-1');
    const { fetchImpl, requests } = recordingFetch((url) => {
      if (url === 'https://exchange.example/token') {
        return jsonResponse({ access_token: 'gho_web', token_type: 'bearer', scope: 'read:user public_repo' });
      }
      if (url === 'https://api.github.com/user') {
        return jsonResponse({ id: 501, login: 'web-user', name: 'Web User', avatar_url: 'https://ava/501' });
      }
      return jsonResponse({ message: 'unmocked' }, 404);
    });

    const result = await runWebFlowCallback(
      config,
      { kind: 'callback', code: 'one-time-code', state: 'state-1' },
      { redirectUri, stateStore: store, fetchImpl, now: () => new Date('2026-12-12T10:00:00Z') },
    );

    if (!result.ok) throw new Error(`ожидался успех: ${JSON.stringify(result)}`);
    expect(result.session).toEqual({
      userId: 501,
      login: 'web-user',
      name: 'Web User',
      avatarUrl: 'https://ava/501',
      accessToken: 'gho_web',
      scopes: 'read:user public_repo',
      createdAt: '2026-12-12T10:00:00.000Z',
    });
    // Ровно два запроса: обмен и профиль; state одноразовый — потреблён.
    expect(requests).toHaveLength(2);
    const exchange = new URLSearchParams(requests[0]?.body ?? '');
    expect(exchange.get('code')).toBe('one-time-code');
    expect(exchange.get('redirect_uri')).toBe(redirectUri);
    expect(requests[1]?.headers['authorization']).toBe('Bearer gho_web');
    expect(store.get(OAUTH_STATE_KEY)).toBeNull();
  });

  it('неверный state — state_mismatch, сеть не вызывается, state потреблён', async () => {
    const store = storeWithState('stored-state');
    const fetchImpl = (async () => {
      throw new Error('сеть не должна вызываться при mismatch');
    }) as typeof fetch;

    const result = await runWebFlowCallback(
      config,
      { kind: 'callback', code: 'code', state: 'attacker-state' },
      { redirectUri, stateStore: store, fetchImpl },
    );

    expect(result).toMatchObject({ ok: false, error: { code: 'state_mismatch' } });
    expect(store.get(OAUTH_STATE_KEY)).toBeNull();
  });

  it('отсутствие сохранённого state (новый таб, перезагрузка) — state_mismatch', async () => {
    const result = await runWebFlowCallback(
      config,
      { kind: 'callback', code: 'code', state: 'whatever' },
      { redirectUri, stateStore: memoryStore(), fetchImpl: (async () => new Response('{}')) as typeof fetch },
    );
    expect(result).toMatchObject({ ok: false, error: { code: 'state_mismatch' } });
  });

  it('access_denied от GitHub — явная ошибка без сессии и без запросов', async () => {
    const fetchImpl = (async () => {
      throw new Error('сеть не должна вызываться при отказе');
    }) as typeof fetch;
    const result = await runWebFlowCallback(
      config,
      { kind: 'error', error: 'access_denied', errorDescription: 'The user has denied your application access.' },
      { redirectUri, stateStore: memoryStore(), fetchImpl },
    );
    expect(result).toMatchObject({
      ok: false,
      error: { code: 'access_denied', message: expect.stringContaining('denied your application') },
    });
  });

  it('другая ошибка callback от GitHub — token_exchange_failed с текстом', async () => {
    const result = await runWebFlowCallback(
      config,
      { kind: 'error', error: 'redirect_uri_mismatch', errorDescription: 'The redirect_uri is not associated' },
      { redirectUri, stateStore: memoryStore(), fetchImpl: (async () => new Response('{}')) as typeof fetch },
    );
    expect(result).toMatchObject({
      ok: false,
      error: {
        code: 'token_exchange_failed',
        message: expect.stringContaining('redirect_uri_mismatch'),
      },
    });
  });

  it('сбой обменного endpoint доходит до UI как token_exchange_failed', async () => {
    const { fetchImpl } = recordingFetch(() => jsonResponse({ error: 'bad_verification_code' }, 400));
    const result = await runWebFlowCallback(
      config,
      { kind: 'callback', code: 'code', state: 'state-1' },
      { redirectUri, stateStore: storeWithState('state-1'), fetchImpl },
    );
    expect(result).toMatchObject({ ok: false, error: { code: 'token_exchange_failed' } });
  });

  it('сбой профиля по валидному токену — profile_failed', async () => {
    const { fetchImpl } = recordingFetch((url) => {
      if (url === 'https://exchange.example/token') {
        return jsonResponse({ access_token: 'gho_web' });
      }
      return jsonResponse({ message: 'Bad credentials' }, 401);
    });
    const result = await runWebFlowCallback(
      config,
      { kind: 'callback', code: 'code', state: 'state-1' },
      { redirectUri, stateStore: storeWithState('state-1'), fetchImpl },
    );
    expect(result).toMatchObject({ ok: false, error: { code: 'profile_failed' } });
  });

  it('без конфигурации — config_missing без сети', async () => {
    const fetchImpl = (async () => {
      throw new Error('сеть не должна вызываться');
    }) as typeof fetch;
    for (const missing of [null, { clientId: '', exchangeUrl: '' }]) {
      const result = await runWebFlowCallback(
        missing as OAuthAppConfig | null,
        { kind: 'callback', code: 'code', state: 'state' },
        { redirectUri, stateStore: memoryStore(), fetchImpl },
      );
      expect(result).toMatchObject({ ok: false, error: { code: 'config_missing' } });
    }
  });

  it('возврат без параметров — state_mismatch', async () => {
    const result = await runWebFlowCallback(
      config,
      { kind: 'none' },
      { redirectUri, stateStore: memoryStore(), fetchImpl: (async () => new Response('{}')) as typeof fetch },
    );
    expect(result).toMatchObject({ ok: false, error: { code: 'state_mismatch' } });
  });
});

describe('runWebFlowCallback: внешняя отмена', () => {
  function storeWithState(state: string): KVStore {
    const store = memoryStore();
    store.set(OAUTH_STATE_KEY, state);
    return store;
  }

  it('внешняя отмена во время обмена пробрасывает AbortError, а не token_exchange_failed', async () => {
    const controller = new AbortController();
    const hangingFetch = ((_input: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
      })) as typeof fetch;
    const promise = runWebFlowCallback(
      config,
      { kind: 'callback', code: 'one-time-code', state: 'state-1' },
      {
        redirectUri: 'https://app.example/cb',
        stateStore: storeWithState('state-1'),
        fetchImpl: hangingFetch,
        signal: controller.signal,
      },
    );
    controller.abort(new DOMException('aborted by unmount', 'AbortError'));
    await expect(promise).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('внешняя отмена во время запроса профиля пробрасывает AbortError, а не profile_failed', async () => {
    const controller = new AbortController();
    let call = 0;
    const fetchImpl = ((_input: RequestInfo | URL, init?: RequestInit) => {
      call += 1;
      if (call === 1) return Promise.resolve(jsonResponse({ access_token: 'gho_web' }));
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
      });
    }) as typeof fetch;
    const promise = runWebFlowCallback(
      config,
      { kind: 'callback', code: 'one-time-code', state: 'state-1' },
      {
        redirectUri: 'https://app.example/cb',
        stateStore: storeWithState('state-1'),
        fetchImpl,
        signal: controller.signal,
      },
    );
    // Ждём, пока обмен завершится и начнётся запрос профиля.
    await new Promise((resolve) => setTimeout(resolve, 0));
    controller.abort(new DOMException('aborted by unmount', 'AbortError'));
    await expect(promise).rejects.toMatchObject({ name: 'AbortError' });
  });
});

describe('WebFlowError', () => {
  it('несёт oauthCode для маппинга в OAuthError', () => {
    const error = new WebFlowError('token_exchange_failed', 'boom');
    expect(error.oauthCode).toBe('token_exchange_failed');
    expect(error.name).toBe('WebFlowError');
  });
});
