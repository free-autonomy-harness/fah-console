import { describe, expect, it } from 'vitest';
import { ChronicleStore } from '../chronicle/chronicle';
import { RunbookMarksStore } from '../runbookMarks';
import { loadOAuthConfig } from './appConfig';
import { loadSession } from './session';
import type { KVStore } from './storage';
import {
  LEGACY_STORE_PREFIX,
  legacyMigratingPrefixedStore,
  memoryStore,
  STORE_PREFIX,
} from './storage';
import type { Session } from './types';

const session: Session = {
  userId: 42,
  login: 'legacy-user',
  name: 'Legacy User',
  avatarUrl: null,
  accessToken: 'legacy-token',
  scopes: 'read:user public_repo',
  createdAt: '2026-12-14T10:00:00.000Z',
};

describe('legacy localStorage migration', () => {
  it('переносит session, OAuth clientId+exchangeUrl, runbook marks и chronicle', () => {
    const raw = memoryStore();
    raw.set(`${LEGACY_STORE_PREFIX}session`, JSON.stringify(session));
    raw.set(
      `${LEGACY_STORE_PREFIX}oauth:app-config`,
      JSON.stringify({ clientId: 'legacy-client', exchangeUrl: 'https://exchange.example/token' }),
    );
    raw.set(`${LEGACY_STORE_PREFIX}runbook-marks:42`, JSON.stringify({ 'rb-aaa': 'done' }));
    raw.set(
      `${LEGACY_STORE_PREFIX}chronicle:42`,
      JSON.stringify([
        {
          id: 'entry-1',
          userId: 42,
          text: 'legacy запись',
          createdAt: '2026-12-14T11:00:00.000Z',
        },
      ]),
    );

    const migrated = legacyMigratingPrefixedStore(raw);

    expect(loadSession(migrated)).toEqual(session);
    expect(loadOAuthConfig(migrated)).toEqual({
      clientId: 'legacy-client',
      exchangeUrl: 'https://exchange.example/token',
    });
    expect(new RunbookMarksStore(migrated).list(42)).toEqual({ 'rb-aaa': 'done' });
    expect(new ChronicleStore(migrated).snapshot(42).entries).toHaveLength(1);

    expect(raw.get(`${STORE_PREFIX}session`)).toBe(JSON.stringify(session));
    expect(raw.get(`${STORE_PREFIX}oauth:app-config`)).toContain('legacy-client');
    expect(raw.get(`${STORE_PREFIX}oauth:app-config`)).toContain('https://exchange.example/token');
    expect(raw.get(`${STORE_PREFIX}runbook-marks:42`)).toBe('{"rb-aaa":"done"}');
    expect(raw.get(`${STORE_PREFIX}chronicle:42`)).toContain('legacy запись');

    // После подтверждённой записи legacy-ключи удаляются: миграция одноразовая.
    for (const suffix of ['session', 'oauth:app-config', 'runbook-marks:42', 'chronicle:42']) {
      expect(raw.get(`${LEGACY_STORE_PREFIX}${suffix}`)).toBeNull();
    }
  });

  it('при неуспешной записи сохраняет legacy и продолжает fallback-чтение', () => {
    const raw = memoryStore();
    raw.set(`${LEGACY_STORE_PREFIX}session`, JSON.stringify(session));
    const failing: KVStore = {
      ...raw,
      set: () => false,
    };

    const migrated = legacyMigratingPrefixedStore(failing);

    expect(loadSession(migrated)).toEqual(session);
    expect(raw.get(`${STORE_PREFIX}session`)).toBeNull();
    expect(raw.get(`${LEGACY_STORE_PREFIX}session`)).toBe(JSON.stringify(session));
  });

  it('новый ключ имеет приоритет над legacy даже без миграции его значения', () => {
    const raw = memoryStore();
    raw.set(`${LEGACY_STORE_PREFIX}session`, JSON.stringify(session));
    raw.set(`${STORE_PREFIX}session`, JSON.stringify({ ...session, login: 'current-user' }));

    const migrated = legacyMigratingPrefixedStore(raw);

    expect(loadSession(migrated)?.login).toBe('current-user');
    expect(raw.get(`${LEGACY_STORE_PREFIX}session`)).toBeNull();
  });

  it('переносит и прочие ключи (например, oauth state из sessionStorage), а не только известные', () => {
    const raw = memoryStore();
    raw.set(`${LEGACY_STORE_PREFIX}oauth:web-flow-state`, 'state-123');

    const migrated = legacyMigratingPrefixedStore(raw);

    expect(migrated.get('oauth:web-flow-state')).toBe('state-123');
    expect(raw.get(`${STORE_PREFIX}oauth:web-flow-state`)).toBe('state-123');
    expect(raw.get(`${LEGACY_STORE_PREFIX}oauth:web-flow-state`)).toBeNull();
    expect(migrated.keys()).toContain('oauth:web-flow-state');
  });

  it('keys() при неудачной записи по-прежнему видит legacy-ключ через fallback', () => {
    const raw = memoryStore();
    raw.set(`${LEGACY_STORE_PREFIX}session`, JSON.stringify(session));
    const failing: KVStore = { ...raw, set: () => false };

    const migrated = legacyMigratingPrefixedStore(failing);

    expect(migrated.keys()).toContain('session');
  });

  it('явное удаление очищает и новый, и legacy-ключ', () => {
    const raw = memoryStore();
    raw.set(`${STORE_PREFIX}session`, JSON.stringify(session));
    raw.set(`${LEGACY_STORE_PREFIX}session`, JSON.stringify(session));

    const migrated = legacyMigratingPrefixedStore(raw);
    migrated.remove('session');

    expect(raw.get(`${STORE_PREFIX}session`)).toBeNull();
    expect(raw.get(`${LEGACY_STORE_PREFIX}session`)).toBeNull();
  });
});
