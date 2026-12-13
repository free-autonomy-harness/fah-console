import { useCallback, useEffect, useMemo, useState } from 'react';
import type { Session } from '../auth/types';
import { ChronicleStore } from './chronicle';
import type { ChronicleEntry } from './chronicle';

/** Хроника текущей сессии; данные хранятся по GitHub user id владельца. */
export function useChronicle(session: Session | null): {
  entries: ChronicleEntry[];
  error: string | null;
  add: (text: string) => boolean;
  remove: (entryId: string) => void;
} {
  const store = useMemo(() => new ChronicleStore(), []);
  const initial = useMemo(
    () => (session === null ? { entries: [], error: null } : store.snapshot(session.userId)),
    [session, store],
  );
  const [entries, setEntries] = useState<ChronicleEntry[]>(initial.entries);
  const [error, setError] = useState<string | null>(initial.error);

  // При смене пользователя (даже без перемонтирования) хроника перечитывается
  // из хранилища — записи предыдущего владельца не показываются.
  useEffect(() => {
    setEntries(initial.entries);
    setError(initial.error);
  }, [initial]);

  const add = useCallback(
    (text: string): boolean => {
      if (session === null) return false;
      const entry = store.add(session.userId, text);
      if (entry === null) {
        setError('Не удалось сохранить запись: хроника текущего пользователя повреждена.');
        return false;
      }
      const snapshot = store.snapshot(session.userId);
      setEntries(snapshot.entries);
      setError(snapshot.error);
      return true;
    },
    [session, store],
  );

  const remove = useCallback(
    (entryId: string): void => {
      if (session === null) return;
      const removed = store.remove(session.userId, entryId);
      const snapshot = store.snapshot(session.userId);
      setEntries(snapshot.entries);
      setError(
        snapshot.error ??
          (removed ? null : 'Не удалось удалить запись: она не принадлежит текущему пользователю.'),
      );
    },
    [session, store],
  );

  return { entries, error, add, remove };
}
