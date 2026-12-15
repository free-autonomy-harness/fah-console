import { describe, expect, it } from 'vitest';
import {
  TEST_USER_DIARY_MARKER,
  TEST_USER_VERDICT_COMMENT_MARKER,
  extractPrLinks,
  extractVerdictReason,
  loadTestUserResults,
  mapDiaryVerdict,
  normalizeVerdictToken,
  parseIssueRef,
  parseLastPageFromLinkHeader,
  parseTestUserDiaryFields,
  runFailureReason,
  verdictLabel,
} from './testUser';

function json(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function text(payload: string, status = 200): Response {
  return new Response(payload, { status });
}

const TOKEN = 'test-token';

function diaryNote(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 555,
    html_url: 'https://github.com/free-autonomy-harness/fah-core/issues/15#issuecomment-555',
    created_at: '2026-12-14T15:01:45Z',
    body: [
      TEST_USER_DIARY_MARKER,
      '',
      '- Проект: fain',
      '- Вердикт: continue ⚠️',
      '- Дата: 2026-12-14',
      '- Расхождений: 6',
      '- Новых задач: 1',
      '- Живой URL: https://free-autonomy-harness.github.io/fain/',
      '- Ишью: https://github.com/free-autonomy-harness/fah-core/issues/25',
    ].join('\n'),
    ...overrides,
  };
}

const FULL_VERDICT = [
  '## ⚠️ Тестовый пользователь: у изначального ишью остались пробелы',
  '',
  '- Проверено на живом URL: https://free-autonomy-harness.github.io/fah-console/',
  '',
  '### Работает хорошо',
  '- Вход работает',
  '',
  '### Сломано/раздражает',
  '- **Кнопка сломана** при быстром клике, см. https://github.com/free-autonomy-harness/fah-console/pull/21',
  '- Вторая проблема',
  '',
  TEST_USER_VERDICT_COMMENT_MARKER,
].join('\n');

describe('testUser: парсинг сводок дневника', () => {
  it('разбирает поля по образцу daily.py и игнорирует неизвестные подписи', () => {
    expect(
      parseTestUserDiaryFields(
        '- Проект: console\n- Вердикт: done ✅\n- Что-то лишнее: x\nне список: y\n- Расхождений: не число',
      ),
    ).toEqual({ project: 'console', verdict: 'done ✅', mismatches: 'не число' });
  });

  it('нормализует токен вердикта и подписи', () => {
    expect(normalizeVerdictToken('continue ⚠️')).toBe('continue');
    expect(normalizeVerdictToken('done ✅')).toBe('done');
    expect(normalizeVerdictToken('  NEW_TASKS x')).toBe('new_tasks');
    expect(normalizeVerdictToken(null)).toBeNull();
    expect(normalizeVerdictToken('⚠️')).toBeNull();
    expect(verdictLabel('done')).toBe('выполнено');
    expect(verdictLabel('continue')).toBe('остались пробелы');
    expect(verdictLabel(null)).toBe('вердикт не указан');
  });

  it('маппит комментарий дневника в запись, битые записи отсекает', () => {
    const entry = mapDiaryVerdict(diaryNote());
    expect(entry).toMatchObject({
      project: 'fain',
      verdictToken: 'continue',
      verdictRaw: 'continue ⚠️',
      dateLabel: '2026-12-14',
      mismatches: 6,
      tasks: 1,
      liveUrl: 'https://free-autonomy-harness.github.io/fain/',
      issueUrl: 'https://github.com/free-autonomy-harness/fah-core/issues/25',
      issueRepo: 'free-autonomy-harness/fah-core',
      issueNumber: 25,
    });
    expect(mapDiaryVerdict(diaryNote({ body: 'без маркера' }))).toBeNull();
    expect(mapDiaryVerdict(diaryNote({ created_at: 'не дата' }))).toBeNull();
    expect(mapDiaryVerdict({ body: TEST_USER_DIARY_MARKER })).toBeNull();
    // Без html_url ссылка строится из id комментария.
    const built = mapDiaryVerdict(diaryNote({ html_url: undefined }));
    expect(built?.commentUrl).toContain('#issuecomment-555');
  });

  it('разбирает ссылку issue и отбрасывает прочие URL', () => {
    expect(parseIssueRef('https://github.com/free-autonomy-harness/fah-core/issues/48')).toEqual({
      repo: 'free-autonomy-harness/fah-core',
      number: 48,
    });
    expect(parseIssueRef('https://github.com/free-autonomy-harness/fah-core/pull/3')).toBeNull();
    expect(parseIssueRef('http://github.com/free-autonomy-harness/fah-core/issues/48')).toBeNull();
    expect(parseIssueRef(null)).toBeNull();
  });
});

