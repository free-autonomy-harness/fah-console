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

/**
 * Нативные методы захватываются при загрузке модуля, до любого недоверенного
 * кода. Враждебный next() может перезаписать Set.prototype.has/add прямо во
 * время снятия копии; вызовы через сохранённые ссылки такую подмену не
 * замечают и всегда работают с настоящими методами.
 */
// Глобальные конструкторы и функции захватываются здесь же: `new Set()` внутри
// guard'а резолвил бы глобал в момент вызова, и подмена globalThis.Set давала бы
// доступ к capability, которых в наборе нет.
const NativeSet = Set;
const nativeObjectFreeze = Object.freeze;
const nativeNumberIsSafeInteger = Number.isSafeInteger;
const nativeSymbolIterator: typeof Symbol.iterator = Symbol.iterator;
// Function.prototype.call резолвится в момент вызова: `nativeFn.call(...)`
// читает `.call` у функции уже во время guard'а, и подмена call перехватила бы
// каждый нативный вызов (has для чужой capability → true). Reflect.apply
// захвачен на загрузке и выполняет [[Call]] напрямую, минуя call/apply/bind.
const nativeReflectApply = Reflect.apply;
const nativeSetHas = Set.prototype.has;
const nativeSetAdd = Set.prototype.add;
const nativeSetValues = Set.prototype.values;
const nativeSetKeys = Set.prototype.keys;
const nativeSetEntries = Set.prototype.entries;
const nativeSetIterator = Set.prototype[nativeSymbolIterator];
// next живёт в %SetIteratorPrototype%: берём его у итератора, созданного
// захваченным нативным values, а не через живой Set.prototype[Symbol.iterator].
const nativeSetIteratorNext: (this: SetIterator<unknown>) => IteratorResult<unknown> =
  Object.getPrototypeOf(nativeReflectApply(nativeSetValues, new NativeSet<unknown>(), [])).next;
const nativeSetSizeGet = Object.getOwnPropertyDescriptor(Set.prototype, 'size')?.get;
const nativeWeakSetHas = WeakSet.prototype.has;
const nativeWeakSetAdd = WeakSet.prototype.add;

/** Единственная точка нативного вызова: никакого `.call` в guard'е. */
function nativeApply<This, Args extends unknown[], Result>(
  fn: (this: This, ...args: Args) => Result,
  thisArg: This,
  args: Args,
): Result {
  return nativeReflectApply(fn, thisArg, args);
}

function setSize(set: ReadonlySet<unknown>): number {
  return nativeSetSizeGet === undefined ? set.size : nativeApply(nativeSetSizeGet, set, []);
}

/** Единственный источник истины, что вообще может значить capability. */
const CAPABILITY_VALUES: ReadonlySet<string> = new NativeSet<string>(CONSOLE_CAPABILITIES);

/** Проверка по whitelist'у нативным has: подмена Set.prototype.has не расширит список. */
function isWhitelistedCapability(value: unknown): value is ConsoleCapability {
  return (
    typeof value === 'string' &&
    // CAPABILITY_VALUES реально Set, ReadonlySet только сужает намерение.
    nativeApply(nativeSetHas, CAPABILITY_VALUES, [value])
  );
}

/** Наборы, созданные immutableCapabilities: только им доверяем как контейнеру. */
const TRUSTED_CAPABILITY_SETS = new WeakSet<object>();

/**
 * Иммутабельный набор capability: снаружи виден только ReadonlySet-фасад
 * (size/has/итерация), а backing Set живёт в замыкании и недоступен.
 * Object.freeze закрывает подмену методов через props/кэш, а сам Set нельзя
 * получить и мутировать: add/delete/clear не существуют.
 */
function immutableCapabilities(values: Iterable<ConsoleCapability>): ReadonlySet<ConsoleCapability> {
  const backing = new NativeSet<ConsoleCapability>();
  for (const value of values) {
    if (isWhitelistedCapability(value)) nativeApply(nativeSetAdd, backing, [value]);
  }
  const facade: ReadonlySet<ConsoleCapability> = {
    get size(): number {
      return setSize(backing);
    },
    has: (value: ConsoleCapability): boolean =>
      isWhitelistedCapability(value) && nativeApply(nativeSetHas, backing, [value]),
    entries: () => nativeApply(nativeSetEntries, backing, []),
    keys: () => nativeApply(nativeSetKeys, backing, []),
    values: () => nativeApply(nativeSetValues, backing, []),
    // Третий аргумент callback — сам facade, а не backing Set: иначе через
    // forEach можно получить мутабельный Set и испортить общий singleton.
    // Итератор берётся нативный: подмена Set.prototype[Symbol.iterator] не
    // подменит обход backing-набора.
    forEach: (callbackfn, thisArg) => {
      const iterator = nativeApply(nativeSetValues, backing, []);
      for (let step = iterator.next(); !step.done; step = iterator.next()) {
        nativeApply(callbackfn, thisArg, [step.value, step.value, facade]);
      }
    },
    [nativeSymbolIterator]: () => nativeApply(nativeSetValues, backing, []),
  };
  nativeApply(nativeWeakSetAdd, TRUSTED_CAPABILITY_SETS, [facade]);
  return nativeObjectFreeze(facade);
}

