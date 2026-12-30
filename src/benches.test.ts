import { describe, expect, it } from 'vitest';
import {
  BENCH_STEP_PREFIX,
  extractBenchConclusion,
  loadBenchEntries,
  mapBenchRun,
  parseAgentRunTitle,
  parseBenchRunsPayload,
  resolveBenchConclusion,
} from './benches';
import { BENCH_RUNS_LIMIT, BENCH_WORKFLOW_KEY, BENCH_WORKFLOW_NAME, WORK_REPO } from './config';
import { WORKFLOW_NAMES } from './runs';

describe('конфиг бенчей согласован с картой workflow', () => {
  it('имя workflow агента совпадает с WORKFLOW_NAMES и репо work взят из SHARED_REPOS', () => {
    expect(BENCH_WORKFLOW_NAME).toBe(WORKFLOW_NAMES[BENCH_WORKFLOW_KEY]);
    expect(WORK_REPO).toBe('free-autonomy-harness/fah-work');
  });
});

function json(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function runPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 52447363395,
    display_title: 'agent console issue-42',
    name: 'work / agent',
    status: 'completed',
    conclusion: 'success',
    html_url: 'https://github.com/free-autonomy-harness/fah-work/actions/runs/52447363395',
    created_at: '2026-12-28T10:00:00Z',
    ...overrides,
  };
}

function jobsPayload(steps: unknown[]): Record<string, unknown> {
  return { total_count: 1, jobs: [{ id: 1, name: 'agent', steps }] };
}

function benchStep(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    name: 'Bench report (Harness², post-publish)',
    status: 'completed',
    conclusion: 'success',
    ...overrides,
  };
}

describe('parseAgentRunTitle: заголовок прогона агента', () => {
  it('«agent <target> issue-<N>» распознаётся строго', () => {
    expect(parseAgentRunTitle('agent console issue-42')).toEqual({ target: 'console', issue: 42 });
    expect(parseAgentRunTitle('  Agent FAH-Core issue-7  ')).toEqual({ target: 'fah-core', issue: 7 });
  });

  it('чужой/пустой заголовок не ломает парсер', () => {
    expect(parseAgentRunTitle('')).toEqual({ target: null, issue: null });
    expect(parseAgentRunTitle('work / agent')).toEqual({ target: null, issue: null });
    expect(parseAgentRunTitle('console #66')).toEqual({ target: 'console', issue: 66 });
  });

  it('нулевой issue не принимается', () => {
    expect(parseAgentRunTitle('agent console issue-0')).toEqual({ target: 'console', issue: null });
  });
});

describe('parseBenchRunsPayload / mapBenchRun: разбор списка прогонов', () => {
  it('маппит корректный прогон с targetLabel и issueUrl', () => {
    const parsed = parseBenchRunsPayload({ workflow_runs: [runPayload()] }, WORK_REPO);
    expect(parsed).toHaveLength(1);
    expect(parsed[0]).toMatchObject({
      runId: 52447363395,
      title: 'agent console issue-42',
      runStatus: 'completed',
      runConclusion: 'success',
      targetLabel: 'console',
      issueNumber: 42,
      runUrl: 'https://github.com/free-autonomy-harness/fah-work/actions/runs/52447363395',
    });
  });

  it('пустой список — пустой результат', () => {
    expect(parseBenchRunsPayload({ workflow_runs: [] }, WORK_REPO)).toEqual([]);
  });

  it('malformed записи отфильтровываются, валидные остаются', () => {
    const parsed = parseBenchRunsPayload(
      {
        workflow_runs: [
          null,
          'строка',
          runPayload({ id: 0 }),
          runPayload({ id: 1.5 }),
          runPayload({ id: 10, created_at: 'не дата' }),
          runPayload({ id: 11, display_title: '', name: '' }),
          runPayload({ id: 12, status: '' }),
          runPayload({ id: 13 }),
        ],
      },
      WORK_REPO,
    );
    expect(parsed.map((run) => run.runId)).toEqual([13]);
  });

  it('malformed верхний уровень (нет workflow_runs) — ошибка', () => {
    expect(() => parseBenchRunsPayload({}, WORK_REPO)).toThrow('workflow_runs');
    expect(() => parseBenchRunsPayload(null, WORK_REPO)).toThrow('workflow_runs');
    expect(() => parseBenchRunsPayload({ workflow_runs: 'нет' }, WORK_REPO)).toThrow('workflow_runs');
  });

  it('небезопасный html_url (javascript:/http:/userinfo) заменяется каноническим URL прогона', () => {
    const parsed = parseBenchRunsPayload(
      {
        workflow_runs: [
          runPayload({ id: 1, html_url: 'javascript:alert(1)' }),
          runPayload({ id: 2, html_url: 'http://github.com/x/y/actions/runs/2' }),
          runPayload({ id: 3, html_url: 'https://user:pass@github.com/x/y/actions/runs/3' }),
        ],
      },
      WORK_REPO,
    );
    expect(parsed.map((run) => run.runUrl)).toEqual([
      `https://github.com/${WORK_REPO}/actions/runs/1`,
      `https://github.com/${WORK_REPO}/actions/runs/2`,
      `https://github.com/${WORK_REPO}/actions/runs/3`,
    ]);
  });

  it('mapBenchRun: null для не-объекта', () => {
    expect(mapBenchRun(undefined, WORK_REPO)).toBeNull();
    expect(mapBenchRun([], WORK_REPO)).toBeNull();
  });
});

