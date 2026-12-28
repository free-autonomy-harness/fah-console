import { describe, expect, it, vi } from 'vitest';
import { GUEST_ACCESS } from './access';
import type { Session } from './auth/types';
import { CORE_REPO } from './config';
import {
  GITHUB_API_URL,
  LABELS_PER_PAGE,
  MAX_ISSUE_LABEL_LENGTH,
  MAX_ISSUE_LABELS,
  MAX_ISSUE_TITLE_LENGTH,
  MAX_LABEL_PAGES,
  REPO_SLUG_PATTERN,
  buildCreateIssuePayload,
  buildIssueLabels,
  createIssue,
  isIssueSubmissionLocked,
  loadRepositoryLabels,
  nextLabelsPageUrl,
  normalizeLabels,
  targetLabel,
  validateIssueDraft,
} from './issueTasks';
import type { IssueDraft } from './issueTasks';

const SESSION: Session = {
  userId: 101,
  login: 'console-operator',
  name: 'Console Operator',
  avatarUrl: null,
  accessToken: 'operator-oauth-token',
  scopes: 'read:user,public_repo,repo',
  createdAt: '2026-12-17T00:00:00.000Z',
};

const OTHER_REPO = 'free-autonomy-harness/fain';

const validDraft: IssueDraft = {
  repo: CORE_REPO,
  title: '  Console: форма issue  ',
  body: 'Контекст и ожидаемый результат.',
  labels: ['console', 'p6'],
};