const AUTHENTICATED_CAPABILITIES: ReadonlySet<ConsoleCapability> =
  immutableCapabilities(CONSOLE_CAPABILITIES);
const GUEST_CAPABILITIES: ReadonlySet<ConsoleCapability> = immutableCapabilities([]);

export const GUEST_ACCESS: AccessPolicy = nativeObjectFreeze({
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
  return typeof value === 'number' && nativeNumberIsSafeInteger(value) && value > 0;
}

/** Профиль должен прийти из серверной OAuth-сессии, а не из client input/storage. */
export function accessFor(session: Session | null): AccessPolicy {
  // Читаем userId один раз: геттер не должен успеть подменить значение между
  // проверкой и сохранением в policy. Бросающий геттер (прокси/подмена сессии)
  // не должен вылетать наружу: это гость, а не исключение.
  let userId: unknown;
  try {
    userId = session === null ? null : session.userId;
  } catch {
    return GUEST_ACCESS;
  }
  // Сессия с повреждённым/подменённым user id не даёт даже authenticated mode:
  // fail-closed в гостя, а не «авторизован, но без capability».
  if (!isValidUserId(userId)) return GUEST_ACCESS;
  return nativeObjectFreeze({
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

/** Уникальный sentinel: важно не значение, а TypeError от нативного has у не-Set. */
const SET_BRAND_SENTINEL = Symbol('set-brand');

/**
 * Локальная копия набора capability. Контейнеру и его has() не доверяем:
 * принимаем только настоящий Set или наш иммутабельный фасад, копируем
 * значения и отбрасываем набор целиком, если хоть одно значение вне
 * whitelist. null — набор недоверенный (fail closed).
 */
function snapshotCapabilities(value: unknown): Set<ConsoleCapability> | null {
  const isTrusted =
    typeof value === 'object' &&
    value !== null &&
    nativeApply(nativeWeakSetHas, TRUSTED_CAPABILITY_SETS, [value]);
  if (!isTrusted) {
    // Бренд проверяем нативным has в try/catch, а не instanceof/hasInstance:
    // обычный объект или Proxy с getPrototypeOf → Set.prototype проходит
    // проверку прототипной цепочки, но [[SetData]] у него нет, и нативный
    // метод бросает TypeError. Бросающий getPrototypeOf тоже попадает сюда.
    try {
      nativeApply(nativeSetHas, value as Set<unknown>, [SET_BRAND_SENTINEL]);
    } catch {
      return null;
    }
  }
  const checked = new NativeSet<ConsoleCapability>();
  try {
    // Итерация, а не value.has: прокси/подделка не решает, что попадёт в копию.
    // Для настоящего Set итератор берётся захваченным на загрузке модуля
    // методом: подмена Set.prototype[Symbol.iterator] не изменит значения.
    // У доверенного фасада [Symbol.iterator] — собственное замороженное
    // свойство (identity подтверждена WeakSet), подмена прототипа его не
    // заменяет. next всегда захваченный из %SetIteratorPrototype%.
    // Число шагов ограничено: без предела гигантский набор повесил бы guard.
    // iterator.return() не зовём: на отказе это снова был бы недоверенный код.
    const iterator = isTrusted
      ? (value as ReadonlySet<unknown>)[nativeSymbolIterator]()
      : nativeApply(nativeSetIterator, value as Set<unknown>, []);
    let count = 0;
    while (true) {
      const step = nativeApply(nativeSetIteratorNext, iterator as SetIterator<unknown>, []);
      if (step.done) break;
      const item: unknown = step.value;
      // has/add — захваченные нативные методы: враждебный next() мог только
      // что перезаписать Set.prototype.has/add, и подменённые методы не
      // должны ни пропустить мусор, ни добавить лишнее в checked.
      if (!isWhitelistedCapability(item)) return null;
      nativeApply(nativeSetAdd, checked, [item]);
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
  if (!isWhitelistedCapability(capability)) return false;
  const capabilities = snapshotCapabilities(rawCapabilities);
  // has здесь нативный: если враждебный итератор успел подменить
  // Set.prototype.has, подменённый метод не должен подтвердить capability.
  return capabilities !== null && nativeApply(nativeSetHas, capabilities, [capability]);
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
