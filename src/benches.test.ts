import { describe, expect, it } from 'vitest';
import {
  BENCH_LAB_STEP_PREFIX,
  BENCH_STEP_PREFIX,
  extractBenchConclusion,
  extractLabBenchConclusion,
  loadBenchEntries,
  mapBenchRun,
  mapLabBenchRun,
  parseAgentRunTitle,
  parseBenchRunsPayload,
  parseLabBenchRunsPayload,
  resolveBenchConclusion,
} from './benches';
import {
  BENCH_ENTRIES_LIMIT,
  BENCH_LAB_RUNS_LIMIT,
  BENCH_LAB_RUN_STEP_PREFIX,
  BENCH_LAB_WORKFLOW_FILE,
  BENCH_LAB_WORKFLOW_NAME,
  BENCH_RUNS_LIMIT,
  BENCH_WORKFLOW_KEY,
  BENCH_WORKFLOW_NAME,
  SHELL_REPO,
  WORK_REPO,
} from './config';
import { WORKFLOW_NAMES } from './runs';

describe('конфиг бенчей согласован с картой workflow', () => {
  it('имя workflow агента совпадает с WORKFLOW_NAMES и репо work взят из SHARED_REPOS', () => {
    expect(BENCH_WORKFLOW_NAME).toBe(WORKFLOW_NAMES[BENCH_WORKFLOW_KEY]);
    expect(WORK_REPO).toBe('free-autonomy-harness/fah-work');
  });

  it('лаборатория: SHELL_REPO из SHARED_REPOS, лимиты и префиксы шагов заданы константами', () => {
    expect(SHELL_REPO).toBe('free-autonomy-harness/fah-shell');
    expect(BENCH_LAB_WORKFLOW_FILE).toBe('harness2-lab.yml');
    expect(BENCH_LAB_WORKFLOW_NAME).toBe('fah-shell / harness2-lab');
    expect(BENCH_LAB_STEP_PREFIX).toBe('A/B benchmark');
    expect(BENCH_LAB_RUN_STEP_PREFIX).toBe('lab model run');
    expect(BENCH_LAB_RUNS_LIMIT).toBe(BENCH_RUNS_LIMIT);
    expect(BENCH_ENTRIES_LIMIT).toBe(BENCH_RUNS_LIMIT);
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
      if (url.includes('/repos/free-autonomy-harness/fah-shell/actions/workflows?')) {
        return json({
          workflows: [{ id: 11, name: 'fah-shell / harness2-lab', path: '.github/workflows/harness2-lab.yml', state: 'active' }],
        });
      }
      if (url.includes('/repos/free-autonomy-harness/fah-shell/actions/workflows/11/runs?')) {
        return json({ workflow_runs: [] });
      }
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
    expect(result.entries.map((entry) => entry.source)).toEqual(['agent', 'agent', 'agent']);
    expect(result.entries.map((entry) => entry.benchConclusion)).toEqual(['pending', 'success', 'skipped']);
    expect(result.entries.map((entry) => entry.targetLabel)).toEqual(['console', 'console', 'console']);
    expect(result.entries.map((entry) => entry.issueNumber)).toEqual([42, 42, 42]);
    expect(result.workflowRunsUrl).toBe(
      'https://github.com/free-autonomy-harness/fah-work/actions/workflows/agent.yml',
    );
    expect(result.labRunsUrl).toBe(
      'https://github.com/free-autonomy-harness/fah-shell/actions/workflows/harness2-lab.yml',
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
      if (url.includes('/repos/free-autonomy-harness/fah-shell/actions/workflows?')) {
        return json({
          workflows: [{ id: 11, name: 'fah-shell / harness2-lab', path: '.github/workflows/harness2-lab.yml', state: 'active' }],
        });
      }
      if (url.includes('/repos/free-autonomy-harness/fah-shell/actions/workflows/11/runs')) {
        return json({ workflow_runs: [] });
      }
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
      if (url.includes('/repos/free-autonomy-harness/fah-shell/actions/workflows?')) {
        return json({ workflows: [] });
      }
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
      if (url.includes('/repos/free-autonomy-harness/fah-shell/actions/workflows?')) {
        return json({ workflows: [] });
      }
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
      if (url.includes('/repos/free-autonomy-harness/fah-shell/actions/workflows?')) {
        return json({
          workflows: [{ id: 11, name: 'fah-shell / harness2-lab', path: '.github/workflows/harness2-lab.yml', state: 'active' }],
        });
      }
      if (url.includes('/repos/free-autonomy-harness/fah-shell/actions/workflows/11/runs?')) {
        return json({ workflow_runs: [] });
      }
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
      if (url.includes('/repos/free-autonomy-harness/fah-shell/actions/workflows?')) {
        return json({
          workflows: [{ id: 11, name: 'fah-shell / harness2-lab', path: '.github/workflows/harness2-lab.yml', state: 'active' }],
        });
      }
      if (url.includes('/repos/free-autonomy-harness/fah-shell/actions/workflows/11/runs')) {
        return json({ workflow_runs: [] });
      }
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

// ---------------------------------------------------------------------------
// Лаборатория Harness² (fah-shell / harness2-lab)
// ---------------------------------------------------------------------------

function labRunPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 8001,
    display_title: 'fah-shell / harness2-lab',
    name: 'fah-shell / harness2-lab',
    status: 'completed',
    conclusion: 'success',
    html_url: 'https://github.com/free-autonomy-harness/fah-shell/actions/runs/8001',
    created_at: '2026-12-28T11:00:00Z',
    ...overrides,
  };
}

function labBenchStep(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    name: 'A/B benchmark model run',
    status: 'completed',
    conclusion: 'success',
    ...overrides,
  };
}

function labRunStep(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    name: 'Harness² lab model run',
    status: 'completed',
    conclusion: 'success',
    ...overrides,
  };
}

describe('parseLabBenchRunsPayload / mapLabBenchRun: прогоны лаборатории', () => {
  it('маппит корректный прогон лаборатории без target/issue', () => {
    const parsed = parseLabBenchRunsPayload({ workflow_runs: [labRunPayload()] }, SHELL_REPO);
    expect(parsed).toHaveLength(1);
    expect(parsed[0]).toMatchObject({
      runId: 8001,
      title: 'fah-shell / harness2-lab',
      runStatus: 'completed',
      runConclusion: 'success',
      targetLabel: null,
      issueNumber: null,
      runUrl: 'https://github.com/free-autonomy-harness/fah-shell/actions/runs/8001',
    });
  });

  it('malformed записи отфильтровываются, валидные остаются', () => {
    const parsed = parseLabBenchRunsPayload(
      {
        workflow_runs: [
          null,
          'строка',
          labRunPayload({ id: 0 }),
          labRunPayload({ id: 2.5 }),
          labRunPayload({ id: 20, created_at: 'не дата' }),
          labRunPayload({ id: 21, display_title: '', name: '' }),
          labRunPayload({ id: 22, status: '' }),
          labRunPayload({ id: 23 }),
        ],
      },
      SHELL_REPO,
    );
    expect(parsed.map((run) => run.runId)).toEqual([23]);
  });

  it('malformed верхний уровень (нет workflow_runs) — ошибка', () => {
    expect(() => parseLabBenchRunsPayload({}, SHELL_REPO)).toThrow('workflow_runs');
    expect(() => parseLabBenchRunsPayload(null, SHELL_REPO)).toThrow('workflow_runs');
    expect(() => parseLabBenchRunsPayload({ workflow_runs: 'нет' }, SHELL_REPO)).toThrow('workflow_runs');
    expect(mapLabBenchRun(undefined, SHELL_REPO)).toBeNull();
    expect(mapLabBenchRun([], SHELL_REPO)).toBeNull();
  });

  it('небезопасный html_url заменяется каноническим URL прогона fah-shell', () => {
    const parsed = parseLabBenchRunsPayload(
      { workflow_runs: [labRunPayload({ id: 31, html_url: 'javascript:alert(1)' })] },
      SHELL_REPO,
    );
    expect(parsed[0]!.runUrl).toBe(`https://github.com/${SHELL_REPO}/actions/runs/31`);
  });
});

describe('extractLabBenchConclusion: выбор шага бенча лаборатории', () => {
  it('A/B benchmark успешен → success (приоритет над lab model run)', () => {
    expect(
      extractLabBenchConclusion(jobsPayload([labRunStep({ conclusion: 'skipped' }), labBenchStep()])),
    ).toBe('success');
    expect(BENCH_LAB_STEP_PREFIX).toBe('A/B benchmark');
    expect(BENCH_LAB_RUN_STEP_PREFIX).toBe('lab model run');
  });

  it('A/B benchmark провален/отменён → failure', () => {
    expect(extractLabBenchConclusion(jobsPayload([labBenchStep({ conclusion: 'failure' })]))).toBe('failure');
    expect(extractLabBenchConclusion(jobsPayload([labBenchStep({ conclusion: 'cancelled' })]))).toBe('failure');
  });

  it('A/B benchmark skipped/отсутствует + Harness² lab model run успешен → success', () => {
    expect(
      extractLabBenchConclusion(
        jobsPayload([labBenchStep({ conclusion: 'skipped' }), labRunStep({ conclusion: 'success' })]),
      ),
    ).toBe('success');
    expect(extractLabBenchConclusion(jobsPayload([labRunStep({ conclusion: 'success' })]))).toBe('success');
    expect(
      extractLabBenchConclusion(
        jobsPayload([labBenchStep({ conclusion: 'skipped' }), labRunStep({ conclusion: 'failure' })]),
      ),
    ).toBe('failure');
  });

  it('mode=check/setup/demo: оба шага skipped → skipped (не success)', () => {
    expect(
      extractLabBenchConclusion(
        jobsPayload([labBenchStep({ conclusion: 'skipped' }), labRunStep({ conclusion: 'skipped' })]),
      ),
    ).toBe('skipped');
    expect(
      extractLabBenchConclusion(
        jobsPayload([
          { name: 'Harness² lab setup/check', status: 'completed', conclusion: 'success' },
          labBenchStep({ conclusion: 'skipped' }),
          labRunStep({ conclusion: 'skipped' }),
        ]),
      ),
    ).toBe('skipped');
  });

  it('шаг A/B ещё идёт → pending, а не success из lab model run', () => {
    expect(
      extractLabBenchConclusion(
        jobsPayload([
          labBenchStep({ status: 'in_progress', conclusion: null }),
          labRunStep({ conclusion: 'success' }),
        ]),
      ),
    ).toBe('pending');
  });

  it('ни одного шага нет → not-found', () => {
    expect(
      extractLabBenchConclusion(
        jobsPayload([
          { name: 'Harness² lab setup/check', status: 'completed', conclusion: 'success' },
          { name: 'Job summary', status: 'completed', conclusion: 'success' },
        ]),
      ),
    ).toBe('not-found');
    expect(extractLabBenchConclusion({ jobs: [] })).toBe('not-found');
  });

  it('префиксы регистронезависимы, шаг lab model run матчится по вхождению', () => {
    expect(
      extractLabBenchConclusion(jobsPayload([labBenchStep({ name: 'a/b benchmark model run (matrix)' })])),
    ).toBe('success');
    expect(
      extractLabBenchConclusion(jobsPayload([{ name: 'harness² LAB MODEL RUN', status: 'completed', conclusion: 'success' }])),
    ).toBe('success');
  });

  it('malformed верхний уровень — ошибка', () => {
    expect(() => extractLabBenchConclusion({})).toThrow('jobs');
    expect(() => extractLabBenchConclusion({ jobs: 'нет' })).toThrow('jobs');
    expect(() => extractLabBenchConclusion(null)).toThrow('jobs');
  });
});

interface LabFetchOptions {
  labRuns?: unknown[];
  agentRuns?: unknown[];
  jobs?: Record<number, { status?: number; payload: unknown }>;
  shellWorkflowsStatus?: number;
  agentRunsStatus?: number;
  requested?: string[];
}

/**
 * Минимальный mock GitHub API для двух источников: каталог workflow агента
 * (core/work + work/agent), список workflows fah-shell с harness2-lab и runs
 * обоих workflow. Jobs отдаются по id прогона.
 */
function twoSourceFetch(options: LabFetchOptions = {}): typeof fetch {
  return async (input) => {
    const url = String(input);
    options.requested?.push(url);
    if (url.includes('/repos/free-autonomy-harness/fah-shell/actions/workflows?')) {
      if (options.shellWorkflowsStatus !== undefined) {
        return json({ message: 'boom' }, options.shellWorkflowsStatus);
      }
      return json({
        workflows: [
          { id: 11, name: 'fah-shell / harness2-lab', path: '.github/workflows/harness2-lab.yml', state: 'active' },
        ],
      });
    }
    if (url.includes('/repos/free-autonomy-harness/fah-shell/actions/workflows/11/runs')) {
      return json({ workflow_runs: options.labRuns ?? [] });
    }
    if (url.includes('/contents/targets/core.yml')) {
      return new Response('alias: core\nrepo: free-autonomy-harness/fah-core\n', { status: 200 });
    }
    if (url.includes('/contents/targets/work.yml')) return json({ message: 'Not Found' }, 404);
    if (url.includes('/repos/free-autonomy-harness/fah-core/actions/workflows?')) {
      return json({
        workflows: [{ id: 7, name: 'work / agent', path: '.github/workflows/agent.yml', state: 'active' }],
      });
    }
    if (url.includes('/repos/free-autonomy-harness/fah-core/actions/workflows/7/runs')) {
      if (options.agentRunsStatus !== undefined) {
        return json({ message: 'boom' }, options.agentRunsStatus);
      }
      return json({ workflow_runs: options.agentRuns ?? [] });
    }
    const jobsMatch = /\/actions\/runs\/(\d+)\/jobs/.exec(url);
    if (jobsMatch !== null) {
      const jobs = options.jobs?.[Number(jobsMatch[1])];
      if (jobs === undefined) return json({ message: 'unexpected' }, 500);
      return json(jobs.payload, jobs.status ?? 200);
    }
    return json({ message: 'unexpected' }, 500);
  };
}

describe('loadBenchEntries: лаборатория как второй источник', () => {
  it('итог A/B benchmark, fallback на lab model run, skipped для check и pending без jobs для in_progress', async () => {
    const requested: string[] = [];
    const fetchImpl = twoSourceFetch({
      requested,
      labRuns: [
        labRunPayload({ id: 8101, created_at: '2026-12-28T15:00:00Z' }),
        labRunPayload({ id: 8102, created_at: '2026-12-28T14:00:00Z' }),
        labRunPayload({ id: 8103, created_at: '2026-12-28T13:00:00Z' }),
        labRunPayload({ id: 8104, created_at: '2026-12-28T16:00:00Z', status: 'in_progress', conclusion: null }),
      ],
      jobs: {
        8101: { payload: jobsPayload([labBenchStep({ conclusion: 'success' }), labRunStep({ conclusion: 'skipped' })]) },
        8102: { payload: jobsPayload([labBenchStep({ conclusion: 'skipped' }), labRunStep({ conclusion: 'failure' })]) },
        8103: { payload: jobsPayload([labBenchStep({ conclusion: 'skipped' }), labRunStep({ conclusion: 'skipped' })]) },
      },
    });
    const result = await loadBenchEntries(null, { fetchImpl });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.entries.map((entry) => entry.runId)).toEqual([8104, 8101, 8102, 8103]);
    expect(result.entries.map((entry) => entry.source)).toEqual(['lab', 'lab', 'lab', 'lab']);
    expect(result.entries.map((entry) => entry.benchConclusion)).toEqual([
      'pending',
      'success',
      'failure',
      'skipped',
    ]);
    expect(result.entries.every((entry) => entry.targetLabel === null && entry.issueNumber === null)).toBe(true);
    expect(result.labRunsUrl).toBe(
      'https://github.com/free-autonomy-harness/fah-shell/actions/workflows/harness2-lab.yml',
    );
    expect(result.warnings).toEqual([]);
    expect(requested.some((url) => url.includes('/actions/runs/8104/jobs'))).toBe(false);
    expect(requested.some((url) => url.includes('/repos/free-autonomy-harness/fah-shell/actions/runs/8101/jobs'))).toBe(true);
  });

  it('jobs лаборатории упали → pending + warning, агентские записи не страдают', async () => {
    const fetchImpl = twoSourceFetch({
      agentRuns: [runPayload({ id: 101, created_at: '2026-12-28T10:00:00Z' })],
      labRuns: [labRunPayload({ id: 8105, created_at: '2026-12-28T11:00:00Z' })],
      jobs: {
        101: { payload: jobsPayload([benchStep({ conclusion: 'success' })]) },
        8105: { status: 500, payload: { message: 'boom' } },
      },
    });
    const result = await loadBenchEntries(null, { fetchImpl });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.entries.map((entry) => [entry.source, entry.runId, entry.benchConclusion])).toEqual([
      ['lab', 8105, 'pending'],
      ['agent', 101, 'success'],
    ]);
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toContain('8105');
    expect(result.warnings[0]).toContain('не загрузились');
  });

  it('слияние источников: сортировка по createdAt desc и обрезка до BENCH_ENTRIES_LIMIT суммарно', async () => {
    const agentRuns: Record<string, unknown>[] = [];
    const labRuns: Record<string, unknown>[] = [];
    const jobs: Record<number, { payload: unknown }> = {};
    // Агент: 7 прогонов в чётные часы 00..12; лаборатория: 7 прогонов в
    // нечётные часы 01..13. В топ-10 суммарно попадают 13,12,11,...,04.
    for (let i = 0; i < 7; i += 1) {
      const agentId = 900 + i;
      agentRuns.push(
        runPayload({
          id: agentId,
          created_at: `2026-12-28T${String(i * 2).padStart(2, '0')}:00:00Z`,
        }),
      );
      jobs[agentId] = { payload: jobsPayload([benchStep({ conclusion: 'success' })]) };
      const labId = 950 + i;
      labRuns.push(
        labRunPayload({
          id: labId,
          created_at: `2026-12-28T${String(i * 2 + 1).padStart(2, '0')}:00:00Z`,
        }),
      );
      jobs[labId] = { payload: jobsPayload([labBenchStep({ conclusion: 'success' })]) };
    }
    const result = await loadBenchEntries(null, { fetchImpl: twoSourceFetch({ agentRuns, labRuns, jobs }) });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(BENCH_ENTRIES_LIMIT).toBe(10);
    expect(result.entries).toHaveLength(10);
    expect(result.entries.map((entry) => [entry.runId, entry.source])).toEqual([
      [956, 'lab'],
      [906, 'agent'],
      [955, 'lab'],
      [905, 'agent'],
      [954, 'lab'],
      [904, 'agent'],
      [953, 'lab'],
      [903, 'agent'],
      [952, 'lab'],
      [902, 'agent'],
    ]);
  });

  it('упал только источник агента → ok:true с lab-записями и warning про прогоны агента', async () => {
    const fetchImpl = twoSourceFetch({
      agentRunsStatus: 500,
      labRuns: [labRunPayload({ id: 8106 })],
      jobs: { 8106: { payload: jobsPayload([labBenchStep({ conclusion: 'success' })]) } },
    });
    const result = await loadBenchEntries(null, { fetchImpl });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.entries.map((entry) => [entry.runId, entry.source, entry.benchConclusion])).toEqual([
      [8106, 'lab', 'success'],
    ]);
    // workflow агента найден в каталоге, но его runs упали — URL остаётся,
    // записи только из лаборатории, причина в warning.
    expect(result.workflowRunsUrl).toBe(
      'https://github.com/free-autonomy-harness/fah-core/actions/workflows/agent.yml',
    );
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toContain(BENCH_WORKFLOW_NAME);
  });

  it('упал только источник лаборатории → ok:true с agent-записями и warning про лабораторию', async () => {
    const fetchImpl = twoSourceFetch({
      shellWorkflowsStatus: 500,
      agentRuns: [runPayload({ id: 102 })],
      jobs: { 102: { payload: jobsPayload([benchStep({ conclusion: 'skipped' })]) } },
    });
    const result = await loadBenchEntries(null, { fetchImpl });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.entries.map((entry) => [entry.runId, entry.source, entry.benchConclusion])).toEqual([
      [102, 'agent', 'skipped'],
    ]);
    expect(result.labRunsUrl).toBeNull();
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toContain(BENCH_LAB_WORKFLOW_NAME);
  });

  it('malformed lab payload (битые записи) фильтруется, валидные остаются', async () => {
    const fetchImpl = twoSourceFetch({
      labRuns: [
        null,
        'строка',
        labRunPayload({ id: 0 }),
        labRunPayload({ id: 30, status: '' }),
        labRunPayload({ id: 31, created_at: 'bad-date' }),
        labRunPayload({ id: 32, display_title: '', name: '' }),
        labRunPayload({ id: 33, status: 'queued', conclusion: null }),
        labRunPayload({ id: 34, created_at: '2026-12-28T17:00:00Z' }),
      ],
      jobs: { 34: { payload: jobsPayload([labBenchStep({ conclusion: 'success' })]) } },
    });
    const result = await loadBenchEntries(null, { fetchImpl });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.entries.map((entry) => [entry.runId, entry.benchConclusion])).toEqual([
      [34, 'success'],
    ]);
  });

  it('оба источника недоступны → ok:false с причиной', async () => {
    const fetchImpl = twoSourceFetch({ shellWorkflowsStatus: 500, agentRunsStatus: 500 });
    const result = await loadBenchEntries(null, { fetchImpl });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.message).toContain('Не удалось загрузить бенчи');
    expect(result.message).toContain('лаборатории');
    expect(result.message).toContain('Повторить');
  });
});
