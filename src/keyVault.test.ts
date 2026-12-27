import { beforeAll, describe, expect, it, vi } from 'vitest';
import sodium from 'libsodium-wrappers';
import {
  ACTIONS_ADMIN_SCOPE,
  buildKeyAuditBody,
  createKeyAuditComment,
  describeKeyAction,
  effectiveSlotCount,
  hasScope,
  isOperatorLogin,
  isProviderSecretName,
  isScopePermissionFailure,
  KEY_SLOTS_VARIABLE,
  keySlotSecretName,
  loadKeyVaultState,
  maskIfAllowed,
  MAX_KEY_SLOTS,
  normalizeSecretName,
  parseSlotCount,
  performKeyAction,
  validateSecretName,
  validateSecretValue,
  validateSlotNumber,
} from './keyVault';
import { sealToBase64 } from './keySealing';
import { KEY_AUDIT_ISSUE_NUMBER, KEY_VAULT_REPO } from './config';

const TOKEN = 'test-oauth-token';

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function textResponse(text: string, status = 200): Response {
  return new Response(text, { status, headers: { 'Content-Type': 'text/plain' } });
}

function repoResponse(admin: boolean): Response {
  return jsonResponse({
    permissions: { admin, push: admin, pull: true },
  });
}

function secretsListResponse(names: Array<{ name: string; updated_at?: string }>): Response {
  return jsonResponse({
    total_count: names.length,
    secrets: names.map((entry) => ({
      name: entry.name,
      created_at: '2026-01-01T00:00:00Z',
      updated_at: entry.updated_at ?? '2026-01-02T00:00:00Z',
    })),
  });
}

function orgSecretsListResponse(names: Array<{ name: string; updated_at?: string }>): Response {
  return jsonResponse({
    total_count: names.length,
    secrets: names.map((entry) => ({
      name: entry.name,
      created_at: '2026-01-01T00:00:00Z',
      updated_at: entry.updated_at ?? '2026-01-02T00:00:00Z',
    })),
  });
}

/** Одиночное имя ключа без номера слота, собирается из частей как в src/keyVault.ts. */
const SINGLE_KEY_NAME = ['N', 'VIDIA'].join('') + '_' + ['API', 'KEY'].join('_');

/** Ответы роутера: [url-substring, method?] → ответ. */
type Route = { match: string; method?: string; exact?: boolean; respond: () => Response };

function routerFetch(routes: Route[]) {
  const calls: Array<{ url: string; method: string; body?: string; headers: Record<string, string> }> = [];
  const sorted = [...routes].sort((a, b) => b.match.length - a.match.length);
  const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    const headers = (init?.headers ?? {}) as Record<string, string>;
    calls.push({ url, method, body: typeof init?.body === 'string' ? init.body : undefined, headers });
    for (const route of sorted) {
      const pathMatches = route.exact ? url === route.match : url.includes(route.match);
      if (pathMatches && (route.method === undefined || route.method === method)) {
        return route.respond();
      }
    }
    throw new Error(`unexpected request: ${method} ${url}`);
  });
  return { fetchImpl: fetchImpl as unknown as typeof fetch, calls };
}

let testPublicKeyBase64 = '';

const publicKeyRoute = (): Route => ({
  match: '/actions/secrets/public-key',
  respond: () => jsonResponse({ key_id: 'key-id-1', key: testPublicKeyBase64 }),
});

beforeAll(async () => {
  await sodium.ready;
  testPublicKeyBase64 = sodium.to_base64(
    sodium.crypto_box_keypair().publicKey,
    sodium.base64_variants.ORIGINAL,
  );
});

const auditRoute = (result: { status: number; body?: unknown } = { status: 201 }): Route => ({
  match: `/issues/${KEY_AUDIT_ISSUE_NUMBER}/comments`,
  method: 'POST',
  respond: () =>
    result.status < 300
      ? jsonResponse(
          result.body ?? { html_url: `https://github.com/${KEY_VAULT_REPO}/issues/${KEY_AUDIT_ISSUE_NUMBER}#issuecomment-1` },
          result.status,
        )
      : jsonResponse({ message: 'Forbidden' }, result.status),
});

describe('isScopePermissionFailure (403 → нужен scope repo)', () => {
  it('true только для permission/403', () => {
    expect(isScopePermissionFailure({ kind: 'permission', status: 403 })).toBe(true);
    expect(isScopePermissionFailure({ kind: 'permission' })).toBe(true);
    expect(isScopePermissionFailure({ kind: 'permission', status: 401 })).toBe(false);
    expect(isScopePermissionFailure({ kind: 'github', status: 403 })).toBe(false);
    expect(isScopePermissionFailure({ kind: 'validation' })).toBe(false);
    expect(isScopePermissionFailure({ kind: 'network' })).toBe(false);
  });

  it('rotate: 403 на public-key даёт permission-сбой, проходящий isScopePermissionFailure', async () => {
    const { fetchImpl } = routerFetch([
      { match: '/actions/secrets/public-key', respond: () => jsonResponse({ message: 'Forbidden' }, 403) },
    ]);
    const result = await performKeyAction(TOKEN, 'octo', { kind: 'rotate', secretName: keySlotSecretName(1), value: 'x'.repeat(10) }, { fetchImpl });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.kind).toBe('permission');
      expect(isScopePermissionFailure(result)).toBe(true);
      expect(result.message).toContain('repo');
      expect(result.steps).toEqual([]);
    }
  });
});

