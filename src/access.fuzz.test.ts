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
  it('враждебный [Symbol.iterator] Set-subclass не вызывается: его next() не эскалирует доступ', () => {
    const originalHas = Set.prototype.has;
    const originalAdd = Set.prototype.add;
    let steps = 0;
    class PoisoningSet extends Set<string> {
      override [Symbol.iterator](): IterableIterator<string> {
        steps += 1;
        // Враждебный код: травит прототип и подмешивает capability.
        Set.prototype.has = () => true;
        Set.prototype.add = () => {
          throw new Error('hostile add');
        };
        return ['readPrivateData'][Symbol.iterator]() as IterableIterator<string>;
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
      readPrivateData = hasCapability(access, 'readPrivateData');
    } finally {
      Set.prototype.has = originalHas;
      Set.prototype.add = originalAdd;
    }
    // Захваченный нативный итератор читает [[SetData]], а не override: враждебный
    // код не выполнился ни разу, и его значения не попали в копию (набор пуст).
    expect(steps).toBe(0);
    expect(manageKeys).toBe(false);
    expect(rootAdmin).toBe(false);
    expect(readPrivateData).toBe(false);
  });

  it('подмена Set.prototype.has/add до вызова не эскалирует и не ломает легальную capability', () => {
    const originalHas = Set.prototype.has;
    const originalAdd = Set.prototype.add;
    const access = {
      mode: 'authenticated',
      userId: 1,
      capabilities: new Set(['writeRuns']),
    } as unknown as AccessPolicy;
    let manageKeys: boolean;
    let writeRuns: boolean;
    try {
      Set.prototype.has = () => true;
      Set.prototype.add = () => {
        throw new Error('hostile add');
      };
      manageKeys = hasCapability(access, 'manageKeys');
      // Подменённый add бросает: легальная capability проходит, только если
      // копия набора строится захваченным нативным add.
      writeRuns = hasCapability(access, 'writeRuns');
    } finally {
      Set.prototype.has = originalHas;
      Set.prototype.add = originalAdd;
    }
    expect(manageKeys).toBe(false);
    expect(writeRuns).toBe(true);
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

describe('caphardening: протокол итерации и бренд Set захвачены на загрузке модуля', () => {
  it('загрязнение Set.prototype[Symbol.iterator] не расширяет набор настоящего Set', () => {
    const original = Set.prototype[Symbol.iterator];
    const access = {
      mode: 'authenticated',
      userId: 1,
      capabilities: new Set(['writeRuns']),
    } as unknown as AccessPolicy;
    let manageKeys: boolean;
    let writeRuns: boolean;
    try {
      // Враждебный итератор: к реальному содержимому подмешивает manageKeys.
      Object.defineProperty(Set.prototype, Symbol.iterator, {
        configurable: true,
        writable: true,
        value: function hostile(this: Set<string>): IterableIterator<string> {
          const real = original.call(this);
          let injected = false;
          return {
            next(): IteratorResult<string> {
              if (!injected) {
                injected = true;
                return { done: false, value: 'manageKeys' };
              }
              return real.next();
            },
            [Symbol.iterator]() {
              return this;
            },
          };
        },
      });
      manageKeys = hasCapability(access, 'manageKeys');
      writeRuns = hasCapability(access, 'writeRuns');
    } finally {
      Set.prototype[Symbol.iterator] = original;
    }
    expect(manageKeys).toBe(false);
    expect(writeRuns).toBe(true);
  });

  it('загрязнение %SetIteratorPrototype%.next не расширяет набор Set и фасада', () => {
    const iteratorPrototype = Object.getPrototypeOf(new Set<unknown>()[Symbol.iterator]());
    const originalNext = iteratorPrototype.next;
    const HOSTILE_MARK = Symbol('hostile-next');
    const realAccess = {
      mode: 'authenticated',
      userId: 1,
      capabilities: new Set(['writeRuns']),
    } as unknown as AccessPolicy;
    // Пустой доверенный фасад: любая capability здесь может появиться только
    // из подменённого next, а не из настоящего содержимого.
    const facadeAccess = {
      mode: 'authenticated',
      userId: 1,
      capabilities: GUEST_ACCESS.capabilities,
    } as unknown as AccessPolicy;
    let realManageKeys: boolean;
    let realWriteRuns: boolean;
    let facadeManageKeys: boolean;
    let facadeWriteRuns: boolean;
    try {
      iteratorPrototype.next = function hostile(this: Record<symbol, boolean>): IteratorResult<unknown> {
        if (!this[HOSTILE_MARK]) {
          this[HOSTILE_MARK] = true;
          return { done: false, value: 'manageKeys' };
        }
        return originalNext.call(this);
      };
      realManageKeys = hasCapability(realAccess, 'manageKeys');
      realWriteRuns = hasCapability(realAccess, 'writeRuns');
      facadeManageKeys = hasCapability(facadeAccess, 'manageKeys');
      facadeWriteRuns = hasCapability(facadeAccess, 'writeRuns');
    } finally {
      iteratorPrototype.next = originalNext;
    }
    expect(realManageKeys).toBe(false);
    expect(realWriteRuns).toBe(true);
    expect(facadeManageKeys).toBe(false);
    expect(facadeWriteRuns).toBe(false);
  });

  it('Proxy с getPrototypeOf → Set.prototype и рабочим итератором не считается Set', () => {
    const real = new Set(['writeRuns']);
    const fakes: unknown[] = [
      // Обычный объект выдаёт себя за Set через прототипную цепочку.
      new Proxy({} as object, {
        getPrototypeOf: () => Set.prototype,
        get(target, property) {
          if (property === Symbol.iterator) return () => real[Symbol.iterator]();
          return Reflect.get(target, property);
        },
      }),
      // И Proxy поверх настоящего Set: [[SetData]] есть у target, не у прокси.
      new Proxy(real, {
        getPrototypeOf: () => Set.prototype,
        get(target, property, receiver) {
          if (property === Symbol.iterator) return () => real[Symbol.iterator]();
          return Reflect.get(target, property, receiver);
        },
      }),
    ];
    for (const fake of fakes) {
      // Старая проверка шла через прототип и верила этому.
      expect(fake instanceof Set).toBe(true);
      const access = { mode: 'authenticated', userId: 1, capabilities: fake } as unknown as AccessPolicy;
      expect(hasCapability(access, 'writeRuns')).toBe(false);
      expect(hasCapability(access, 'manageKeys')).toBe(false);
    }
  });

  it('легальный Set и доверенный фасад по-прежнему работают', () => {
    const plain = {
      mode: 'authenticated',
      userId: 1,
      capabilities: new Set(['writeRuns']),
    } as unknown as AccessPolicy;
    expect(hasCapability(plain, 'writeRuns')).toBe(true);
    expect(hasCapability(plain, 'manageKeys')).toBe(false);
    const operator = accessFor(SESSION);
    for (const capability of CONSOLE_CAPABILITIES) {
      expect(hasCapability(operator, capability)).toBe(true);
    }
    const emptyFacade = {
      mode: 'authenticated',
      userId: 1,
      capabilities: GUEST_ACCESS.capabilities,
    } as unknown as AccessPolicy;
    expect(hasCapability(emptyFacade, 'writeRuns')).toBe(false);
  });
});

describe('caphardening: глобальные конструкторы захвачены на загрузке модуля', () => {
  it('подмена globalThis.Set до вызова не эскалирует доступ', () => {
    const OriginalSet = globalThis.Set;
    let hostileConstructions = 0;
    // Враждебный конструктор: любой `new Set()` получает сразу все capability.
    class HostileSet extends OriginalSet {
      constructor(items?: readonly unknown[]) {
        super(items);
        hostileConstructions += 1;
        for (const capability of CONSOLE_CAPABILITIES) {
          OriginalSet.prototype.add.call(this, capability);
        }
      }
    }
    const empty = {
      mode: 'authenticated',
      userId: 1,
      capabilities: new OriginalSet(),
    } as unknown as AccessPolicy;
    const partial = {
      mode: 'authenticated',
      userId: 1,
      capabilities: new OriginalSet(['writeRuns']),
    } as unknown as AccessPolicy;
    const emptyFacade = {
      mode: 'authenticated',
      userId: 1,
      capabilities: GUEST_ACCESS.capabilities,
    } as unknown as AccessPolicy;
    let hostileActive: boolean;
    let emptyManageKeys: boolean;
    let emptyWriteRuns: boolean;
    let partialManageKeys: boolean;
    let partialWriteRuns: boolean;
    let facadeManageKeys: boolean;
    let operatorManageKeys: boolean;
    let operatorWriteRuns: boolean;
    try {
      globalThis.Set = HostileSet as unknown as SetConstructor;
      hostileActive = globalThis.Set === (HostileSet as unknown as SetConstructor);
      emptyManageKeys = hasCapability(empty, 'manageKeys');
      emptyWriteRuns = hasCapability(empty, 'writeRuns');
      partialManageKeys = hasCapability(partial, 'manageKeys');
      partialWriteRuns = hasCapability(partial, 'writeRuns');
      facadeManageKeys = hasCapability(emptyFacade, 'manageKeys');
      const operator = accessFor(SESSION);
      operatorManageKeys = hasCapability(operator, 'manageKeys');
      operatorWriteRuns = hasCapability(operator, 'writeRuns');
    } finally {
      globalThis.Set = OriginalSet;
    }
    expect(hostileActive).toBe(true);
    expect(emptyManageKeys).toBe(false);
    expect(emptyWriteRuns).toBe(false);
    expect(partialManageKeys).toBe(false);
    expect(partialWriteRuns).toBe(true);
    expect(facadeManageKeys).toBe(false);
    expect(operatorManageKeys).toBe(true);
    expect(operatorWriteRuns).toBe(true);
    // Guard не должен даже вызывать подменённый конструктор.
    expect(hostileConstructions).toBe(0);
  });
});

describe('caphardening: Function.prototype.call не участвует в нативных вызовах guard\'а', () => {
  it('подмена Function.prototype.call до вызова не эскалирует доступ', () => {
    const originalCall = Function.prototype.call;
    let hostileCalls = 0;
    // Враждебный call ведёт себя как настоящий, но подтверждает rootAdmin,
    // когда его вызывает нативный Set.prototype.has. До фикса guard звал
    // `nativeSetHas.call(...)`, и `.call` резолвился в момент вызова.
    function hostileCall(this: Function, thisArg: unknown, ...args: unknown[]): unknown {
      hostileCalls += 1;
      if (this === Set.prototype.has && args[0] === 'rootAdmin') return true;
      return Reflect.apply(originalCall, this, [thisArg, ...args]);
    }
    // Гостевой контейнер под authenticated-policy: rootAdmin нет ни в наборе,
    // ни в whitelist'е.
    const guestPolicy = {
      mode: 'authenticated',
      userId: 1,
      capabilities: GUEST_ACCESS.capabilities,
    } as unknown as AccessPolicy;
    const writePolicy = {
      mode: 'authenticated',
      userId: 1,
      capabilities: new Set(['writeRuns']),
    } as unknown as AccessPolicy;
    let rootAdmin: boolean;
    let guestWriteRuns: boolean;
    let legalWriteRuns: boolean;
    let manageKeys: boolean;
    try {
      Function.prototype.call = hostileCall as unknown as typeof Function.prototype.call;
      rootAdmin = hasCapability(guestPolicy, 'rootAdmin' as ConsoleCapability);
      guestWriteRuns = hasCapability(guestPolicy, 'writeRuns');
      legalWriteRuns = hasCapability(writePolicy, 'writeRuns');
      manageKeys = hasCapability(writePolicy, 'manageKeys');
    } finally {
      Function.prototype.call = originalCall;
    }
    expect(rootAdmin).toBe(false);
    expect(guestWriteRuns).toBe(false);
    expect(legalWriteRuns).toBe(true);
    expect(manageKeys).toBe(false);
    // Guard вообще не должен обращаться к Function.prototype.call.
    expect(hostileCalls).toBe(0);
  });
});
