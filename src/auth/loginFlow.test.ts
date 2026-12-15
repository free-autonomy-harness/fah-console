import { describe, expect, it } from 'vitest';
import { chooseLoginFlow, OPERATOR_REAUTH_SCOPE } from './loginFlow';
import { OPERATOR_OAUTH_SCOPE } from './oauth';
import { buildAuthorizeUrl } from './webFlow';
import { OAUTH_SCOPE } from './oauth';
import type { OAuthAppConfig } from './types';

const full: OAuthAppConfig = {
  clientId: 'client-123',
  exchangeUrl: 'https://exchange.example/token',
};

describe('chooseLoginFlow', () => {
  it('web flow, когда заданы client_id и обменный endpoint', () => {
    expect(chooseLoginFlow(full)).toBe('web');
  });

  it('web flow с пробелами вокруг значений', () => {
    expect(chooseLoginFlow({ clientId: '  client-123 ', exchangeUrl: '  https://exchange.example/token  ' })).toBe(
      'web',
    );
  });

  it('device flow как запасной вариант без exchangeUrl', () => {
    expect(chooseLoginFlow({ clientId: 'client-123', exchangeUrl: '' })).toBe('device');
    expect(chooseLoginFlow({ clientId: 'client-123' })).toBe('device');
    expect(chooseLoginFlow({ clientId: 'client-123', exchangeUrl: '   ' })).toBe('device');
  });

  it('device flow без client_id и без конфигурации', () => {
    expect(chooseLoginFlow({ clientId: '', exchangeUrl: 'https://exchange.example/token' })).toBe('device');
    expect(chooseLoginFlow(null)).toBe('device');
    expect(chooseLoginFlow(undefined)).toBe('device');
  });
});

describe('операторский повторный вход (web flow)', () => {
  it('операторский scope = базовые scopes + классический repo', () => {
    expect(OPERATOR_REAUTH_SCOPE).toBe(OPERATOR_OAUTH_SCOPE);
    expect(OPERATOR_REAUTH_SCOPE).toBe(`${OAUTH_SCOPE} repo`);
    expect(OPERATOR_REAUTH_SCOPE).toBe('read:user public_repo repo');
  });

  it('authorize-URL несёт операторский scope, client_id и без секретов', () => {
    const url = buildAuthorizeUrl(full, {
      redirectUri: 'https://free-autonomy-harness.github.io/fah-console/',
      state: 'state-1',
      scope: OPERATOR_REAUTH_SCOPE,
    });
    const parsed = new URL(url);
    expect(parsed.searchParams.get('scope')).toBe('read:user public_repo repo');
    expect(parsed.searchParams.get('client_id')).toBe('client-123');
    expect(url).not.toContain('secret');
  });
});