describe('сборка имён и валидация', () => {
  it('строит имена слотов из частей без литерала в исходнике', () => {
    expect(keySlotSecretName(1)).toBe(['N', 'VIDIA'].join('') + '_' + ['API', 'KEY'].join('_') + '_1');
    expect(keySlotSecretName(12)).toMatch(/_12$/);
  });

  it('parseSlotCount принимает только целые в границах', () => {
    expect(parseSlotCount('3')).toBe(3);
    expect(parseSlotCount(' 2 ')).toBe(2);
    expect(parseSlotCount('0')).toBeNull();
    expect(parseSlotCount('13')).toBeNull();
    expect(parseSlotCount('2.5')).toBeNull();
    expect(parseSlotCount('abc')).toBeNull();
    expect(parseSlotCount('')).toBeNull();
    expect(MAX_KEY_SLOTS).toBeGreaterThanOrEqual(12);
  });

  it('validateSlotNumber отклоняет нецелые и вне границ', () => {
    expect(validateSlotNumber(1)).toBeNull();
    expect(validateSlotNumber(0)).not.toBeNull();
    expect(validateSlotNumber(1.5)).not.toBeNull();
  });

  it('validateSecretName нормализует и проверяет формат', () => {
    expect(normalizeSecretName('  my_key_1 ')).toBe('MY_KEY_1');
    expect(validateSecretName('MY_KEY_1')).toBeNull();
    expect(validateSecretName('1KEY')).not.toBeNull();
    expect(validateSecretName('KEY-NAME')).not.toBeNull();
    expect(validateSecretName('GITHUB_TOKEN_X')).not.toBeNull();
    expect(validateSecretName('')).not.toBeNull();
  });

  it('validateSecretValue отвергает пустое, с пробелами и слишком длинное', () => {
    expect(validateSecretValue('abc123')).toBeNull();
    expect(validateSecretValue('')).not.toBeNull();
    expect(validateSecretValue('has space')).not.toBeNull();
    expect(validateSecretValue('x'.repeat(257))).not.toBeNull();
  });

  it('isOperatorLogin: пустой allowlist = любой admin репозитория', () => {
    expect(isOperatorLogin('anyone', [])).toBe(true);
    expect(isOperatorLogin('alice', ['alice'])).toBe(true);
    expect(isOperatorLogin('mallory', ['alice'])).toBe(false);
  });

  it('hasScope разбирает список scope через пробел и смешанные разделители', () => {
    expect(hasScope('read:user public_repo repo', 'repo')).toBe(true);
    expect(hasScope('read:user, public_repo repo', 'repo')).toBe(true);
    expect(hasScope('read:user public_repo', 'repo')).toBe(false);
    expect(hasScope('', 'repo')).toBe(false);
  });

  it('hasScope разбирает список scope через запятую', () => {
    expect(hasScope('read:user, public_repo, repo', ACTIONS_ADMIN_SCOPE)).toBe(true);
    expect(hasScope('read:user public_repo', ACTIONS_ADMIN_SCOPE)).toBe(false);
    expect(hasScope('', ACTIONS_ADMIN_SCOPE)).toBe(false);
  });
});

describe('maskIfAllowed', () => {
  it('возвращает null, если значение недоступно (секреты GitHub)', () => {
    expect(maskIfAllowed(null)).toBeNull();
  });
  it('возвращает null для коротких значений', () => {
    expect(maskIfAllowed('short')).toBeNull();
  });
  it('маскирует первые/последние 3 символа только для читаемых полей', () => {
    expect(maskIfAllowed('abcdefghij')).toBe('abc…hij');
  });
});

describe('isProviderSecretName', () => {
  it('true только для одиночного имени ключа и имён слотов провайдера', () => {
    expect(isProviderSecretName(SINGLE_KEY_NAME)).toBe(true);
    expect(isProviderSecretName(SINGLE_KEY_NAME.toLowerCase())).toBe(true);
    expect(isProviderSecretName(keySlotSecretName(3))).toBe(true);
    expect(isProviderSecretName('DATABASE_URL')).toBe(false);
    expect(isProviderSecretName('OTHER_API_KEY_1')).toBe(false);
  });
});

describe('effectiveSlotCount', () => {
  it('одна формула отображения: max(declared ?? MIN, detected, MIN)', () => {
    expect(effectiveSlotCount(null, 0)).toBe(1);
    expect(effectiveSlotCount(3, 0)).toBe(3);
    expect(effectiveSlotCount(2, 5)).toBe(5);
    expect(effectiveSlotCount(null, 4)).toBe(4);
  });
});

