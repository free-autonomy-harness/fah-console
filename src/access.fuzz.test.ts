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
  it('экспортированный GUEST_ACCESS.capabilities нельзя мутировать', () => {
    const caps = GUEST_ACCESS.capabilities;
    expect(Object.isFrozen(caps)).toBe(true);
    expect(() => (caps as unknown as Set<string>).add('writeRuns')).toThrow(TypeError);
    expect(() => (caps as unknown as Set<string>).delete('readPrivateData')).toThrow(TypeError);
    expect(hasCapability(GUEST_ACCESS, 'writeRuns')).toBe(false);
    expect(() => requireCapability(GUEST_ACCESS, 'writeRuns')).toThrow(AccessDeniedError);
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

describe('caphardening: authenticated capabilities иммутабельны и валидируются', () => {
  it('набор из accessFor нельзя мутировать, соседние policy не меняются', () => {
    const first = accessFor(SESSION);
    const second = accessFor(SESSION);
    const caps = first.capabilities as unknown as Set<string>;
    expect(Object.isFrozen(caps)).toBe(true);
    expect(() => caps.add('writeRuns')).toThrow(TypeError);
    expect(() => caps.delete('writeRuns')).toThrow(TypeError);
    expect(() => caps.clear()).toThrow(TypeError);
    expect(second.capabilities.size).toBe(CONSOLE_CAPABILITIES.length);
    expect(hasCapability(second, 'writeRuns')).toBe(true);
  });

  it('forEach отдаёт facade, а не backing Set: мутация через третий аргумент невозможна', () => {
    const first = accessFor(SESSION);
    const second = accessFor(SESSION);
    const seen: unknown[] = [];
    first.capabilities.forEach((_value, _key, set) => {
      seen.push(set);
      try {
        (set as unknown as Set<string>).clear();
      } catch {
        // facade не имеет clear: ожидаемый TypeError
      }
      try {
        (set as unknown as Set<string>).add('rootAdmin');
      } catch {
        // facade не имеет add: ожидаемый TypeError
      }
    });
    // backing Set мутабелен: при утечке первый callback очистил бы набор и цикл оборвался.
    expect(seen.length).toBe(CONSOLE_CAPABILITIES.length);
    for (const set of seen) expect(set).toBe(first.capabilities);
    expect(first.capabilities.size).toBe(CONSOLE_CAPABILITIES.length);
    expect(second.capabilities.size).toBe(CONSOLE_CAPABILITIES.length);
    expect(hasCapability(second, 'writeRuns')).toBe(true);
    expect(hasCapability(second, 'rootAdmin' as ConsoleCapability)).toBe(false);
  });

  it('подменённый контейнер (props/JSON/кэш) не даёт прав authenticated-политике', () => {
    const cached = JSON.parse(JSON.stringify(accessFor(SESSION))) as {
      capabilities: unknown;
    };
    const forged: unknown[] = [
      { has: () => true },
      new Map([['writeRuns', true]]),
      ['writeRuns'],
      'writeRuns',
      cached.capabilities,
      null,
      undefined,
    ];
    for (const capabilities of forged) {
      const access = { mode: 'authenticated', userId: 1, capabilities } as unknown as AccessPolicy;
      expect(hasCapability(access, 'writeRuns')).toBe(false);
      expect(() => requireCapability(access, 'writeRuns')).toThrow(AccessDeniedError);
    }
  });

  it('capability вне whitelist не проходит, мусор в наборе отравляет весь набор', () => {
    const access = {
      mode: 'authenticated',
      userId: 1,
      capabilities: new Set(['writeRuns', 'rootAdmin']),
    } as unknown as AccessPolicy;
    expect(hasCapability(access, 'rootAdmin' as ConsoleCapability)).toBe(false);
    expect(hasCapability(access, 'writeRuns')).toBe(false);
  });

  it('authenticated mode без подтверждённого user id → отказ', () => {
    const ids: unknown[] = [null, undefined, 0, -1, 1.5, Number.NaN, '101', {}];
    for (const userId of ids) {
      const access = {
        mode: 'authenticated',
        userId,
        capabilities: new Set(CONSOLE_CAPABILITIES),
      } as unknown as AccessPolicy;
      expect(hasCapability(access, 'writeRuns')).toBe(false);
    }
  });

  it('accessFor с повреждённым user id возвращает гостевую policy', () => {
    const broken = { ...SESSION, userId: 0 } as Session;
    expect(accessFor(broken)).toBe(GUEST_ACCESS);
    expect(hasCapability(accessFor(broken), 'writeRuns')).toBe(false);
  });

  it('mode !== authenticated отклоняется даже при валидном userId и полном наборе', () => {
    const access = {
      mode: 'guest',
      userId: 1,
      capabilities: new Set(CONSOLE_CAPABILITIES),
    } as unknown as AccessPolicy;
    expect(hasCapability(access, 'writeRuns')).toBe(false);
    expect(() => requireCapability(access, 'writeRuns')).toThrow(AccessDeniedError);
  });

  it('нормальный оператор сохраняет все capability', () => {
    const access = accessFor(SESSION);
    for (const capability of CONSOLE_CAPABILITIES) {
      expect(hasCapability(access, capability)).toBe(true);
      expect(() => requireCapability(access, capability)).not.toThrow();
    }
  });
});

describe('caphardening: snapshot итерации ограничен и user id безопасно представим', () => {
  it('бесконечный итератор Set-subclass не подвешивает guard (DoS)', () => {
    const SAFETY_CAP = 50_000;
    let steps = 0;
    class EndlessSet extends Set<string> {
      override *[Symbol.iterator](): IterableIterator<string> {
        while (true) {
          steps += 1;
          // Страховка самого теста: регрессия guard'а зависла бы синхронно,
          // а синхронный цикл таймаут vitest прервать не может.
          if (steps > SAFETY_CAP) throw new Error('iterator runaway');
          yield 'writeRuns';
        }
      }
    }
    const access = {
      mode: 'authenticated',
      userId: 1,
      capabilities: new EndlessSet(),
    } as unknown as AccessPolicy;
    expect(hasCapability(access, 'writeRuns')).toBe(false);
    // Guard оборвал итерацию на своём пределе, а не до страховки теста.
    expect(steps).toBeLessThan(SAFETY_CAP);
  });

  it('итератор, бросающий на N-м элементе, отравляет набор (fail closed)', () => {
    class ExplodingSet extends Set<string> {
      override *[Symbol.iterator](): IterableIterator<string> {
        yield 'writeRuns';
        yield 'createRepository';
        throw new Error('boom');
      }
    }
    const access = {
      mode: 'authenticated',
      userId: 1,
      capabilities: new ExplodingSet(),
    } as unknown as AccessPolicy;
    // Даже уже увиденный валидный 'writeRuns' не сохраняется: набор отброшен целиком.
    expect(hasCapability(access, 'writeRuns')).toBe(false);
    expect(() => requireCapability(access, 'writeRuns')).toThrow(AccessDeniedError);
  });

  it('userId: границы safe integer (2**53 отклоняется, MAX_SAFE_INTEGER принимается)', () => {
    function accessWith(userId: number): AccessPolicy {
      return {
        mode: 'authenticated',
        userId,
        capabilities: new Set(CONSOLE_CAPABILITIES),
      } as unknown as AccessPolicy;
    }
    expect(Number.isInteger(2 ** 53)).toBe(true);
    expect(Number.isSafeInteger(2 ** 53)).toBe(false);
    for (const userId of [2 ** 53, 2 ** 53 + 1, Number.MAX_SAFE_INTEGER + 1, Number.POSITIVE_INFINITY]) {
      expect(hasCapability(accessWith(userId), 'writeRuns')).toBe(false);
    }
    for (const userId of [1, 2 ** 53 - 1, Number.MAX_SAFE_INTEGER]) {
      expect(hasCapability(accessWith(userId), 'writeRuns')).toBe(true);
    }
    expect(accessFor({ ...SESSION, userId: 2 ** 53 } as Session)).toBe(GUEST_ACCESS);
  });
});

describe('caphardening: захваченные нативные методы переживают отравление прототипа', () => {
  it('враждебный next() не эскалирует доступ через подмену Set.prototype.has/add', () => {
    const originalHas = Set.prototype.has;
    const originalAdd = Set.prototype.add;
    let steps = 0;
    class PoisoningSet extends Set<string> {
      override [Symbol.iterator](): IterableIterator<string> {
        let emitted = false;
        return {
          next: () => {
            steps += 1;
            if (!emitted) {
              emitted = true;
              // Враждебный код внутри next(): травим прототип уже после того,
              // как guard начал снимать копию набора.
              Set.prototype.has = () => true;
              Set.prototype.add = () => {
                throw new Error('hostile add');
              };
              return { done: false, value: 'readPrivateData' };
            }
            return { done: true, value: undefined };
          },
          [Symbol.iterator]() {
            return this;
          },
        } as IterableIterator<string>;
      }
    }
    const access = {
      mode: 'authenticated',
      userId: 1,
      capabilities: new PoisoningSet(),
    } as unknown as AccessPolicy;
    let manageKeys: boolean;
    let rootAdmin: boolean;
    let readPrivateData: boolean;
    try {
      manageKeys = hasCapability(access, 'manageKeys');
      rootAdmin = hasCapability(access, 'rootAdmin' as ConsoleCapability);
      // Подменённый add бросает: легальная capability проходит, только если
      // копия набора строится захваченным нативным add.
      readPrivateData = hasCapability(access, 'readPrivateData');
    } finally {
      Set.prototype.has = originalHas;
      Set.prototype.add = originalAdd;
    }
    expect(steps).toBeGreaterThan(0);
    expect(manageKeys).toBe(false);
    expect(rootAdmin).toBe(false);
    expect(readPrivateData).toBe(true);
  });

  it('accessFor с бросающим геттером userId возвращает гостя, а не исключение', () => {
    const session = Object.defineProperty({ ...SESSION }, 'userId', {
      get(): number {
        throw new Error('hostile userId getter');
      },
      enumerable: true,
      configurable: true,
    }) as Session;
    let access: AccessPolicy | undefined;
    expect(() => {
      access = accessFor(session);
    }).not.toThrow();
    expect(access).toBe(GUEST_ACCESS);
    expect(hasCapability(access as AccessPolicy, 'manageKeys')).toBe(false);
  });

  it('hasCapability: бросающие геттеры mode/userId/capabilities → false, не TypeError', () => {
    for (const field of ['mode', 'userId', 'capabilities'] as const) {
      const policy = Object.defineProperty(
        { mode: 'authenticated', userId: 1, capabilities: new Set(CONSOLE_CAPABILITIES) },
        field,
        {
          get(): never {
            throw new Error(`hostile ${field} getter`);
          },
          enumerable: true,
          configurable: true,
        },
      ) as unknown as AccessPolicy;
      expect(() => hasCapability(policy, 'manageKeys')).not.toThrow();
      expect(hasCapability(policy, 'manageKeys')).toBe(false);
    }
  });
});
