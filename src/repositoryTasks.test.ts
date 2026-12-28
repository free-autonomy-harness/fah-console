import { describe, expect, it, vi } from 'vitest';
import { CORE_REPO } from './config';
import {
  buildCreateRepoIssue,
  createRepositoryTask,
  isRepositorySubmissionLocked,
  MAX_REPOSITORY_DESCRIPTION_LENGTH,
  REPOSITORY_TEMPLATES,
  validateRepositoryName,
  validateRepositoryTask,
} from './repositoryTasks';

const validDraft = {
  name: 'shop-front-2',
  template: 'vite' as const,
  description: '  Витрина для проверки create_repo.  ',
};

function jsonResponse(payload: unknown, status = 201): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function createdIssue(number = 101): Record<string, unknown> {
  return {
    number,
    html_url: `https://github.com/${CORE_REPO}/issues/${number}`,
  };
}

describe('repository name validation', () => {
  it.each(['shop', 'my-repo-2', 'fah-tools', 'harness-shop', 'h0-1', 'a'.repeat(31)])(
    'принимает %s без обязательного префикса',
    (name) => {
      expect(validateRepositoryName(name)).toBeNull();
    },
  );

  it.each([
    '',
    'a',
    '-shop',
    'Shop',
    'harness-Shop',
    'shop.local',
    'shop/test',
    'shop_front',
    'fah-shop_front-2',
    'проект',
    ' shop',
    'shop ',
    'a'.repeat(32),
  ])('отклоняет %s без нормализации', (name) => {
    expect(validateRepositoryName(name)).toContain('slug');
  });

  it('правило имени зеркалит AUTO_SLUG_RE core: 2–31 символ, a-z/0-9/дефис', () => {
    expect(validateRepositoryName('shop')).toBeNull();
    const error = validateRepositoryName('shop_front');
    expect(error).toContain('slug');
    expect(error).toContain('не обязателен');
    expect(error).toContain('дефис');
  });

  it('не навязывает префикс harness- и не добавляет его в заявку', () => {
    expect(validateRepositoryName('shop')).toBeNull();
    expect(validateRepositoryName('fah-tools')).toBeNull();
    expect(validateRepositoryName('harness-shop')).toBeNull();
    const issue = buildCreateRepoIssue({ name: 'shop', template: 'vite', description: 'x' });
    expect(issue.title).toBe('create_repo: shop');
    expect(issue.body).not.toContain('harness-');
  });
});

describe('repository task validation and deterministic body', () => {
  it('требует vite и короткое непустое описание', () => {
    expect(REPOSITORY_TEMPLATES).toEqual(['vite']);
    expect(validateRepositoryTask({ name: 'bad name', template: 'next', description: ' ' })).toEqual({
      name: expect.stringContaining('slug'),
      template: expect.stringContaining('vite'),
      description: expect.stringContaining('короткое описание'),
    });
    expect(validateRepositoryTask({ ...validDraft, template: 'leaf' }).template).toBe(
      'Выберите template: vite.',
    );
    expect(validateRepositoryTask({
      ...validDraft,
      description: 'x'.repeat(MAX_REPOSITORY_DESCRIPTION_LENGTH + 1),
    }).description).toContain('280');
    expect(validateRepositoryTask(validDraft)).toEqual({});
  });

  it('строит заявку с маркером create_repo и явным template', () => {
    expect(buildCreateRepoIssue({ ...validDraft, name: 'console-f2', template: 'vite' })).toEqual({
      title: 'create_repo: console-f2',
      body: 'создай репо `console-f2`\n\ntemplate: vite\n\nОписание: Витрина для проверки create_repo.',
    });
    expect(buildCreateRepoIssue(validDraft).body).toContain('template: vite');
  });

  it('добавляет source_issue в body заявки, когда форма открыта из задачи', () => {
    const payload = buildCreateRepoIssue({ ...validDraft, template: 'vite', sourceIssue: 42 });
    expect(payload.body).toContain('source_issue: #42');
    expect(payload.body).toContain('создай репо `shop-front-2`');
    // Некорректный номер не попадает в текст.
    expect(buildCreateRepoIssue({ ...validDraft, template: 'vite', sourceIssue: 0 }).body).not.toContain('source_issue');
    expect(buildCreateRepoIssue({ ...validDraft, template: 'vite', sourceIssue: null }).body).not.toContain('source_issue');
  });

  it('форма блокируется на время запроса и после успеха', () => {
    expect(isRepositorySubmissionLocked('submitting')).toBe(true);
    expect(isRepositorySubmissionLocked('sent')).toBe(true);
    expect(isRepositorySubmissionLocked('idle')).toBe(false);
    expect(isRepositorySubmissionLocked('error')).toBe(false);
  });
});

