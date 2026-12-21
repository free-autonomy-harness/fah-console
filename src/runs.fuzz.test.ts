import { describe, expect, it, vi } from 'vitest';
import { AccessDeniedError, GUEST_ACCESS, accessFor } from './access';
import type { AccessPolicy } from './access';
import type { Session } from './auth/types';
import {
  CORE_REPO,
  canOperateRepo,
  defaultBranchForRepo,
  gateRunMutation,
  loadOperatorStatus,
  loadRunsHistory,
  loadWorkflowCatalog,
  parseRepoPermission,
} from './runs';
import type { OperatorStatus, RepoPermission } from './runs';

const SESSION: Session = {
  userId: 101,
  login: 'console-operator',
  name: 'Console Operator',
  avatarUrl: null,
  accessToken: 'operator-oauth-token',
  scopes: 'read:user,public_repo,repo',
  createdAt: '2026-12-17T00:00:00.000Z',
};

function permission(overrides: Partial<RepoPermission> = {}): RepoPermission {
  return { repo: CORE_REPO, push: false, admin: false, defaultBranch: 'main', ...overrides };
}

function operator(repos: unknown, overrides: Partial<OperatorStatus> = {}): OperatorStatus {
  return {
    isOperator: true,
    defaultBranch: 'main',
    note: null,
    repos: repos as RepoPermission[],
    ...overrides,
  };
}

