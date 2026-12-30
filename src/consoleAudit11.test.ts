import { describe, expect, it } from 'vitest';
import { CORE_REPO } from './config';
import { createIssue } from './issueTasks';
import {
  DeviceFlowError,
  fetchGitHubProfile,
  OAUTH_SCOPE,
  pollForAccessToken,
  requestDeviceCode,
} from './auth/oauth';
import type { DeviceCodeInfo } from './auth/oauth';
import { exchangeCodeForToken, WebFlowError } from './auth/webFlow';
import type { OAuthAppConfig } from './auth/types';

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function staticFetch(response: Response): typeof fetch {
  return (async () => response.clone()) as typeof fetch;
}

const DRAFT = {
  repo: CORE_REPO,
  title: 'Console audit11',
  body: 'Тело issue',
  labels: [] as string[],
};

describe('issueTasks.createIssue: html_url должен принадлежать запрошенному репозиторию', () => {
  it('HTML-ссылка issue чужого github-репозитория → fail-closed response', async () => {
    const fetchImpl = staticFetch(
      jsonResponse(
        { number: 42, html_url: 'https://github.com/other-owner/other-repo/issues/42' },
        201,
      ),
    );
    const result = await createIssue('token', DRAFT, { fetchImpl });
    expect(result).toMatchObject({ ok: false, kind: 'response' });
    expect(result).not.toHaveProperty('issueUrl');
  });

  it('валидный html_url того же чернового repo (не core) проходит канонически', async () => {
    const repo = 'free-autonomy-harness/fain';
    const fetchImpl = staticFetch(
      jsonResponse({ number: 8, html_url: `https://github.com/${repo}/issues/8` }, 201),
    );
    const result = await createIssue('token', { ...DRAFT, repo }, { fetchImpl });
    expect(result).toEqual({
      ok: true,
      repo,
      issueNumber: 8,
      issueUrl: `https://github.com/${repo}/issues/8`,
    });
  });

  it('валидный html_url своего repo, возвращённый с хвостовым слэшем, нормализуется в канон', async () => {
    const fetchImpl = staticFetch(
      jsonResponse({ number: 8, html_url: `https://github.com/${CORE_REPO}/issues/8/` }, 201),
    );
    const result = await createIssue('token', DRAFT, { fetchImpl });
    expect(result).toMatchObject({ ok: true, issueUrl: `https://github.com/${CORE_REPO}/issues/8` });
  });
});

const webConfig: OAuthAppConfig = {
  clientId: 'client-123',
  exchangeUrl: 'https://exchange.example/token',
};

const device: DeviceCodeInfo = {
  deviceCode: 'device-code-1',
  userCode: 'ABCD-1234',
  verificationUri: 'https://github.com/login/device',
  verificationUriComplete: null,
  expiresInSeconds: 900,
  intervalSeconds: 5,
};

describe('auth: не-объектный JSON от GitHub/обменника не роняет сырым TypeError', () => {
  it.each([null, 42, 'oops', [1, 2]])(
    'requestDeviceCode(%j) → DeviceFlowError, а не TypeError',
    async (payload) => {
      const promise = requestDeviceCode(webConfig, OAUTH_SCOPE, staticFetch(jsonResponse(payload)));
      await expect(promise).rejects.toBeInstanceOf(DeviceFlowError);
    },
  );

  it.each([null, 7, 'token', []])(
    'pollForAccessToken(%j) → DeviceFlowError, а не TypeError',
    async (payload) => {
      const promise = pollForAccessToken(webConfig, device, {
        fetchImpl: staticFetch(jsonResponse(payload)),
        sleep: async () => undefined,
      });
      await expect(promise).rejects.toBeInstanceOf(DeviceFlowError);
    },
  );

  it.each([null, 5, 'user', [1]])(
    'exchangeCodeForToken(%j) → WebFlowError с token_exchange_failed',
    async (payload) => {
      const promise = exchangeCodeForToken(
        webConfig,
        'code',
        'https://app.example/cb',
        staticFetch(jsonResponse(payload)),
      );
      await expect(promise).rejects.toBeInstanceOf(WebFlowError);
      await expect(promise).rejects.toMatchObject({ oauthCode: 'token_exchange_failed' });
    },
  );

  it('fetchGitHubProfile с JSON null/массивом → обычная Error «unexpected payload», не TypeError', async () => {
    for (const payload of [null, [1, 2]]) {
      const error = await fetchGitHubProfile('tok', staticFetch(jsonResponse(payload))).catch(
        (cause: unknown) => cause,
      );
      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(TypeError);
      expect((error as Error).message).toBe('github /user returned unexpected payload');
    }
  });
});
