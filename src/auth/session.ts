import type { KVStore } from './storage';
import { browserLocalStore, prefixedStore } from './storage';
import type { Session } from './types';

const SESSION_KEY = 'session';

function defaultLocal(): KVStore {
  return prefixedStore(browserLocalStore());
}

export function loadSession(store: KVStore = defaultLocal()): Session | null {
  const raw = store.get(SESSION_KEY);
  if (raw === null) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return isSession(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function saveSession(session: Session, store: KVStore = defaultLocal()): void {
  store.set(SESSION_KEY, JSON.stringify(session));
}

export function clearSession(store: KVStore = defaultLocal()): void {
  store.remove(SESSION_KEY);
}

export function isSession(value: unknown): value is Session {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.userId === 'number' &&
    Number.isFinite(record.userId) &&
    typeof record.login === 'string' &&
    record.login.length > 0 &&
    typeof record.accessToken === 'string' &&
    record.accessToken.length > 0 &&
    typeof record.scopes === 'string' &&
    typeof record.createdAt === 'string' &&
    // Сессия без валидной даты создания не считается залогиненной: старые
    // или повреждённые записи выбрасываются, а не показываются как вход.
    Number.isFinite(Date.parse(record.createdAt))
  );
}
