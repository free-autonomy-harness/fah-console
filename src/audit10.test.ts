import { describe, expect, it, vi } from 'vitest';
import { KEY_VAULT_REPO } from './config';
import { HARNESS_BOT_LOGIN } from './dashboard';
import { createCommentsCache, loadDashboard } from './githubDashboard';
import { loadRunbookViewerContext } from './runbook';

// Регрессии audit10:
// 1) loadRunbookViewerContext читал только первую страницу /actions/secrets
//    (per_page=100): при >100 repo-секретах ключ со 2-й страницы давал «нет в
//    репозитории» в чек-листе, хотя он задан (та же болезнь, что keyVault #84).
// 2) githubDashboard.loadComments читал первые MAX_PAGES страниц комментариев:
//    GitHub отдаёт комментарии от старых к новым, поэтому свежий harness-state
//    /PR-комментарий в хвосте >1000 комментариев молча терялся (issue #15
//    давно перевалил 1000 комментариев).

const API = 'https://api.github.com';
const REPO_URL = `${API}/repos/${KEY_VAULT_REPO}`;
const SECRETS_URL = `${REPO_URL}/actions/secrets`;
const TARGETS_LISTING_PATH = `/repos/free-autonomy-harness/fah-core/contents/targets`;

function jsonResponse(status: number, body: string, headers: Record<string, string> = {}): Response {
  return new Response(body, {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

function secrets(name: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { name, updated_at: '2026-12-01T00:00:00Z', ...extra };
}

describe('loadRunbookViewerContext: пагинация repo-секретов (audit10)', () => {
  it('читает все страницы по Link rel="next" и находит ключ на 2-й странице', async () => {
    const first = [
      'OTHER_SECRET',
      ...Array.from({ length: 99 }, (_, index) => `OTHER_SECRET_${index}`),
    ];
    const requested: string[] = [];
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = String(input);
      requested.push(url);
      if (url === REPO_URL) {
        return jsonResponse(200, JSON.stringify({ permissions: { admin: true } }));
      }
      if (url === `${SECRETS_URL}?per_page=100`) {
        return jsonResponse(
          200,
          JSON.stringify({ total_count: 101, secrets: first.map((name) => secrets(name)) }),
          {
            Link: `<${SECRETS_URL}?per_page=100&page=2>; rel="next", <${SECRETS_URL}?per_page=100&page=2>; rel="last"`,
          },
        );
      }
      if (url === `${SECRETS_URL}?per_page=100&page=2`) {
        return jsonResponse(
          200,
          JSON.stringify({ total_count: 101, secrets: [secrets('slot_key_2')] }),
        );
      }
      return jsonResponse(404, '{"message":"Not Found"}');
    }) as typeof fetch;

    const context = await loadRunbookViewerContext('token-admin', { fetchImpl });

    expect(context.isAdmin).toBe(true);
    expect(context.secretNames).not.toBeNull();
    expect(context.secretNames?.has('SLOT_KEY_2')).toBe(true);
    expect(context.secretNames?.has('OTHER_SECRET')).toBe(true);
    expect(requested.filter((url) => url.startsWith(SECRETS_URL))).toHaveLength(2);
  });

  it('ошибка на 2-й странице → secretNames null, а не усечённый набор', async () => {
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === REPO_URL) {
        return jsonResponse(200, JSON.stringify({ permissions: { admin: true } }));
      }
      if (url === `${SECRETS_URL}?per_page=100`) {
        return jsonResponse(200, JSON.stringify({ secrets: [secrets('slot_key_1')] }), {
          Link: `<${SECRETS_URL}?per_page=100&page=2>; rel="next"`,
        });
      }
      return jsonResponse(500, '{"message":"boom"}');
    }) as typeof fetch;

    const context = await loadRunbookViewerContext('token-admin', { fetchImpl });
    expect(context).toEqual({ isAdmin: true, secretNames: null });
  });

  it('Link пагинации на чужой хост отклоняется: токен не уходит с ним, secretNames null', async () => {
    const requested: string[] = [];
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = String(input);
      requested.push(url);
      if (url === REPO_URL) {
        return jsonResponse(200, JSON.stringify({ permissions: { admin: true } }));
      }
      return jsonResponse(200, JSON.stringify({ secrets: [secrets('slot_key_1')] }), {
        Link: '<https://evil.example/steal?page=2>; rel="next"',
      });
    }) as typeof fetch;

    const context = await loadRunbookViewerContext('token-admin', { fetchImpl });
    expect(context).toEqual({ isAdmin: true, secretNames: null });
    expect(requested.some((url) => url.includes('evil.example'))).toBe(false);
  });

  it('повторяющаяся ссылка пагинации не зацикливает загрузку', async () => {
    let secretsCalls = 0;
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === REPO_URL) {
        return jsonResponse(200, JSON.stringify({ permissions: { admin: true } }));
      }
      secretsCalls += 1;
      return jsonResponse(200, JSON.stringify({ secrets: [secrets('slot_key_1')] }), {
        Link: `<${SECRETS_URL}?per_page=100>; rel="next"`,
      });
    }) as typeof fetch;

    const context = await loadRunbookViewerContext('token-admin', { fetchImpl });
    expect(context).toEqual({ isAdmin: true, secretNames: null });
    expect(secretsCalls).toBe(1);
  });

  function paginatedSecretsFetch(totalPages: number): { fetchImpl: typeof fetch; getSecretsCalls: () => number } {
    let secretsCalls = 0;
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.toString() === REPO_URL) {
        return jsonResponse(200, JSON.stringify({ permissions: { admin: true } }));
      }
      if (url.pathname === `/repos/${KEY_VAULT_REPO}/actions/secrets`) {
        secretsCalls += 1;
        const page = Number(url.searchParams.get('page') ?? '1');
        const headers: Record<string, string> = {};
        if (page < totalPages) {
          headers.Link = `<${SECRETS_URL}?per_page=100&page=${page + 1}>; rel="next"`;
        }
        return jsonResponse(200, JSON.stringify({ secrets: [secrets(`secret_page_${page}`)] }), headers);
      }
      return jsonResponse(404, '{"message":"Not Found"}');
    }) as typeof fetch;
    return { fetchImpl, getSecretsCalls: () => secretsCalls };
  }

  it('читает ровно 20 страниц (граница VIEWER_SECRETS_MAX_PAGES = 20)', async () => {
    const { fetchImpl, getSecretsCalls } = paginatedSecretsFetch(20);
    const context = await loadRunbookViewerContext('token-admin', { fetchImpl });

    expect(context.isAdmin).toBe(true);
    expect(context.secretNames).not.toBeNull();
    expect(context.secretNames?.has('SECRET_PAGE_1')).toBe(true);
    expect(context.secretNames?.has('SECRET_PAGE_20')).toBe(true);
    expect(getSecretsCalls()).toBe(20);
  });

  it('превышение лимита 20 страниц (>20) → secretNames null, 21-я страница не запрашивается', async () => {
    const { fetchImpl, getSecretsCalls } = paginatedSecretsFetch(21);
    const context = await loadRunbookViewerContext('token-admin', { fetchImpl });

    expect(context).toEqual({ isAdmin: true, secretNames: null });
    expect(getSecretsCalls()).toBe(20);
  });
});