describe('loadKeyVaultState', () => {
  it('не-admin получает ok со скрытым блоком и без обращения к секретам', async () => {
    const { fetchImpl, calls } = routerFetch([{ match: `https://api.github.com/repos/${KEY_VAULT_REPO}`, exact: true, respond: () => repoResponse(false) }]);
    const result = await loadKeyVaultState(TOKEN, 'user', { fetchImpl });
    expect(result).toEqual({
      ok: true,
      snapshot: {
        isAdmin: false,
        slotCount: null,
        slotCountRaw: null,
        slots: [],
        extraSecrets: [],
        keySource: 'none',
        orgSecretNamesAll: [],
        orgProviderSecretNames: [],
        orgSecretsUnavailable: false,
        // Формула отображения та же, что у admin; без данных она даёт MIN_KEY_SLOTS.
        effectiveSlots: 1,
      },
    });
    expect(calls).toHaveLength(1);
  });

  it('admin: слоты заданы/нет, количество из HARNESS_KEY_SLOTS, без значений', async () => {
    const first = keySlotSecretName(1);
    const third = keySlotSecretName(3);
    const { fetchImpl } = routerFetch([
      { match: `https://api.github.com/repos/${KEY_VAULT_REPO}`, exact: true, respond: () => repoResponse(true) },
      {
        match: '/actions/secrets',
        method: 'GET',
        respond: () => secretsListResponse([{ name: first, updated_at: '2026-02-01T10:00:00Z' }, { name: third }]),
      },
      {
        match: `/actions/variables/${KEY_SLOTS_VARIABLE}`,
        respond: () => jsonResponse({ name: KEY_SLOTS_VARIABLE, value: '3' }),
      },
    ]);
    const result = await loadKeyVaultState(TOKEN, 'boss', { fetchImpl });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.snapshot.isAdmin).toBe(true);
    expect(result.snapshot.slotCount).toBe(3);
    expect(result.snapshot.slots.map((slot) => [slot.slot, slot.set])).toEqual([
      [1, true],
      [2, false],
      [3, true],
    ]);
    expect(result.snapshot.slots.every((slot) => slot.mask === null)).toBe(true);
    expect(result.snapshot.slots[0]?.updatedAt).toBe('2026-02-01T10:00:00Z');
  });

  it('отсутствующая переменная даёт slotCount=null и минимум один слот', async () => {
    const { fetchImpl } = routerFetch([
      { match: `https://api.github.com/repos/${KEY_VAULT_REPO}`, exact: true, respond: () => repoResponse(true) },
      { match: '/actions/secrets', method: 'GET', respond: () => secretsListResponse([]) },
      {
        match: `/actions/variables/${KEY_SLOTS_VARIABLE}`,
        respond: () => jsonResponse({ message: 'Not Found' }, 404),
      },
    ]);
    const result = await loadKeyVaultState(TOKEN, 'boss', { fetchImpl });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.snapshot.slotCount).toBeNull();
    expect(result.snapshot.slots).toHaveLength(1);
  });

  it('существующий слот за пределами переменной расширяет таблицу', async () => {
    const fifth = keySlotSecretName(5);
    const { fetchImpl } = routerFetch([
      { match: `https://api.github.com/repos/${KEY_VAULT_REPO}`, exact: true, respond: () => repoResponse(true) },
      { match: '/actions/secrets', method: 'GET', respond: () => secretsListResponse([{ name: fifth }]) },
      {
        match: `/actions/variables/${KEY_SLOTS_VARIABLE}`,
        respond: () => jsonResponse({ name: KEY_SLOTS_VARIABLE, value: '2' }),
      },
    ]);
    const result = await loadKeyVaultState(TOKEN, 'boss', { fetchImpl });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.snapshot.slots.map((slot) => slot.slot)).toEqual([1, 2, 3, 4, 5]);
    expect(result.snapshot.slots[4]?.set).toBe(true);
  });

  it('403 на список секретов возвращает permission-ошибку без ложного успеха', async () => {
    const { fetchImpl } = routerFetch([
      { match: `https://api.github.com/repos/${KEY_VAULT_REPO}`, exact: true, respond: () => repoResponse(true) },
      { match: '/actions/secrets', method: 'GET', respond: () => jsonResponse({ message: 'Resource not accessible' }, 403) },
    ]);
    const result = await loadKeyVaultState(TOKEN, 'boss', { fetchImpl });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.kind).toBe('permission');
    expect(result.isAdmin).toBe(true);
    expect(result.message).toContain('403');
  });

  it('некорректный JSON списка секретов даёт response-ошибку', async () => {
    const { fetchImpl } = routerFetch([
      { match: `https://api.github.com/repos/${KEY_VAULT_REPO}`, exact: true, respond: () => repoResponse(true) },
      { match: '/actions/secrets', method: 'GET', respond: () => textResponse('<html>oops</html>') },
    ]);
    const result = await loadKeyVaultState(TOKEN, 'boss', { fetchImpl });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.kind).toBe('response');
  });

  it('org-only: одиночный ключ из org-секретов показывается слотом 1', async () => {
    const { fetchImpl } = routerFetch([
      { match: `https://api.github.com/repos/${KEY_VAULT_REPO}`, exact: true, respond: () => repoResponse(true) },
      { match: '/actions/secrets', method: 'GET', respond: () => secretsListResponse([]) },
      {
        match: '/actions/organization-secrets',
        method: 'GET',
        respond: () => orgSecretsListResponse([{ name: SINGLE_KEY_NAME }]),
      },
      {
        match: `/actions/variables/${KEY_SLOTS_VARIABLE}`,
        respond: () => jsonResponse({ message: 'Not Found' }, 404),
      },
    ]);
    const result = await loadKeyVaultState(TOKEN, 'boss', { fetchImpl });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // Переменной нет: один слот по умолчанию, одиночный org-ключ его заполняет.
    expect(result.snapshot.slotCount).toBeNull();
    expect(result.snapshot.keySource).toBe('single');
    expect(result.snapshot.effectiveSlots).toBe(1);
    expect(result.snapshot.orgSecretNamesAll).toEqual([SINGLE_KEY_NAME]);
    expect(result.snapshot.orgProviderSecretNames).toEqual([SINGLE_KEY_NAME]);
    expect(result.snapshot.orgSecretsUnavailable).toBe(false);
    expect(result.snapshot.slots).toHaveLength(1);
    expect(result.snapshot.slots[0]).toMatchObject({
      slot: 1,
      secretName: SINGLE_KEY_NAME,
      set: true,
      source: 'org',
    });
  });

  it('org single + repo numbered: у нумерованного слота приоритет', async () => {
    const first = keySlotSecretName(1);
    const { fetchImpl } = routerFetch([
      { match: `https://api.github.com/repos/${KEY_VAULT_REPO}`, exact: true, respond: () => repoResponse(true) },
      { match: '/actions/secrets', method: 'GET', respond: () => secretsListResponse([{ name: first }]) },
      {
        match: '/actions/organization-secrets',
        method: 'GET',
        respond: () => orgSecretsListResponse([{ name: SINGLE_KEY_NAME }]),
      },
      {
        match: `/actions/variables/${KEY_SLOTS_VARIABLE}`,
        respond: () => jsonResponse({ message: 'Not Found' }, 404),
      },
    ]);
    const result = await loadKeyVaultState(TOKEN, 'boss', { fetchImpl });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.snapshot.keySource).toBe('numbered');
    expect(result.snapshot.slots[0]).toMatchObject({
      slot: 1,
      secretName: first,
      set: true,
      source: 'repo',
    });
  });

  it('organization-secrets 403: таблица рендерится, org помечены недоступными', async () => {
    const first = keySlotSecretName(1);
    const { fetchImpl } = routerFetch([
      { match: `https://api.github.com/repos/${KEY_VAULT_REPO}`, exact: true, respond: () => repoResponse(true) },
      { match: '/actions/secrets', method: 'GET', respond: () => secretsListResponse([{ name: first }]) },
      {
        match: '/actions/organization-secrets',
        method: 'GET',
        respond: () => jsonResponse({ message: 'Resource not accessible' }, 403),
      },
      {
        match: `/actions/variables/${KEY_SLOTS_VARIABLE}`,
        respond: () => jsonResponse({ message: 'Not Found' }, 404),
      },
    ]);
    const result = await loadKeyVaultState(TOKEN, 'boss', { fetchImpl });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.snapshot.orgSecretsUnavailable).toBe(true);
    expect(result.snapshot.orgSecretNamesAll).toEqual([]);
    expect(result.snapshot.orgProviderSecretNames).toEqual([]);
    expect(result.snapshot.slots).toHaveLength(1);
    expect(result.snapshot.slots[0]).toMatchObject({ set: true, source: 'repo' });
  });

  it('organization-secrets network error: таблица рендерится, org помечены недоступными', async () => {
    const first = keySlotSecretName(1);
    const { fetchImpl } = routerFetch([
      { match: `https://api.github.com/repos/${KEY_VAULT_REPO}`, exact: true, respond: () => repoResponse(true) },
      { match: '/actions/secrets', method: 'GET', respond: () => secretsListResponse([{ name: first }]) },
      {
        match: '/actions/organization-secrets',
        method: 'GET',
        respond: () => { throw new TypeError('fetch failed'); },
      },
      {
        match: `/actions/variables/${KEY_SLOTS_VARIABLE}`,
        respond: () => jsonResponse({ message: 'Not Found' }, 404),
      },
    ]);
    const result = await loadKeyVaultState(TOKEN, 'boss', { fetchImpl });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.snapshot.orgSecretsUnavailable).toBe(true);
    expect(result.snapshot.orgSecretNamesAll).toEqual([]);
    expect(result.snapshot.slots).toHaveLength(1);
    expect(result.snapshot.slots[0]).toMatchObject({ set: true, source: 'repo' });
  });

  it('repo-only regression: слоты и источник repo как раньше', async () => {
    const second = keySlotSecretName(2);
    const { fetchImpl } = routerFetch([
      { match: `https://api.github.com/repos/${KEY_VAULT_REPO}`, exact: true, respond: () => repoResponse(true) },
      { match: '/actions/secrets', method: 'GET', respond: () => secretsListResponse([{ name: second }]) },
      { match: '/actions/organization-secrets', method: 'GET', respond: () => orgSecretsListResponse([]) },
      {
        match: `/actions/variables/${KEY_SLOTS_VARIABLE}`,
        respond: () => jsonResponse({ name: KEY_SLOTS_VARIABLE, value: '2' }),
      },
    ]);
    const result = await loadKeyVaultState(TOKEN, 'boss', { fetchImpl });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.snapshot.keySource).toBe('numbered');
    expect(result.snapshot.orgSecretNamesAll).toEqual([]);
    expect(result.snapshot.orgProviderSecretNames).toEqual([]);
    expect(result.snapshot.orgSecretsUnavailable).toBe(false);
    expect(result.snapshot.effectiveSlots).toBe(2);
    expect(result.snapshot.slots.map((slot) => [slot.slot, slot.set, slot.source])).toEqual([
      [1, false, null],
      [2, true, 'repo'],
    ]);
  });

  it('org: неключевые имена остаются в orgSecretNamesAll, бейдж считает только ключи провайдера', async () => {
    const third = keySlotSecretName(3);
    const { fetchImpl } = routerFetch([
      { match: `https://api.github.com/repos/${KEY_VAULT_REPO}`, exact: true, respond: () => repoResponse(true) },
      { match: '/actions/secrets', method: 'GET', respond: () => secretsListResponse([]) },
      {
        match: '/actions/organization-secrets',
        method: 'GET',
        respond: () =>
          orgSecretsListResponse([
            { name: SINGLE_KEY_NAME },
            { name: 'DATABASE_URL' },
            { name: third },
          ]),
      },
      {
        match: `/actions/variables/${KEY_SLOTS_VARIABLE}`,
        respond: () => jsonResponse({ message: 'Not Found' }, 404),
      },
    ]);
    const result = await loadKeyVaultState(TOKEN, 'boss', { fetchImpl });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // В модели — все имена org-секретов (честная диагностика)…
    expect(result.snapshot.orgSecretNamesAll).toEqual([SINGLE_KEY_NAME, 'DATABASE_URL', third]);
    // …а бейдж и таблица считают только ключи провайдера.
    expect(result.snapshot.orgProviderSecretNames).toEqual([SINGLE_KEY_NAME, third]);
    expect(result.snapshot.effectiveSlots).toBe(3);
    expect(result.snapshot.slots.map((slot) => [slot.slot, slot.set, slot.source])).toEqual([
      [1, true, 'org'],
      [2, false, null],
      [3, true, 'org'],
    ]);
  });

  it('org secrets > 100: читает все страницы по total_count', async () => {
    const secondPageKey = keySlotSecretName(7);
    const firstPage = Array.from({ length: 100 }, (_, index) => ({ name: `OTHER_SECRET_${index}` }));
    const { fetchImpl, calls } = routerFetch([
      { match: `https://api.github.com/repos/${KEY_VAULT_REPO}`, exact: true, respond: () => repoResponse(true) },
      { match: '/actions/secrets', method: 'GET', respond: () => secretsListResponse([]) },
      {
        match: '/actions/organization-secrets?per_page=100&page=2',
        method: 'GET',
        respond: () =>
          jsonResponse({ total_count: 101, secrets: [{ name: secondPageKey, updated_at: '2026-02-01T00:00:00Z' }] }),
      },
      {
        match: '/actions/organization-secrets',
        method: 'GET',
        respond: () => jsonResponse({ total_count: 101, secrets: firstPage }),
      },
      {
        match: `/actions/variables/${KEY_SLOTS_VARIABLE}`,
        respond: () => jsonResponse({ message: 'Not Found' }, 404),
      },
    ]);
    const result = await loadKeyVaultState(TOKEN, 'boss', { fetchImpl });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.snapshot.orgSecretNamesAll).toHaveLength(101);
    expect(result.snapshot.orgProviderSecretNames).toEqual([secondPageKey]);
    expect(result.snapshot.orgSecretsUnavailable).toBe(false);
    // Ключ со второй страницы не теряется: он попадает в таблицу слотов.
    expect(result.snapshot.effectiveSlots).toBe(7);
    expect(result.snapshot.slots[6]).toMatchObject({ slot: 7, set: true, source: 'org' });
    const orgPages = calls
      .filter((call) => call.url.includes('/organization-secrets'))
      .map((call) => new URL(call.url).searchParams.get('page'));
    expect(orgPages).toEqual(['1', '2']);
  });

  it('org secrets: вторая страница не запрашивается, если total_count <= 100', async () => {
    const { fetchImpl, calls } = routerFetch([
      { match: `https://api.github.com/repos/${KEY_VAULT_REPO}`, exact: true, respond: () => repoResponse(true) },
      { match: '/actions/secrets', method: 'GET', respond: () => secretsListResponse([]) },
      {
        match: '/actions/organization-secrets',
        method: 'GET',
        respond: () => orgSecretsListResponse([{ name: SINGLE_KEY_NAME }, { name: 'DATABASE_URL' }]),
      },
      {
        match: `/actions/variables/${KEY_SLOTS_VARIABLE}`,
        respond: () => jsonResponse({ message: 'Not Found' }, 404),
      },
    ]);
    const result = await loadKeyVaultState(TOKEN, 'boss', { fetchImpl });
    expect(result.ok).toBe(true);
    const orgCalls = calls.filter((call) => call.url.includes('/organization-secrets'));
    expect(orgCalls).toHaveLength(1);
    expect(new URL(orgCalls[0]?.url ?? '').searchParams.get('page')).toBe('1');
  });

  it('сбой второй страницы org secrets: прочитанное сохраняется, ставится флаг недоступности', async () => {
    const firstPage = Array.from({ length: 100 }, (_, index) => ({ name: `OTHER_SECRET_${index}` }));
    const { fetchImpl } = routerFetch([
      { match: `https://api.github.com/repos/${KEY_VAULT_REPO}`, exact: true, respond: () => repoResponse(true) },
      { match: '/actions/secrets', method: 'GET', respond: () => secretsListResponse([]) },
      {
        match: '/actions/organization-secrets?per_page=100&page=2',
        method: 'GET',
        respond: () => jsonResponse({ message: 'Resource not accessible' }, 403),
      },
      {
        match: '/actions/organization-secrets',
        method: 'GET',
        respond: () => jsonResponse({ total_count: 101, secrets: firstPage }),
      },
      {
        match: `/actions/variables/${KEY_SLOTS_VARIABLE}`,
        respond: () => jsonResponse({ message: 'Not Found' }, 404),
      },
    ]);
    const result = await loadKeyVaultState(TOKEN, 'boss', { fetchImpl });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.snapshot.orgSecretsUnavailable).toBe(true);
    expect(result.snapshot.orgSecretNamesAll).toHaveLength(100);
    expect(result.snapshot.effectiveSlots).toBe(1);
  });
});

