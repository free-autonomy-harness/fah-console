import { describe, expect, it } from 'vitest';
import {
  AccessDeniedError,
  CONSOLE_CAPABILITIES,
  GUEST_ACCESS,
  accessFor,
  hasCapability,
  requireCapability,
} from './access';
import type { AccessPolicy, ConsoleCapability } from './access';
import type { Session } from './auth/types';

const SESSION: Session = {
  userId: 101,
  login: 'console-operator',
  name: 'Console Operator',
  avatarUrl: null,
  accessToken: 'operator-oauth-token',
  scopes: 'read:user,public_repo,repo',
  createdAt: '2026-12-17T00:00:00.000Z',
};

function forgedAccess(mode: unknown, capabilities: unknown): AccessPolicy {
  return { mode, userId: null, capabilities } as unknown as AccessPolicy;
}

describe('fuzz16 access: мусорные capability не обходят гейт', () => {
  it('мутация экспортированного GUEST_ACCESS.capabilities не даёт гостю capability', () => {
    const caps = GUEST_ACCESS.capabilities as Set<string>;
    caps.add('writeRuns');
    try {
      expect(hasCapability(GUEST_ACCESS, 'writeRuns')).toBe(false);
      expect(() => requireCapability(GUEST_ACCESS, 'writeRuns')).toThrow(AccessDeniedError);
    } finally {
      caps.delete('writeRuns');
    }
    expect(GUEST_ACCESS.capabilities.size).toBe(0);
  });

  it('гостевая policy с подсунутой capability не проходит guard, какой бы контейнер ни был', () => {
    const forged: unknown[] = [
      new Set(['writeRuns']),
      new Map([['writeRuns', true]]),
      { has: () => true },
      ['writeRuns'],
      'writeRuns',
      42,
      null,
      undefined,
    ];
    for (const capabilities of forged) {
      const access = forgedAccess('guest', capabilities);
      expect(hasCapability(access, 'writeRuns')).toBe(false);
      expect(() => requireCapability(access, 'writeRuns')).toThrow(AccessDeniedError);
    }
  });

  it('null вместо policy и мусорный mode → AccessDeniedError, не TypeError', () => {
    const garbage = [
      null,
      undefined,
      forgedAccess(null, new Set(['writeRuns'])),
      forgedAccess('authenticated ', new Set(['writeRuns'])),
      forgedAccess('AUTHENTICATED', new Set(['writeRuns'])),
      forgedAccess('admin', new Set(['writeRuns'])),
    ];
    for (const access of garbage) {
      expect(() => requireCapability(access as AccessPolicy, 'writeRuns')).toThrow(AccessDeniedError);
    }
  });

  it('пустой набор capability у authenticated → deny-by-default (fail closed)', () => {
    const access: AccessPolicy = { mode: 'authenticated', userId: 1, capabilities: new Set() };
    expect(hasCapability(access, 'writeRuns')).toBe(false);
    expect(() => requireCapability(access, 'writeRuns')).toThrow(AccessDeniedError);
  });

  it('мусорные значения внутри набора не считаются capability', () => {
    const capabilities = new Set<unknown>([
      'writeRuns ',
      ' WRITEruns',
      'writeRuns\u200B',
      'writeRuns\u0000',
      42,
      null,
      { name: 'writeRuns' },
    ]) as unknown as ReadonlySet<ConsoleCapability>;
    const access: AccessPolicy = { mode: 'authenticated', userId: 1, capabilities };
    expect(hasCapability(access, 'writeRuns')).toBe(false);
  });

  it('дубли capability не расширяют доступ', () => {
    const access: AccessPolicy = {
      mode: 'authenticated',
      userId: 1,
      capabilities: new Set(['writeRuns', 'writeRuns', 'writeRuns']),
    };
    expect(access.capabilities.size).toBe(1);
    expect(hasCapability(access, 'createRepository')).toBe(false);
    expect(hasCapability(access, 'writeRuns')).toBe(true);
  });

  it('подтверждённая сессия по-прежнему проходит все capability', () => {
    const access = accessFor(SESSION);
    for (const capability of CONSOLE_CAPABILITIES) {
      expect(hasCapability(access, capability)).toBe(true);
      expect(() => requireCapability(access, capability)).not.toThrow();
    }
  });
});