function jsonResponse(payload: unknown, status = 201, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

function createdIssue(number = 42, repo = CORE_REPO): Record<string, unknown> {
  return { number, html_url: `https://github.com/${repo}/issues/${number}` };
}

function fetchMock(): ReturnType<typeof vi.fn<typeof fetch>> {
  return vi.fn<typeof fetch>();
}

function requestInit(mock: ReturnType<typeof vi.fn<typeof fetch>>, call = 0): RequestInit {
  const init = mock.mock.calls[call]?.[1];
  if (init === undefined) throw new Error('fetch не вызван');
  return init;
}

function requestUrl(mock: ReturnType<typeof vi.fn<typeof fetch>>, call = 0): string {
  const input = mock.mock.calls[call]?.[0];
  return typeof input === 'string' ? input : String(input);
}

describe('REPO_SLUG_PATTERN', () => {
  it.each([CORE_REPO, OTHER_REPO, 'owner/repo.js', 'owner1/repo_name-2', 'a/b', 'a-b/c'])(
    'принимает %s',
    (slug) => {
      expect(REPO_SLUG_PATTERN.test(slug)).toBe(true);
    },
  );

  it.each([
    '',
    'fah-core',
    'owner/',
    '/repo',
    'owner/repo/extra',
    'own er/repo',
    'https://github.com/owner/repo',
    'owner/repo\n',
    // dot-сегменты: URL нормализует их, и POST ушёл бы в другой путь
    'owner/..',
    'owner/.',
    'owner/../repo',
    '../..',
    './..',
    // ведущий/хвостовой дефис owner и ведущие служебные символы repo
    'owner-/repo',
    '-owner/repo',
    'owner/_repo',
    'owner/.repo',
    'owner/-repo',
  ])('отклоняет %j', (slug) => {
    expect(REPO_SLUG_PATTERN.test(slug)).toBe(false);
  });
});

describe('normalizeLabels', () => {
  it('обрезает пробелы, выбрасывает пустые и дубликаты с сохранением порядка', () => {
    expect(normalizeLabels([' p6 ', 'p6', '', 'console', '  ', 'console', 'docs'])).toEqual([
      'p6',
      'console',
      'docs',
    ]);
  });
});

describe('buildIssueLabels', () => {
  it('добавляет target:<alias> для issue в fah-core', () => {
    expect(buildIssueLabels({ repo: CORE_REPO, labels: ['console'], targetAlias: 'console' })).toEqual([
      'console',
      targetLabel('console'),
    ]);
  });

  it('не дублирует target-лейбл, если он уже выбран', () => {
    expect(
      buildIssueLabels({ repo: CORE_REPO, labels: ['target:fain'], targetAlias: 'fain' }),
    ).toEqual(['target:fain']);
  });

  it('не добавляет target-лейбл в проектный репозиторий', () => {
    expect(buildIssueLabels({ repo: OTHER_REPO, labels: [], targetAlias: 'fain' })).toEqual([]);
  });

  it('без targetAlias возвращает только выбранные labels', () => {
    expect(buildIssueLabels({ repo: CORE_REPO, labels: ['p6'], targetAlias: null })).toEqual(['p6']);
  });
});

describe('validateIssueDraft', () => {
  it('валидный черновик без ошибок', () => {
    expect(validateIssueDraft(validDraft)).toEqual({});
  });

  it('пустая issue (нет заголовка) не проходит', () => {
    const errors = validateIssueDraft({ ...validDraft, title: '   ' });
    expect(errors.title).toContain('заголовок');
  });

  it('некорректный repo не проходит', () => {
    expect(validateIssueDraft({ ...validDraft, repo: 'fah-core' }).repo).toContain('owner/name');
    expect(validateIssueDraft({ ...validDraft, repo: '' }).repo).toContain('Выберите');
  });

  it('слишком длинный заголовок и тело не проходят', () => {
    expect(
      validateIssueDraft({ ...validDraft, title: 'x'.repeat(MAX_ISSUE_TITLE_LENGTH + 1) }).title,
    ).toContain(String(MAX_ISSUE_TITLE_LENGTH));
    expect(validateIssueDraft({ ...validDraft, body: 'x'.repeat(65_537) }).body).toContain('65536');
  });

  it('слишком длинный label и превышение числа labels не проходят', () => {
    expect(
      validateIssueDraft({ ...validDraft, labels: ['x'.repeat(MAX_ISSUE_LABEL_LENGTH + 1)] }).labels,
    ).toContain(String(MAX_ISSUE_LABEL_LENGTH));
    const many = Array.from({ length: MAX_ISSUE_LABELS + 1 }, (_, index) => `label-${index}`);
    expect(validateIssueDraft({ ...validDraft, labels: many }).labels).toContain(
      String(MAX_ISSUE_LABELS),
    );
  });

  it('управляющие символы в label не проходят', () => {
    expect(validateIssueDraft({ ...validDraft, labels: ['bad\nlabel'] }).labels).toBeDefined();
  });
});

describe('buildCreateIssuePayload', () => {
  it('trim заголовка, тело как есть и labels', () => {
    const payload = buildCreateIssuePayload({
      ...validDraft,
      labels: [' console ', 'console', 'p6'],
    });
    expect(payload).toEqual({
      title: 'Console: форма issue',
      body: 'Контекст и ожидаемый результат.',
      labels: ['console', 'p6'],
    });
  });

  it('пустые body и labels в payload не попадают', () => {
    const payload = buildCreateIssuePayload({ ...validDraft, body: '  ', labels: [] });
    expect(payload).toEqual({ title: 'Console: форма issue' });
  });
});

describe('isIssueSubmissionLocked', () => {
  it.each([
    ['idle', false],
    ['submitting', true],
    ['error', false],
    ['created', true],
  ] as const)('%s → %s', (phase, locked) => {
    expect(isIssueSubmissionLocked(phase)).toBe(locked);
  });
});

describe('createIssue', () => {
  it('гость отсекается до сети', async () => {
    const fetchImpl = fetchMock();
    const result = await createIssue('token', validDraft, {
      access: GUEST_ACCESS,
      fetchImpl,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.kind).toBe('forbidden');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('пустая issue не отправляется', async () => {
    const fetchImpl = fetchMock();
    const result = await createIssue('token', { ...validDraft, title: ' ' }, { fetchImpl });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.kind).toBe('validation');
    expect(result.fieldErrors?.title).toBeDefined();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('POST в issue API репозитория с payload и no-store', async () => {
    const fetchImpl = fetchMock();
    fetchImpl.mockResolvedValue(jsonResponse(createdIssue(77), 201));
    const result = await createIssue('token-1', validDraft, { fetchImpl });

    expect(requestUrl(fetchImpl)).toBe(`${GITHUB_API_URL}/repos/${CORE_REPO}/issues`);
    const init = requestInit(fetchImpl);
    expect(init.method).toBe('POST');
    expect(init.cache).toBe('no-store');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer token-1');
    expect(JSON.parse(String(init.body))).toEqual({
      title: 'Console: форма issue',
      body: 'Контекст и ожидаемый результат.',
      labels: ['console', 'p6'],
    });
    expect(result).toEqual({
      ok: true,
      repo: CORE_REPO,
      issueNumber: 77,
      issueUrl: `https://github.com/${CORE_REPO}/issues/77`,
    });
  });

  it.each([
    [401, 'auth'],
    [403, 'permission'],
    [404, 'not-found'],
    [422, 'invalid'],
    [429, 'rate-limit'],
  ] as const)('ошибка %s → kind %s человеческим текстом без токена', async (status, kind) => {
    const fetchImpl = fetchMock();
    fetchImpl.mockResolvedValue(
      jsonResponse({ message: `GitHub says ${status}`, errors: [] }, status),
    );
    const result = await createIssue(SESSION.accessToken, validDraft, { fetchImpl });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.kind).toBe(kind);
    expect(result.status).toBe(status);
    expect(result.message.length).toBeGreaterThan(10);
    expect(result.message).not.toContain(SESSION.accessToken);
  });

  it('403 с исчерпанным лимитом → rate-limit', async () => {
    const fetchImpl = fetchMock();
    fetchImpl.mockResolvedValue(
      jsonResponse({ message: 'API rate limit exceeded' }, 403, { 'x-ratelimit-remaining': '0' }),
    );
    const result = await createIssue('token', validDraft, { fetchImpl });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.kind).toBe('rate-limit');
  });

  it('403 secondary rate limit (Retry-After без x-ratelimit-remaining) → rate-limit', async () => {
    const fetchImpl = fetchMock();
    fetchImpl.mockResolvedValue(
      jsonResponse({ message: 'You have exceeded a secondary rate limit' }, 403, {
        'retry-after': '30',
      }),
    );
    const result = await createIssue('token', validDraft, { fetchImpl });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.kind).toBe('rate-limit');
    expect(result.message).toContain('30');
  });

  it('403 с Retry-After-датой остаётся rate-limit, сырое значение не показывается', async () => {
    const fetchImpl = fetchMock();
    fetchImpl.mockResolvedValue(
      jsonResponse({ message: 'slow down' }, 403, {
        'retry-after': 'Wed, 23 Dec 2026 12:00:00 GMT',
      }),
    );
    const result = await createIssue('token', validDraft, { fetchImpl });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.kind).toBe('rate-limit');
    expect(result.message).not.toContain('Wed, 23 Dec 2026');
  });

  it('429 с Retry-After подсказывает время ожидания', async () => {
    const fetchImpl = fetchMock();
    fetchImpl.mockResolvedValue(
      jsonResponse({ message: 'too many requests' }, 429, { 'retry-after': '120' }),
    );
    const result = await createIssue('token', validDraft, { fetchImpl });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.kind).toBe('rate-limit');
    expect(result.message).toContain('120');
  });

  it('422 показывает текст GitHub', async () => {
    const fetchImpl = fetchMock();
    fetchImpl.mockResolvedValue(jsonResponse({ message: 'Validation Failed' }, 422));
    const result = await createIssue('token', validDraft, { fetchImpl });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.message).toContain('Validation Failed');
  });

  it.each([
    ['пустой объект', {}],
    ['нет html_url', { number: 5 }],
    ['номер 0', { number: 0, html_url: 'https://github.com/x/y/issues/0' }],
    ['номер строкой', { number: '5', html_url: 'https://github.com/x/y/issues/5' }],
    ['html_url не с github.com', { number: 5, html_url: 'https://evil.example/x/y/issues/5' }],
    ['html_url не https', { number: 5, html_url: 'http://github.com/x/y/issues/5' }],
    ['html_url javascript-scheme', { number: 5, html_url: 'javascript:alert(1)' }],
    ['html_url чужой номер', { number: 5, html_url: 'https://github.com/x/y/issues/6' }],
    ['html_url не issues-путь', { number: 5, html_url: 'https://github.com/x/y/pull/5' }],
  ])('неполный ответ (%s) → response', async (_name, payload) => {
    const fetchImpl = fetchMock();
    fetchImpl.mockResolvedValue(jsonResponse(payload, 201));
    const result = await createIssue('token', validDraft, { fetchImpl });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.kind).toBe('response');
  });

  it('валидный issue-URL с верными номером и хостом проходит в issueUrl', async () => {
    const fetchImpl = fetchMock();
    fetchImpl.mockResolvedValue(
      jsonResponse({ number: 8, html_url: 'https://github.com/free-autonomy-harness/fah-core/issues/8' }, 201),
    );
    const result = await createIssue('token', validDraft, { fetchImpl });
    expect(result).toEqual({
      ok: true,
      repo: CORE_REPO,
      issueNumber: 8,
      issueUrl: 'https://github.com/free-autonomy-harness/fah-core/issues/8',
    });
  });

  it('сетевая ошибка → network', async () => {
    const fetchImpl = fetchMock();
    fetchImpl.mockRejectedValue(new Error('offline'));
    const result = await createIssue('token', validDraft, { fetchImpl });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.kind).toBe('network');
    expect(result.message).toContain('offline');
  });

  it('abort пробрасывается исключением', async () => {
    const controller = new AbortController();
    controller.abort();
    const fetchImpl = fetchMock();
    await expect(
      createIssue('token', validDraft, { fetchImpl, signal: controller.signal }),
    ).rejects.toThrow();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('зависший fetch отменяется таймаутом → network', async () => {
    const hangingFetch = ((_input: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
      })) as typeof fetch;
    const result = await createIssue('token', validDraft, { fetchImpl: hangingFetch, timeoutMs: 5 });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.kind).toBe('network');
    expect(result.message).toContain('5 мс');
  });

  it('зависшее тело ответа отменяется тем же таймаутом → network, не response', async () => {
    const fetchImpl = (async (_input: RequestInfo | URL, init?: RequestInit) =>
      ({
        ok: true,
        status: 201,
        headers: new Headers(),
        text: () =>
          new Promise<string>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
          }),
      }) as unknown as Response) as typeof fetch;
    const result = await createIssue('token', validDraft, { fetchImpl, timeoutMs: 5 });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.kind).toBe('network');
    expect(result.message).toContain('5 мс');
  });

  it('внешний AbortSignal отменяет зависший fetch как AbortError', async () => {
    const controller = new AbortController();
    const hangingFetch = ((_input: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
      })) as typeof fetch;
    const promise = createIssue('token', validDraft, {
      fetchImpl: hangingFetch,
      signal: controller.signal,
      timeoutMs: 10_000,
    });
    controller.abort(new DOMException('aborted by unmount', 'AbortError'));
    await expect(promise).rejects.toMatchObject({ name: 'AbortError' });
  });
});

