import { describe, expect, it, vi } from 'vitest';
import { loadDashboard, parseTargetAliases } from './githubDashboard';

// Алиасы приходят из листинга каталога targets (contents API), а не из
// хардкода: GitHub отдаёт записи в своём порядке, дашборд сортирует сам.
const LISTING_ALIASES = ['fain', 'console', 'integrations', 'core'];
const SORTED_ALIASES = ['console', 'core', 'fain', 'integrations'];
const TARGETS_LISTING_PATH =
  '/repos/free-autonomy-harness/harness-core/contents/targets';

function manifest(alias: string): string {
  const repo = alias === 'fain' ? 'fain' : `harness-${alias}`;
  const live = alias === 'fain' || alias === 'console'
    ? `deployment:\n  url: https://free-autonomy-harness.github.io/${repo}/\n`
    : '';
  return `alias: ${alias}\nrepo: free-autonomy-harness/${repo}\n${live}`;
}

function targetsListing(aliases: string[]): Array<Record<string, unknown>> {
  return aliases.map((alias) => ({
    name: `${alias}.yml`,
    path: `targets/${alias}.yml`,
    type: 'file',
  }));
}

function issue(number: number, alias: string, comments = 0): Record<string, unknown> {
  return {
    number,
    title: `[${alias}] Live task ${number}`,
    state: 'open',
    labels: [{ name: `target:${alias}` }, { name: 'harness:active' }],
    html_url: `https://github.com/free-autonomy-harness/harness-core/issues/${number}`,
    updated_at: '2026-12-11T12:00:00Z',
    closed_at: null,
    comments,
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

function aliasFromIssues(url: URL): string {
  return url.searchParams.get('labels')?.replace('target:', '') ?? '';
}

function manifestAlias(url: URL): string | null {
  return /\/contents\/targets\/([a-z]+)\.yml$/.exec(url.pathname)?.[1] ?? null;
}

/** fetch-мок по умолчанию: листинг targets + манифесты + issues/comments. */
function baseFetch(
  overrides: {
    listing?: () => Response;
    manifest?: (alias: string) => Response | null;
    issues?: (alias: string) => Response;
    comments?: (issueNumber: number) => Response | null;
  } = {},
) {
  return vi.fn(async (input: RequestInfo | URL, _init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    if (url.pathname === TARGETS_LISTING_PATH) {
      return overrides.listing ? overrides.listing() : json(targetsListing(LISTING_ALIASES));
    }
    const manifestName = manifestAlias(url);
    if (manifestName !== null) {
      const response = overrides.manifest?.(manifestName) ?? text(manifest(manifestName));
      return response;
    }
    if (url.pathname.endsWith('/issues')) {
      return overrides.issues
        ? overrides.issues(aliasFromIssues(url))
        : json([]);
    }
    const commentsMatch = /\/issues\/(\d+)\/comments$/.exec(url.pathname);
    if (commentsMatch !== null) {
      const respond = overrides.comments?.(Number(commentsMatch[1]));
      if (respond !== null && respond !== undefined) return respond;
    }
    throw new Error(`unexpected URL ${url.toString()}`);
  });
}

function byAlias(
  result: Awaited<ReturnType<typeof loadDashboard>>,
  alias: string,
): Awaited<ReturnType<typeof loadDashboard>>[number] | undefined {
  return result.find((project) => project.alias === alias);
}

describe('targets listing', () => {
  it('берёт алиасы из файлов *.yml листинга, сортирует и пропускает посторонние записи', () => {
    const payload = [
      { name: 'core.yml', type: 'file' },
      { name: 'influencer.yml', type: 'file' },
      { name: 'fain.yml', type: 'file' },
      { name: 'README.md', type: 'file' },
      { name: 'legacy.yaml', type: 'file' },
      { name: 'notes.txt', type: 'file' },
      { name: 'draft.yml', type: 'dir' },
      { name: 'link.yml', type: 'symlink' },
      'not an entry',
      null,
      { name: '.yml', type: 'file' },
      { name: 'bad name.yml', type: 'file' },
      { type: 'file' },
    ];
    expect(parseTargetAliases(payload)).toEqual(['core', 'fain', 'influencer']);
  });

  it('отклоняет не-массив payload листинга', () => {
    expect(() => parseTargetAliases({ items: [] })).toThrow('array');
    expect(() => parseTargetAliases(null)).toThrow('array');
  });

  it('сбой листинга роняет весь дашборд и не делает запросов по алиасам', async () => {
    const fetchImpl = baseFetch({ listing: () => json({ message: 'Not Found' }, 404) });

    await expect(loadDashboard('token', { fetchImpl })).rejects.toThrow('404');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});

describe('GitHub dashboard loading', () => {
  it('загружает манифесты/issues по листингу targets и обогащает задачу PR/итогом только GET', async () => {
    const fetchImpl = baseFetch({
      issues: (alias) => (alias === 'fain' ? json([issue(60, 'fain', 1)]) : json([])),
      comments: (issueNumber) =>
        issueNumber === 60
          ? json([
              {
                body: '## Harness: что происходит\n\n- ✅ **[Pull request](https://github.com/free-autonomy-harness/fain/pull/44)**: done',
              },
              {
                body: '## Harness: состояние итерации\n\n- Завершено: **да ✅**\n\nСделано: Починили live feed\n\n<!-- harness-state v1 -->\n```json\n{"iteration": 3, "finished": true, "summary": "Починили live feed"}\n```',
              },
            ])
          : json([]),
    });

    const result = await loadDashboard('oauth-user-token', { fetchImpl });
    expect(result.map((project) => project.alias)).toEqual(SORTED_ALIASES);
    expect(result.every((project) => project.manifestError === null)).toBe(true);
    expect(result.every((project) => project.issuesError === null)).toBe(true);
    expect(byAlias(result, 'fain')?.tasks[0]).toMatchObject({
      number: 60,
      state: 'active',
      prNumber: 44,
      prUrl: 'https://github.com/free-autonomy-harness/fain/pull/44',
      summary: 'Починили live feed',
      detailsError: null,
    });
    expect(byAlias(result, 'console')?.project?.liveUrl).toBe(
      'https://free-autonomy-harness.github.io/harness-console/',
    );
    expect(byAlias(result, 'integrations')?.project?.liveUrl).toBeNull();
    // листинг + 4 манифеста + 4 issues + 1 comments
    expect(fetchImpl).toHaveBeenCalledTimes(10);
    for (const [input, init] of fetchImpl.mock.calls) {
      expect(String(input)).not.toContain('oauth-user-token');
      expect(init?.method).toBe('GET');
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer oauth-user-token');
      expect(urlLabels(input)).not.toBe('target:wrong');
    }
  });

  it('показывает новые leaf-проекты из листинга без правки кода консоли', async () => {
    const fetchImpl = baseFetch({
      listing: () => json(targetsListing([...LISTING_ALIASES, 'influencer'])),
    });

    const result = await loadDashboard('token', { fetchImpl });
    expect(result.map((project) => project.alias)).toEqual([
      'console',
      'core',
      'fain',
      'influencer',
      'integrations',
    ]);
    expect(byAlias(result, 'influencer')?.manifestError).toBeNull();
    expect(byAlias(result, 'influencer')?.tasks).toEqual([]);
  });

  it('изолирует 401/403/404/network по карточкам и сохраняет остальные проекты', async () => {
    const fetchImpl = baseFetch({
      manifest: (alias) => {
        if (alias === 'console') return text('denied', 401);
        if (alias === 'integrations') return text('missing', 404);
        return null;
      },
      issues: (alias) => {
        if (alias === 'fain') return json({ message: 'rate limited' }, 403);
        if (alias === 'core') throw new TypeError('network down');
        return json([]);
      },
    });

    const result = await loadDashboard('token', { fetchImpl });
    expect(byAlias(result, 'fain')?.project?.alias).toBe('fain');
    expect(byAlias(result, 'fain')?.issuesError).toContain('403');
    expect(byAlias(result, 'console')?.manifestError).toContain('401');
    expect(byAlias(result, 'console')?.issuesError).toBeNull();
    expect(byAlias(result, 'integrations')?.manifestError).toContain('404');
    expect(byAlias(result, 'integrations')?.issuesError).toBeNull();
    expect(byAlias(result, 'core')?.project?.alias).toBe('core');
    expect(byAlias(result, 'core')?.issuesError).toContain('недоступен');
    expect(byAlias(result, 'console')?.project).toBeNull();
    expect(byAlias(result, 'integrations')?.project).toBeNull();
  });

  it('превращает malformed YAML/JSON в error state, а не в rejected page load', async () => {
    const fetchImpl = baseFetch({
      manifest: (alias) => (alias === 'fain' ? text('alias: [broken\nrepo: owner/repo') : null),
      issues: (alias) => (alias === 'fain' ? json({ unexpected: true }) : json([])),
    });

    await expect(loadDashboard('token', { fetchImpl })).resolves.toHaveLength(4);
    const result = await loadDashboard('token', { fetchImpl });
    expect(byAlias(result, 'fain')?.manifestError).toContain('неожиданные данные');
    expect(byAlias(result, 'fain')?.issuesError).toContain('неожиданные данные');
    expect(byAlias(result, 'console')?.manifestError).toBeNull();
    expect(byAlias(result, 'console')?.issuesError).toBeNull();
  });

  it('сохраняет issue при частичном отказе comments и показывает details error', async () => {
    const fetchImpl = baseFetch({
      issues: (alias) => (alias === 'console' ? json([issue(63, 'console', 2)]) : json([])),
      comments: (issueNumber) => (issueNumber === 63 ? json({ message: 'forbidden' }, 403) : null),
    });

    const result = await loadDashboard('token', { fetchImpl });
    expect(byAlias(result, 'console')?.issuesError).toBeNull();
    expect(byAlias(result, 'console')?.tasks).toHaveLength(1);
    expect(byAlias(result, 'console')?.tasks[0]?.number).toBe(63);
    expect(byAlias(result, 'console')?.tasks[0]?.detailsError).toContain('403');
  });

  it('не делает comments request при comments=0', async () => {
    const fetchImpl = baseFetch({
      issues: (alias) => (alias === 'core' ? json([issue(15, 'core')]) : json([])),
    });

    const result = await loadDashboard('token', { fetchImpl });
    expect(byAlias(result, 'core')?.tasks[0]?.number).toBe(15);
    // листинг + 4 манифеста + 4 issues
    expect(fetchImpl).toHaveBeenCalledTimes(9);
  });
});

function urlLabels(input: RequestInfo | URL): string | null {
  return new URL(String(input)).searchParams.get('labels');
}
