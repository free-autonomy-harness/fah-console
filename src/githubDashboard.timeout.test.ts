import { describe, expect, it, vi } from 'vitest';
import {
  DashboardRequestError,
  createCommentsCache,
  dashboardErrorMessage,
  loadDashboard,
} from './githubDashboard';

// Регрессия к #69: часть fetch-реализаций (и моки) на abort составного
// сигнала отклоняет DOMException('AbortError'), а не signal.reason
// (TimeoutError). Таймаут обязан становиться DashboardRequestError «не ответил
// за N мс», а не сырым AbortError (который ConsolePage принимает за отмену
// unmount и молча теряет ошибку всего дашборда).

const TARGETS_LISTING_PATH = '/repos/free-autonomy-harness/fah-core/contents/targets';

function json(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function text(payload: string, status = 200): Response {
  return new Response(payload, { status });
}

function manifest(alias: string): string {
  return `alias: ${alias}\nrepo: free-autonomy-harness/fah-${alias}\n`;
}

function targetsListing(aliases: string[]): Array<Record<string, unknown>> {
  return aliases.map((alias) => ({ name: `${alias}.yml`, type: 'file' }));
}

function listingAndManifestFetch(
  issueBehaviour: (url: URL, init?: RequestInit) => Promise<Response> | undefined,
): typeof fetch {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    if (url.pathname === TARGETS_LISTING_PATH) {
      return json(targetsListing(['fain', 'core']));
    }
    const manifestAlias = /\/contents\/targets\/([a-z]+)\.yml$/.exec(url.pathname)?.[1];
    if (manifestAlias !== undefined) return text(manifest(manifestAlias));
    const override = issueBehaviour(url, init);
    if (override !== undefined) return override;
    return json([]);
  }) as unknown as typeof fetch;
}

function abortErrorOnAbort<T>(init?: RequestInit): Promise<T> {
  return new Promise<T>((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () =>
      reject(new DOMException('The operation was aborted.', 'AbortError')),
    );
  });
}

describe('githubDashboard: таймаут с AbortError от fetch-реализации', () => {
  it('таймаут fetch листинга (fetch отклоняет AbortError) → DashboardRequestError с «5 мс», не сырой AbortError', async () => {
    const fetchImpl = ((_input: RequestInfo | URL, init?: RequestInit) =>
      abortErrorOnAbort<Response>(init)) as typeof fetch;
    const error = await loadDashboard('token', { fetchImpl, timeoutMs: 5 }).catch(
      (cause: unknown) => cause,
    );
    expect(error).toBeInstanceOf(DashboardRequestError);
    expect((error as Error).message).toMatch(/не ответил за 5 мс/);
  });

  it('таймаут fetch issues одной карточки (AbortError) → issuesError карточки, остальные проекты живы', async () => {
    const fetchImpl = listingAndManifestFetch((url, init) => {
      if (url.pathname.includes('/issues') && url.searchParams.get('labels') === 'target:fain') {
        return abortErrorOnAbort<Response>(init);
      }
      return undefined;
    });
    const result = await loadDashboard('token', {
      fetchImpl,
      timeoutMs: 5,
      commentsCache: createCommentsCache(),
    });
    const fain = result.find((project) => project.alias === 'fain');
    const core = result.find((project) => project.alias === 'core');
    expect(fain?.issuesError).toMatch(/не ответил за 5 мс/);
    expect(fain?.issuesError).not.toMatch(/AbortError|aborted/i);
    expect(core?.issuesError).toBeNull();
  });

  it('таймаут чтения тела (text/json отклоняет AbortError) → DashboardRequestError с «5 мс»', async () => {
    const bodyFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname === TARGETS_LISTING_PATH) {
        return {
          ok: true,
          status: 200,
          json: () => abortErrorOnAbort<unknown>(init),
          text: () => abortErrorOnAbort<string>(init),
        } as unknown as Response;
      }
      return json([]);
    }) as unknown as typeof fetch;
    const error = await loadDashboard('token', { fetchImpl: bodyFetch, timeoutMs: 5 }).catch(
      (cause: unknown) => cause,
    );
    expect(error).toBeInstanceOf(DashboardRequestError);
    expect((error as Error).message).toMatch(/не ответил за 5 мс/);

    const manifestBodyFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname === TARGETS_LISTING_PATH) return json(targetsListing(['fain']));
      if (url.pathname.includes('/contents/targets/')) {
        return {
          ok: true,
          status: 200,
          json: () => abortErrorOnAbort<unknown>(init),
          text: () => abortErrorOnAbort<string>(init),
        } as unknown as Response;
      }
      return json([]);
    }) as unknown as typeof fetch;
    const result = await loadDashboard('token', {
      fetchImpl: manifestBodyFetch,
      timeoutMs: 5,
      commentsCache: createCommentsCache(),
    });
    expect(result[0]?.manifestError).toMatch(/не ответил за 5 мс/);
  });

  it('внешний abort по-прежнему пробрасывается как AbortError (и при AbortError-реализации)', async () => {
    const controller = new AbortController();
    const fetchImpl = ((_input: RequestInfo | URL, init?: RequestInit) =>
      abortErrorOnAbort<Response>(init)) as typeof fetch;
    const promise = loadDashboard('token', {
      fetchImpl,
      signal: controller.signal,
      timeoutMs: 10_000,
    });
    controller.abort(new DOMException('aborted by unmount', 'AbortError'));
    await expect(promise).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('dashboardErrorMessage показывает понятный текст таймаута, а не «неожиданные данные»', async () => {
    const fetchImpl = ((_input: RequestInfo | URL, init?: RequestInit) =>
      abortErrorOnAbort<Response>(init)) as typeof fetch;
    const error = await loadDashboard('token', { fetchImpl, timeoutMs: 5 }).catch(
      (cause: unknown) => cause,
    );
    expect(dashboardErrorMessage(error)).toMatch(/не ответил за 5 мс/);
  });
});
