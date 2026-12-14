import { describe, expect, it, vi } from 'vitest';
import {
  buildCreateRepoIssue,
  createRepositoryTask,
  isRepositorySubmissionLocked,
  MAX_REPOSITORY_DESCRIPTION_LENGTH,
  validateRepositoryName,
  validateRepositoryTask,
} from './repositoryTasks';

const validDraft = {
  name: 'harness-shop_front-2',
  template: 'vite',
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
    html_url: `https://github.com/free-autonomy-harness/harness-core/issues/${number}`,
  };
}

describe('repository name validation', () => {
  it.each(['harness-a', 'harness-my_repo-2', 'harness-0'])('принимает %s', (name) => {
    expect(validateRepositoryName(name)).toBeNull();
  });

  it.each([
    '',
    'harness-',
    'shop',
    'Harness-shop',
    'harness-Shop',
    'harness-shop.local',
    'harness-shop/test',
    'harness-проект',
    ' harness-shop',
    'harness-shop ',
  ])('отклоняет %s без нормализации', (name) => {
    expect(validateRepositoryName(name)).toContain('только a-z');
  });

  it('соблюдает лимит длины имени GitHub', () => {
    expect(validateRepositoryName(`harness-${'a'.repeat(92)}`)).toBeNull();
    expect(validateRepositoryName(`harness-${'a'.repeat(93)}`)).toContain('100');
  });
});

describe('repository task validation and deterministic body', () => {
  it('требует vite/leaf и короткое непустое описание', () => {
    expect(validateRepositoryTask({ name: 'bad name', template: 'next', description: ' ' })).toEqual({
      name: expect.stringContaining('harness-<slug>'),
      template: expect.stringContaining('vite или leaf'),
      description: expect.stringContaining('короткое описание'),
    });
    expect(validateRepositoryTask({
      ...validDraft,
      description: 'x'.repeat(MAX_REPOSITORY_DESCRIPTION_LENGTH + 1),
    }).description).toContain('280');
    expect(validateRepositoryTask(validDraft)).toEqual({});
  });

  it('строит create_repo текст без labels и не выдаёт репозиторий за созданный', () => {
    expect(buildCreateRepoIssue({ ...validDraft, template: 'leaf' })).toEqual({
      title: 'create_repo: harness-shop_front-2',
      body: 'создай репо `harness-shop_front-2`\n\ntemplate: leaf\n\nОписание: Витрина для проверки create_repo.',
    });
  });

  it('добавляет source_issue в body заявки, когда форма открыта из задачи', () => {
    const payload = buildCreateRepoIssue({ ...validDraft, template: 'vite', sourceIssue: 42 });
    expect(payload.body).toContain('source_issue: #42');
    expect(payload.body).toContain('создай репо `harness-shop_front-2`');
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
  it('создаёт только issue в harness-core OAuth-токеном пользователя', async () => {
    const fetchImpl = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
      jsonResponse(createdIssue()),
    );
    const result = await createRepositoryTask('oauth-user-token', validDraft, { fetchImpl });

    expect(result).toEqual({
      ok: true,
      issueNumber: 101,
      issueUrl: 'https://github.com/free-autonomy-harness/harness-core/issues/101',
      repositoryName: 'harness-shop_front-2',
      repositoryUrl: 'https://github.com/free-autonomy-harness/harness-shop_front-2',
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0] ?? [];
    expect(String(url)).toBe('https://api.github.com/repos/free-autonomy-harness/harness-core/issues');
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
    const fetchImpl = vi.fn(async () => new Response('duplicate: harness-shop_front-2', { status: 422 }));
    const result = await createRepositoryTask('token', validDraft, { fetchImpl });
    expect(result).toMatchObject({ ok: false, status: 422 });
    if (!result.ok) expect(result.message).toContain('duplicate: harness-shop_front-2');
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

  it('возвращает network error вместо ложного success', async () => {
    const result = await createRepositoryTask('token', validDraft, {
      fetchImpl: async () => {
        throw new TypeError('connection refused');
      },
    });
    expect(result).toMatchObject({ ok: false, kind: 'network' });
    if (!result.ok) expect(result.message).toContain('connection refused');
  });
});