describe('githubDashboard: комментарии читаются с конца (audit10)', () => {
  const ISSUE_NUMBER = 15;

  function issuePayload(number: number): Record<string, unknown> {
    return {
      number,
      title: `issue ${number}`,
      state: 'open',
      labels: [{ name: 'target:core' }],
      html_url: `https://github.com/free-autonomy-harness/fah-core/issues/${number}`,
      updated_at: '2026-12-10T10:00:00Z',
      comments: 1,
    };
  }

  function comment(id: number, body: string): Record<string, unknown> {
    return { id, user: { login: HARNESS_BOT_LOGIN }, body };
  }

  function stateComment(summary: string): string {
    return `<!-- harness-state v1 -->\n\`\`\`json\n${JSON.stringify({ summary })}\n\`\`\``;
  }

  /** Комментарии issue #N: страница 1 всегда, затем page по срезу. */
  function dashboardFetch(
    totalComments: number,
    options: { withLink?: boolean; extraLastPageDuplicate?: boolean } = {},
  ): typeof fetch {
    const perPage = 100;
    const lastPage = Math.ceil(totalComments / perPage);
    return vi.fn(async (input: RequestInfo | URL): Promise<Response> => {
      const url = new URL(String(input));
      if (url.pathname === TARGETS_LISTING_PATH) {
        return jsonResponse(200, JSON.stringify([{ name: 'core.yml', type: 'file' }]));
      }
      if (url.pathname === `/repos/free-autonomy-harness/fah-core/contents/targets/core.yml`) {
        return new Response('alias: core\nrepo: free-autonomy-harness/fah-core\n', { status: 200 });
      }
      if (url.pathname === '/repos/free-autonomy-harness/fah-core/issues') {
        return jsonResponse(200, JSON.stringify([issuePayload(ISSUE_NUMBER)]));
      }
      if (url.pathname === `/repos/free-autonomy-harness/fah-core/issues/${ISSUE_NUMBER}/comments`) {
        const page = Number(url.searchParams.get('page') ?? '1');
        const all = Array.from({ length: totalComments }, (_, index) =>
          index === totalComments - 1
            ? comment(totalComments, stateComment('свежий итог'))
            : comment(index + 1, 'обычный комментарий'),
        );
        const items = all.slice((page - 1) * perPage, page * perPage);
        const headers: Record<string, string> = {};
        if (options.withLink === true) {
          headers.Link =
            `<${API}/repos/free-autonomy-harness/fah-core/issues/${ISSUE_NUMBER}/comments?per_page=100&page=2>; rel="next", ` +
            `<${API}/repos/free-autonomy-harness/fah-core/issues/${ISSUE_NUMBER}/comments?per_page=100&page=${lastPage}>; rel="last"`;
        }
        const body =
          options.extraLastPageDuplicate === true && page === lastPage && items.length > 0
            ? [...items, items[0]]
            : items;
        return jsonResponse(200, JSON.stringify(body), headers);
      }
      throw new Error(`unexpected URL ${url.toString()}`);
    }) as unknown as typeof fetch;
  }

  it('>10 страниц с Link rel="last": свежий state-комментарий в хвосте находится', async () => {
    const fetchImpl = dashboardFetch(1100, { withLink: true, extraLastPageDuplicate: true });
    const result = await loadDashboard('token', {
      fetchImpl,
      commentsCache: createCommentsCache(),
    });
    const core = result.find((project) => project.alias === 'core');
    expect(core?.issuesError).toBeNull();
    expect(core?.tasks[0]?.detailsError).toBeNull();
    expect(core?.tasks[0]?.summary).toBe('свежий итог');
  });

  it('без Link после 10 полных страниц: короткая 11-я дочитывается, свежий итог найден', async () => {
    const fetchImpl = dashboardFetch(1050);
    const result = await loadDashboard('token', {
      fetchImpl,
      commentsCache: createCommentsCache(),
    });
    const core = result.find((project) => project.alias === 'core');
    expect(core?.tasks[0]?.detailsError).toBeNull();
    expect(core?.tasks[0]?.summary).toBe('свежий итог');
  });

  it('без Link и 11-я страница полная (>1100): молчаливого усечения нет — detailsError', async () => {
    const fetchImpl = dashboardFetch(1100);
    const result = await loadDashboard('token', {
      fetchImpl,
      commentsCache: createCommentsCache(),
    });
    const core = result.find((project) => project.alias === 'core');
    expect(core?.tasks[0]?.summary).toBeNull();
    expect(core?.tasks[0]?.detailsError).not.toBeNull();
  });
});