describe('testUser: причина и PR из полного вердикта', () => {
  it('берёт первый пункт «Сломано/раздражает» с лёгкой чисткой markdown', () => {
    expect(extractVerdictReason(FULL_VERDICT)).toContain('Кнопка сломана');
    expect(extractVerdictReason(FULL_VERDICT)).not.toContain('**');
  });

  it('fallback на «Не хватает относительно ишью», null без разделов', () => {
    const body = '### Не хватает относительно ишью\n- Нет экспорта\n\n### Работает хорошо\n- Всё';
    expect(extractVerdictReason(body)).toBe('Нет экспорта');
    expect(extractVerdictReason('просто текст')).toBeNull();
  });

  it('длинную причину обрезает по словам с многоточием', () => {
    const long = `### Сломано/раздражает\n- ${'очень длинная проблема '.repeat(30)}`;
    const reason = extractVerdictReason(long);
    expect(reason).not.toBeNull();
    expect(reason!.length).toBeLessThanOrEqual(241);
    expect(reason!.endsWith('…')).toBe(true);
  });

  it('извлекает PR-ссылки с дедупом и игнорирует мусор', () => {
    expect(
      extractPrLinks(
        'см https://github.com/free-autonomy-harness/fah-console/pull/21 и снова https://github.com/free-autonomy-harness/fah-console/pull/21 конец',
      ),
    ).toEqual([{ url: 'https://github.com/free-autonomy-harness/fah-console/pull/21', number: 21 }]);
    expect(extractPrLinks('https://example.com/pull/1')).toEqual([]);
  });

  it('причина прогона зависит от conclusion', () => {
    expect(runFailureReason({ status: 'completed', conclusion: 'failure' })).toContain('ошибкой');
    expect(runFailureReason({ status: 'completed', conclusion: 'success' })).toBeNull();
    expect(runFailureReason({ status: 'in_progress', conclusion: null })).toBeNull();
    expect(runFailureReason({ status: 'completed', conclusion: 'timed_out' })).toContain('тайм-аут');
  });
});

function runPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 777,
    run_number: 9,
    name: 'work / test-user',
    status: 'completed',
    conclusion: 'success',
    display_title: 'work / test-user',
    html_url: 'https://github.com/free-autonomy-harness/fah-work/actions/runs/777',
    created_at: '2026-12-14T14:58:18Z',
    event: 'workflow_dispatch',
    ...overrides,
  };
}

interface MockOptions {
  diary?: unknown[];
  diaryStatus?: number;
  runs?: unknown[];
  issueComments?: Record<string, unknown[]>;
  workflowsStatus?: number;
}

function mockFetch(options: MockOptions): typeof fetch {
  return (async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url.includes('/contents/targets/core.yml')) {
      return text('alias: core\nrepo: free-autonomy-harness/fah-core\n');
    }
    if (url.includes('/contents/targets/work.yml')) {
      return text('alias: work\nrepo: free-autonomy-harness/fah-work\n');
    }
    if (url.includes('/issues/15/comments')) {
      const status = options.diaryStatus ?? 200;
      return json(status === 200 ? (options.diary ?? []) : { message: 'error' }, status);
    }
    if (url.includes('/actions/workflows/440/runs')) {
      return json({ workflow_runs: options.runs ?? [], total_count: (options.runs ?? []).length });
    }
    if (url.endsWith('/actions/workflows?per_page=100') || url.includes('/actions/workflows?')) {
      const status = options.workflowsStatus ?? 200;
      if (status !== 200) return json({ message: 'error' }, status);
      return json({
        workflows: url.includes('/repos/free-autonomy-harness/fah-work/')
          ? [{ id: 440, name: 'work / test-user', path: '.github/workflows/test-user.yml', state: 'active' }]
          : [
              { id: 101, name: 'core / dispatch', path: '.github/workflows/dispatch.yml', state: 'active' },
              { id: 102, name: 'core / publish', path: '.github/workflows/publish.yml', state: 'active' },
            ],
      });
    }
    const issueMatch = /\/issues\/(\d+)\/comments/.exec(url);
    if (issueMatch !== null) {
      return json(options.issueComments?.[issueMatch[1]!] ?? []);
    }
    return json({ message: 'unmocked' }, 404);
  }) as typeof fetch;
}

/**
 * Пагинированный дневник: 12 страниц по 100 комментариев (> лимита дневника
 * в 10 страниц), свежая сводка — на последней. Старое чтение с первой
 * страницы упиралось в page=10 и её не видело.
 */
