import { describe, expect, it } from 'vitest';
import { bakedOAuthConfig, BAKED_OAUTH_CLIENT_ID, BAKED_OAUTH_EXCHANGE_URL } from './defaultOAuthConfig';

describe('bakedOAuthConfig', () => {
  it('возвращает null, пока оператор не зашил значения в сборку', () => {
    // В репозитории зашитые значения намеренно пустые.
    expect(BAKED_OAUTH_CLIENT_ID).toBe('');
    expect(BAKED_OAUTH_EXCHANGE_URL).toBe('');
    expect(bakedOAuthConfig()).toBeNull();
  });

  it('возвращает конфигурацию при заполненных client_id и exchange URL', () => {
    expect(bakedOAuthConfig('  Iv23liTest  ', ' https://exchange.example/token ')).toEqual({
      clientId: 'Iv23liTest',
      exchangeUrl: 'https://exchange.example/token',
    });
  });

  it('частично заполненная конфигурация считается отсутствующей', () => {
    expect(bakedOAuthConfig('Iv23liTest', '')).toBeNull();
    expect(bakedOAuthConfig('', 'https://exchange.example/token')).toBeNull();
    expect(bakedOAuthConfig('   ', '   ')).toBeNull();
  });
});