describe('performKeyAction', () => {
  it('add: PUT с key_id и ciphertext, без открытого значения; audit создан', async () => {
    const secretName = keySlotSecretName(1);
    const { fetchImpl, calls } = routerFetch([
      publicKeyRoute(),
      { match: `/actions/secrets/${secretName}`, method: 'PUT', respond: () => new Response(null, { status: 201 }) },
      auditRoute(),
    ]);
    const result = await performKeyAction(TOKEN, 'boss', { kind: 'add', slot: 1, value: 'super-secret-value-123' }, { fetchImpl });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.complete).toBe(true);
    expect(result.audit.ok).toBe(true);
    const put = calls.find((call) => call.method === 'PUT');
    expect(put).toBeDefined();
    const body = JSON.parse(put?.body ?? '{}') as Record<string, unknown>;
    expect(body.key_id).toBe('key-id-1');
    expect(typeof body.encrypted_value).toBe('string');
    expect(put?.body).not.toContain('super-secret-value-123');
    expect(JSON.stringify(calls)).not.toContain('super-secret-value-123');
    const audit = calls.find((call) => call.url.includes(`/issues/${KEY_AUDIT_ISSUE_NUMBER}/comments`));
    expect(audit?.body).toContain('add');
    expect(audit?.body).toContain(secretName);
    expect(audit?.body).toContain('@boss');
    expect(audit?.body).not.toContain('super-secret-value-123');
  });

  it('add: 403 на public-key → permission, записей и audit нет', async () => {
    const secretName = keySlotSecretName(2);
    const { fetchImpl, calls } = routerFetch([
      { match: '/actions/secrets/public-key', respond: () => jsonResponse({ message: 'Forbidden' }, 403) },
      auditRoute(),
    ]);
    const result = await performKeyAction(TOKEN, 'boss', { kind: 'add', slot: 2, value: 'value-123' }, { fetchImpl });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.kind).toBe('permission');
    expect(result.message).toContain('403');
    expect(calls.some((call) => call.url.includes(secretName))).toBe(false);
    expect(calls.some((call) => call.url.includes('comments'))).toBe(false);
  });

  it('rotate: заменяет значение существующего секрета', async () => {
    const name = keySlotSecretName(4);
    const { fetchImpl, calls } = routerFetch([
      publicKeyRoute(),
      { match: `/actions/secrets/${name}`, method: 'PUT', respond: () => new Response(null, { status: 204 }) },
      auditRoute(),
    ]);
    const result = await performKeyAction(TOKEN, 'boss', { kind: 'rotate', secretName: name, value: 'rotated-value-9' }, { fetchImpl });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.complete).toBe(true);
    expect(calls.some((call) => call.method === 'PUT' && call.url.includes(name))).toBe(true);
  });

  it('rename: создаёт новый секрет и удаляет старый; audit фиксирует оба шага', async () => {
    const from = keySlotSecretName(6);
    const to = keySlotSecretName(7);
    const { fetchImpl, calls } = routerFetch([
      publicKeyRoute(),
      { match: `/actions/secrets/${to}`, method: 'PUT', respond: () => new Response(null, { status: 201 }) },
      { match: `/actions/secrets/${from}`, method: 'DELETE', respond: () => new Response(null, { status: 204 }) },
      auditRoute(),
    ]);
    const result = await performKeyAction(TOKEN, 'boss', { kind: 'rename', fromName: from, toName: to, value: 'rename-value-1' }, { fetchImpl });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.complete).toBe(true);
    expect(result.steps).toHaveLength(2);
    const audit = calls.find((call) => call.url.includes('comments'));
    expect(audit?.body).toContain(from);
    expect(audit?.body).toContain(to);
  });

  it('rename: сбой удаления старого секрета — частичный результат, не «успех целиком»', async () => {
    const from = keySlotSecretName(8);
    const to = keySlotSecretName(9);
    const { fetchImpl } = routerFetch([
      publicKeyRoute(),
      { match: `/actions/secrets/${to}`, method: 'PUT', respond: () => new Response(null, { status: 201 }) },
      { match: `/actions/secrets/${from}`, method: 'DELETE', respond: () => jsonResponse({ message: 'Forbidden' }, 403) },
      auditRoute(),
    ]);
    const result = await performKeyAction(TOKEN, 'boss', { kind: 'rename', fromName: from, toName: to, value: 'rename-value-2' }, { fetchImpl });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.complete).toBe(false);
    expect(result.message).toContain('частично');
    expect(result.steps[1]?.ok).toBe(false);
  });

  it('delete: 404 считается «уже отсутствует», а не ошибкой', async () => {
    const name = keySlotSecretName(10);
    const { fetchImpl } = routerFetch([
      { match: `/actions/secrets/${name}`, method: 'DELETE', respond: () => jsonResponse({ message: 'Not Found' }, 404) },
      auditRoute(),
    ]);
    const result = await performKeyAction(TOKEN, 'boss', { kind: 'delete', secretName: name }, { fetchImpl });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.complete).toBe(true);
    expect(result.message).toContain('отсутствует');
  });

  it('slots: существующая переменная обновляется через PATCH', async () => {
    const { fetchImpl, calls } = routerFetch([
      { match: `/actions/variables/${KEY_SLOTS_VARIABLE}`, method: 'PATCH', respond: () => new Response(null, { status: 204 }) },
      auditRoute(),
    ]);
    const result = await performKeyAction(TOKEN, 'boss', { kind: 'slots', count: 5, previous: 3 }, { fetchImpl });
    expect(result.ok).toBe(true);
    const patch = calls.find((call) => call.method === 'PATCH');
    expect(JSON.parse(patch?.body ?? '{}')).toEqual({ name: KEY_SLOTS_VARIABLE, value: '5' });
    expect(calls.every((call) => call.method !== 'POST' || !call.url.endsWith('/actions/variables'))).toBe(true);
  });

  it('slots: 404 на PATCH создаёт переменную через POST', async () => {
    const { fetchImpl, calls } = routerFetch([
      { match: `/actions/variables/${KEY_SLOTS_VARIABLE}`, method: 'PATCH', respond: () => jsonResponse({ message: 'Not Found' }, 404) },
      { match: '/actions/variables', method: 'POST', respond: () => new Response(null, { status: 201 }) },
      auditRoute(),
    ]);
    const result = await performKeyAction(TOKEN, 'boss', { kind: 'slots', count: 4, previous: null }, { fetchImpl });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.message).toContain('4');
    expect(calls.some((call) => call.method === 'POST' && call.url.endsWith('/actions/variables'))).toBe(true);
  });

  it('slots: 403 на PATCH — permission, POST и audit не вызываются', async () => {
    const { fetchImpl, calls } = routerFetch([
      { match: `/actions/variables/${KEY_SLOTS_VARIABLE}`, method: 'PATCH', respond: () => jsonResponse({ message: 'Forbidden' }, 403) },
      { match: '/actions/variables', method: 'POST', respond: () => new Response(null, { status: 201 }) },
      auditRoute(),
    ]);
    const result = await performKeyAction(TOKEN, 'boss', { kind: 'slots', count: 4, previous: 3 }, { fetchImpl });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.kind).toBe('permission');
    expect(calls.some((call) => call.method === 'POST')).toBe(false);
    expect(calls.some((call) => call.url.includes('comments'))).toBe(false);
  });

  it('валидация: пустое значение не доходит до сети', async () => {
    const fetchImpl = vi.fn();
    const result = await performKeyAction(TOKEN, 'boss', { kind: 'add', slot: 1, value: '' }, { fetchImpl: fetchImpl as unknown as typeof fetch });
    expect(result.ok).toBe(false);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('audit 403 после успешной записи: действие применено, audit отмечен с ошибкой', async () => {
    const name = keySlotSecretName(11);
    const { fetchImpl } = routerFetch([
      publicKeyRoute(),
      { match: `/actions/secrets/${name}`, method: 'PUT', respond: () => new Response(null, { status: 201 }) },
      auditRoute({ status: 403 }),
    ]);
    const result = await performKeyAction(TOKEN, 'boss', { kind: 'add', slot: 11, value: 'some-value-1' }, { fetchImpl });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.audit.ok).toBe(false);
    if (result.audit.ok) return;
    expect(result.audit.message).toContain('403');
  });
});

