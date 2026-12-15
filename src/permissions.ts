import type { Session } from './auth/types';

export interface Permissions {
  /** Чей контент открыт: null — гость. */
  userId: number | null;
  /** Личная хроника доступна только владельцу сессии. */
  canReadChronicle: boolean;
  canEditChronicle: boolean;
}

/** Права выводятся из серверно подтверждённого профиля, а не из клиентского ввода. */
export function permissionsFor(session: Session | null): Permissions {
  if (session === null) {
    return { userId: null, canReadChronicle: false, canEditChronicle: false };
  }
  return { userId: session.userId, canReadChronicle: true, canEditChronicle: true };
}

/** Владелец записи определяется по неизменяемому user id, не по логину. */
export function ownsEntry(session: Session | null, userId: number): boolean {
  return session !== null && session.userId === userId;
}

/**
 * Разбивает строку scope из OAuth-ответа GitHub (через пробел и/или запятую)
 * на список; пустые элементы отбрасываются.
 */
export function scopeList(scopes: string): string[] {
  return scopes
    .split(/[\s,]+/)
    .map((scope) => scope.trim())
    .filter((scope) => scope !== '');
}

/** Есть ли требуемый scope в выданных GitHub scopes (comma/space-separated). */
export function hasScope(scopes: string, required: string): boolean {
  return scopeList(scopes).includes(required);
}

/** Каких из требуемых scope не хватает (пустой список — всё есть). */
export function missingScopes(scopes: string, required: readonly string[]): string[] {
  const granted = new Set(scopeList(scopes));
  return required.filter((scope) => !granted.has(scope));
}
