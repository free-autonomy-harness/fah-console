import { describe, expect, it } from 'vitest';
import {
  DEVICE_FLOW_CORS_NOTE,
  DEVICE_GRANT_TYPE,
  DeviceFlowError,
  GITHUB_DEVICE_CODE_URL,
  GITHUB_TOKEN_URL,
  OAUTH_SCOPE,
  OPERATOR_OAUTH_SCOPE,
  pollForAccessToken,
  requestDeviceCode,
  runDeviceFlow,
} from './oauth';
import type { DeviceCodeInfo } from './oauth';
import type { OAuthAppConfig } from './types';

const config: OAuthAppConfig = { clientId: 'client-123' };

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
  signal: AbortSignal | null;
}

function recordingFetch(
  handle: (url: string, request: RecordedRequest) => Response | Promise<Response>,
): { fetchImpl: typeof fetch; requests: RecordedRequest[] } {
  const requests: RecordedRequest[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = urlOf(input);
    const rawBody: unknown = init?.body;
    const request: RecordedRequest = {
      url,
      method: init?.method ?? 'GET',
      // Тело запроса — URLSearchParams (form-encoded, как в приложении).
      body: rawBody instanceof URLSearchParams ? rawBody.toString() : '',
      signal: init?.signal ?? null,
    };
    requests.push(request);
    return handle(url, request);
  }) as typeof fetch;
  return { fetchImpl, requests };
}

const device: DeviceCodeInfo = {
  deviceCode: 'device-code-1',
  userCode: 'ABCD-1234',
  verificationUri: 'https://github.com/login/device',
  verificationUriComplete: null,
  expiresInSeconds: 900,
  intervalSeconds: 5,
};

describe('константы Device Flow', () => {
  it('эндпоинты и grant type соответствуют GitHub docs', () => {
    expect(GITHUB_DEVICE_CODE_URL).toBe('https://github.com/login/device/code');
    expect(GITHUB_TOKEN_URL).toBe('https://github.com/login/oauth/access_token');
    expect(DEVICE_GRANT_TYPE).toBe('urn:ietf:params:oauth:grant-type:device_code');
  });

  it('scope обычного входа минимальный, операторский добавляет repo', () => {
    expect(OAUTH_SCOPE).toBe('read:user public_repo');
    expect(OPERATOR_OAUTH_SCOPE).toBe('read:user public_repo repo');
  });
});

