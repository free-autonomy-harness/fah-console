import { describe, expect, it } from 'vitest';
import { fetchCreateRepoStatus } from './createRepoStatus';

const REPO = 'harness-console-e2e';
const API = 'https://api.github.com/repos/free-autonomy-harness/harness-core';

function issuePayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    number: 77,
    state: 'open',
    title: 'create_repo: harness-console-e2e',
    labels: [],
    html_url: `${API.replace('api.github.com/repos', 'github.com')}/issues/77`,
    ...overrides,
  };
}

function stateComment(summary: string, finished = true): Record<string, unknown> {
  return {
    body:
      '## Harness: состояние итерации\n\n' +
      `<!-- harness-state v1 -->\n\`\`\`json\n` +
      JSON.stringify({ iteration: 1, finished, summary, next: '' }) +
      '\n```',
  };
}

function mockFetch(handlers: {
  issue?: unknown;
  issueStatus?: number;
  comments?: unknown;
  commentsStatus?: number;
  issueError?: Error;
}): typeof fetch {
  return (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === `${API}/issues/77`) {
      if (handlers.issueError) throw handlers.issueError;
      const status = handlers.issueStatus ?? 200;
      return new Response(
        status === 200 ? JSON.stringify(handlers.issue ?? issuePayload()) : 'issue error',
        { status, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (url.startsWith(`${API}/issues/77/comments`)) {
      const status = handlers.commentsStatus ?? 200;
      return new Response(
        status === 200 ? JSON.stringify(handlers.comments ?? []) : 'comments error',
        { status, headers: { 'Content-Type': 'application/json' } },
      );
    }
    throw new Error(`unexpected url: ${url}`);
  }) as typeof fetch;
}

describe('fetchCreateRepoStatus', () => {
  it('pending: issue без labels и комментариев — харнес ещё не ответил', async () => {
    const result = await fetchCreateRepoStatus('token', 77, REPO, { fetchImpl: mockFetch({}) });
    expect(result).toEqual({
      ok: true,
      status: {
        phase: 'pending',
        reason: null,
        repositoryUrl: null,
        repositoryUrlConfirmed: false,
        issueUrl: expect.stringContaining('/issues/77'),
      },
    });
  });

  it('active: harness:active — харнес выполняет manage/repo-new', async () => {
    const result = await fetchCreateRepoStatus('token', 77, REPO, {
      fetchImpl: mockFetch({ issue: issuePayload({ labels: [{ name: 'harness:active' }] }) }),
    });
    expect(result.ok && result.status.phase).toBe('active');
    expect(result.ok && result.status.repositoryUrl).toBeNull();
  });

  it('done: harness:done + state-комментарий — репозиторий подтверждается текстом харнеса', async () => {
    const result = await fetchCreateRepoStatus('token', 77, REPO, {
      fetchImpl: mockFetch({
        issue: issuePayload({ labels: [{ name: 'harness:done' }] }),
        comments: [
          stateComment('Репозиторий free-autonomy-harness/harness-console-e2e создан из template leaf'),
        ],
      }),
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.status.phase).toBe('done');
    expect(result.status.reason).toContain('harness-console-e2e');
    expect(result.status.repositoryUrl).toBe(
      'https://github.com/free-autonomy-harness/harness-console-e2e',
    );
    expect(result.status.repositoryUrlConfirmed).toBe(true);
  });

  it('done без ссылки в комментариях: даёт вычисленный адрес, но помечает его неподтверждённым', async () => {
    const result = await fetchCreateRepoStatus('token', 77, REPO, {
      fetchImpl: mockFetch({ issue: issuePayload({ state: 'closed' }) }),
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.status.phase).toBe('done');
    expect(result.status.repositoryUrl).toBe(
      'https://github.com/free-autonomy-harness/harness-console-e2e',
    );
    expect(result.status.repositoryUrlConfirmed).toBe(false);
  });

  it('ссылка на другое репо в комментариях не подменяет ожидаемое имя', async () => {
    const result = await fetchCreateRepoStatus('token', 77, REPO, {
      fetchImpl: mockFetch({
        issue: issuePayload({ labels: ['harness:done'] }),
        comments: [{ body: 'готово: https://github.com/free-autonomy-harness/harness-other-repo\n' }],
      }),
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.status.repositoryUrlConfirmed).toBe(false);
    expect(result.status.repositoryUrl).toBe(
      'https://github.com/free-autonomy-harness/harness-console-e2e',
    );
  });

  it('failed: harness:blocked с причиной из state-комментария (HARNESS_AUTOCREATE_REPOS)', async () => {
    const result = await fetchCreateRepoStatus('token', 77, REPO, {
      fetchImpl: mockFetch({
        issue: issuePayload({ labels: ['harness:blocked'] }),
        comments: [stateComment('HARNESS_AUTOCREATE_REPOS выключен, репозиторий не создан', false)],
      }),
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.status.phase).toBe('failed');
    expect(result.status.reason).toContain('HARNESS_AUTOCREATE_REPOS');
    expect(result.status.repositoryUrl).toBeNull();
  });

  it('needs-approval: clarify пробрасывается дословно', async () => {
    const result = await fetchCreateRepoStatus('token', 77, REPO, {
      fetchImpl: mockFetch({
        issue: issuePayload({ labels: ['harness:needs-approval'] }),
        comments: [stateComment('clarify: укажите, приватный или публичный репозиторий', false)],
      }),
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.status.phase).toBe('needs-approval');
    expect(result.status.reason).toContain('clarify');
  });

  it('закрытый issue без labels считается done (issue закрыл харнес)', async () => {
    const result = await fetchCreateRepoStatus('token', 77, REPO, {
      fetchImpl: mockFetch({ issue: issuePayload({ state: 'closed' }) }),
    });
    expect(result.ok && result.status.phase).toBe('done');
  });

  it('403 на issue — честная ошибка, а не фальшивый статус', async () => {
    const result = await fetchCreateRepoStatus('token', 77, REPO, {
      fetchImpl: mockFetch({ issueStatus: 403 }),
    });
    expect(result).toMatchObject({ ok: false, kind: 'github', status: 403 });
    if (!result.ok) expect(result.message).toContain('403');
  });

  it('сетевой сбой — kind network без выдуманного статуса', async () => {
    const result = await fetchCreateRepoStatus('token', 77, REPO, {
      fetchImpl: mockFetch({ issueError: new TypeError('connection reset') }),
    });
    expect(result).toMatchObject({ ok: false, kind: 'network' });
    if (!result.ok) expect(result.message).toContain('connection reset');
  });

  it('невалидный JSON — kind response', async () => {
    const fetchImpl = (async () => new Response('not-json', { status: 200 })) as typeof fetch;
    const result = await fetchCreateRepoStatus('token', 77, REPO, { fetchImpl });
    expect(result).toMatchObject({ ok: false, kind: 'response' });
  });

  it('не-issue payload (pull request под видом issue) отклоняется', async () => {
    const result = await fetchCreateRepoStatus('token', 77, REPO, {
      fetchImpl: mockFetch({ issue: { ...issuePayload(), pull_request: {} } }),
    });
    expect(result).toMatchObject({ ok: false, kind: 'response' });
  });

  it('ошибка чтения комментариев пробрасывается, а не маскируется под pending', async () => {
    const result = await fetchCreateRepoStatus('token', 77, REPO, {
      fetchImpl: mockFetch({ commentsStatus: 500 }),
    });
    expect(result).toMatchObject({ ok: false, kind: 'github', status: 500 });
  });
});