describe('extractBenchConclusion: итог шага Bench report из jobs', () => {
  it('шаг успешен → success', () => {
    expect(
      extractBenchConclusion(
        jobsPayload([{ name: 'Checkout', status: 'completed', conclusion: 'success' }, benchStep()]),
      ),
    ).toBe('success');
  });

  it('шаг провален / отменён / neutral → failure', () => {
    expect(extractBenchConclusion(jobsPayload([benchStep({ conclusion: 'failure' })]))).toBe('failure');
    expect(extractBenchConclusion(jobsPayload([benchStep({ conclusion: 'cancelled' })]))).toBe('failure');
    expect(extractBenchConclusion(jobsPayload([benchStep({ conclusion: 'timed_out' })]))).toBe('failure');
    expect(extractBenchConclusion(jobsPayload([benchStep({ conclusion: 'neutral' })]))).toBe('failure');
  });

  it('шаг пропущен → skipped', () => {
    expect(extractBenchConclusion(jobsPayload([benchStep({ conclusion: 'skipped' })]))).toBe('skipped');
  });

  it('шаг ещё идёт (status in_progress) или пустой conclusion → pending', () => {
    expect(
      extractBenchConclusion(jobsPayload([benchStep({ status: 'in_progress', conclusion: null })])),
    ).toBe('pending');
    expect(extractBenchConclusion(jobsPayload([benchStep()].map((s) => ({ ...s, status: 'queued' }))))).toBe('pending');
    expect(extractBenchConclusion(jobsPayload([benchStep({ status: 'completed', conclusion: '' })]))).toBe('pending');
  });

  it('шага Bench report нет → not-found', () => {
    expect(
      extractBenchConclusion(jobsPayload([{ name: 'Checkout', status: 'completed', conclusion: 'success' }])),
    ).toBe('not-found');
    expect(extractBenchConclusion({ jobs: [] })).toBe('not-found');
  });

  it('префикс регистронезависим и работает в любом job (включая матрицу)', () => {
    const payload = {
      jobs: [
        { steps: [{ name: 'Setup', status: 'completed', conclusion: 'skipped' }] },
        { steps: [{ name: 'bench report (Harness²) — matrix', status: 'completed', conclusion: 'success' }] },
      ],
    };
    expect(extractBenchConclusion(payload)).toBe('success');
    expect(BENCH_STEP_PREFIX).toBe('Bench report');
  });

  it('несколько шагов бенча: приоритет failure, затем pending, skipped, success', () => {
    expect(
      extractBenchConclusion(
        jobsPayload([benchStep({ conclusion: 'success' }), benchStep({ conclusion: 'failure' })]),
      ),
    ).toBe('failure');
    expect(
      extractBenchConclusion(
        jobsPayload([benchStep({ conclusion: 'skipped' }), benchStep({ conclusion: 'success' })]),
      ),
    ).toBe('success');
    expect(
      extractBenchConclusion(
        jobsPayload([benchStep({ status: 'in_progress', conclusion: null }), benchStep({ conclusion: 'success' })]),
      ),
    ).toBe('pending');
  });

  it('отсутствие ключа jobs или не-массив шагов — типовая ошибка', () => {
    expect(() => extractBenchConclusion({})).toThrow('jobs');
    expect(() => extractBenchConclusion({ jobs: 'нет' })).toThrow('jobs');
    expect(() => extractBenchConclusion(null)).toThrow('jobs');
  });

  it('job без steps / битые шаги игнорируются', () => {
    expect(
      extractBenchConclusion({ jobs: [{ steps: null }, null, { steps: [null, 'x', benchStep()] }] }),
    ).toBe('success');
  });
});

