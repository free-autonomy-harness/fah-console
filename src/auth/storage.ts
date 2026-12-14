/** Минимальный интерфейс ключ-значение, чтобы логика не зависела от DOM. */
export interface KVStore {
  get(key: string): string | null;
  set(key: string, value: string): void;
  remove(key: string): void;
}

/** In-memory реализация: тесты и окружения без web storage. */
export function memoryStore(): KVStore {
  const map = new Map<string, string>();
  return {
    get: (key) => map.get(key) ?? null,
    set: (key, value) => {
      map.set(key, value);
    },
    remove: (key) => {
      map.delete(key);
    },
  };
}

/** localStorage с мягким fallback в память (private mode и т.п.). */
export function browserLocalStore(): KVStore {
  return safeWebStore(() => globalThis.localStorage);
}

/** sessionStorage для одноразовых OAuth-данных (state). */
export function browserSessionStore(): KVStore {
  return safeWebStore(() => globalThis.sessionStorage);
}

function safeWebStore(lookup: () => Storage | undefined): KVStore {
  const memory = memoryStore();
  let web: Storage | undefined;
  try {
    web = lookup();
    if (web) {
      const probe = '__probe__';
      web.setItem(probe, probe);
      web.removeItem(probe);
    }
  } catch {
    web = undefined;
  }
  const storage = web;
  if (!storage) return memory;
  return {
    get: (key) => {
      try {
        return storage.getItem(key);
      } catch {
        return memory.get(key);
      }
    },
    set: (key, value) => {
      try {
        storage.setItem(key, value);
      } catch {
        memory.set(key, value);
      }
    },
    remove: (key) => {
      try {
        storage.removeItem(key);
      } catch {
        memory.remove(key);
      }
    },
  };
}

/** Префикс ключей, чтобы не пересекаться с другими приложениями на домене. */
export const STORE_PREFIX = 'fah-console:';

export function prefixedStore(store: KVStore, prefix: string = STORE_PREFIX): KVStore {
  return {
    get: (key) => store.get(prefix + key),
    set: (key, value) => store.set(prefix + key, value),
    remove: (key) => store.remove(prefix + key),
  };
}
