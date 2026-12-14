import { describe, expect, it } from 'vitest';
import { missingScopes, ownsEntry, permissionsFor, scopeList } from './permissions';
import type { Session } from './auth/types';

const session: Session = {
  userId: 42,
  login: 'octo',
  name: null,
  avatarUrl: null,
  accessToken: 'tok-1',
  scopes: 'read:user',
  createdAt: '2026-12-10T10:00:00.000Z',
};

describe('permissionsFor', () => {
  it('гость не имеет доступа к хронике', () => {
    expect(permissionsFor(null)).toEqual({
      userId: null,
      canReadChronicle: false,
      canEditChronicle: false,
    });
  });

  it('права привязаны к user id сессии', () => {
    expect(permissionsFor(session)).toEqual({
      userId: 42,
      canReadChronicle: true,
      canEditChronicle: true,
    });
  });
});

describe('ownsEntry', () => {
  it('владелец определяется по user id, а не по логину', () => {
    expect(ownsEntry(session, 42)).toBe(true);
    expect(ownsEntry(session, 43)).toBe(false);
    expect(ownsEntry(null, 42)).toBe(false);
  });
});

describe('scopeList', () => {
  it('разбивает scope по запятым как в ответе access_token', () => {
    expect(scopeList('read:user,public_repo')).toEqual(['read:user', 'public_repo']);
  });

  it('разбивает scope по пробелам как в authorize-запросе', () => {
    expect(scopeList('read:user public_repo')).toEqual(['read:user', 'public_repo']);
  });

  it('переносит смешанные разделители и отбрасывает пустые элементы', () => {
    expect(scopeList(' read:user , , public_repo repo ')).toEqual([
      'read:user',
      'public_repo',
      'repo',
    ]);
  });

  it('пустая строка даёт пустой список', () => {
    expect(scopeList('')).toEqual([]);
    expect(scopeList('  ,  ')).toEqual([]);
  });
});

describe('missingScopes', () => {
  it('пустой список, когда все scope выданы (разделители: пробелы и запятые)', () => {
    expect(missingScopes('read:user, public_repo, repo', ['repo'])).toEqual([]);
    expect(missingScopes('read:user public_repo repo', ['read:user', 'public_repo', 'repo'])).toEqual([]);
  });

  it('возвращает недостающие scope в исходном порядке', () => {
    expect(missingScopes('read:user public_repo', ['read:user', 'repo', 'public_repo', 'workflow'])).toEqual([
      'repo',
      'workflow',
    ]);
    expect(missingScopes('', ['repo'])).toEqual(['repo']);
  });
});