function json(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function text(payload: string, status = 200): Response {
  return new Response(payload, { status });
}

describe('fuzz16 runs: per-repo права не подделываются мусором', () => {
  it.each([
    ['push строкой "false"', permission({ push: 'false' as unknown as boolean })],
    ['push числом 1', permission({ push: 1 as unknown as boolean })],
    ['push объектом', permission({ push: {} as unknown as boolean })],
    ['admin строкой "true"', permission({ admin: 'true' as unknown as boolean })],
    ['admin числом -1', permission({ admin: -1 as unknown as boolean })],
  ])('%s не даёт права на repo', (_label, entry) => {
    expect(canOperateRepo(operator([entry]), CORE_REPO)).toBe(false);
    expect(gateRunMutation(accessFor(SESSION), operator([entry]), CORE_REPO, 'denied')).toEqual({
      ok: false,
      message: 'denied',
    });
  });

  it('пустой repo не получает право даже при записи "" в operator.repos', () => {
    const weird = operator([permission({ repo: '', push: true })]);
    expect(canOperateRepo(weird, '')).toBe(false);
    expect(gateRunMutation(accessFor(SESSION), weird, '', 'denied')).toEqual({
      ok: false,
      message: 'denied',
    });
  });

  it.each([
    ['path traversal', `${CORE_REPO}/../fah-work`],
    ['normalized traversal', 'free-autonomy-harness/../fah-core'],
    ['чужой owner', 'evil/fah-core'],
    ['вложенный путь', `${CORE_REPO}/actions`],
    ['верхний регистр', CORE_REPO.toUpperCase()],
    ['zero-width суффикс', `${CORE_REPO}\u200B`],
    ['пробел', `${CORE_REPO} `],
    ['unicode-двойник', 'free-autonomy-harness/fаh-core'],
    ['URL вместо имени', `https://github.com/${CORE_REPO}`],
  ])('%s не матчится на реальный core', (_label, repo) => {
    expect(canOperateRepo(operator([permission({ push: true })]), repo)).toBe(false);
    expect(gateRunMutation(accessFor(SESSION), operator([permission({ push: true })]), repo, 'denied')).toEqual({
      ok: false,
      message: 'denied',
    });
  });

  it('дубли записей: реальный push в одной из них даёт право, все read-only — нет', () => {
    expect(
      canOperateRepo(
        operator([permission({}), permission({ push: true }), permission({ admin: false })]),
        CORE_REPO,
      ),
    ).toBe(true);
    expect(
      canOperateRepo(
        operator([permission({}), permission({ admin: false }), permission({ push: false })]),
        CORE_REPO,
      ),
    ).toBe(false);
  });

  it('operator с repos не-массивом или мусорными записями → отказ, без TypeError', () => {
    for (const repos of ['x', null, undefined, 42, {}]) {
      const weird = operator(repos);
      expect(canOperateRepo(weird, CORE_REPO)).toBe(false);
      expect(defaultBranchForRepo(weird, CORE_REPO)).toBe('main');
      expect(gateRunMutation(accessFor(SESSION), weird, CORE_REPO, 'denied')).toEqual({
        ok: false,
        message: 'denied',
      });
    }
    const withNullEntry = operator([null, permission({ push: true })]);
    expect(canOperateRepo(withNullEntry, CORE_REPO)).toBe(true);
  });

  it('huge массив прав (200k) обрабатывается детерминированно', () => {
    const repos = Array.from({ length: 200_000 }, (_, index) => permission({ repo: `owner/repo-${index}` }));
    repos.push(permission({ push: true }));
    const huge = operator(repos);
    expect(canOperateRepo(huge, CORE_REPO)).toBe(true);
    expect(canOperateRepo(huge, 'owner/repo-199999')).toBe(false);
  });
});

describe('fuzz16 runs: capability-гейт writeRuns', () => {
  const push = operator([permission({ push: true })]);

  it('гость с подтверждённым per-repo правом получает AccessDeniedError(writeRuns)', () => {
    let caught: unknown = null;
    try {
      gateRunMutation(GUEST_ACCESS, push, CORE_REPO, 'denied');
    } catch (cause) {
      caught = cause;
    }
    expect(caught).toBeInstanceOf(AccessDeniedError);
    expect((caught as AccessDeniedError).capability).toBe('writeRuns');
  });

  it('per-repo отказ остаётся первым и не бросает', () => {
    expect(gateRunMutation(GUEST_ACCESS, null, CORE_REPO, 'no push')).toEqual({
      ok: false,
      message: 'no push',
    });
    expect(gateRunMutation(GUEST_ACCESS, operator([permission({})]), CORE_REPO, 'no push')).toEqual({
      ok: false,
      message: 'no push',
    });
  });

  it('мусорная access-политика при подтверждённом push → AccessDeniedError, не TypeError', () => {
    const garbage: unknown[] = [
      null,
      undefined,
      { mode: 'guest', userId: null, capabilities: [] },
      { mode: 'guest', userId: null, capabilities: new Set(['writeRuns']) },
      { mode: 'authenticated', userId: 1, capabilities: 'writeRuns' },
    ];
    for (const access of garbage) {
      expect(() => gateRunMutation(access as AccessPolicy, push, CORE_REPO, 'denied')).toThrow(
        AccessDeniedError,
      );
    }
  });

  it('authenticated с push или admin проходит, без прав — нет', () => {
    expect(gateRunMutation(accessFor(SESSION), push, CORE_REPO, 'x')).toEqual({ ok: true });
    expect(
      gateRunMutation(accessFor(SESSION), operator([permission({ admin: true })]), CORE_REPO, 'x'),
    ).toEqual({ ok: true });
    expect(gateRunMutation(accessFor(SESSION), operator([permission({})]), CORE_REPO, 'x')).toEqual({
      ok: false,
      message: 'x',
    });
  });
});

describe('fuzz16 runs: невалидные payload прав', () => {
  it.each([
    ['строка', 'oops'],
    ['массив', [1]],
    ['null', null],
    ['permissions строкой', { permissions: 'push' }],
    ['permissions массивом', { permissions: ['push'] }],
    ['push truthy', { permissions: { push: 1, admin: 'true' } }],
    ['push только строкой true', { permissions: { push: 'true' } }],
    ['proto-подобный ключ', JSON.parse('{"permissions":{"__proto__":{"push":true}}}')],
  ])('parseRepoPermission(%s) → read-only', (_label, payload) => {
    const result = parseRepoPermission(CORE_REPO, payload);
    expect(result.push).toBe(false);
    expect(result.admin).toBe(false);
    expect(result.repo).toBe(CORE_REPO);
  });

  it('parseRepoPermission: default_branch только непустая строка', () => {
    expect(parseRepoPermission(CORE_REPO, { default_branch: '' }).defaultBranch).toBe('main');
    expect(parseRepoPermission(CORE_REPO, { default_branch: 42 }).defaultBranch).toBe('main');
    expect(parseRepoPermission(CORE_REPO, { default_branch: 'develop' }).defaultBranch).toBe('develop');
  });

  it('loadOperatorStatus: дубли и пустые repo не дают лишних запросов, мусор не бросает', async () => {
    const seen: string[] = [];
    const result = await loadOperatorStatus('token', [CORE_REPO, CORE_REPO, '', CORE_REPO], {
      fetchImpl: async (input) => {
        seen.push(new URL(String(input)).pathname);
        return json({ permissions: 'push', default_branch: 42 });
      },
    });
    expect(seen).toEqual([`/repos/${CORE_REPO}`]);
    expect(result.isOperator).toBe(false);
    expect(result.repos).toEqual([
      { repo: CORE_REPO, push: false, admin: false, defaultBranch: 'main' },
    ]);
  });
});

describe('fuzz16 runs: гость только читает (GET, без Authorization)', () => {
  it('чтения гостя не шлют Authorization и не делают не-GET запросов', async () => {
    const calls: Array<{ path: string; method: string; authorization: string | null }> = [];
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      calls.push({
        path: url.pathname,
        method: init?.method ?? 'GET',
        authorization: new Headers(init?.headers).get('authorization'),
      });
      if (url.pathname === `/repos/${CORE_REPO}/contents/targets/core.yml`) {
        return text(`alias: core\nrepo: ${CORE_REPO}\n`);
      }
      if (url.pathname === `/repos/${CORE_REPO}/contents/targets/work.yml`) {
        return text('missing', 404);
      }
      if (url.pathname === `/repos/${CORE_REPO}/actions/workflows`) {
        return json({ workflows: [{ id: 101, name: 'core / dispatch', path: '.github/workflows/dispatch.yml', state: 'active' }] });
      }
      if (url.pathname === `/repos/${CORE_REPO}`) {
        return json({ permissions: { push: false }, default_branch: 'main' });
      }
      if (url.pathname === `/repos/${CORE_REPO}/actions/runs`) {
        return json({ workflow_runs: [] });
      }
      throw new Error(`unexpected URL ${url.toString()}`);
    });

    const catalog = await loadWorkflowCatalog(null, { fetchImpl });
    await loadOperatorStatus(null, [CORE_REPO], { fetchImpl });
    await loadRunsHistory(null, catalog.workflows, { fetchImpl });

    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) {
      expect(call.method).toBe('GET');
      expect(call.authorization).toBeNull();
    }
  });
});
