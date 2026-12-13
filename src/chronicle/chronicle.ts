import type { KVStore } from '../auth/storage';
import { browserLocalStore, prefixedStore } from '../auth/storage';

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

/** Личная хроника: записи одного пользователя изолированы от записей других. */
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
    const raw = this.store.get(chronicleKey(userId));
    if (raw === null) return { entries: [], error: null };
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!Array.isArray(parsed)) {
        return { entries: [], error: 'Хроника повреждена: ожидался список записей.' };
      }
      const entries = parsed.filter(
        (entry): entry is ChronicleEntry => isEntry(entry) && entry.userId === userId,
      );
      return { entries: sortEntries(entries), error: null };
    } catch {
      return { entries: [], error: 'Хроника повреждена: не удалось прочитать сохранённые записи.' };
    }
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
    const snapshot = this.snapshot(userId);
    if (snapshot.error !== null) return null;
    snapshot.entries.push(entry);
    this.write(userId, snapshot.entries);
    return entry;
  }

  /** Удалять можно только записи своего user id; чужой ключ вернёт false. */
  remove(userId: number, entryId: string): boolean {
    const snapshot = this.snapshot(userId);
    if (snapshot.error !== null) return false;
    const next = snapshot.entries.filter((entry) => entry.id !== entryId);
    if (next.length === snapshot.entries.length) return false;
    this.write(userId, next);
    return true;
  }

  private write(userId: number, entries: ChronicleEntry[]): void {
    this.store.set(chronicleKey(userId), JSON.stringify(entries));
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
