import { describe, expect, it } from 'vitest';
import { memoryStore, prefixedStore } from './auth/storage';
import { RunbookMarksStore } from './runbookMarks';

describe('RunbookMarksStore', () => {
  it('отметки изолированы по user id и переживают пересоздание store', () => {
    const store = prefixedStore(memoryStore());
    const first = new RunbookMarksStore(store);
    first.set(42, 'rb-aaa', 'done');
    first.set(42, 'rb-bbb', 'open');
    first.set(7, 'rb-aaa', 'open');

    const second = new RunbookMarksStore(store);
    expect(second.get(42, 'rb-aaa')).toBe('done');
    expect(second.get(42, 'rb-bbb')).toBe('open');
    expect(second.get(42, 'rb-ccc')).toBeNull();
    expect(second.get(7, 'rb-aaa')).toBe('open');
    expect(second.get(7, 'rb-bbb')).toBeNull();
  });

  it('clear снимает отметку только у владельца', () => {
    const store = prefixedStore(memoryStore());
    const marks = new RunbookMarksStore(store);
    marks.set(42, 'rb-aaa', 'done');
    marks.clear(42, 'rb-aaa');
    expect(marks.get(42, 'rb-aaa')).toBeNull();
    marks.clear(42, 'rb-missing');
    expect(marks.list(42)).toEqual({});
  });

  it('битый JSON в хранилище читается как пустые отметки', () => {
    const store = prefixedStore(memoryStore());
    store.set('runbook-marks:42', '{not json');
    expect(new RunbookMarksStore(store).list(42)).toEqual({});
    store.set('runbook-marks:42', '{"rb-aaa":"weird","rb-bbb":"done"}');
    expect(new RunbookMarksStore(store).list(42)).toEqual({ 'rb-bbb': 'done' });
  });
});