describe('requestDeviceCode', () => {
  it('шлёт form-encoded client_id и scope без секретов, разбирает ответ', async () => {
    const { fetchImpl, requests } = recordingFetch(() =>
      jsonResponse({
        device_code: 'dc-1',
        user_code: 'USR-CODE',
        verification_uri: 'https://github.com/login/device',
        verification_uri_complete: 'https://github.com/login/device?user_code=USR-CODE',
        expires_in: 600,
        interval: 3,
      }),
    );

    const info = await requestDeviceCode(config, OAUTH_SCOPE, fetchImpl);

    expect(info).toEqual({
      deviceCode: 'dc-1',
      userCode: 'USR-CODE',
      verificationUri: 'https://github.com/login/device',
      verificationUriComplete: 'https://github.com/login/device?user_code=USR-CODE',
      expiresInSeconds: 600,
      intervalSeconds: 3,
    });
    expect(requests).toHaveLength(1);
    expect(requests[0]?.url).toBe(GITHUB_DEVICE_CODE_URL);
    expect(requests[0]?.method).toBe('POST');
    const params = new URLSearchParams(requests[0]?.body ?? '');
    expect(params.get('client_id')).toBe('client-123');
    expect(params.get('scope')).toBe(OAUTH_SCOPE);
    expect(requests[0]?.body.toLowerCase()).not.toContain('secret');
  });

  it('без verification_uri_complete и числовых полей подставляет значения по умолчанию', async () => {
    const { fetchImpl } = recordingFetch(() =>
      jsonResponse({ device_code: 'dc-2', user_code: 'CODE-2', verification_uri: 'https://github.com/login/device' }),
    );

    const info = await requestDeviceCode(config, OAUTH_SCOPE, fetchImpl);

    expect(info.verificationUriComplete).toBeNull();
    expect(info.expiresInSeconds).toBe(900);
    expect(info.intervalSeconds).toBe(5);
  });

  it('ошибочный payload от GitHub даёт DeviceFlowError с текстом описания', async () => {
    const { fetchImpl } = recordingFetch(() =>
      jsonResponse({
        error: 'incorrect_client_credentials',
        error_description: 'The client_id is not valid.',
      }),
    );

    await expect(requestDeviceCode(config, OAUTH_SCOPE, fetchImpl)).rejects.toMatchObject({
      oauthCode: 'device_flow_failed',
      message: expect.stringContaining('The client_id is not valid.'),
    });
  });

  it('не-JSON и неполный ответ дают DeviceFlowError, а не исключение разбора', async () => {
    const broken = recordingFetch(() => new Response('<html>boom</html>', { status: 200 }));
    await expect(requestDeviceCode(config, OAUTH_SCOPE, broken.fetchImpl)).rejects.toMatchObject({
      oauthCode: 'device_flow_failed',
    });

    const incomplete = recordingFetch(() => jsonResponse({ device_code: 'only-one-field' }));
    await expect(requestDeviceCode(config, OAUTH_SCOPE, incomplete.fetchImpl)).rejects.toBeInstanceOf(
      DeviceFlowError,
    );
  });

  it('сетевой сбой превращается в DeviceFlowError', async () => {
    const failed = recordingFetch(() => {
      throw new TypeError('Failed to fetch');
    });
    await expect(requestDeviceCode(config, OAUTH_SCOPE, failed.fetchImpl)).rejects.toMatchObject({
      oauthCode: 'device_flow_failed',
      message: expect.stringContaining('Failed to fetch'),
    });
  });

  it('валидный canonical verification_uri и complete с user_code проходят', async () => {
    const { fetchImpl } = recordingFetch(() =>
      jsonResponse({
        device_code: 'dc-canon',
        user_code: 'UCAN-1234',
        verification_uri: 'https://github.com/login/device',
        verification_uri_complete: 'https://github.com/login/device?user_code=UCAN-1234',
      }),
    );

    const info = await requestDeviceCode(config, OAUTH_SCOPE, fetchImpl);

    expect(info.verificationUri).toBe('https://github.com/login/device');
    expect(info.verificationUriComplete).toBe(
      'https://github.com/login/device?user_code=UCAN-1234',
    );
  });

  it.each([
    ['чужой host', 'https://evil.example/login/device'],
    ['http вместо https', 'http://github.com/login/device'],
    ['javascript-scheme', 'javascript:alert(1)'],
    ['github.com с суффиксом-поддоменом', 'https://github.com.evil.example/login/device'],
    ['github.com с userinfo', 'https://user@github.com/login/device'],
    ['лишний путь-суффикс', 'https://github.com/login/device/extra'],
    ['лишний query в verification_uri', 'https://github.com/login/device?user_code=X'],
    ['hash-фрагмент в verification_uri', 'https://github.com/login/device#evil'],
    ['не https-порт', 'https://github.com:8443/login/device'],
    ['data-url', 'data:text/html,<script>alert(1)</script>'],
    ['относительный путь', '/login/device'],
  ])('verification_uri %s → fail-closed DeviceFlowError', async (_name, badUri) => {
    const { fetchImpl } = recordingFetch(() =>
      jsonResponse({ device_code: 'dc-evil', user_code: 'UC', verification_uri: badUri }),
    );

    await expect(requestDeviceCode(config, OAUTH_SCOPE, fetchImpl)).rejects.toMatchObject({
      oauthCode: 'device_flow_failed',
      message: expect.stringContaining('verification_uri'),
    });
  });

  it.each([
    ['чужой host', 'https://evil.example/login/device?user_code=UC-1'],
    ['http вместо https', 'http://github.com/login/device?user_code=UC-1'],
    ['javascript-scheme', 'javascript:alert(1)//login/device?user_code=UC-1'],
    ['суффикс пути', 'https://github.com/login/device/extra?user_code=UC-1'],
    ['пустой user_code', 'https://github.com/login/device?user_code='],
    ['лишний параметр', 'https://github.com/login/device?user_code=UC-1&redirect=evil'],
    ['другой параметр вместо user_code', 'https://github.com/login/device?code=UC-1'],
    ['дубль user_code', 'https://github.com/login/device?user_code=A&user_code=B'],
    ['hash-фрагмент', 'https://github.com/login/device?user_code=UC-1#evil'],
    ['userinfo', 'https://u:p@github.com/login/device?user_code=UC-1'],
    ['поддомен github.com', 'https://gist.github.com/login/device?user_code=UC-1'],
  ])('verification_uri_complete %s → fail-closed DeviceFlowError', async (_name, badUri) => {
    const { fetchImpl } = recordingFetch(() =>
      jsonResponse({
        device_code: 'dc-evil',
        user_code: 'UC',
        verification_uri: 'https://github.com/login/device',
        verification_uri_complete: badUri,
      }),
    );

    await expect(requestDeviceCode(config, OAUTH_SCOPE, fetchImpl)).rejects.toMatchObject({
      oauthCode: 'device_flow_failed',
      message: expect.stringContaining('verification_uri_complete'),
    });
  });
});

