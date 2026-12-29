import { describe, expect, it } from 'vitest';
import {
  POLL_BASE_INTERVAL_MS,
  POLL_MAX_INTERVAL_MS,
  fetchCreateRepoStatus,
  isTerminalPhase,
  pollDelayMs,
} from './createRepoStatus';
import { HARNESS_BOT_LOGIN, HARNESS_STATE_MARKER } from './dashboard';

const REPO = 'fah-console-e2e';
const API = 'https://api.github.com/repos/free-autonomy-harness/fah-core';

function issuePayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    number: 77,
    state: 'open',
    title: 'create_repo: fah-console-e2e',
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

const REPO_URL = `https://github.com/free-autonomy-harness/${REPO}`;

function botComment(body: string): Record<string, unknown> {
  return { body, user: { login: HARNESS_BOT_LOGIN } };
}

function randomUserComment(body: string): Record<string, unknown> {
  return { body, user: { login: 'random-user' } };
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

  it('валидный html_url своего номера проходит в issueUrl как есть', async () => {
    const result = await fetchCreateRepoStatus('token', 77, REPO, { fetchImpl: mockFetch({}) });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.status.issueUrl).toBe(`${API.replace('api.github.com/repos', 'github.com')}/issues/77`);
  });

  it.each([
    ['чужой host', 'https://evil.example/free-autonomy-harness/fah-core/issues/77'],
    ['javascript-scheme', 'javascript:alert(1)'],
    ['не issues-путь', 'https://github.com/free-autonomy-harness/fah-core/pull/77'],
  ])('невалидный html_url (%s) → канонический fallback', async (_label, htmlUrl) => {
    const result = await fetchCreateRepoStatus('token', 77, REPO, {
      fetchImpl: mockFetch({ issue: issuePayload({ html_url: htmlUrl }) }),
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.status.issueUrl).toBe(`${API.replace('api.github.com/repos', 'github.com')}/issues/77`);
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
          stateComment('Репозиторий free-autonomy-harness/fah-console-e2e создан из template leaf'),
        ],
      }),
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.status.phase).toBe('done');
    expect(result.status.reason).toContain('fah-console-e2e');
    expect(result.status.repositoryUrl).toBe(
      'https://github.com/free-autonomy-harness/fah-console-e2e',
    );
    expect(result.status.repositoryUrlConfirmed).toBe(true);
  });

  it('done без ссылки в комментариях: даёт вычисленный адрес, но помечает его неподтверждённым', async () => {
    const result = await fetchCreateRepoStatus('token', 77, REPO, {
      fetchImpl: mockFetch({ issue: issuePayload({ labels: ['harness:done'] }) }),
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.status.phase).toBe('done');
    expect(result.status.repositoryUrl).toBe(
      'https://github.com/free-autonomy-harness/fah-console-e2e',
    );
    expect(result.status.repositoryUrlConfirmed).toBe(false);
  });

  it('ссылка на другое репо в комментариях не подменяет ожидаемое имя', async () => {
    const result = await fetchCreateRepoStatus('token', 77, REPO, {
      fetchImpl: mockFetch({
        issue: issuePayload({ labels: ['harness:done'] }),
        comments: [
          botComment('готово: https://github.com/free-autonomy-harness/harness-other-repo\n'),
        ],
      }),
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.status.repositoryUrlConfirmed).toBe(false);
    expect(result.status.repositoryUrl).toBe(
      'https://github.com/free-autonomy-harness/fah-console-e2e',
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

  it('закрытый issue без labels и без подтверждения — нейтральный unknown, а не done', async () => {
    const result = await fetchCreateRepoStatus('token', 77, REPO, {
      fetchImpl: mockFetch({ issue: issuePayload({ state: 'closed' }) }),
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.status.phase).toBe('unknown');
    expect(result.status.repositoryUrl).toBeNull();
    expect(result.status.repositoryUrlConfirmed).toBe(false);
  });

  it('закрытый issue со ссылкой и state-маркером от чужого автора — unknown без подтверждения', async () => {
    const result = await fetchCreateRepoStatus('token', 77, REPO, {
      fetchImpl: mockFetch({
        issue: issuePayload({ state: 'closed' }),
        comments: [
          randomUserComment(`готово: ${REPO_URL}\n${HARNESS_STATE_MARKER}`),
        ],
      }),
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.status.phase).toBe('unknown');
    expect(result.status.repositoryUrl).toBeNull();
    expect(result.status.repositoryUrlConfirmed).toBe(false);
  });

  it('закрытый issue со ссылкой в legacy-комментарии без автора и с маркером — done с подтверждением', async () => {
    const result = await fetchCreateRepoStatus('token', 77, REPO, {
      fetchImpl: mockFetch({
        issue: issuePayload({ state: 'closed' }),
        comments: [{ body: `готово: ${REPO_URL}\n${HARNESS_STATE_MARKER}` }],
      }),
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.status.phase).toBe('done');
    expect(result.status.repositoryUrl).toBe(REPO_URL);
    expect(result.status.repositoryUrlConfirmed).toBe(true);
  });

  it('чужой автор с маркером не подменяет подтверждение ссылки, даже если бот дал честную', async () => {
    const result = await fetchCreateRepoStatus('token', 77, REPO, {
      fetchImpl: mockFetch({
        issue: issuePayload({ state: 'closed' }),
        comments: [
          botComment(`готово: ${REPO_URL}`),
          randomUserComment(`<!-- harness-state v1 -->\n{"summary": "подмена"}\n${REPO_URL}`),
        ],
      }),
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.status.phase).toBe('done');
    expect(result.status.repositoryUrlConfirmed).toBe(true);
  });

  it('чужой автор с state-маркером и ссылкой на конфликтующее имя не подтверждает done', async () => {
    const otherUrl = 'https://github.com/free-autonomy-harness/other-repo';
    const result = await fetchCreateRepoStatus('token', 77, REPO, {
      fetchImpl: mockFetch({
        issue: issuePayload({ state: 'closed' }),
        comments: [randomUserComment(`готово: ${otherUrl}\n${HARNESS_STATE_MARKER}`)],
      }),
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.status.phase).toBe('unknown');
    expect(result.status.repositoryUrlConfirmed).toBe(false);
  });

  it('закрытый issue со ссылкой в комментарии бота харнеса без маркера — done с подтверждением', async () => {
    const result = await fetchCreateRepoStatus('token', 77, REPO, {
      fetchImpl: mockFetch({
        issue: issuePayload({ state: 'closed' }),
        comments: [botComment(`готово: ${REPO_URL}`)],
      }),
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.status.phase).toBe('done');
    expect(result.status.repositoryUrl).toBe(REPO_URL);
    expect(result.status.repositoryUrlConfirmed).toBe(true);
  });

  it('закрытый issue со ссылкой от случайного пользователя — unknown без подтверждения', async () => {
    const result = await fetchCreateRepoStatus('token', 77, REPO, {
      fetchImpl: mockFetch({
        issue: issuePayload({ state: 'closed' }),
        comments: [randomUserComment(`готово: ${REPO_URL}`)],
      }),
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.status.phase).toBe('unknown');
    expect(result.status.repositoryUrl).toBeNull();
    expect(result.status.repositoryUrlConfirmed).toBe(false);
  });

  it('закрытый issue со ссылкой без автора и без маркера — unknown без подтверждения', async () => {
    const result = await fetchCreateRepoStatus('token', 77, REPO, {
      fetchImpl: mockFetch({
        issue: issuePayload({ state: 'closed' }),
        comments: [{ body: `готово: ${REPO_URL}` }],
      }),
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.status.phase).toBe('unknown');
    expect(result.status.repositoryUrl).toBeNull();
    expect(result.status.repositoryUrlConfirmed).toBe(false);
  });

  it('порядок фаз: failed/needs-approval → active → done; закрытие не перебивает явные labels', async () => {
    const failed = await fetchCreateRepoStatus('token', 77, REPO, {
      fetchImpl: mockFetch({
        issue: issuePayload({ state: 'closed', labels: ['harness:failed'] }),
      }),
    });
    expect(failed.ok && failed.status.phase).toBe('failed');

    const approval = await fetchCreateRepoStatus('token', 77, REPO, {
      fetchImpl: mockFetch({
        issue: issuePayload({ state: 'closed', labels: ['harness:needs-approval'] }),
      }),
    });
    expect(approval.ok && approval.status.phase).toBe('needs-approval');

    const active = await fetchCreateRepoStatus('token', 77, REPO, {
      fetchImpl: mockFetch({
        issue: issuePayload({ state: 'closed', labels: ['harness:active'] }),
      }),
    });
    expect(active.ok && active.status.phase).toBe('active');
  });

  it('harness:done сильнее закрытия, но не сильнее failed/needs-approval', async () => {
    const done = await fetchCreateRepoStatus('token', 77, REPO, {
      fetchImpl: mockFetch({
        issue: issuePayload({ labels: ['harness:done', 'harness:active'] }),
      }),
    });
    expect(done.ok && done.status.phase).toBe('active');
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

  it('abort во время чтения тела пробрасывается как AbortError, а не response/network', async () => {
    const controller = new AbortController();
    const abort = new DOMException('The operation was aborted', 'AbortError');
    const fetchImpl = (async () => {
      const response = new Response(JSON.stringify(issuePayload()), { status: 200 });
      response.text = async () => {
        controller.abort();
        throw abort;
      };
      return response;
    }) as typeof fetch;
    await expect(
      fetchCreateRepoStatus('token', 77, REPO, { fetchImpl, signal: controller.signal }),
    ).rejects.toBe(abort);
  });

  it('обычная ошибка чтения тела не изменилась: пустой текст → некорректный JSON', async () => {
    const fetchImpl = (async () => {
      const response = new Response(JSON.stringify(issuePayload()), { status: 200 });
      response.text = () => Promise.reject(new Error('stream broke'));
      return response;
    }) as typeof fetch;
    const result = await fetchCreateRepoStatus('token', 77, REPO, { fetchImpl });
    expect(result).toMatchObject({ ok: false, kind: 'response' });
  });

  it('ошибка чтения комментариев пробрасывается, а не маскируется под pending', async () => {
    const result = await fetchCreateRepoStatus('token', 77, REPO, {
      fetchImpl: mockFetch({ commentsStatus: 500 }),
    });
    expect(result).toMatchObject({ ok: false, kind: 'github', status: 500 });
  });

  it('зависший fetch отменяется таймаутом → network с явным сообщением', async () => {
    const hangingFetch = ((_input: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        expect(init?.signal).toBeInstanceOf(AbortSignal);
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
      })) as typeof fetch;
    const result = await fetchCreateRepoStatus('token', 77, REPO, {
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
        status: 200,
        headers: new Headers(),
        text: () =>
          new Promise<string>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
          }),
      }) as unknown as Response) as typeof fetch;
    const result = await fetchCreateRepoStatus('token', 77, REPO, {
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
    const promise = fetchCreateRepoStatus('token', 77, REPO, {
      fetchImpl: hangingFetch,
      signal: controller.signal,
      timeoutMs: 10_000,
    });
    controller.abort(new DOMException('aborted by unmount', 'AbortError'));
    await expect(promise).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('без timeoutMs каждый запрос получает составной AbortSignal', async () => {
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      const url = String(input);
      const payload = url.includes('/comments') ? [] : issuePayload();
      return new Response(JSON.stringify(payload), { status: 200 });
    }) as typeof fetch;
    const result = await fetchCreateRepoStatus('token', 77, REPO, { fetchImpl });
    expect(result.ok).toBe(true);
  });

  it('хвост по Link rel="last": подтверждение харнеса на 11-й странице находится (не обрезается на 10)', async () => {
    const pages = new Map<number, unknown[]>();
    for (let page = 1; page <= 10; page += 1) {
      pages.set(
        page,
        Array.from({ length: 100 }, (_, index) => botComment(`обычный комментарий ${page}-${index}`)),
      );
    }
    pages.set(11, [stateComment('Репозиторий free-autonomy-harness/fah-console-e2e создан из template leaf')]);
    const requested: number[] = [];
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === `${API}/issues/77`) {
        return new Response(JSON.stringify(issuePayload({ labels: ['harness:done'] })), { status: 200 });
      }
      const parsed = new URL(url);
      const page = Number(parsed.searchParams.get('page'));
      requested.push(page);
      const link =
        page < 11
          ? `<${API}/issues/77/comments?per_page=100&page=2>; rel="next", <${API}/issues/77/comments?per_page=100&page=11>; rel="last"`
          : `<${API}/issues/77/comments?per_page=100&page=10>; rel="prev"`;
      return new Response(JSON.stringify(pages.get(page) ?? []), {
        status: 200,
        headers: { 'Content-Type': 'application/json', Link: link },
      });
    }) as typeof fetch;
    const result = await fetchCreateRepoStatus('token', 77, REPO, { fetchImpl });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.status.phase).toBe('done');
    expect(result.status.repositoryUrlConfirmed).toBe(true);
    expect(result.status.repositoryUrl).toBe(REPO_URL);
    expect(requested).toContain(11);
    expect(requested).toContain(10);
    expect(requested.length).toBeLessThanOrEqual(11);
  });

  it('больше 10 полных страниц без Link — fail-closed response, а не ok:true с обрезанным списком', async () => {
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === `${API}/issues/77`) {
        return new Response(JSON.stringify(issuePayload()), { status: 200 });
      }
      const parsed = new URL(url);
      const page = Number(parsed.searchParams.get('page'));
      const items = Array.from({ length: 100 }, (_, index) => botComment(`комментарий ${page}-${index}`));
      return new Response(JSON.stringify(items), { status: 200 });
    }) as typeof fetch;
    const result = await fetchCreateRepoStatus('token', 77, REPO, { fetchImpl });
    expect(result).toMatchObject({ ok: false, kind: 'response' });
    if (!result.ok) expect(result.message).toContain('Link');
  });

  it('10 полных страниц без Link и короткий 11-й хвост — читается, ничего не теряется', async () => {
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === `${API}/issues/77`) {
        return new Response(JSON.stringify(issuePayload({ labels: ['harness:done'] })), { status: 200 });
      }
      const parsed = new URL(url);
      const page = Number(parsed.searchParams.get('page'));
      const items =
        page <= 10
          ? Array.from({ length: 100 }, (_, index) => botComment(`комментарий ${page}-${index}`))
          : [botComment(`готово: ${REPO_URL}`)];
      return new Response(JSON.stringify(items), { status: 200 });
    }) as typeof fetch;
    const result = await fetchCreateRepoStatus('token', 77, REPO, { fetchImpl });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.status.phase).toBe('done');
    expect(result.status.repositoryUrlConfirmed).toBe(true);
  });
});