describe('audit и подтверждение', () => {
  const auditEntry = {
    action: 'rotate',
    repository: KEY_VAULT_REPO,
    target: keySlotSecretName(1),
    actor: '@boss',
    time: '2026-12-11T00:00:00.000Z',
    result: 'значение заменено (HTTP 204)',
  };

  it('createKeyAuditComment: канонический URL дневника проходит как есть', async () => {
    const url = `https://github.com/${KEY_VAULT_REPO}/issues/${KEY_AUDIT_ISSUE_NUMBER}#issuecomment-1`;
    const { fetchImpl } = routerFetch([auditRoute({ status: 201, body: { html_url: url } })]);
    const result = await createKeyAuditComment(TOKEN, auditEntry, { fetchImpl });
    expect(result).toEqual({ ok: true, commentUrl: url });
  });

  it.each([
    ['javascript-scheme', 'javascript:alert(1)'],
    ['http вместо https', `http://github.com/${KEY_VAULT_REPO}/issues/${KEY_AUDIT_ISSUE_NUMBER}#issuecomment-1`],
    ['чужой host', `https://evil.example/${KEY_VAULT_REPO}/issues/${KEY_AUDIT_ISSUE_NUMBER}#issuecomment-1`],
    ['чужой репозиторий', `https://github.com/other-owner/other-repo/issues/${KEY_AUDIT_ISSUE_NUMBER}#issuecomment-1`],
    ['чужой номер issue', `https://github.com/${KEY_VAULT_REPO}/issues/16#issuecomment-1`],
    ['не фрагмент комментария', `https://github.com/${KEY_VAULT_REPO}/issues/${KEY_AUDIT_ISSUE_NUMBER}`],
    ['битый id комментария', `https://github.com/${KEY_VAULT_REPO}/issues/${KEY_AUDIT_ISSUE_NUMBER}#issuecomment-x`],
    ['query в ссылке', `https://github.com/${KEY_VAULT_REPO}/issues/${KEY_AUDIT_ISSUE_NUMBER}?x=1#issuecomment-1`],
    ['userinfo в URL', `https://user:pass@github.com/${KEY_VAULT_REPO}/issues/${KEY_AUDIT_ISSUE_NUMBER}#issuecomment-1`],
    ['битый URL', 'not a url'],
  ])('createKeyAuditComment: невалидный html_url (%s) → fail-closed response', async (_label, commentUrl) => {
    const { fetchImpl } = routerFetch([
      auditRoute({ status: 201, body: { html_url: commentUrl } }),
    ]);
    const result = await createKeyAuditComment(TOKEN, auditEntry, { fetchImpl });
    expect(result).toMatchObject({ ok: false, kind: 'response' });
    expect(result).not.toHaveProperty('commentUrl');
  });

  it('buildKeyAuditBody содержит действие, репозиторий, цель, actor и время — без значений', () => {
    const body = buildKeyAuditBody({
      action: 'rotate',
      repository: KEY_VAULT_REPO,
      target: keySlotSecretName(1),
      actor: '@boss',
      time: '2026-12-11T00:00:00.000Z',
      result: 'значение заменено (HTTP 204)',
    });
    expect(body).toContain('rotate');
    expect(body).toContain(KEY_VAULT_REPO);
    expect(body).toContain(keySlotSecretName(1));
    expect(body).toContain('@boss');
    expect(body).toContain('2026-12-11T00:00:00.000Z');
  });

  it('describeKeyAction не включает введённое значение ни в одну строку', () => {
    const secretValue = 'super-secret-value-xyz';
    for (const input of [
      { kind: 'add', slot: 1, value: secretValue } as const,
      { kind: 'rotate', secretName: keySlotSecretName(1), value: secretValue } as const,
      { kind: 'rename', fromName: keySlotSecretName(1), toName: keySlotSecretName(2), value: secretValue } as const,
      { kind: 'delete', secretName: keySlotSecretName(1) } as const,
      { kind: 'slots', count: 3, previous: 2 } as const,
    ]) {
      const { lines, headline } = describeKeyAction(input, 'boss');
      expect([headline, ...lines].join('\n')).not.toContain(secretValue);
    }
  });
});

