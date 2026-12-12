import type { KVStore } from './storage';
import { browserLocalStore, prefixedStore } from './storage';
import type { OAuthAppConfig } from './types';

/** Ключ публичной OAuth-конфигурации (client_id; Device Flow секретов не требует). */
export const OAUTH_CONFIG_KEY = 'oauth:app-config';

function defaultLocal(): KVStore {
  return prefixedStore(browserLocalStore());
}

export function emptyOAuthConfig(): OAuthAppConfig {
  return { clientId: '' };
}

/**
 * Читает публичную конфигурацию. Исторические сохранённые настройки могли
 * содержать exchangeUrl серверного прокси — Device Flow его не использует,
 * поле игнорируется, но clientId оттуда продолжает работать.
 */
export function loadOAuthConfig(store: KVStore = defaultLocal()): OAuthAppConfig | null {
  const raw = store.get(OAUTH_CONFIG_KEY);
  if (raw === null) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null) return null;
    const record = parsed as Record<string, unknown>;
    if (typeof record.clientId !== 'string') return null;
    return { clientId: record.clientId };
  } catch {
    return null;
  }
}

/** Сохраняет публичные настройки; секреты сюда не входят по контракту. */
export function saveOAuthConfig(config: OAuthAppConfig, store: KVStore = defaultLocal()): void {
  store.set(OAUTH_CONFIG_KEY, JSON.stringify({ clientId: config.clientId.trim() }));
}
