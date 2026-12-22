import type { Session } from './auth/types';

/**
 * Привилегии консоли выводятся только из подтверждённой сессии. Гостевой
 * режим — deny-by-default: новая capability не появится у гостя случайно.
 */
export const CONSOLE_CAPABILITIES = [
  'readPrivateData',
  'createRepository',
  'manageKeys',
  'writeRuns',
  'editChronicle',
] as const;

export type ConsoleCapability = (typeof CONSOLE_CAPABILITIES)[number];
export type AccessMode = 'guest' | 'authenticated';

export interface AccessPolicy {
  readonly mode: AccessMode;
  readonly userId: number | null;
  readonly capabilities: ReadonlySet<ConsoleCapability>;
}

/** Единственный источник истины, что вообще может значить capability. */
const CAPABILITY_VALUES: ReadonlySet<string> = new Set<string>(CONSOLE_CAPABILITIES);

/** Наборы, созданные immutableCapabilities: только им доверяем как контейнеру. */
const TRUSTED_CAPABILITY_SETS = new WeakSet<object>();

/**
 * Иммутабельный набор capability: снаружи виден только ReadonlySet-фасад
 * (size/has/итерация), а backing Set живёт в замыкании и недоступен.
 * Object.freeze закрывает подмену методов через props/кэш, а сам Set нельзя
 * получить и мутировать: add/delete/clear не существуют.
 */
function immutableCapabilities(values: Iterable<ConsoleCapability>): ReadonlySet<ConsoleCapability> {
  const backing = new Set<ConsoleCapability>();
  for (const value of values) {
    if (CAPABILITY_VALUES.has(value)) backing.add(value);
  }
  const facade: ReadonlySet<ConsoleCapability> = {
    get size(): number {
      return backing.size;
    },
    has: (value: ConsoleCapability): boolean =>
      CAPABILITY_VALUES.has(value) && backing.has(value),
    entries: () => backing.entries(),
    keys: () => backing.keys(),
    values: () => backing.values(),
    // Третий аргумент callback — сам facade, а не backing Set: иначе через
    // forEach можно получить мутабельный Set и испортить общий singleton.
    forEach: (callbackfn, thisArg) => {
      for (const value of backing) callbackfn.call(thisArg, value, value, facade);
    },
    [Symbol.iterator]: () => backing.values(),
  };
  TRUSTED_CAPABILITY_SETS.add(facade);
  return Object.freeze(facade);
}

const AUTHENTICATED_CAPABILITIES: ReadonlySet<ConsoleCapability> =
  immutableCapabilities(CONSOLE_CAPABILITIES);
const GUEST_CAPABILITIES: ReadonlySet<ConsoleCapability> = immutableCapabilities([]);

export const GUEST_ACCESS: AccessPolicy = Object.freeze({
  mode: 'guest',
  userId: null,
  capabilities: GUEST_CAPABILITIES,
});

/**
 * Подтверждённая личность: положительный безопасно представимый целый
 * GitHub user id. Number.isInteger пропускает 2**53, для которого
 * value + 1 === value: такой id вне контракта, поэтому isSafeInteger.
 */
function isValidUserId(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

/** Профиль должен прийти из серверной OAuth-сессии, а не из client input/storage. */
export function accessFor(session: Session | null): AccessPolicy {
  // Читаем userId один раз: геттер не должен успеть подменить значение между
  // проверкой и сохранением в policy.
  const userId = session === null ? null : session.userId;
  // Сессия с повреждённым/подменённым user id не даёт даже authenticated mode:
  // fail-closed в гостя, а не «авторизован, но без capability».
  if (!isValidUserId(userId)) return GUEST_ACCESS;
  return Object.freeze({
    mode: 'authenticated' as const,
    userId,
    capabilities: AUTHENTICATED_CAPABILITIES,
  });
}

/**
 * Предел итерации при снятии копии с capability-контейнера. Честный набор не
 * может быть больше whitelist'а (Set дедуплицирует, допустимо всего
 * CONSOLE_CAPABILITIES.length значений), так что запас огромен, но враждебный
 * Set-subclass с бесконечным итератором не подвесит guard.
 */
const MAX_SNAPSHOT_ENTRIES = 10_000;

/**
 * Локальная копия набора capability. Контейнеру и его has() не доверяем:
 * принимаем только настоящий Set или наш иммутабельный фасад, копируем
 * значения и отбрасываем набор целиком, если хоть одно значение вне
 * whitelist. null — набор недоверенный (fail closed).
 */
function snapshotCapabilities(value: unknown): Set<ConsoleCapability> | null {
  const isTrusted =
    typeof value === 'object' && value !== null && TRUSTED_CAPABILITY_SETS.has(value);
  let isSet = false;
  try {
    isSet = value instanceof Set;
  } catch {
    // Proxy с бросающим getPrototypeOf: контейнер недоверенный, а не исключение.
    return null;
  }
  if (!isTrusted && !isSet) return null;
  const checked = new Set<ConsoleCapability>();
  try {
    // Итерация, а не value.has: прокси/подделка не решает, что попадёт в копию.
    // Число шагов ограничено: next() итератора — недоверенный код, и без
    // предела бесконечный итератор повесил бы guard. iterator.return() не
    // зовём: на отказе это снова был бы недоверенный код без пользы.
    const iterator = (value as Iterable<unknown>)[Symbol.iterator]();
    let count = 0;
    while (true) {
      const step = iterator.next();
      if (step.done) break;
      const item: unknown = step.value;
      if (typeof item !== 'string' || !CAPABILITY_VALUES.has(item)) return null;
      checked.add(item as ConsoleCapability);
      count += 1;
      if (count > MAX_SNAPSHOT_ENTRIES) return null;
    }
  } catch {
    // Бросающий итератор (или битый шаг) — недоверенный набор, а не исключение.
    return null;
  }
  return checked;
}

export function hasCapability(access: AccessPolicy, capability: ConsoleCapability): boolean {
  // Подтверждённые mode и user id сессии решают доступ, а содержимое набора
  // проверяется отдельно: Object.freeze не защищает внутренности Set, поэтому
  // подмена/мутация контейнера через props, JSON или кэш не даёт capability.
  if (access === null || typeof access !== 'object') return false;
  let mode: unknown;
  let userId: unknown;
  let rawCapabilities: unknown;
  try {
    // Подменённый объект может иметь бросающие геттеры: guard обязан отказать,
    // а не бросить TypeError мимо AccessDeniedError.
    mode = access.mode;
    userId = access.userId;
    rawCapabilities = access.capabilities;
  } catch {
    return false;
  }
  if (mode !== 'authenticated') return false;
  if (!isValidUserId(userId)) return false;
  if (typeof capability !== 'string' || !CAPABILITY_VALUES.has(capability)) return false;
  const capabilities = snapshotCapabilities(rawCapabilities);
  return capabilities !== null && capabilities.has(capability);
}

export class AccessDeniedError extends Error {
  readonly capability: ConsoleCapability;

  constructor(capability: ConsoleCapability) {
    // Мусор вместо capability (Symbol, объект с бросающим toString) не должен
    // ломать сообщение: тогда guard бросит AccessDeniedError, а не TypeError.
    const label = typeof capability === 'string' ? capability : 'неизвестное действие';
    super(`Действие «${label}» недоступно гостю. Войдите через GitHub.`);
    this.name = 'AccessDeniedError';
    this.capability = capability;
  }
}

/** Единый guard для действия, а не только для видимости его кнопки. */
export function requireCapability(access: AccessPolicy, capability: ConsoleCapability): void {
  if (!hasCapability(access, capability)) throw new AccessDeniedError(capability);
}