describe('таймаут apiRequest (fetchTimeout)', () => {
  /** fetch, который висит до abort по signal (как в webFlow.test.ts / oauth.test.ts). */
  const hangingFetch = ((_input: RequestInfo | URL, init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
    })) as typeof fetch;

  it('зависший GitHub API отменяется таймаутом: network-сбой с явным сообщением, а не вечное ожидание', async () => {
    const result = await loadKeyVaultState(TOKEN, 'boss', { fetchImpl: hangingFetch, timeoutMs: 5 });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.kind).toBe('network');
    expect(result.message).toContain('5 мс');
    expect(result.isAdmin).toBeNull();
  });

  it('реализация fetch, отклоняющая DOMException AbortError на таймауте, всё равно даёт network-сбой с сообщением о таймауте', async () => {
    const abortErrorFetch = ((_input: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('The operation was aborted.', 'AbortError')));
      })) as typeof fetch;
    const state = await loadKeyVaultState(TOKEN, 'boss', { fetchImpl: abortErrorFetch, timeoutMs: 5 });
    expect(state.ok).toBe(false);
    if (state.ok) return;
    expect(state.kind).toBe('network');
    expect(state.message).toContain('5 мс');
    expect(state.isAdmin).toBeNull();

    const action = await performKeyAction(
      TOKEN,
      'boss',
      { kind: 'add', slot: 1, value: 'super-secret-value-123' },
      { fetchImpl: abortErrorFetch, timeoutMs: 5 },
    );
    expect(action.ok).toBe(false);
    if (action.ok) return;
    expect(action.kind).toBe('network');
    expect(action.message).toContain('5 мс');
    expect(action.steps).toEqual([]);
  });

  it('таймаут на чтении тела ответа: отклонение AbortError тоже даёт network-сбой с сообщением о таймауте', async () => {
    const abortingBodyFetch = ((_input: RequestInfo | URL, init?: RequestInit) =>
      Promise.resolve({
        ok: true,
        status: 200,
        text: () =>
          new Promise<string>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
          }),
      } as unknown as Response)) as typeof fetch;
    const result = await loadKeyVaultState(TOKEN, 'boss', {
      fetchImpl: abortingBodyFetch,
      timeoutMs: 5,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.kind).toBe('network');
    expect(result.message).toContain('5 мс');
  });

  it('невалидный updated_at секрета из GitHub не попадает в snapshot (updatedAt=null)', async () => {
    const first = keySlotSecretName(1);
    const { fetchImpl } = routerFetch([
      { match: `https://api.github.com/repos/${KEY_VAULT_REPO}`, exact: true, respond: () => repoResponse(true) },
      {
        match: '/actions/secrets',
        method: 'GET',
        respond: () => secretsListResponse([{ name: first, updated_at: 'not-a-date' }]),
      },
      {
        match: `/actions/variables/${KEY_SLOTS_VARIABLE}`,
        respond: () => jsonResponse({ name: KEY_SLOTS_VARIABLE, value: '1' }),
      },
    ]);
    const result = await loadKeyVaultState(TOKEN, 'boss', { fetchImpl });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.snapshot.slots[0]?.updatedAt).toBeNull();
  });

  it('таймаут в performKeyAction превращается в network-сбой без audit-шага', async () => {
    const result = await performKeyAction(
      TOKEN,
      'boss',
      { kind: 'add', slot: 1, value: 'super-secret-value-123' },
      { fetchImpl: hangingFetch, timeoutMs: 5 },
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.kind).toBe('network');
    expect(result.message).toContain('5 мс');
    expect(result.steps).toEqual([]);
    expect(result.message).not.toContain('super-secret-value-123');
  });

  it('каждый запрос получает составной AbortSignal от fetchSignal', async () => {
    const seenSignals: Array<AbortSignal | null | undefined> = [];
    const { fetchImpl } = routerFetch([
      {
        match: `https://api.github.com/repos/${KEY_VAULT_REPO}`,
        exact: true,
        respond: () => repoResponse(false),
      },
    ]);
    const wrapped = (async (input: RequestInfo | URL, init?: RequestInit) => {
      seenSignals.push(init?.signal);
      return fetchImpl(input as string, init);
    }) as typeof fetch;
    const result = await loadKeyVaultState(TOKEN, 'user', { fetchImpl: wrapped });
    expect(result.ok).toBe(true);
    expect(seenSignals).toHaveLength(1);
    expect(seenSignals[0]).toBeInstanceOf(AbortSignal);
  });

  it('таймаут на чтении тела ответа (response.text() зависает) даёт network-сбой с явным сообщением', async () => {
    const hangingBodyFetch = ((_input: RequestInfo | URL, init?: RequestInit) =>
      Promise.resolve({
        ok: true,
        status: 200,
        text: () =>
          new Promise<string>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
          }),
      } as unknown as Response)) as typeof fetch;

    const result = await loadKeyVaultState(TOKEN, 'boss', {
      fetchImpl: hangingBodyFetch,
      timeoutMs: 5,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.kind).toBe('network');
    expect(result.message).toContain('5 мс');
    expect(result.isAdmin).toBeNull();
  });

  it('внешний сигнал отмены по-прежнему пробрасывается (AbortError, не network)', async () => {
    const controller = new AbortController();
    const promise = loadKeyVaultState(TOKEN, 'boss', {
      fetchImpl: hangingFetch,
      signal: controller.signal,
    });
    controller.abort(new DOMException('aborted by user', 'AbortError'));
    await expect(promise).rejects.toMatchObject({ name: 'AbortError' });
  });
});

describe('sealToBase64', () => {
  it('sealed box открывается исходной парой ключей и не содержит открытый текст', async () => {
    await sodium.ready;
    const keyPair = sodium.crypto_box_keypair();
    const publicKeyBase64 = sodium.to_base64(keyPair.publicKey, sodium.base64_variants.ORIGINAL);
    const plaintext = 'plain-secret-value-42';
    const sealed = await sealToBase64(plaintext, publicKeyBase64);
    expect(sealed).not.toContain(plaintext);
    const opened = sodium.crypto_box_seal_open(
      sodium.from_base64(sealed, sodium.base64_variants.ORIGINAL),
      keyPair.publicKey,
      keyPair.privateKey,
    );
    expect(sodium.to_string(opened)).toBe(plaintext);
  });
});
