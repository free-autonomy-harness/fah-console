import { describe, expect, it } from 'vitest';
import { keySlotSecretName, loadKeyVaultState } from './keyVault';
import { KEY_VAULT_REPO } from './config';

// Регрессия audit9: список repo-секретов читался только первой страницей
// (`/actions/secrets?per_page=100` без page/total_count). При >100 repo-секретах
// ключи провайдера со страниц 2+ не попадали в Map `names`: слот показывался
// «не задан», keySource='none', а ротация/удаление в панели были недоступны.

const TOKEN = 'token';

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function repoSecretsPage(names: string[], totalCount: number): Response {
  return jsonResponse({
    total_count: totalCount,
    secrets: names.map((name) => ({
      name,
      created_at: '2026-01-01T00:00:00Z',
      updated_at: '2026-02-01T00:00:00Z',
    })),
  });
}

function makeFetch(options: { pages: Record<number, Response>; seen: string[] }): typeof fetch {
  return (async (input: RequestInfo | URL) => {
    const url = String(input);
    options.seen.push(url);
    if (url === `https://api.github.com/repos/${KEY_VAULT_REPO}`) {
      return jsonResponse({ permissions: { admin: true, push: true } });
    }
    if (url.startsWith(`https://api.github.com/repos/${KEY_VAULT_REPO}/actions/secrets?`)) {
      const page = Number(new URL(url).searchParams.get('page') ?? '1');
      return options.pages[page] ?? jsonResponse({ total_count: 0, secrets: [] });
    }
    if (url.startsWith(`https://api.github.com/repos/${KEY_VAULT_REPO}/actions/variables/`)) {
      return jsonResponse({ message: 'Not Found' }, 404);
    }
    if (url.startsWith(`https://api.github.com/repos/${KEY_VAULT_REPO}/actions/organization-secrets`)) {
      return jsonResponse({ total_count: 0, secrets: [] });
    }
    return jsonResponse({ message: 'Not Found' }, 404);
  }) as unknown as typeof fetch;
}

describe('audit9: repo secrets pagination', () => {
  it('ключ слота на 2-й странице (>100 repo-секретов) находится и показывается заданным', async () => {
    const firstPage = Array.from({ length: 100 }, (_, index) => `OTHER_SECRET_${index}`);
    const providerKey = keySlotSecretName(2);
    const seen: string[] = [];
    const fetchImpl = makeFetch({
      seen,
      pages: {
        1: repoSecretsPage(firstPage, 101),
        2: repoSecretsPage([providerKey], 101),
      },
    });

    const result = await loadKeyVaultState(TOKEN, 'boss', { fetchImpl });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.snapshot.keySource).toBe('numbered');
    expect(result.snapshot.effectiveSlots).toBe(2);
    expect(result.snapshot.slots[1]).toMatchObject({
      slot: 2,
      secretName: providerKey,
      set: true,
      source: 'repo',
      updatedAt: '2026-02-01T00:00:00Z',
    });
    // Страница 2 действительно запрошена (с page=2), а не только page=1.
    expect(seen.some((url) => url.includes('/actions/secrets?') && url.includes('page=2'))).toBe(true);
  });

  it('ровно 100 секретов и total_count=100 не запрашивают 2-ю страницу', async () => {
    const firstPage = Array.from({ length: 100 }, (_, index) => `OTHER_SECRET_${index}`);
    const seen: string[] = [];
    const fetchImpl = makeFetch({
      seen,
      pages: { 1: repoSecretsPage(firstPage, 100) },
    });
    const result = await loadKeyVaultState(TOKEN, 'boss', { fetchImpl });
    expect(result.ok).toBe(true);
    expect(seen.filter((url) => url.includes('/actions/secrets?')).length).toBe(1);
  });

  it('сбой на 2-й странице (500) — честная ошибка response, а не тихо усечённый список', async () => {
    const firstPage = Array.from({ length: 100 }, (_, index) => `OTHER_SECRET_${index}`);
    const seen: string[] = [];
    const fetchImpl = makeFetch({
      seen,
      pages: {
        1: repoSecretsPage(firstPage, 150),
        2: jsonResponse({ message: 'boom' }, 500),
      },
    });
    const result = await loadKeyVaultState(TOKEN, 'boss', { fetchImpl });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.kind).toBe('github');
    expect(result.status).toBe(500);
  });
});