describe('resolveBenchConclusion: статус прогона важнее незавершённого шага', () => {
  it('незавершённый прогон всегда pending', () => {
    expect(resolveBenchConclusion('in_progress', 'success')).toBe('pending');
    expect(resolveBenchConclusion('queued', 'not-found')).toBe('pending');
  });

  it('завершённый прогон отдаёт итог шага как есть', () => {
    expect(resolveBenchConclusion('completed', 'success')).toBe('success');
    expect(resolveBenchConclusion('completed', 'not-found')).toBe('not-found');
  });
});

describe('loadBenchEntries: загрузка через каталог workflow', () => {
  it('успех: per_page лимит прогонов, сортировка по дате, фильтр статусов, итог шага', async () => {
    const requested: string[] = [];
    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input);
      requested.push(url);
      if (url.includes('/contents/targets/core.yml')) {
        return json({ message: 'Not Found' }, 404);
      }
      if (url.includes('/contents/targets/work.yml')) {
        return new Response('alias: work\nrepo: free-autonomy-harness/fah-work\n', { status: 200 });
      }
      if (url.includes('/repos/free-autonomy-harness/fah-work/actions/workflows?')) {
        return json({
          workflows: [
            { id: 7, name: 'work / agent', path: '.github/workflows/agent.yml', state: 'active' },
            { id: 9, name: 'work / test-user', path: '.github/workflows/test-user.yml', state: 'active' },
          ],
        });
      }
      if (url.includes('/repos/free-autonomy-harness/fah-work/actions/workflows/7/runs?')) {
        return json({
          workflow_runs: [
            runPayload({ id: 1, created_at: '2026-12-28T10:00:00Z', status: 'completed' }),
            runPayload({ id: 2, created_at: '2026-12-28T12:00:00Z', status: 'completed' }),
            runPayload({ id: 3, created_at: '2026-12-28T13:00:00Z', status: 'in_progress', conclusion: null }),
            runPayload({ id: 4, created_at: '2026-12-28T09:00:00Z', status: 'queued', conclusion: null }),
            runPayload({ id: 5, created_at: '2026-12-28T08:00:00Z', status: 'cancelled', conclusion: 'cancelled' }),
          ],
        });
      }
      if (url.includes('/actions/runs/2/jobs')) {
        return json(jobsPayload([benchStep({ conclusion: 'success', status: 'completed' })]));
      }
      if (url.includes('/actions/runs/1/jobs')) {
        return json(jobsPayload([benchStep({ conclusion: 'skipped' })]));
      }
      return json({ message: 'unexpected' }, 500);
    };

    const result = await loadBenchEntries(null, { fetchImpl });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.entries.map((entry) => entry.runId)).toEqual([3, 2, 1]);
    expect(result.entries.map((entry) => entry.benchConclusion)).toEqual(['pending', 'success', 'skipped']);
    expect(result.entries.map((entry) => entry.targetLabel)).toEqual(['console', 'console', 'console']);
    expect(result.entries.map((entry) => entry.issueNumber)).toEqual([42, 42, 42]);
    expect(result.workflowRunsUrl).toBe(
      'https://github.com/free-autonomy-harness/fah-work/actions/workflows/agent.yml',
    );
    expect(result.runsUnavailable).toBe(false);
    expect(result.warnings).toEqual([]);
    expect(requested.some((url) => url.includes('/actions/runs/3/jobs'))).toBe(false);
    expect(requested.some((url) => url.includes('/actions/runs/4/jobs'))).toBe(false);
    expect(requested.filter((url) => url.includes('/actions/runs/') && url.includes('/jobs'))).toHaveLength(2);
    expect(BENCH_RUNS_LIMIT).toBe(10);
  });

  it('пустой список прогонов — ok с пустыми entries (честный empty)', async () => {
    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes('/contents/targets/core.yml')) {
        return new Response('alias: core\nrepo: free-autonomy-harness/fah-core\n', { status: 200 });
      }
      if (url.includes('/contents/targets/work.yml')) return json({ message: 'Not Found' }, 404);
      if (url.includes('/repos/free-autonomy-harness/fah-core/actions/workflows?')) {
        return json({
          workflows: [{ id: 7, name: 'work / agent', path: '.github/workflows/agent.yml', state: 'active' }],
        });
      }
      if (url.includes('/actions/workflows/7/runs')) return json({ workflow_runs: [] });
      return json({ message: 'unexpected' }, 500);
    };
    const result = await loadBenchEntries(null, { fetchImpl });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.entries).toEqual([]);
    expect(result.warnings).toEqual([]);
  });

  it('ошибка списка прогонов → ok:false с причиной', async () => {
    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes('/contents/targets/core.yml')) {
        return new Response('alias: core\nrepo: free-autonomy-harness/fah-core\n', { status: 200 });
      }
      if (url.includes('/contents/targets/work.yml')) return json({ message: 'Not Found' }, 404);
      if (url.includes('/repos/free-autonomy-harness/fah-core/actions/workflows?')) {
        return json({
          workflows: [{ id: 7, name: 'work / agent', path: '.github/workflows/agent.yml', state: 'active' }],
        });
      }
      if (url.includes('/actions/workflows/7/runs')) return json({ message: 'boom' }, 500);
      return json({ message: 'unexpected' }, 500);
    };
    const result = await loadBenchEntries(null, { fetchImpl });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.message).toContain('Не удалось загрузить бенчи');
    expect(result.message).toContain('Повторить');
  });

  it('workflow не найден в каталоге → ok:false с причиной', async () => {
    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes('/contents/targets/core.yml')) {
        return new Response('alias: core\nrepo: free-autonomy-harness/fah-core\n', { status: 200 });
      }
      if (url.includes('/contents/targets/work.yml')) return json({ message: 'Not Found' }, 404);
      if (url.includes('/repos/free-autonomy-harness/fah-core/actions/workflows?')) {
        return json({ workflows: [] });
      }
      return json({ message: 'unexpected' }, 500);
    };
    const result = await loadBenchEntries(null, { fetchImpl });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.message).toContain('workflow');
  });

  it('jobs конкретного прогона упали → запись с pending и warning, а не выдуманный итог', async () => {
    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes('/contents/targets/core.yml')) {
        return new Response('alias: core\nrepo: free-autonomy-harness/fah-core\n', { status: 200 });
      }
      if (url.includes('/contents/targets/work.yml')) return json({ message: 'Not Found' }, 404);
      if (url.includes('/repos/free-autonomy-harness/fah-core/actions/workflows?')) {
        return json({
          workflows: [{ id: 7, name: 'work / agent', path: '.github/workflows/agent.yml', state: 'active' }],
        });
      }
      if (url.includes('/actions/workflows/7/runs')) return json({ workflow_runs: [runPayload({ id: 55 })] });
      if (url.includes('/actions/runs/55/jobs')) return json({ message: 'boom' }, 500);
      return json({ message: 'unexpected' }, 500);
    };
    const result = await loadBenchEntries('secret-token', { fetchImpl });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.entries).toHaveLength(1);
    expect(result.entries[0]!.benchConclusion).toBe('pending');
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toContain('55');
    expect(result.warnings[0]).toContain('не загрузились');
  });

  it('токен не обязателен (гость): Authorization не уходит без сессии', async () => {
    const headers: Array<Record<string, string>> = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      headers.push((init?.headers ?? {}) as Record<string, string>);
      const url = String(input);
      if (url.includes('/contents/targets/core.yml')) {
        return new Response('alias: core\nrepo: free-autonomy-harness/fah-core\n', { status: 200 });
      }
      if (url.includes('/contents/targets/work.yml')) return json({ message: 'Not Found' }, 404);
      if (url.includes('/repos/free-autonomy-harness/fah-core/actions/workflows?')) {
        return json({
          workflows: [{ id: 7, name: 'work / agent', path: '.github/workflows/agent.yml', state: 'active' }],
        });
      }
      if (url.includes('/actions/workflows/7/runs')) return json({ workflow_runs: [] });
      return json({ message: 'unexpected' }, 500);
    };
    const result = await loadBenchEntries(null, { fetchImpl });
    expect(result.ok).toBe(true);
    expect(headers.length).toBeGreaterThan(0);
    for (const header of headers) {
      expect(header.Authorization).toBeUndefined();
    }
  });
});