function paginatedDiaryMock(options: { withLink: boolean; duplicateFreshOnLastPage?: boolean }): {
  fetchImpl: typeof fetch;
  diaryPages: number[];
} {
  const fresh = diaryNote({ id: 9999 });
  const all: Array<Record<string, unknown>> = [];
  for (let id = 1; id <= 1100; id += 1) {
    all.push({
      id,
      html_url: `https://github.com/free-autonomy-harness/fah-core/issues/15#issuecomment-${id}`,
      created_at: new Date(Date.UTC(2020, 0, 1) + id * 60_000).toISOString(),
      body: 'очередной комментарий дневника без маркера',
    });
  }
  all.push(fresh);
  const perPage = 100;
  const lastPage = Math.ceil(all.length / perPage);
  const diaryPages: number[] = [];
  const fetchImpl = (async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url.includes('/contents/targets/core.yml')) {
      return text('alias: core\nrepo: free-autonomy-harness/fah-core\n');
    }
    if (url.includes('/contents/targets/work.yml')) {
      return text('alias: work\nrepo: free-autonomy-harness/fah-work\n');
    }
    if (url.includes('/issues/15/comments')) {
      const page = Number(new URL(url).searchParams.get('page') ?? '1');
      diaryPages.push(page);
      const items = all.slice((page - 1) * perPage, page * perPage);
      const pageItems =
        page === lastPage && options.duplicateFreshOnLastPage === true ? [...items, { ...fresh }] : items;
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (options.withLink) {
        headers.Link =
          `<https://api.github.com/repos/free-autonomy-harness/fah-core/issues/15/comments?per_page=100&page=2>; rel="next", ` +
          `<https://api.github.com/repos/free-autonomy-harness/fah-core/issues/15/comments?per_page=100&page=${lastPage}>; rel="last"`;
      }
      return new Response(JSON.stringify(pageItems), { status: 200, headers });
    }
    if (url.includes('/issues/15')) {
      return json({ number: 15, comments: all.length });
    }
    if (url.includes('/issues/25/comments')) {
      return json([]);
    }
    if (url.includes('/actions/workflows/440/runs')) {
      return json({ workflow_runs: [], total_count: 0 });
    }
    if (url.includes('/actions/workflows?')) {
      return json({
        workflows: url.includes('/repos/free-autonomy-harness/fah-work/')
          ? [{ id: 440, name: 'work / test-user', path: '.github/workflows/test-user.yml', state: 'active' }]
          : [],
      });
    }
    return json({ message: 'unmocked' }, 404);
  }) as typeof fetch;
  return { fetchImpl, diaryPages };
}