describe('nextLabelsPageUrl', () => {
  it('извлекает только rel="next"', () => {
    expect(
      nextLabelsPageUrl(
        '<https://api.github.com/repos/o/r/labels?page=2>; rel="next", <https://api.github.com/repos/o/r/labels?page=5>; rel="last"',
      ),
    ).toBe('https://api.github.com/repos/o/r/labels?page=2');
    expect(
      nextLabelsPageUrl('<https://api.github.com/repos/o/r/labels?page=5>; rel="last"'),
    ).toBeNull();
  });

  it.each([null, '', 'garbage'])('без next возвращает null (%j)', (header) => {
    expect(nextLabelsPageUrl(header)).toBeNull();
  });
});

describe('loadRepositoryLabels', () => {
  it('гость отсекается до сети', async () => {
    const fetchImpl = fetchMock();
    const result = await loadRepositoryLabels('token', CORE_REPO, {
      access: GUEST_ACCESS,
      fetchImpl,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.kind).toBe('forbidden');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('некорректный repo не читает сеть', async () => {
    const fetchImpl = fetchMock();
    const result = await loadRepositoryLabels('token', 'fah-core', { fetchImpl });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.kind).toBe('validation');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('GET labels c per_page и no-store, имена очищены и дедуплицированы', async () => {
    const fetchImpl = fetchMock();
    fetchImpl.mockResolvedValue(
      jsonResponse([{ name: 'bug' }, { name: ' docs ' }, { name: '' }, { name: 'bug' }, { nope: 1 }, null], 200),
    );
    const result = await loadRepositoryLabels('token-2', ` ${CORE_REPO} `, { fetchImpl });
    expect(requestUrl(fetchImpl)).toBe(
      `${GITHUB_API_URL}/repos/${CORE_REPO}/labels?per_page=100`,
    );
    const init = requestInit(fetchImpl);
    expect(init.method).toBe('GET');
    expect(init.cache).toBe('no-store');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer token-2');
    expect(result).toEqual({ ok: true, labels: ['bug', 'docs'] });
  });

  it('читает все страницы по Link-заголовку и склеивает labels', async () => {
    const page2 = `${GITHUB_API_URL}/repos/${CORE_REPO}/labels?per_page=${LABELS_PER_PAGE}&page=2`;
    const fetchImpl = fetchMock();
    fetchImpl
      .mockResolvedValueOnce(
        jsonResponse([{ name: 'bug' }, { name: 'docs' }], 200, {
          link: `<${page2}>; rel="next", <${page2}>; rel="last"`,
        }),
      )
      .mockResolvedValueOnce(jsonResponse([{ name: 'p6' }, { name: 'bug' }], 200));

    const result = await loadRepositoryLabels('token-3', CORE_REPO, { fetchImpl });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(requestUrl(fetchImpl, 0)).toBe(
      `${GITHUB_API_URL}/repos/${CORE_REPO}/labels?per_page=${LABELS_PER_PAGE}`,
    );
    expect(requestUrl(fetchImpl, 1)).toBe(page2);
    expect((requestInit(fetchImpl, 1).headers as Record<string, string>).Authorization).toBe(
      'Bearer token-3',
    );
    expect(result).toEqual({ ok: true, labels: ['bug', 'docs', 'p6'] });
  });

  it('после MAX_LABEL_PAGES страниц — честная ошибка, а не тихое усечение', async () => {
    let page = 1;
    const fetchImpl = fetchMock();
    fetchImpl.mockImplementation(async () => {
      page += 1;
      const next = `${GITHUB_API_URL}/repos/${CORE_REPO}/labels?page=${page}`;
      return jsonResponse([{ name: `label-${page}` }], 200, { link: `<${next}>; rel="next"` });
    });
    const result = await loadRepositoryLabels('token', CORE_REPO, { fetchImpl });
    expect(fetchImpl).toHaveBeenCalledTimes(MAX_LABEL_PAGES);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.kind).toBe('response');
    expect(result.message).toContain(String(MAX_LABEL_PAGES * LABELS_PER_PAGE));
  });

  it('не идёт по ссылке пагинации на чужой хост', async () => {
    const fetchImpl = fetchMock();
    fetchImpl.mockResolvedValue(
      jsonResponse([{ name: 'bug' }], 200, {
        link: '<https://evil.example/labels?page=2>; rel="next"',
      }),
    );
    const result = await loadRepositoryLabels('token', CORE_REPO, { fetchImpl });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.kind).toBe('response');
    expect(result.message).toContain('чужой хост');
  });

  it('повторяющаяся ссылка пагинации не зацикливает загрузку', async () => {
    const same = `${GITHUB_API_URL}/repos/${CORE_REPO}/labels?page=2`;
    const fetchImpl = fetchMock();
    fetchImpl.mockImplementation(async () =>
      jsonResponse([{ name: 'bug' }], 200, { link: `<${same}>; rel="next"` }),
    );
    const result = await loadRepositoryLabels('token', CORE_REPO, { fetchImpl });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.kind).toBe('response');
    expect(result.message).toContain('повторяющуюся');
  });

  it('не-массив в ответе → response', async () => {
    const fetchImpl = fetchMock();
    fetchImpl.mockResolvedValue(jsonResponse({ message: 'nope' }, 200));
    const result = await loadRepositoryLabels('token', CORE_REPO, { fetchImpl });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.kind).toBe('response');
  });

  it.each([
    [401, 'auth'],
    [403, 'permission'],
    [404, 'not-found'],
    [429, 'rate-limit'],
  ] as const)('ошибка %s → kind %s', async (status, kind) => {
    const fetchImpl = fetchMock();
    fetchImpl.mockResolvedValue(jsonResponse({ message: 'err' }, status));
    const result = await loadRepositoryLabels('token', CORE_REPO, { fetchImpl });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.kind).toBe(kind);
    expect(result.status).toBe(status);
  });

  it('сетевая ошибка → network', async () => {
    const fetchImpl = fetchMock();
    fetchImpl.mockRejectedValue(new Error('dns'));
    const result = await loadRepositoryLabels('token', CORE_REPO, { fetchImpl });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.kind).toBe('network');
  });

  it('зависший fetch labels отменяется таймаутом → network', async () => {
    const hangingFetch = ((_input: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
      })) as typeof fetch;
    const result = await loadRepositoryLabels('token', CORE_REPO, { fetchImpl: hangingFetch, timeoutMs: 5 });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.kind).toBe('network');
    expect(result.message).toContain('5 мс');
  });

  it('зависшее тело ответа labels отменяется тем же таймаутом → network', async () => {
    const fetchImpl = (async (_input: RequestInfo | URL, init?: RequestInit) =>
      ({
        ok: true,
        status: 200,
        headers: new Headers(),
        text: () =>
          new Promise<string>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
          }),
      }) as unknown as Response) as typeof fetch;
    const result = await loadRepositoryLabels('token', CORE_REPO, { fetchImpl, timeoutMs: 5 });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.kind).toBe('network');
    expect(result.message).toContain('5 мс');
  });

  it('внешний AbortSignal отменяет зависшую загрузку labels как AbortError', async () => {
    const controller = new AbortController();
    const hangingFetch = ((_input: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
      })) as typeof fetch;
    const promise = loadRepositoryLabels('token', CORE_REPO, {
      fetchImpl: hangingFetch,
      signal: controller.signal,
      timeoutMs: 10_000,
    });
    controller.abort(new DOMException('aborted by unmount', 'AbortError'));
    await expect(promise).rejects.toMatchObject({ name: 'AbortError' });
  });
});