describe('pollForAccessToken', () => {
  it('успех с первой попытки: grant_type/device_code в теле, секретов нет', async () => {
    const { fetchImpl, requests } = recordingFetch(() =>
      jsonResponse({ access_token: 'tok-1', token_type: 'bearer', scope: 'read:user' }),
    );

    const token = await pollForAccessToken(config, device, { fetchImpl });

    expect(token).toEqual({ accessToken: 'tok-1', scopes: 'read:user' });
    expect(requests).toHaveLength(1);
    expect(requests[0]?.url).toBe(GITHUB_TOKEN_URL);
    const params = new URLSearchParams(requests[0]?.body ?? '');
    expect(params.get('grant_type')).toBe(DEVICE_GRANT_TYPE);
    expect(params.get('client_id')).toBe('client-123');
    expect(params.get('device_code')).toBe('device-code-1');
    expect(requests[0]?.body.toLowerCase()).not.toContain('secret');
  });

  it('authorization_pending: ждёт interval и опрашивает снова', async () => {
    const pauses: number[] = [];
    const responses = [
      jsonResponse({ error: 'authorization_pending', interval: 5 }),
      jsonResponse({ access_token: 'tok-2', scope: 'read:user' }),
    ];
    const { fetchImpl, requests } = recordingFetch(() => responses.shift() ?? jsonResponse({}));

    const token = await pollForAccessToken(config, device, { fetchImpl, sleep: fakeSleepInto(pauses) });

    expect(token?.accessToken).toBe('tok-2');
    expect(requests).toHaveLength(2);
    expect(pauses).toEqual([5000]);
  });

  it('slow_down увеличивает интервал на 5 секунд', async () => {
    const pauses: number[] = [];
    const responses = [
      jsonResponse({ error: 'slow_down' }),
      jsonResponse({ error: 'authorization_pending' }),
      jsonResponse({ access_token: 'tok-3', scope: '' }),
    ];
    const { fetchImpl } = recordingFetch(() => responses.shift() ?? jsonResponse({}));

    const token = await pollForAccessToken(config, device, { fetchImpl, sleep: fakeSleepInto(pauses) });

    expect(token?.accessToken).toBe('tok-3');
    expect(pauses).toEqual([10_000, 10_000]);
  });

  it('expired_token от GitHub — ошибка device_code_expired', async () => {
    const { fetchImpl } = recordingFetch(() =>
      jsonResponse({ error: 'expired_token', error_description: 'The device code has expired.' }),
    );

    await expect(pollForAccessToken(config, device, { fetchImpl })).rejects.toMatchObject({
      oauthCode: 'device_code_expired',
      message: expect.stringContaining('expired'),
    });
  });

  it('access_denied — явная ошибка отказа, не «сбой»', async () => {
    const { fetchImpl } = recordingFetch(() =>
      jsonResponse({ error: 'access_denied', error_description: 'The user has denied your application access.' }),
    );

    await expect(pollForAccessToken(config, device, { fetchImpl })).rejects.toMatchObject({
      oauthCode: 'access_denied',
      message: expect.stringContaining('denied'),
    });
  });

  it('неизвестная ошибка GitHub — device_flow_failed с описанием', async () => {
    const { fetchImpl } = recordingFetch(() =>
      jsonResponse({ error: 'device_flow_disabled', error_description: 'Device flow is disabled.' }),
    );

    await expect(pollForAccessToken(config, device, { fetchImpl })).rejects.toMatchObject({
      oauthCode: 'device_flow_failed',
      message: expect.stringContaining('Device flow is disabled.'),
    });
  });

  it('истечение по локальному таймеру проверяется до ожидания следующей попытки', async () => {
    const { fetchImpl } = recordingFetch(() =>
      jsonResponse({ error: 'authorization_pending' }),
    );
    let currentTime = 1000;

    await expect(
      pollForAccessToken(config, { ...device, expiresInSeconds: 0 }, {
        fetchImpl,
        now: () => currentTime,
      }),
    ).rejects.toMatchObject({ oauthCode: 'device_code_expired' });
  });

  it('отмена прекращает опрос без запросов и возвращает null', async () => {
    const { fetchImpl, requests } = recordingFetch(() => jsonResponse({}));

    const token = await pollForAccessToken(config, device, {
      fetchImpl,
      isCancelled: () => true,
    });

    expect(token).toBeNull();
    expect(requests).toEqual([]);
  });

  it('отмена после pending прекращает цикл', async () => {
    let cancelled = false;
    const responses = [jsonResponse({ error: 'authorization_pending' })];
    const { fetchImpl, requests } = recordingFetch(() => responses.shift() ?? jsonResponse({}));

    const token = await pollForAccessToken(config, device, {
      fetchImpl,
      sleep: async () => {
        cancelled = true;
      },
      isCancelled: () => cancelled,
    });

    expect(token).toBeNull();
    expect(requests).toHaveLength(1);
  });

  it('не-JSON ответ и не-2xx без error поля дают device_flow_failed', async () => {
    const html = recordingFetch(() => new Response('nope', { status: 502 }));
    await expect(pollForAccessToken(config, device, { fetchImpl: html.fetchImpl })).rejects.toMatchObject(
      { oauthCode: 'device_flow_failed', message: expect.stringContaining('502') },
    );

    const noToken = recordingFetch(() => jsonResponse({ token_type: 'bearer' }));
    await expect(pollForAccessToken(config, device, { fetchImpl: noToken.fetchImpl })).rejects.toMatchObject(
      { oauthCode: 'device_flow_failed' },
    );
  });
});

