import { describe, expect, it } from 'vitest';
import { emptyOAuthConfig, loadOAuthConfig, OAUTH_CONFIG_KEY, saveOAuthConfig } from './appConfig';
import { memoryStore } from './storage';

describe('oauth app config', () => {
  it('roundtrip с обрезкой пробелов', () => {
    const store = memoryStore();
    saveOAuthConfig(
      { clientId: '  id-1  ', exchangeUrl: '  https://exchange.example/token  ' },
      store,
    );
    expect(loadOAuthConfig(store)).toEqual({
      clientId: 'id-1',
      exchangeUrl: 'https://exchange.example/token',
    });
  });

  it('legacy-настройки эпохи Device Flow без exchangeUrl читаются: exchangeUrl пустой', () => {
    const store = memoryStore();
    store.set(OAUTH_CONFIG_KEY, JSON.stringify({ clientId: 'legacy-id' }));
    expect(loadOAuthConfig(store)).toEqual({ clientId: 'legacy-id', exchangeUrl: '' });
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

  it('пустая конфигурация имеет пустой client_id и адрес endpoint', () => {
    expect(emptyOAuthConfig()).toEqual({ clientId: '', exchangeUrl: '' });
  });
});
