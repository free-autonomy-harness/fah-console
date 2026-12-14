import type { KVStore } from '../auth/storage';
import { browserLocalStore, prefixedStore, STORE_PREFIX } from '../auth/storage';

export interface ChronicleEntry {
  id: string;
  /** Записи навсегда привязаны к GitHub user id владельца. */
  userId: number;
  text: string;
  createdAt: string;
}

/** Снимок хроники: данные и явная ошибка чтения (не смешиваются с пустым состоянием). */
export interface ChronicleSnapshot {
  entries: ChronicleEntry[];
  error: string | null;
}

const MAX_TEXT_LENGTH = 2000;

function chronicleKey(userId: number): string {
  return `chronicle:${userId}`;
}

/** Полный ключ localStorage для хроники пользователя (для storage-событий). */
export function chronicleStorageKey(userId: number, prefix: string = STORE_PREFIX): string {
  return `${prefix}${chronicleKey(userId)}`;
}

/**
 * storage-событие относится к хронике этого пользователя? `key === null` —
 * событие clear() другого таба: перечитываем всё. События по чужим ключам
 * и чужому user id игнорируются.
 */
export function isChronicleStorageEvent(
  key: string | null,
  userId: number,
  prefix: string = STORE_PREFIX,
): boolean {
  if (key === null) return true;
  return key === chronicleStorageKey(userId, prefix);
}

/**
 * Личная хроника: записи одного пользователя изолированы от записей других.
 * Каждая мутация читает актуальное хранилище и сохраняет чужие записи:
 * параллельные вкладки не затирают хроники друг друга (merge по id).
 */
export class ChronicleStore {
  private readonly store: KVStore;

  constructor(store: KVStore = prefixedStore(browserLocalStore())) {
    this.store = store;
  }

  /** Записи владельца, от новых к старым. */
  list(userId: number): ChronicleEntry[] {
    return this.snapshot(userId).entries;
  }

  /**
   * Читает хроники и различает пустое состояние от повреждённого хранилища.
   * Запись с чужим user id никогда не попадает в снимок владельца.
   */
  snapshot(userId: number): ChronicleSnapshot {
    const raw = this.readRaw(userId);
    if (raw.error !== null) return { entries: [], error: raw.error };
    return {
      entries: sortEntries(raw.entries.filter((entry) => entry.userId === userId)),
      error: null,
    };
  }

  /** Добавляет запись владельцу; пустой текст отклоняется. */
  add(userId: number, text: string, now: Date = new Date()): ChronicleEntry | null {
    const trimmed = text.trim();
    if (trimmed === '') return null;
    const entry: ChronicleEntry = {
      id: newId(),
      userId,
      text: trimmed.slice(0, MAX_TEXT_LENGTH),
      createdAt: now.toISOString(),
    };
    const raw = this.readRaw(userId);
    if (raw.error !== null) return null;
    // Merge с актуальным содержимым: запись другой вкладки не теряется.
    const next = raw.entries.filter((item) => item.id !== entry.id);
    next.push(entry);
    this.store.set(chronicleKey(userId), JSON.stringify(next));
    return entry;
  }

  /** Удалять можно только записи своего user id; чужой ключ вернёт false. */
  remove(userId: number, entryId: string): boolean {
    const raw = this.readRaw(userId);
    if (raw.error !== null) return false;
    const target = raw.entries.find((entry) => entry.id === entryId);
    if (target === undefined || target.userId !== userId) return false;
    this.store.set(
      chronicleKey(userId),
      JSON.stringify(raw.entries.filter((entry) => entry.id !== entryId)),
    );
    return true;
  }

  /**
   * Сырые записи из хранилища без фильтра по владельцу: мутации не должны
   * молча выбрасывать то, что успела записать другая вкладка.
   */
  private readRaw(userId: number): { entries: ChronicleEntry[]; error: string | null } {
    const raw = this.store.get(chronicleKey(userId));
    if (raw === null) return { entries: [], error: null };
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!Array.isArray(parsed)) {
        return { entries: [], error: 'Хроника повреждена: ожидался список записей.' };
      }
      return { entries: parsed.filter(isEntry), error: null };
    } catch {
      return { entries: [], error: 'Хроника повреждена: не удалось прочитать сохранённые записи.' };
    }
  }
}

function sortEntries(entries: ChronicleEntry[]): ChronicleEntry[] {
  return [...entries].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
}

function isEntry(value: unknown): value is ChronicleEntry {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.id === 'string' &&
    record.id.length > 0 &&
    typeof record.userId === 'number' &&
    typeof record.text === 'string' &&
    typeof record.createdAt === 'string'
  );
}

export function newId(): string {
  const cryptoRef = globalThis.crypto;
  if (cryptoRef && typeof cryptoRef.randomUUID === 'function') {
    return cryptoRef.randomUUID();
  }
  return `entry-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}