describe('runDeviceFlow', () => {
  it('полный успех: device/code → user_code → токен → профиль → сессия', async () => {
    const profileBody = { id: 42, login: 'octo', name: 'Octo Cat', avatar_url: 'https://example/a.png' };
    const { fetchImpl, requests } = recordingFetch((url) => {
      if (url === GITHUB_DEVICE_CODE_URL) {
        return jsonResponse({
          device_code: 'dc-full',
          user_code: 'FULL-CODE',
          verification_uri: 'https://github.com/login/device',
          expires_in: 900,
          interval: 5,
        });
      }
      if (url === GITHUB_TOKEN_URL) {
        return jsonResponse({ access_token: 'tok-full', scope: 'read:user public_repo' });
      }
      return jsonResponse(profileBody);
    });
    const seenCodes: DeviceCodeInfo[] = [];

    const result = await runDeviceFlow(config, {
      fetchImpl,
      sleep: async () => undefined,
      onDeviceCode: (info) => seenCodes.push(info),
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.session).toMatchObject({
        userId: 42,
        login: 'octo',
        name: 'Octo Cat',
        accessToken: 'tok-full',
        scopes: 'read:user public_repo',
      });
      expect(typeof result.session.createdAt).toBe('string');
    }
    expect(seenCodes).toHaveLength(1);
    expect(seenCodes[0]?.userCode).toBe('FULL-CODE');
    expect(requests.map((request) => request.url)).toEqual([
      GITHUB_DEVICE_CODE_URL,
      GITHUB_TOKEN_URL,
      'https://api.github.com/user',
    ]);
    const tokenBody = requests[1]?.body ?? '';
    expect(new URLSearchParams(tokenBody).get('grant_type')).toBe(DEVICE_GRANT_TYPE);
    expect(tokenBody.toLowerCase()).not.toContain('secret');
    expect((requests[2]?.body ?? '')).toBe('');
    // Каждый сетевой запрос входа отменяем и ограничиваем по времени.
    for (const request of requests) {
      expect(request.signal).toBeInstanceOf(AbortSignal);
    }
  });

  it('без конфигурации — config_missing и ни одного сетевого запроса', async () => {
    const { fetchImpl, requests } = recordingFetch(() => jsonResponse({}));

    for (const broken of [null, { clientId: '   ' } as OAuthAppConfig | null]) {
      const result = await runDeviceFlow(broken, { fetchImpl });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error.code).toBe('config_missing');
    }
    expect(requests).toEqual([]);
  });

  it('отказ пользователя на github.com доходит до UI как access_denied', async () => {
    const { fetchImpl } = recordingFetch((url) => {
      if (url === GITHUB_DEVICE_CODE_URL) {
        return jsonResponse({ device_code: 'dc', user_code: 'UC', verification_uri: 'https://github.com/login/device', interval: 1 });
      }
      return jsonResponse({ error: 'access_denied', error_description: 'denied by user' });
    });

    const result = await runDeviceFlow(config, { fetchImpl, sleep: async () => undefined });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('access_denied');
      expect(result.error.message).toContain('denied by user');
    }
  });

  it('отмена поллинга возвращает код cancelled', async () => {
    const { fetchImpl } = recordingFetch((url) => {
      if (url === GITHUB_DEVICE_CODE_URL) {
        return jsonResponse({ device_code: 'dc', user_code: 'UC', verification_uri: 'https://github.com/login/device', interval: 1 });
      }
      return jsonResponse({ error: 'authorization_pending' });
    });

    const result = await runDeviceFlow(config, {
      fetchImpl,
      sleep: async () => undefined,
      isCancelled: () => true,
    });

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe('cancelled');
  });

  it('провал профиля при живом токене — profile_failed', async () => {
    const { fetchImpl } = recordingFetch((url) => {
      if (url === GITHUB_DEVICE_CODE_URL) {
        return jsonResponse({ device_code: 'dc', user_code: 'UC', verification_uri: 'https://github.com/login/device', interval: 1 });
      }
      if (url === GITHUB_TOKEN_URL) {
        return jsonResponse({ access_token: 'tok-p', scope: '' });
      }
      return jsonResponse({ message: 'Bad credentials' }, 401);
    });

    const result = await runDeviceFlow(config, { fetchImpl, sleep: async () => undefined });

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe('profile_failed');
  });

  it('исключение в onDeviceCode не отменяет вход', async () => {
    const { fetchImpl } = recordingFetch((url) => {
      if (url === GITHUB_DEVICE_CODE_URL) {
        return jsonResponse({ device_code: 'dc', user_code: 'UC', verification_uri: 'https://github.com/login/device', interval: 1 });
      }
      if (url === GITHUB_TOKEN_URL) return jsonResponse({ access_token: 'tok', scope: '' });
      return jsonResponse({ id: 1, login: 'octo' });
    });

    const result = await runDeviceFlow(config, {
      fetchImpl,
      sleep: async () => undefined,
      onDeviceCode: () => {
        throw new Error('ui boom');
      },
    });

    expect(result.ok).toBe(true);
  });

  it('таймаут запроса даёт DeviceFlowError, а не вечное ожидание', async () => {
    const hangingFetch = ((_input: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
      })) as typeof fetch;

    await expect(
      requestDeviceCode(config, OAUTH_SCOPE, hangingFetch, { timeoutMs: 5 }),
    ).rejects.toMatchObject({
      oauthCode: 'device_flow_failed',
      message: expect.stringContaining('5 мс'),
    });
  });

  it('внешний AbortSignal отменяет запрос (AbortError пробрасывается)', async () => {
    const controller = new AbortController();
    const hangingFetch = ((_input: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
      })) as typeof fetch;

    const promise = requestDeviceCode(config, OAUTH_SCOPE, hangingFetch, {
      signal: controller.signal,
    });
    controller.abort(new DOMException('aborted by user', 'AbortError'));

    await expect(promise).rejects.toMatchObject({ name: 'AbortError' });
  });


  it('внешняя отмена во время runDeviceFlow пробрасывает AbortError, а не OAuth-ошибку', async () => {
    const controller = new AbortController();
    const hangingFetch = ((_input: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
      })) as typeof fetch;
    const promise = runDeviceFlow(config, {
      fetchImpl: hangingFetch,
      sleep: async () => undefined,
      signal: controller.signal,
    });
    controller.abort(new DOMException('aborted by unmount', 'AbortError'));
    await expect(promise).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('отмена во время sleep поллинга просыпается сразу и пробрасывает AbortError', async () => {
    const controller = new AbortController();
    const { fetchImpl } = recordingFetch((url) => {
      if (url === GITHUB_DEVICE_CODE_URL) {
        return jsonResponse({ device_code: 'dc', user_code: 'UC', verification_uri: 'https://github.com/login/device', interval: 1 });
      }
      return jsonResponse({ error: 'authorization_pending' });
    });
    let releaseSleep!: () => void;
    const slowSleep = (): Promise<void> =>
      new Promise((resolve) => {
        releaseSleep = resolve;
      });
    const promise = runDeviceFlow(config, {
      fetchImpl,
      sleep: slowSleep,
      signal: controller.signal,
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    controller.abort(new DOMException('aborted by unmount', 'AbortError'));
    await expect(promise).rejects.toMatchObject({ name: 'AbortError' });
    releaseSleep();
  });

  it('отмена после onDeviceCode не даёт cancelled-ошибку, а пробрасывает AbortError', async () => {
    const controller = new AbortController();
    const { fetchImpl, requests } = recordingFetch((url) => {
      if (url === GITHUB_DEVICE_CODE_URL) {
        return jsonResponse({ device_code: 'dc', user_code: 'UC', verification_uri: 'https://github.com/login/device', interval: 1 });
      }
      return jsonResponse({ error: 'authorization_pending' });
    });
    const promise = runDeviceFlow(config, {
      fetchImpl,
      sleep: async () => undefined,
      signal: controller.signal,
      isCancelled: () => controller.signal.aborted,
    });
    controller.abort(new DOMException('aborted by unmount', 'AbortError'));
    await expect(promise).rejects.toMatchObject({ name: 'AbortError' });
    expect(requests.length).toBeGreaterThanOrEqual(1);
  });});

describe('CORS-сообщение Device Flow', () => {
  it('сетевой сбой device/code честно объясняется CORS-блокировкой браузера', async () => {
    const failed = recordingFetch(() => {
      throw new TypeError('Failed to fetch');
    });

    await expect(requestDeviceCode(config, OAUTH_SCOPE, failed.fetchImpl)).rejects.toMatchObject({
      oauthCode: 'device_flow_failed',
      message: expect.stringContaining('CORS'),
    });
    await expect(requestDeviceCode(config, OAUTH_SCOPE, failed.fetchImpl)).rejects.toMatchObject({
      message: expect.stringContaining('Failed to fetch'),
    });
  });

  it('сетевой сбой access_token тоже объясняется CORS-блокировкой', async () => {
    const failed = recordingFetch(() => {
      throw new TypeError('Failed to fetch');
    });

    await expect(
      pollForAccessToken(config, device, { fetchImpl: failed.fetchImpl }),
    ).rejects.toMatchObject({
      oauthCode: 'device_flow_failed',
      message: expect.stringContaining('CORS'),
    });
  });

  it('DEVICE_FLOW_CORS_NOTE объясняет причину и указывает на основной web flow', () => {
    expect(DEVICE_FLOW_CORS_NOTE).toContain('CORS');
    expect(DEVICE_FLOW_CORS_NOTE).toContain('Failed to fetch');
    expect(DEVICE_FLOW_CORS_NOTE).toContain('обменный endpoint');
  });
});

/** sleep-заглушка, накапливающая паузы (порядок вызовов важен в тестах интервалов). */
function fakeSleepInto(pauses: number[]): (ms: number) => Promise<void> {
  return async (ms: number) => {
    pauses.push(ms);
  };
}