describe('testUser: загрузка результатов', () => {
  it('данные: сводки дневника + обогащение полным вердиктом + прогоны', async () => {
    const consoleNote = diaryNote({
      id: 556,
      created_at: '2026-12-14T14:59:39Z',
      html_url: 'https://github.com/free-autonomy-harness/fah-core/issues/15#issuecomment-556',
      body: [
        TEST_USER_DIARY_MARKER,
        '- Проект: console',
        '- Вердикт: continue ⚠️',
        '- Расхождений: 6',
        '- Ишью: https://github.com/free-autonomy-harness/fah-core/issues/48',
      ].join('\n'),
    });
    const result = await loadTestUserResults(TOKEN, {
      fetchImpl: mockFetch({
        diary: [diaryNote(), consoleNote],
        runs: [
          runPayload({ id: 778, conclusion: 'failure', created_at: '2026-12-13T20:37:25Z' }),
          runPayload(),
        ],
        issueComments: { '48': [{ body: FULL_VERDICT }] },
      }),
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.warnings).toEqual([]);
    // Свежие сверху.
    expect(result.verdicts.map((entry) => entry.project)).toEqual(['fain', 'console']);
    const enriched = result.verdicts[1]!;
    expect(enriched.reason).toContain('Кнопка сломана');
    expect(enriched.prLinks).toEqual([
      { url: 'https://github.com/free-autonomy-harness/fah-console/pull/21', number: 21 },
    ]);
    // У fain полного вердикта в моке нет — причина не выдумывается.
    expect(result.verdicts[0]!.reason).toBeNull();
    expect(result.runs).toHaveLength(2);
    expect(result.runs[0]).toMatchObject({ id: 777, conclusion: 'success', failureReason: null });
    expect(result.runs[1]?.failureReason).toContain('ошибкой');
    expect(result.workflowRunsUrl).toBe(
      'https://github.com/free-autonomy-harness/fah-work/actions/workflows/test-user.yml',
    );
  });

  it('empty: нет сводок и прогонов — честный пустой результат без фейков', async () => {
    const result = await loadTestUserResults(TOKEN, {
      fetchImpl: mockFetch({ diary: [], runs: [] }),
    });
    expect(result).toMatchObject({ ok: true, verdicts: [], runs: [] });
  });

  it('один источник упал: данные другого плюс предупреждение', async () => {
    const result = await loadTestUserResults(TOKEN, {
      fetchImpl: mockFetch({ diaryStatus: 403, runs: [runPayload()] }),
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.verdicts).toEqual([]);
    expect(result.runs).toHaveLength(1);
    expect(result.warnings.join(' ')).toContain('дневника');
    // Флаги недоступности — чтобы вид не утверждал «в дневнике нет сводок».
    expect(result.diaryUnavailable).toBe(true);
    expect(result.runsUnavailable).toBe(false);
  });

  it('пагинация по Link: свежая сводка на последней (>10-й) странице дневника находится, дубли по id отсечены', async () => {
    expect(
      parseLastPageFromLinkHeader(
        '<https://api.github.com/x?page=2>; rel="next", <https://api.github.com/x?page=12>; rel="last"',
      ),
    ).toBe(12);
    expect(parseLastPageFromLinkHeader(null)).toBeNull();
    expect(parseLastPageFromLinkHeader('<https://api.github.com/x?page=2>; rel="next"')).toBeNull();

    const mock = paginatedDiaryMock({ withLink: true, duplicateFreshOnLastPage: true });
    const result = await loadTestUserResults(TOKEN, { fetchImpl: mock.fetchImpl });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // Читали с конца: страница 12 запрошена, страницы 2 (вне хвоста) — нет.
    expect(mock.diaryPages).toContain(12);
    expect(mock.diaryPages).not.toContain(2);
    expect(result.verdicts).toHaveLength(1);
    expect(result.verdicts[0]).toMatchObject({
      project: 'fain',
      verdictToken: 'continue',
      commentUrl: 'https://github.com/free-autonomy-harness/fah-core/issues/15#issuecomment-555',
    });
  });

  it('пагинация по issue.comments без Link: последняя страница вычисляется из счётчика', async () => {
    const mock = paginatedDiaryMock({ withLink: false });
    const result = await loadTestUserResults(TOKEN, { fetchImpl: mock.fetchImpl });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(mock.diaryPages).toContain(12);
    expect(result.verdicts).toHaveLength(1);
    expect(result.verdicts[0]?.project).toBe('fain');
  });

  it('причина/PR из полного вердикта — только самой свежей сводке issue, старой не достаются', async () => {
    const older = diaryNote({
      id: 557,
      created_at: '2026-12-13T14:59:39Z',
      html_url: 'https://github.com/free-autonomy-harness/fah-core/issues/15#issuecomment-557',
      body: [
        TEST_USER_DIARY_MARKER,
        '- Проект: console',
        '- Вердикт: continue ⚠️',
        '- Ишью: https://github.com/free-autonomy-harness/fah-core/issues/48',
      ].join('\n'),
    });
    const freshest = diaryNote({
      id: 556,
      created_at: '2026-12-14T14:59:39Z',
      html_url: 'https://github.com/free-autonomy-harness/fah-core/issues/15#issuecomment-556',
      body: [
        TEST_USER_DIARY_MARKER,
        '- Проект: console',
        '- Вердикт: continue ⚠️',
        '- Ишью: https://github.com/free-autonomy-harness/fah-core/issues/48',
      ].join('\n'),
    });
    const result = await loadTestUserResults(TOKEN, {
      fetchImpl: mockFetch({ diary: [older, freshest], runs: [], issueComments: { '48': [{ body: FULL_VERDICT }] } }),
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.verdicts).toHaveLength(2);
    // Порядок — свежие сверху; причина/PR у свежей, у старой остаются пустыми.
    expect(result.verdicts[0]?.reason).toContain('Кнопка сломана');
    expect(result.verdicts[0]?.prLinks).toEqual([
      { url: 'https://github.com/free-autonomy-harness/fah-console/pull/21', number: 21 },
    ]);
    expect(result.verdicts[1]?.reason).toBeNull();
    expect(result.verdicts[1]?.prLinks).toEqual([]);
  });

  it('упали оба источника — явная ошибка, а не пустой список', async () => {
    const result = await loadTestUserResults(TOKEN, {
      fetchImpl: mockFetch({ diaryStatus: 500, workflowsStatus: 500, runs: [] }),
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.message).toContain('Не удалось загрузить результаты test-user');
    expect(result.message).toContain('Повторить');
  });
});
