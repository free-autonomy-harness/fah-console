/** Минимальный интерфейс ключ-значение, чтобы логика не зависела от DOM. */
export interface KVStore {
  get(key: string): string | null;
  /** Возвращает true, если значение подтверждённо записано в хранилище. */
  set(key: string, value: string): boolean;
  /** Возвращает true, если ключ подтверждённо удалён из хранилища. */
  remove(key: string): boolean;
  /** Все ключи хранилища — нужны для разовой миграции namespace. */
  keys(): readonly string[];
}

/** In-memory реализация: тесты и окружения без web storage. */
export function memoryStore(): KVStore {
  const map = new Map<string, string>();
  return {
    get: (key) => map.get(key) ?? null,
    set: (key, value) => {
      map.set(key, value);
      return true;
    },
    remove: (key) => {
      map.delete(key);
      return true;
    },
    keys: () => [...map.keys()],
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
        return storage.getItem(key) ?? memory.get(key);
      } catch {
        return memory.get(key);
      }
    },
    set: (key, value) => {
      try {
        storage.setItem(key, value);
        return storage.getItem(key) === value;
      } catch {
        // В private mode квота может исчерпаться уже после probe. Значение
        // остаётся доступным в этой вкладке, но миграция не должна считать
        // такую запись успешной и удалять legacy-ключ.
        memory.set(key, value);
        return false;
      }
    },
    remove: (key) => {
      memory.remove(key);
      try {
        storage.removeItem(key);
        return storage.getItem(key) === null;
      } catch {
        return false;
      }
    },
    keys: () => {
      const result = new Set<string>(memory.keys());
      try {
        for (let index = 0; index < storage.length; index += 1) {
          const key = storage.key(index);
          if (key !== null) result.add(key);
        }
      } catch {
        // Возвращаем то, что успели прочитать; миграция не должна падать.
      }
      return [...result];
    },
  };
}

/** Текущий namespace консоли в localStorage. */
export const STORE_PREFIX = 'fah-console:';

/** Прежний namespace до rename harness-console → fah-console. */
export const LEGACY_STORE_PREFIX = 'harness-console:';

/** Обычное хранилище с одним namespace-префиксом. */
export function prefixedStore(store: KVStore, prefix: string = STORE_PREFIX): KVStore {
  return {
    get: (key) => store.get(prefix + key),
    set: (key, value) => store.set(prefix + key, value),
    remove: (key) => store.remove(prefix + key),
    keys: () => store.keys().filter((key) => key.startsWith(prefix)).map((key) => key.slice(prefix.length)),
  };
}

/**
 * Одноразовая миграция старого namespace `harness-console:` в новый
 * `fah-console:`.
 *
 * - при отсутствии нового ключа чтение использует legacy-значение;
 * - значение копируется в новый namespace и legacy-ключ удаляется только
 *   после подтверждённой успешной записи;
 * - если запись не удалась, legacy остаётся источником fallback-чтения;
 * - уже существующий новый ключ всегда имеет приоритет.
 *
 * Миграция охватывает session, OAuth-конфигурацию, отметки runbook, хронику и
 * любые будущие ключи с прежним префиксом.
 */
export function legacyMigratingPrefixedStore(
  store: KVStore,
  prefix: string = STORE_PREFIX,
  legacyPrefix: string = LEGACY_STORE_PREFIX,
): KVStore {
  migrateLegacyKeys(store, prefix, legacyPrefix);

  const get = (key: string): string | null => {
    const current = store.get(prefix + key);
    if (current !== null) return current;

    const legacyKey = legacyPrefix + key;
    const legacy = store.get(legacyKey);
    if (legacy === null) return null;

    copyLegacyValue(store, prefix + key, legacyKey, legacy);
    return legacy;
  };

  return {
    get,
    set: (key, value) => store.set(prefix + key, value),
    remove: (key) => {
      const currentRemoved = store.remove(prefix + key);
      // Явное удаление (например, выход из сессии) должно убрать и старый
      // ключ, иначе следующий mount мог бы воскресить legacy-сессию.
      const legacyRemoved = store.remove(legacyPrefix + key);
      return currentRemoved && legacyRemoved;
    },
    keys: () => {
      // Видимы и уже перенесённые ключи, и те legacy-ключи, чьё копирование
      // пока не подтвердилось (fallback-чтение их всё ещё отдаёт).
      const rawKeys = store.keys();
      const current = rawKeys
        .filter((key) => key.startsWith(prefix))
        .map((key) => key.slice(prefix.length));
      const seen = new Set(current);
      const legacyLeftover = rawKeys
        .filter((key) => key.startsWith(legacyPrefix))
        .map((key) => key.slice(legacyPrefix.length))
        .filter((suffix) => suffix !== '' && !seen.has(suffix));
      return [...current, ...legacyLeftover];
    },
  };
}

/** localStorage приложения с уже выполненной безопасной миграцией namespace. */
export function browserLocalPrefixedStore(): KVStore {
  return legacyMigratingPrefixedStore(browserLocalStore());
}

function migrateLegacyKeys(store: KVStore, prefix: string, legacyPrefix: string): void {
  for (const legacyKey of store.keys()) {
    if (!legacyKey.startsWith(legacyPrefix)) continue;
    const suffix = legacyKey.slice(legacyPrefix.length);
    if (suffix === '') continue;

    const currentKey = prefix + suffix;
    const current = store.get(currentKey);
    if (current !== null) {
      // Новый namespace уже авторитетен; старый ключ можно убрать, ничего
      // из него не перезаписывая.
      store.remove(legacyKey);
      continue;
    }

    const legacy = store.get(legacyKey);
    if (legacy !== null) copyLegacyValue(store, currentKey, legacyKey, legacy);
  }
}

function copyLegacyValue(
  store: KVStore,
  currentKey: string,
  legacyKey: string,
  legacyValue: string,
): boolean {
  const written = store.set(currentKey, legacyValue);
  if (!written || store.get(currentKey) !== legacyValue) return false;

  // Legacy удаляется только после подтверждённой записи нового значения.
  store.remove(legacyKey);
  return true;
}
