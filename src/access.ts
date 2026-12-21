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

const AUTHENTICATED_CAPABILITIES: ReadonlySet<ConsoleCapability> = new Set(CONSOLE_CAPABILITIES);
const GUEST_CAPABILITIES: ReadonlySet<ConsoleCapability> = new Set();

export const GUEST_ACCESS: AccessPolicy = Object.freeze({
  mode: 'guest',
  userId: null,
  capabilities: GUEST_CAPABILITIES,
});

/** Профиль должен прийти из серверной OAuth-сессии, а не из client input/storage. */
export function accessFor(session: Session | null): AccessPolicy {
  if (session === null) return GUEST_ACCESS;
  return Object.freeze({
    mode: 'authenticated' as const,
    userId: session.userId,
    capabilities: AUTHENTICATED_CAPABILITIES,
  });
}

export function hasCapability(access: AccessPolicy, capability: ConsoleCapability): boolean {
  // Подтверждённый mode сессии решает доступ, а не содержимое набора:
  // Object.freeze не защищает внутренности Set от мутации, поэтому гость
  // не получает capability даже из изменённого/подсунутого контейнера.
  if (access?.mode !== 'authenticated') return false;
  const capabilities = access.capabilities;
  if (capabilities === null || capabilities === undefined) return false;
  if (typeof capabilities.has !== 'function') return false;
  return capabilities.has(capability);
}

export class AccessDeniedError extends Error {
  readonly capability: ConsoleCapability;

  constructor(capability: ConsoleCapability) {
    super(`Действие «${capability}» недоступно гостю. Войдите через GitHub.`);
    this.name = 'AccessDeniedError';
    this.capability = capability;
  }
}

/** Единый guard для действия, а не только для видимости его кнопки. */
export function requireCapability(access: AccessPolicy, capability: ConsoleCapability): void {
  if (!hasCapability(access, capability)) throw new AccessDeniedError(capability);
}