describe('createRepositoryTask', () => {
  it('создаёт только issue в fah-core OAuth-токеном пользователя', async () => {
    const fetchImpl = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
      jsonResponse(createdIssue()),
    );
    const result = await createRepositoryTask('oauth-user-token', validDraft, { fetchImpl });

    expect(result).toEqual({
      ok: true,
      issueNumber: 101,
      issueUrl: `https://github.com/${CORE_REPO}/issues/101`,
      repositoryName: 'shop-front-2',
      repositoryUrl: 'https://github.com/free-autonomy-harness/shop-front-2',
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0] ?? [];
    expect(String(url)).toBe(`https://api.github.com/repos/${CORE_REPO}/issues`);
    expect(init?.method).toBe('POST');
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer oauth-user-token');
    expect(String(url)).not.toContain('oauth-user-token');
    expect(String(init?.body)).not.toContain('oauth-user-token');
    expect(JSON.parse(String(init?.body))).toEqual(buildCreateRepoIssue({
      ...validDraft,
      template: 'vite',
    }));
    expect(JSON.parse(String(init?.body))).not.toHaveProperty('labels');
  });

  it('имя заявки уходит как есть: без префикса и без переименования', async () => {
    const fetchImpl = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
      jsonResponse(createdIssue()),
    );
    await createRepositoryTask('token', { ...validDraft, name: 'fah-tools' }, { fetchImpl });
    const body = String(fetchImpl.mock.calls[0]?.[1]?.body);
    expect(body).toContain('создай репо `fah-tools`');
    expect(body).not.toContain('harness-fah-tools');
  });

  it('передаёт source_issue из черновика в тело issue', async () => {
    const fetchImpl = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
      jsonResponse(createdIssue()),
    );
    await createRepositoryTask('token', { ...validDraft, sourceIssue: 77 }, { fetchImpl });
    const [, init] = fetchImpl.mock.calls[0] ?? [];
    expect(JSON.parse(String(init?.body)).body).toContain('source_issue: #77');
  });

  it('не обращается к сети при невалидной форме', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse(createdIssue()));
    const result = await createRepositoryTask('token', { ...validDraft, name: 'BAD' }, { fetchImpl });
    expect(result).toMatchObject({ ok: false, kind: 'validation' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each([
    {
      status: 403,
      payload: { message: 'Resource not accessible by personal access token' },
      expected: 'Resource not accessible by personal access token',
    },
    {
      status: 422,
      payload: { message: 'Validation Failed', errors: [{ message: 'repository name already exists' }] },
      expected: 'repository name already exists',
    },
    {
      status: 422,
      payload: { message: 'HARNESS_AUTOCREATE_REPOS выключен' },
      expected: 'HARNESS_AUTOCREATE_REPOS выключен',
    },
    {
      status: 422,
      payload: { message: 'clarify: укажите владельца репозитория' },
      expected: 'clarify: укажите владельца репозитория',
    },
  ])('не маскирует $status / $expected под success', async ({ status, payload, expected }) => {
    const fetchImpl = vi.fn(async () => jsonResponse(payload, status));
    const result = await createRepositoryTask('token', validDraft, { fetchImpl });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.kind).toBe('github');
      expect(result.status).toBe(status);
      expect(result.message).toContain(String(status));
      expect(result.message).toContain(expected);
    }
    expect(result).not.toHaveProperty('issueUrl');
  });

  it('показывает не-JSON текст ошибки GitHub', async () => {
    const fetchImpl = vi.fn(async () => new Response('duplicate: shop-front-2', { status: 422 }));
    const result = await createRepositoryTask('token', validDraft, { fetchImpl });
    expect(result).toMatchObject({ ok: false, status: 422 });
    if (!result.ok) expect(result.message).toContain('duplicate: shop-front-2');
  });

  it('валидный issue-URL fah-core проходит и возвращается каноническим', async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse({
        number: 101,
        html_url: `https://github.com/${CORE_REPO}/issues/101#issuecomment-9`,
      }),
    );
    const result = await createRepositoryTask('token', validDraft, { fetchImpl });
    expect(result).toMatchObject({
      ok: true,
      issueNumber: 101,
      issueUrl: `https://github.com/${CORE_REPO}/issues/101`,
    });
  });

  it('не считает malformed 2xx подтверждением создания issue', async () => {
    for (const response of [
      new Response('not-json', { status: 201 }),
      jsonResponse({ number: 101 }),
      jsonResponse({ html_url: 'https://example.test/issue' }),
    ]) {
      const result = await createRepositoryTask('token', validDraft, {
        fetchImpl: async () => response,
      });
      expect(result).toMatchObject({ ok: false, kind: 'response' });
    }
  });

  it.each([
    ['javascript-scheme', { number: 101, html_url: 'javascript:alert(1)' }],
    ['http вместо https', { number: 101, html_url: `http://github.com/${CORE_REPO}/issues/101` }],
    ['чужой host', { number: 101, html_url: `https://evil.example/${CORE_REPO}/issues/101` }],
    ['чужой репозиторий', { number: 101, html_url: 'https://github.com/other-owner/other-repo/issues/101' }],
    ['чужой номер', { number: 101, html_url: `https://github.com/${CORE_REPO}/issues/102` }],
    ['не issues-путь', { number: 101, html_url: `https://github.com/${CORE_REPO}/pull/101` }],
    ['userinfo в URL', { number: 101, html_url: `https://user:pass@github.com/${CORE_REPO}/issues/101` }],
    ['битый URL', { number: 101, html_url: 'not a url' }],
  ])('невалидный html_url (%s) → fail-closed response', async (_label, payload) => {
    const result = await createRepositoryTask('token', validDraft, {
      fetchImpl: async () => jsonResponse(payload, 201),
    });
    expect(result).toMatchObject({ ok: false, kind: 'response' });
    expect(result).not.toHaveProperty('issueUrl');
  });

  it('возвращает network error вместо ложного success', async () => {
    const result = await createRepositoryTask('token', validDraft, {
      fetchImpl: async () => {
        throw new TypeError('connection refused');
      },
    });
    expect(result).toMatchObject({ ok: false, kind: 'network' });
    if (!result.ok) expect(result.message).toContain('connection refused');
  });

  it('abort во время чтения тела пробрасывается как AbortError, а не response', async () => {
    const controller = new AbortController();
    const abort = new DOMException('The operation was aborted', 'AbortError');
    const response = jsonResponse(createdIssue(), 201);
    response.text = async () => {
      controller.abort();
      throw abort;
    };
    await expect(
      createRepositoryTask('token', validDraft, {
        fetchImpl: async () => response,
        signal: controller.signal,
      }),
    ).rejects.toBe(abort);
  });

  it('обычная ошибка чтения тела не изменилась: пустой текст → response/github', async () => {
    const okResponse = jsonResponse(createdIssue(), 201);
    okResponse.text = () => Promise.reject(new Error('stream broke'));
    const okResult = await createRepositoryTask('token', validDraft, {
      fetchImpl: async () => okResponse,
    });
    expect(okResult).toMatchObject({ ok: false, kind: 'response' });

    const errorResponse = jsonResponse({ message: 'forbidden' }, 403);
    errorResponse.text = () => Promise.reject(new Error('stream broke'));
    const errorResult = await createRepositoryTask('token', validDraft, {
      fetchImpl: async () => errorResponse,
    });
    expect(errorResult).toMatchObject({ ok: false, kind: 'github', status: 403 });
  });

  it('зависший fetch отменяется таймаутом → network с явным сообщением', async () => {
    const hangingFetch = ((_input: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        expect(init?.signal).toBeInstanceOf(AbortSignal);
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
      })) as typeof fetch;
    const result = await createRepositoryTask('token', validDraft, {
      fetchImpl: hangingFetch,
      timeoutMs: 5,
    });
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
    const result = await createRepositoryTask('token', validDraft, {
      fetchImpl,
      timeoutMs: 5,
    });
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
    const promise = createRepositoryTask('token', validDraft, {
      fetchImpl: hangingFetch,
      signal: controller.signal,
      timeoutMs: 10_000,
    });
    controller.abort(new DOMException('aborted by unmount', 'AbortError'));
    await expect(promise).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('без timeoutMs каждый запрос получает составной AbortSignal', async () => {
    const fetchImpl = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      return jsonResponse(createdIssue());
    });
    const result = await createRepositoryTask('token', validDraft, { fetchImpl });
    expect(result).toMatchObject({ ok: true, issueNumber: 101 });
  });
});
