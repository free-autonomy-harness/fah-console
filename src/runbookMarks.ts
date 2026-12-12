import type { KVStore } from './auth/storage';
import { browserLocalStore, prefixedStore } from './auth/storage';

/** Локальная отметка пункта чек-листа: подтверждена ли рука конкретным пользователем. */
export type RunbookMark = 'done' | 'open';

export type RunbookMarks = Record<string, RunbookMark>;

function marksKey(userId: number): string {
  return `runbook-marks:${userId}`;
}

/**
 * Отметки «Что остаётся руками» хранятся только локально (localStorage),
 * привязаны к неизменяемому GitHub user id и никогда не пишутся в GitHub/core.
 */
export class RunbookMarksStore {
  private readonly store: KVStore;

  constructor(store: KVStore = prefixedStore(browserLocalStore())) {
    this.store = store;
  }

  get(userId: number, itemId: string): RunbookMark | null {
    return this.read(userId)[itemId] ?? null;
  }

  list(userId: number): RunbookMarks {
    return this.read(userId);
  }

  set(userId: number, itemId: string, mark: RunbookMark): void {
    const marks = this.read(userId);
    marks[itemId] = mark;
    this.write(userId, marks);
  }

  clear(userId: number, itemId: string): void {
    const marks = this.read(userId);
    if (!(itemId in marks)) return;
    delete marks[itemId];
    this.write(userId, marks);
  }

  private read(userId: number): RunbookMarks {
    const raw = this.store.get(marksKey(userId));
    if (raw === null) return {};
    try {
      const parsed: unknown = JSON.parse(raw);
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {};
      const marks: RunbookMarks = {};
      for (const [key, value] of Object.entries(parsed)) {
        if (value === 'done' || value === 'open') marks[key] = value;
      }
      return marks;
    } catch {
      return {};
    }
  }

  private write(userId: number, marks: RunbookMarks): void {
    this.store.set(marksKey(userId), JSON.stringify(marks));
  }
}
