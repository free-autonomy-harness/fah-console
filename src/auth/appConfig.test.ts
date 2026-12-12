import { describe, expect, it } from 'vitest';
import { emptyOAuthConfig, loadOAuthConfig, OAUTH_CONFIG_KEY, saveOAuthConfig } from './appConfig';
import { memoryStore } from './storage';

describe('oauth app config', () => {
  it('roundtrip с обрезкой пробелов', () => {
    const store = memoryStore();
    saveOAuthConfig({ clientId: '  id-1  ' }, store);
    expect(loadOAuthConfig(store)).toEqual({ clientId: 'id-1' });
  });

  it('legacy-настройки с exchangeUrl читаются: clientId остаётся, прокси игнорируется', () => {
    const store = memoryStore();
    store.set(
      OAUTH_CONFIG_KEY,
      JSON.stringify({ clientId: 'legacy-id', exchangeUrl: 'https://proxy.example' }),
    );
    expect(loadOAuthConfig(store)).toEqual({ clientId: 'legacy-id' });
  });

  it('без настроек возвращает null', () => {
    expect(loadOAuthConfig(memoryStore())).toBeNull();
  });

  it('битый JSON возвращает null', () => {
    const store = memoryStore();
    store.set(OAUTH_CONFIG_KEY, '{nope');
    expect(loadOAuthConfig(store)).toBeNull();
  });

  it('объект не той формы отбрасывается', () => {
    const store = memoryStore();
    store.set(OAUTH_CONFIG_KEY, JSON.stringify({ clientId: 1, exchangeUrl: null }));
    expect(loadOAuthConfig(store)).toBeNull();
  });

  it('пустая конфигурация имеет пустой client_id', () => {
    expect(emptyOAuthConfig()).toEqual({ clientId: '' });
  });
});
