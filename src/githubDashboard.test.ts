import { describe, expect, it, vi } from 'vitest';
import {
  COMMENTS_CONCURRENCY,
  DashboardRequestError,
  clearDashboardCommentsCache,
  createCommentsCache,
  createTaskQueue,
  dashboardErrorMessage,
  isUnauthorizedError,
  loadDashboard,
  parseTargetAliases,
} from './githubDashboard';

// Алиасы приходят из листинга каталога targets (contents API), а не из
// хардкода: GitHub отдаёт записи в своём порядке, дашборд сортирует сам.
const LISTING_ALIASES = ['fain', 'console', 'integrations', 'core'];
const SORTED_ALIASES = ['console', 'core', 'fain', 'integrations'];
const TARGETS_LISTING_PATH =
  '/repos/free-autonomy-harness/fah-core/contents/targets';

function manifest(alias: string): string {
  const repo = alias === 'fain' ? 'fain' : `fah-${alias}`;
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

function issue(
  number: number,
  alias: string,
  comments = 0,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    number,
    title: `[${alias}] Live task ${number}`,
    state: 'open',
    labels: [{ name: `target:${alias}` }, { name: 'harness:active' }],
    html_url: `https://github.com/free-autonomy-harness/fah-core/issues/${number}`,
    updated_at: '2026-12-11T12:00:00Z',
    closed_at: null,
    comments,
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
                // Автор — бот harness: PR-ссылка без state-маркера
                // принимается только от доверенного автора.
                user: { login: 'free-autonomy-harness-bot[bot]' },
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
      'https://free-autonomy-harness.github.io/fah-console/',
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

  it('неизвестный статус API показывает generic-текст и не роняет остальные проекты', async () => {
    const fetchImpl = baseFetch({
      issues: (alias) => (alias === 'core' ? json({ message: 'server error' }, 500) : json([])),
    });

    const result = await loadDashboard('token', { fetchImpl });
    expect(byAlias(result, 'core')?.issuesError).toContain('500');
    expect(byAlias(result, 'core')?.issuesError).toContain('Остальные проекты загружаются независимо');
    expect(byAlias(result, 'fain')?.issuesError).toBeNull();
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

describe('comments: очередь, кеш и ошибки разбора', () => {
  it('очередь ограничивает число одновременных задач', async () => {
    const queue = createTaskQueue(2);
    let active = 0;
    let maxActive = 0;
    const tasks = Array.from({ length: 7 }, (_, index) =>
      queue(async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise((resolve) => setTimeout(resolve, 5));
        active -= 1;
        return index;
      }),
    );
    expect(await Promise.all(tasks)).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(maxActive).toBe(2);
  });

  it('очередь соблюдает FIFO: задачи стартуют в порядке постановки', async () => {
    const queue = createTaskQueue(2);
    const started: number[] = [];
    await Promise.all(
      Array.from({ length: 8 }, (_, index) =>
        queue(async () => {
          started.push(index);
          await new Promise((resolve) => setTimeout(resolve, 1));
        }),
      ),
    );
    expect(started).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
  });

  it('дашборд держит не больше 4 одновременных запросов комментариев', async () => {
    // P4-контракт: дефолт очереди комментариев — ровно 4, и loadDashboard
    // действительно прогоняет комментарии через эту общую очередь.
    expect(COMMENTS_CONCURRENCY).toBe(4);
    const issueCount = 9;
    let started = 0;
    let active = 0;
    let maxActive = 0;
    const releases: Array<() => void> = [];
    const fetchImpl = vi.fn(async (input: RequestInfo | URL): Promise<Response> => {
      const url = new URL(String(input));
      if (url.pathname === TARGETS_LISTING_PATH) return json(targetsListing(['core']));
      if (manifestAlias(url) !== null) return text(manifest('core'));
      if (url.pathname.endsWith('/issues')) {
        return json(
          Array.from({ length: issueCount }, (_, index) => issue(100 + index, 'core', 1)),
        );
      }
      if (/\/issues\/\d+\/comments$/.test(url.pathname)) {
        started += 1;
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise<void>((resolve) => {
          releases.push(() => {
            active -= 1;
            resolve();
          });
        });
        return json([]);
      }
      throw new Error(`unexpected URL ${url.toString()}`);
    });

    const loading = loadDashboard('token', { fetchImpl });
    await vi.waitFor(() => expect(started).toBe(COMMENTS_CONCURRENCY));
    expect(maxActive).toBe(COMMENTS_CONCURRENCY);
    // Каждое освобождение слота запускает ровно следующую задачу, не больше.
    while (started < issueCount) {
      const before = started;
      releases.shift()!();
      await vi.waitFor(() => expect(started).toBe(before + 1));
      expect(maxActive).toBe(COMMENTS_CONCURRENCY);
    }
    while (releases.length > 0) releases.shift()!();
    await loading;
    expect(maxActive).toBe(COMMENTS_CONCURRENCY);
  });

  it('общая очередь FIFO-4 ограничивает конкурентность суммарно по всем проектам', async () => {
    // Очередь создаётся одна на вызов loadDashboard: 3 проекта по 3 задачи не
    // должны давать 9 параллельных запросов (или отдельную очередь на проект).
    const aliases = ['core', 'console', 'fain'];
    const issuesPerProject = 3;
    const total = aliases.length * issuesPerProject;
    let started = 0;
    let active = 0;
    let maxActive = 0;
    const releases: Array<() => void> = [];
    const fetchImpl = vi.fn(async (input: RequestInfo | URL): Promise<Response> => {
      const url = new URL(String(input));
      if (url.pathname === TARGETS_LISTING_PATH) return json(targetsListing(aliases));
      const manifestName = manifestAlias(url);
      if (manifestName !== null) return text(manifest(manifestName));
      if (url.pathname.endsWith('/issues')) {
        const alias = aliasFromIssues(url);
        const offset = aliases.indexOf(alias) * 100;
        return json(
          Array.from({ length: issuesPerProject }, (_, index) =>
            issue(offset + index + 1, alias, 1),
          ),
        );
      }
      if (/\/issues\/\d+\/comments$/.test(url.pathname)) {
        started += 1;
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise<void>((resolve) => {
          releases.push(() => {
            active -= 1;
            resolve();
          });
        });
        return json([]);
      }
      throw new Error(`unexpected URL ${url.toString()}`);
    });

    // Явный кеш: общий кеш модуля не должен подменять запросы соседних тестов.
    const loading = loadDashboard('token', { fetchImpl, commentsCache: createCommentsCache() });
    await vi.waitFor(() => expect(started).toBe(COMMENTS_CONCURRENCY));
    expect(maxActive).toBe(COMMENTS_CONCURRENCY);
    // Каждое освобождение слота запускает ровно следующую задачу из общей очереди.
    while (started < total) {
      const before = started;
      await vi.waitFor(() => expect(releases.length).toBeGreaterThan(0));
      releases.shift()!();
      await vi.waitFor(() => expect(started).toBe(before + 1));
      expect(maxActive).toBe(COMMENTS_CONCURRENCY);
    }
    while (releases.length > 0) releases.shift()!();
    await loading;
    expect(started).toBe(total);
    expect(maxActive).toBe(COMMENTS_CONCURRENCY);
  });

  it('синхронное исключение задачи не занимает слот навсегда', async () => {
    const queue = createTaskQueue(1);
    await expect(
      queue((): Promise<never> => {
        throw new Error('sync boom');
      }),
    ).rejects.toThrow('sync boom');
    await expect(queue(async () => 'ok')).resolves.toBe('ok');
  });

  it('асинхронный отказ задачи тоже освобождает слот для следующей', async () => {
    const queue = createTaskQueue(1);
    await expect(
      queue(async () => {
        throw new Error('async boom');
      }),
    ).rejects.toThrow('async boom');
    await expect(queue(async () => 'ok')).resolves.toBe('ok');
  });

  it('отказ загрузки комментариев освобождает слот: остальные карточки догружаются в FIFO', async () => {
    const issueCount = 6;
    const started: number[] = [];
    const fetchImpl = baseFetch({
      issues: (alias) =>
        alias === 'core'
          ? json(Array.from({ length: issueCount }, (_, index) => issue(300 + index, 'core', 1)))
          : json([]),
      comments: (issueNumber) => {
        started.push(issueNumber);
        return issueNumber < 304
          ? json({ message: 'Bad credentials' }, 401)
          : json([
              {
                user: { login: 'free-autonomy-harness-bot[bot]' },
                body: 'Сделано: ok',
              },
            ]);
      },
    });

    const result = await loadDashboard('token', { fetchImpl });
    const tasks = byAlias(result, 'core')?.tasks ?? [];
    expect(tasks).toHaveLength(issueCount);
    // Очередь FIFO: комментарии стартуют ровно в порядке постановки карточек,
    // несмотря на отказы первых задач.
    expect(started).toEqual(tasks.map((task) => task.number));
    expect(
      tasks
        .filter((task) => task.detailsError?.includes('401'))
        .map((task) => task.number)
        .sort((left, right) => left - right),
    ).toEqual([300, 301, 302, 303]);
    expect(
      tasks
        .filter((task) => task.summary === 'ok')
        .map((task) => task.number)
        .sort((left, right) => left - right),
    ).toEqual([304, 305]);
  });

  it('кеш комментариев валиден по updated_at: без изменений issue в API не ходим', async () => {
    const cache = createCommentsCache();
    let commentCalls = 0;
    let updatedAt = '2026-12-11T12:00:00Z';
    const fetchImpl = baseFetch({
      issues: (alias) =>
        alias === 'core'
          ? json([issue(15, 'core', 1, { updated_at: updatedAt })])
          : json([]),
      comments: () => {
        commentCalls += 1;
        return json([
          {
            user: { login: 'free-autonomy-harness-bot[bot]' },
            body: 'Сделано: итог из кеша',
          },
        ]);
      },
    });

    await loadDashboard('token', { fetchImpl, commentsCache: cache });
    await loadDashboard('token', { fetchImpl, commentsCache: cache });
    expect(commentCalls).toBe(1);

    updatedAt = '2026-12-12T09:00:00Z';
    const refreshed = await loadDashboard('token', { fetchImpl, commentsCache: cache });
    expect(commentCalls).toBe(2);
    expect(byAlias(refreshed, 'core')?.tasks[0]?.summary).toBe('итог из кеша');
  });

  it('кеш по updated_at точечный: изменение одной issue не сбрасывает кеш другой', async () => {
    const cache = createCommentsCache();
    const calls: number[] = [];
    let updated15 = '2026-12-11T12:00:00Z';
    const fetchImpl = baseFetch({
      issues: (alias) =>
        alias === 'core'
          ? json([
              issue(15, 'core', 1, { updated_at: updated15 }),
              issue(16, 'core', 1, { updated_at: '2026-12-11T12:00:00Z' }),
            ])
          : json([]),
      comments: (issueNumber) => {
        calls.push(issueNumber);
        return json([
          {
            user: { login: 'free-autonomy-harness-bot[bot]' },
            body: `Сделано: итог ${issueNumber}`,
          },
        ]);
      },
    });

    await loadDashboard('token', { fetchImpl, commentsCache: cache });
    expect(calls.sort((left, right) => left - right)).toEqual([15, 16]);

    // Обновилась только #15: #16 обязан остаться на кеше.
    updated15 = '2026-12-12T09:00:00Z';
    const refreshed = await loadDashboard('token', { fetchImpl, commentsCache: cache });
    expect(calls.sort((left, right) => left - right)).toEqual([15, 15, 16]);
    expect(byAlias(refreshed, 'core')?.tasks.map((task) => task.summary)).toEqual([
      'итог 15',
      'итог 16',
    ]);
  });

  it('кеш комментариев ключуется по issue и очищается clear()', () => {
    const cache = createCommentsCache();
    const updatedAt = '2026-12-11T12:00:00Z';
    cache.set(1, updatedAt, [{ body: 'issue 1' }]);
    expect(cache.get(1, updatedAt)).toEqual([{ body: 'issue 1' }]);
    // Тот же updated_at у другого issue не отдаёт чужие комментарии.
    expect(cache.get(2, updatedAt)).toBeNull();
    expect(cache.get(1, '2026-12-12T00:00:00Z')).toBeNull();
    cache.clear();
    expect(cache.get(1, updatedAt)).toBeNull();
  });

  it('сбой загрузки комментариев не кешируется: следующий запуск перечитывает', async () => {
    const cache = createCommentsCache();
    let commentCalls = 0;
    const fetchImpl = baseFetch({
      issues: (alias) => (alias === 'core' ? json([issue(15, 'core', 1)]) : json([])),
      comments: () => {
        commentCalls += 1;
        return commentCalls === 1
          ? json({ message: 'boom' }, 500)
          : json([
              {
                user: { login: 'free-autonomy-harness-bot[bot]' },
                body: 'Сделано: recovered',
              },
            ]);
      },
    });

    const failed = await loadDashboard('token', { fetchImpl, commentsCache: cache });
    expect(byAlias(failed, 'core')?.tasks[0]?.detailsError).toContain('500');
    const recovered = await loadDashboard('token', { fetchImpl, commentsCache: cache });
    expect(commentCalls).toBe(2);
    expect(byAlias(recovered, 'core')?.tasks[0]?.summary).toBe('recovered');
  });

  it('общий кеш переиспользуется между загрузками и сбрасывается clearDashboardCommentsCache', async () => {
    clearDashboardCommentsCache();
    let commentCalls = 0;
    const fetchImpl = baseFetch({
      // Уникальный номер issue: общий кеш модуля не должен пересекаться с другими тестами.
      issues: (alias) => (alias === 'core' ? json([issue(777, 'core', 1)]) : json([])),
      comments: () => {
        commentCalls += 1;
        return json([
          {
            user: { login: 'free-autonomy-harness-bot[bot]' },
            body: 'Сделано: shared',
          },
        ]);
      },
    });

    await loadDashboard('token', { fetchImpl });
    await loadDashboard('token', { fetchImpl });
    expect(commentCalls).toBe(1);
    clearDashboardCommentsCache();
    await loadDashboard('token', { fetchImpl });
    expect(commentCalls).toBe(2);
  });

  it('битый кеш комментариев не ломает карточку: перечитывает из API и кеширует ответ', async () => {
    const cache = createCommentsCache();
    let commentCalls = 0;
    const fetchImpl = baseFetch({
      issues: (alias) => (alias === 'core' ? json([issue(15, 'core', 1)]) : json([])),
      comments: () => {
        commentCalls += 1;
        return json([
          {
            user: { login: 'free-autonomy-harness-bot[bot]' },
            body: 'Сделано: итог из API',
          },
        ]);
      },
    });
    // В кеше не-массив: extractTaskDetails бросит, и карточка обязана
    // перечитать комментарии из API, а не показать ошибку.
    cache.set(15, '2026-12-11T12:00:00Z', { broken: true } as unknown as readonly unknown[]);

    const result = await loadDashboard('token', { fetchImpl, commentsCache: cache });
    expect(commentCalls).toBe(1);
    expect(byAlias(result, 'core')?.tasks[0]?.summary).toBe('итог из API');
    expect(byAlias(result, 'core')?.tasks[0]?.detailsError).toBeNull();

    await loadDashboard('token', { fetchImpl, commentsCache: cache });
    expect(commentCalls).toBe(1);
  });

  it('parse-ошибка JSON сохраняет cause.message, а не только generic-текст', async () => {
    const fetchImpl = baseFetch({
      issues: (alias) =>
        alias === 'fain' ? new Response('{oops', { status: 200 }) : json([]),
    });

    const result = await loadDashboard('token', { fetchImpl });
    const error = byAlias(result, 'fain')?.issuesError ?? '';
    expect(error).toContain('некорректный JSON');
    expect(error).toMatch(/некорректный JSON: .+/);
  });

  it('сетевая ошибка сохраняет cause.message, а не только общий текст', async () => {
    const fetchImpl = baseFetch({
      issues: () => {
        throw new TypeError('network down');
      },
    });

    const result = await loadDashboard('token', { fetchImpl });
    expect(byAlias(result, 'fain')?.issuesError).toContain('недоступен: network down');
  });

  it('ошибка чтения текста ответа сохраняет cause.message', async () => {
    const broken = new Response('ok');
    broken.text = () => Promise.reject(new Error('stream broke'));
    const fetchImpl = baseFetch({
      manifest: (alias) => (alias === 'fain' ? broken : null),
    });

    const result = await loadDashboard('token', { fetchImpl });
    expect(byAlias(result, 'fain')?.manifestError).toContain(
      'Не удалось прочитать ответ GitHub: stream broke',
    );
  });

  it('abort сигнала отклоняет загрузку как AbortError, а не ошибку карточки', async () => {
    const controller = new AbortController();
    const fetchImpl = baseFetch({
      issues: () => {
        controller.abort();
        throw new DOMException('Aborted', 'AbortError');
      },
    });

    await expect(
      loadDashboard('token', { fetchImpl, signal: controller.signal }),
    ).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('уже отменённый signal не делает ни одного запроса', async () => {
    const fetchImpl = baseFetch();
    const controller = new AbortController();
    controller.abort();

    await expect(
      loadDashboard('token', { fetchImpl, signal: controller.signal }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('401 помечается как мёртвая сессия, остальные ошибки — нет', async () => {
    const unauthorized = baseFetch({
      listing: () => json({ message: 'Bad credentials' }, 401),
    });
    const error = await loadDashboard('token', { fetchImpl: unauthorized }).catch(
      (cause: unknown) => cause,
    );
    expect(isUnauthorizedError(error)).toBe(true);
    expect(dashboardErrorMessage(error)).toContain('401');

    const forbidden = baseFetch({
      listing: () => json({ message: 'nope' }, 403),
    });
    const other = await loadDashboard('token', { fetchImpl: forbidden }).catch(
      (cause: unknown) => cause,
    );
    expect(isUnauthorizedError(other)).toBe(false);
  });

  it('зависший fetch листинга отменяется таймаутом и даёт понятную ошибку', async () => {
    const hangingFetch = ((_input: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        expect(init?.signal).toBeInstanceOf(AbortSignal);
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
      })) as typeof fetch;
    const error = await loadDashboard('token', {
      fetchImpl: hangingFetch,
      timeoutMs: 5,
    }).catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(DashboardRequestError);
    expect((error as Error).message).toMatch(/не ответил за 5 мс/);
    expect(isUnauthorizedError(error)).toBe(false);
  });

  it('зависший fetch issues отменяется таймаутом в карточке, остальные проекты живы', async () => {
    const base = baseFetch();
    const timedOutFetch = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith('/issues') && aliasFromIssues(url) === 'fain') {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
        });
      }
      return base(input, init);
    }) as typeof fetch;
    const result = await loadDashboard('token', {
      fetchImpl: timedOutFetch,
      timeoutMs: 5,
      commentsCache: createCommentsCache(),
    });
    expect(byAlias(result, 'fain')?.issuesError).toMatch(/не ответил за 5 мс/);
    expect(byAlias(result, 'core')?.issuesError).toBeNull();
  });

  it('зависшее тело ответа (text/json) отменяется тем же таймаутом', async () => {
    const hangingBodyFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const hang = <T>(_value: T): Promise<T> =>
        new Promise<T>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
        });
      if (url.pathname === TARGETS_LISTING_PATH) {
        return {
          ok: true,
          status: 200,
          json: () => hang(undefined),
          text: () => hang(''),
        } as unknown as Response;
      }
      if (manifestAlias(url) !== null) return text(manifest(manifestAlias(url)!));
      if (url.pathname.endsWith('/issues')) {
        return {
          ok: true,
          status: 200,
          json: () => hang(undefined),
          text: () => hang(''),
        } as unknown as Response;
      }
      return json([]);
    }) as unknown as typeof fetch;
    const listingError = await loadDashboard('token', {
      fetchImpl: hangingBodyFetch,
      timeoutMs: 5,
    }).catch((cause: unknown) => cause);
    expect(listingError).toBeInstanceOf(DashboardRequestError);
    expect((listingError as Error).message).toMatch(/не ответил за 5 мс/);

    const issuesOnlyHanging = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname === TARGETS_LISTING_PATH) return json(targetsListing(['fain']));
      if (manifestAlias(url) !== null) return text(manifest('fain'));
      return {
        ok: true,
        status: 200,
        json: () =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
          }),
        text: () => Promise.resolve(''),
      } as unknown as Response;
    }) as unknown as typeof fetch;
    const result = await loadDashboard('token', {
      fetchImpl: issuesOnlyHanging,
      timeoutMs: 5,
    });
    expect(byAlias(result, 'fain')?.issuesError).toMatch(/не ответил за 5 мс/);
  });

  it('внешний AbortSignal отменяет зависший fetch как AbortError, а не таймаут', async () => {
    const controller = new AbortController();
    const hangingFetch = ((_input: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
      })) as typeof fetch;
    const promise = loadDashboard('token', {
      fetchImpl: hangingFetch,
      signal: controller.signal,
      timeoutMs: 10_000,
    });
    controller.abort(new DOMException('aborted by unmount', 'AbortError'));
    await expect(promise).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('isUnauthorizedError узнаёт только 401-ошибку дашборда и ничего больше', () => {
    // Единый предикат выхода из сессии: 401 дашборда — да, любой другой
    // статус/тип/обрывок без статуса — нет (иначе гость или сетевая ошибка
    // выкидывали бы пользователя из залогиненного состояния).
    expect(isUnauthorizedError(new DashboardRequestError('сессия мертва', 401))).toBe(true);
    expect(isUnauthorizedError(new DashboardRequestError('нет прав', 403))).toBe(false);
    expect(isUnauthorizedError(new DashboardRequestError('без статуса'))).toBe(false);
    expect(isUnauthorizedError(new Error('401'))).toBe(false);
    expect(isUnauthorizedError(new DOMException('Aborted', 'AbortError'))).toBe(false);
    expect(isUnauthorizedError('401')).toBe(false);
    expect(isUnauthorizedError(null)).toBe(false);
    expect(isUnauthorizedError(undefined)).toBe(false);
  });
});

function urlLabels(input: RequestInfo | URL): string | null {
  return new URL(String(input)).searchParams.get('labels');
}