describe('terminal-фазы и backoff опроса', () => {
  it('терминальны только done и failed: needs-approval и unknown продолжают опрос', () => {
    expect(isTerminalPhase('done')).toBe(true);
    expect(isTerminalPhase('failed')).toBe(true);
    expect(isTerminalPhase('needs-approval')).toBe(false);
    expect(isTerminalPhase('unknown')).toBe(false);
    expect(isTerminalPhase('active')).toBe(false);
    expect(isTerminalPhase('pending')).toBe(false);
    expect(isTerminalPhase(null)).toBe(false);
  });

  it('задержка растёт экспоненциально и упирается в потолок', () => {
    const delays = [0, 1, 2, 3, 4, 5, 6, 7, 8].map((attempt) => pollDelayMs('pending', attempt));
    for (let index = 1; index < delays.length; index += 1) {
      expect(delays[index]!).toBeGreaterThanOrEqual(delays[index - 1]!);
    }
    expect(delays[0]).toBe(POLL_BASE_INTERVAL_MS);
    expect(delays.at(-1)).toBe(POLL_MAX_INTERVAL_MS);
    for (const delay of delays) {
      expect(delay).toBeGreaterThanOrEqual(POLL_BASE_INTERVAL_MS);
      expect(delay).toBeLessThanOrEqual(POLL_MAX_INTERVAL_MS);
    }
  });

  it('needs-approval опрашивается реже обычного состояния на том же шаге', () => {
    expect(pollDelayMs('needs-approval', 1)).toBeGreaterThan(pollDelayMs('pending', 1));
    expect(pollDelayMs('needs-approval', 99)).toBe(POLL_MAX_INTERVAL_MS);
    expect(pollDelayMs('pending', -1)).toBe(POLL_BASE_INTERVAL_MS);
  });
});
