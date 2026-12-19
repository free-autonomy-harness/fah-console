import { describe, expect, it, vi } from 'vitest';
import {
  AUDIT_COMMENT_MARKER,
  CORE_REPO,
  FALLBACK_INPUT_SCHEMAS,
  RETRY_COMMENT_BODY,
  WORKFLOW_NAMES,
  buildAuditComment,
  buildDispatchPayload,
  canOperateRepo,
  cancelWorkflowRun,
  defaultBranchForRepo,
  dispatchWorkflow,
  isActiveRun,
  loadOperatorStatus,
  loadRunsHistory,
  loadWorkflowCatalog,
  loadWorkflowInputsSchema,
  mapWorkflowList,
  mapWorkflowRun,
  operatorRepos,
  parseRepoPermission,
  parseRunTargetIssue,
  parseRunIssueFromBranch,
  parseWorkflowInputs,
  postIssueComment,
  sanitizeAuditValue,
  writeAuditEntry,
} from './runs';
import type { ResolvedWorkflow } from './runs';
import { CORE_REPO as CANON_CORE_REPO, KEY_AUDIT_ISSUE_NUMBER } from './config';

function json(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function text(payload: string, status = 200): Response {
  return new Response(payload, { status });
}

function workflow(overrides: Partial<ResolvedWorkflow> = {}): ResolvedWorkflow {
  return {
    key: 'dispatch',
    name: WORKFLOW_NAMES.dispatch,
    repo: CORE_REPO,
    workflowId: 101,
    path: '.github/workflows/dispatch.yml',
    state: 'active',
    ...overrides,
  };
}

function runPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 9001,
    run_number: 42,
    name: WORKFLOW_NAMES.dispatch,
    status: 'completed',
    conclusion: 'success',
    display_title: 'console #66',
    html_url: `https://github.com/${CORE_REPO}/actions/runs/9001`,
    created_at: '2026-12-11T10:00:00Z',
    event: 'workflow_dispatch',
    ...overrides,
  };
}

describe('parseRunTargetIssue', () => {
  it.each([
    ['[console] P6.4: запуск прогонов', { target: 'console', issue: null }],
    ['console #66', { target: 'console', issue: 66 }],
    ['console#66', { target: 'console', issue: 66 }],
    ['core / publish: console #66', { target: 'console', issue: 66 }],
    ['#66', { target: null, issue: 66 }],
    ['target=core issue=66', { target: 'core', issue: 66 }],
    ['Deploy to GitHub Pages', { target: null, issue: null }],
    ['work / agent run', { target: null, issue: null }],
    ['', { target: null, issue: null }],
  ])('разбирает %j → %j', (title, expected) => {
    expect(parseRunTargetIssue(title)).toEqual(expected);
  });
});

describe('parseRunIssueFromBranch', () => {
  it.each([
    ['harness/issue-66-p6-4-runs', 66],
    ['harness/issue-66', 66],
    ['issue/123-fix', 123],
    ['harness/issue_7', 7],
    ['main', null],
    ['harness/publish-66', null],
    ['', null],
  ])('разбирает %j → %j', (branch, expected) => {
    expect(parseRunIssueFromBranch(branch)).toBe(expected);
  });
});

describe('mapWorkflowRun', () => {
  it('маппит поля прогона и парсит target/issue из display_title', () => {
    const run = mapWorkflowRun(runPayload(), CORE_REPO);
    expect(run).toMatchObject({
      id: 9001,
      runNumber: 42,
      workflowName: WORKFLOW_NAMES.dispatch,
      repo: CORE_REPO,
      status: 'completed',
      conclusion: 'success',
      target: 'console',
      issue: 66,
      event: 'workflow_dispatch',
    });
  });

  it.each([
    ['без id', runPayload({ id: 'nope' })],
    ['без name', runPayload({ name: '  ' })],
    ['без status', runPayload({ status: '' })],
    ['с битой датой', runPayload({ created_at: 'not-a-date' })],
    ['не объект', 'run'],
    ['null', null],
  ])('отбрасывает malformed payload (%s)', (_label, payload) => {
    expect(mapWorkflowRun(payload, CORE_REPO)).toBeNull();
  });

  it('подставляет ссылку на run, если html_url отсутствует', () => {
    const run = mapWorkflowRun(runPayload({ html_url: '' }), CORE_REPO);
    expect(run?.htmlUrl).toBe(`https://github.com/${CORE_REPO}/actions/runs/9001`);
  });

  it('распознаёт issue из head_branch, если в title номера нет', () => {
    const run = mapWorkflowRun(
      runPayload({ display_title: 'core / dispatch', head_branch: 'harness/issue-77-fix-console' }),
      CORE_REPO,
    );
    expect(run?.issue).toBe(77);
  });

  it('распознаёт issue из pull_requests[].head.ref как второй fallback', () => {
    const run = mapWorkflowRun(
      runPayload({
        display_title: 'core / publish',
        head_branch: 'main',
        pull_requests: [{ head: { ref: 'harness/issue-88-publish' } }],
      }),
      CORE_REPO,
    );
    expect(run?.issue).toBe(88);
  });

  it('отдаёт приоритет номеру из display_title над веткой', () => {
    const run = mapWorkflowRun(
      runPayload({ display_title: 'console #66', head_branch: 'harness/issue-99-other' }),
      CORE_REPO,
    );
    expect(run?.issue).toBe(66);
  });

  it('оставляет issue null, если номера нет ни в title, ни в метаданных', () => {
    const run = mapWorkflowRun(
      runPayload({ display_title: 'Deploy to GitHub Pages', head_branch: 'main', pull_requests: [] }),
      CORE_REPO,
    );
    expect(run?.issue).toBeNull();
  });
});

describe('isActiveRun', () => {
  it.each([
    ['queued', true],
    ['in_progress', true],
    ['waiting', true],
    ['completed', false],
  ])('статус %s → %j', (status, expected) => {
    expect(isActiveRun(status)).toBe(expected);
  });
});

describe('mapWorkflowList', () => {
  it('читает workflows и пропускает неполные записи', () => {
    const items = mapWorkflowList({
      workflows: [
        { id: 1, name: WORKFLOW_NAMES.dispatch, path: '.github/workflows/dispatch.yml', state: 'active' },
        { id: 'bad', name: WORKFLOW_NAMES.publish },
        { name: 'no id' },
        'garbage',
      ],
    });
    expect(items).toEqual([
      { id: 1, name: WORKFLOW_NAMES.dispatch, path: '.github/workflows/dispatch.yml', state: 'active' },
    ]);
  });

  it.each([
    ['строка', 'nope'],
    ['без workflows', {}],
    ['null', null],
  ])('бросает ошибку на malformed payload (%s)', (_label, payload) => {
    expect(() => mapWorkflowList(payload)).toThrow();
  });
});

describe('parseWorkflowInputs', () => {
  it('читает inputs из workflow_dispatch (типы, required, defaults, кавычки, комментарии)', () => {
    const source = [
      'name: core / dispatch',
      'on:',
      '  workflow_dispatch:',
      '    inputs:',
      "      target:",
      "        description: 'Target alias' # выбор target",
      '        required: true',
      '        type: string',
      '      issue:',
      '        description: "Issue number"',
      '        required: false',
      "        default: '0'",
      '      run_id:',
      '        required: false',
      '  push:',
      '    branches: [main]',
    ].join('\n');
    expect(parseWorkflowInputs(source)).toEqual([
      { name: 'target', required: true, defaultValue: null, type: 'string' },
      { name: 'issue', required: false, defaultValue: '0', type: 'string' },
      { name: 'run_id', required: false, defaultValue: null, type: 'string' },
    ]);
  });

  it('не путает inputs из workflow_call, объявленного раньше workflow_dispatch', () => {
    const source = [
      'on:',
      '  workflow_call:',
      '    inputs:',
      '      bogus:',
      '        required: true',
      '  workflow_dispatch:',
      '    inputs:',
      '      target:',
      '        required: true',
    ].join('\n');
    expect(parseWorkflowInputs(source)).toEqual([
      { name: 'target', required: true, defaultValue: null, type: 'string' },
    ]);
  });

  it('возвращает [] для workflow_dispatch без inputs', () => {
    expect(parseWorkflowInputs('on:\n  workflow_dispatch:\n  push:\n')).toEqual([]);
  });

  it('возвращает null, если workflow_dispatch не объявлен или в списке on', () => {
    expect(parseWorkflowInputs('on: [workflow_dispatch, push]\njobs: {}')).toBeNull();
    expect(parseWorkflowInputs('name: publish\non:\n  workflow_call: {}\n')).toBeNull();
  });
});

describe('buildDispatchPayload', () => {
  const schema = FALLBACK_INPUT_SCHEMAS.publish;

  it('собирает inputs по схеме и опускает пустые необязательные', () => {
    expect(buildDispatchPayload(schema, { target: 'console', issue: '66', run_id: '' })).toEqual({
      ok: true,
      inputs: { target: 'console', issue: '66' },
    });
  });

  it('требует обязательные поля и отклоняет нечисловые issue/run_id и плохой target', () => {
    const empty = buildDispatchPayload(schema, {});
    expect(empty).toMatchObject({ ok: false });
    if (!empty.ok) expect(empty.errors.length).toBe(2);

    expect(buildDispatchPayload(schema, { target: 'console', issue: 'abc', run_id: 'x' })).toEqual({
      ok: false,
      errors: [
        '«issue» должен быть целым числом без пробелов.',
        '«run_id» должен быть целым числом без пробелов.',
      ],
    });
    expect(buildDispatchPayload(schema, { target: 'не target', issue: '66' })).toEqual({
      ok: false,
      errors: ['«target» должен быть alias: только латиница, цифры, дефис и подчёркивание.'],
    });
  });

  it('игнорирует значения полей вне схемы', () => {
    const result = buildDispatchPayload(FALLBACK_INPUT_SCHEMAS.dispatch, {
      target: 'fain',
      issue: '60',
      hacker: 'pwn',
    });
    expect(result).toEqual({ ok: true, inputs: { target: 'fain', issue: '60' } });
  });
});

describe('buildAuditComment', () => {
  it('собирает запись с маркером, actor/action/run/issue/временем/ссылкой', () => {
    const body = buildAuditComment({
      actor: 'octo-operator',
      action: 'dispatch',
      workflow: WORKFLOW_NAMES.dispatch,
      repo: CORE_REPO,
      issue: 66,
      target: 'console',
      link: `https://github.com/${CORE_REPO}/actions/workflows/dispatch.yml`,
      at: '2026-12-11T20:00:00.000Z',
    });
    expect(body.startsWith(`${AUDIT_COMMENT_MARKER} `)).toBe(true);
    expect(body).toContain('actor=@octo-operator');
    expect(body).toContain('action=dispatch');
    expect(body).toContain(`workflow=${WORKFLOW_NAMES.dispatch}`);
    expect(body).toContain(`repo=${CORE_REPO}`);
    expect(body).toContain('issue=66');
    expect(body).toContain('target=console');
    expect(body).toContain('time=2026-12-11T20:00:00.000Z');
    expect(body).toContain('link=https://github.com/');
    expect(body).not.toMatch(/token|Bearer|ghp_/i);
  });

  it('опускает отсутствующие run/target и вычищает значения, похожие на секреты', () => {
    const body = buildAuditComment({
      actor: 'octo',
      action: 'cancel',
      workflow: WORKFLOW_NAMES.publish,
      runId: 9001,
      at: '2026-12-11T20:01:00.000Z',
      link: 'bearer «redacted:ghp_…»',
    });
    expect(body).toContain('run=9001');
    expect(body).not.toContain('target=');
    expect(body).toContain('link=bearer [redacted]');
  });
});

describe('sanitizeAuditValue', () => {
  it.each([
    ['«redacted:ghp_…»', '[redacted]'],
    ['token «redacted:github_pat_…» end', 'token [redacted] end'],
    ['Bearer abcdef0123456789', 'bearer [redacted]'],
    ['простое значение', 'простое значение'],
  ])('вычищает %j', (input, expected) => {
    expect(sanitizeAuditValue(input)).toBe(expected);
  });
});

describe('dispatchWorkflow', () => {
  it('POST dispatches с ref и inputs, 204 → ok со ссылкой на runs-страницу', async () => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toBe(
        `${'https://api.github.com'}/repos/${CORE_REPO}/actions/workflows/101/dispatches`,
      );
      expect(init?.method).toBe('POST');
      const headers = new Headers(init?.headers);
      expect(headers.get('authorization')).toBe('Bearer oauth-token');
      expect(JSON.parse(String(init?.body))).toEqual({
        ref: 'main',
        inputs: { target: 'console', issue: '66' },
      });
      return new Response(null, { status: 204 });
    });
    const result = await dispatchWorkflow(
      'oauth-token',
      workflow(),
      'main',
      { target: 'console', issue: '66' },
      { fetchImpl },
    );
    expect(result).toMatchObject({ ok: true, detail: expect.stringContaining('Запуск отправлен') });
    if (result.ok) expect(result.link).toContain('/actions/workflows/dispatch.yml');
  });

  it('200 с телом { html_url } → ok со ссылкой на run', async () => {
    const runUrl = `https://github.com/${CORE_REPO}/actions/runs/777001`;
    const fetchImpl = vi.fn(async () =>
      json({ workflow_run_id: 777001, run_url: `https://api.github.com/repos/${CORE_REPO}/actions/runs/777001`, html_url: runUrl }, 200),
    );
    const result = await dispatchWorkflow('token', workflow(), 'main', {}, { fetchImpl });
    expect(result).toMatchObject({ ok: true, link: runUrl });
  });

  it('200 с телом только с run_url → ok со ссылкой из run_url', async () => {
    const apiUrl = `https://api.github.com/repos/${CORE_REPO}/actions/runs/777002`;
    const result = await dispatchWorkflow(
      'token',
      workflow(),
      'main',
      {},
      { fetchImpl: async () => json({ workflow_run_id: 777002, run_url: apiUrl }, 200) },
    );
    expect(result).toMatchObject({ ok: true, link: apiUrl });
  });

  it('200 без тела → ok со ссылкой на страницу workflow', async () => {
    const result = await dispatchWorkflow(
      'token',
      workflow(),
      'main',
      {},
      { fetchImpl: async () => new Response(null, { status: 200 }) },
    );
    expect(result).toMatchObject({ ok: true });
    if (result.ok) expect(result.link).toContain('/actions/workflows/dispatch.yml');
  });

  it('200 с телом без ссылок → ok со ссылкой на страницу workflow', async () => {
    const result = await dispatchWorkflow(
      'token',
      workflow(),
      'main',
      {},
      { fetchImpl: async () => json({ workflow_run_id: 777003 }, 200) },
    );
    expect(result).toMatchObject({ ok: true });
    if (result.ok) expect(result.link).toContain('/actions/workflows/dispatch.yml');
  });

  it('показывает явную ошибку 422 с текстом GitHub', async () => {
    const fetchImpl = vi.fn(async () =>
      json({ message: 'Unexpected inputs provided', errors: [] }, 422),
    );
    const result = await dispatchWorkflow('token', workflow(), 'main', {}, { fetchImpl });
    expect(result).toMatchObject({ ok: false, kind: 'github', status: 422 });
    if (!result.ok) expect(result.message).toContain('Unexpected inputs provided');
  });

  it('403 объясняет отсутствие прав оператора', async () => {
    const result = await dispatchWorkflow(
      'token',
      workflow(),
      'main',
      {},
      { fetchImpl: async () => json({ message: 'forbidden' }, 403) },
    );
    expect(result).toMatchObject({ ok: false, kind: 'github', status: 403 });
    if (!result.ok) expect(result.message).toContain('Нет прав');
  });

  it('сетевой сбой не маскируется под успех', async () => {
    const result = await dispatchWorkflow(
      'token',
      workflow(),
      'main',
      {},
      { fetchImpl: async () => { throw new TypeError('network down'); } },
    );
    expect(result).toMatchObject({ ok: false, kind: 'network' });
  });
});

describe('cancelWorkflowRun', () => {
  const active = mapWorkflowRun(runPayload({ status: 'in_progress', conclusion: null }), CORE_REPO)!;

  it('202 → ok со ссылкой на run', async () => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toContain(`/actions/runs/${active.id}/cancel`);
      expect(init?.method).toBe('POST');
      return new Response(null, { status: 202 });
    });
    const result = await cancelWorkflowRun('token', active, { fetchImpl });
    expect(result).toMatchObject({ ok: true, link: active.htmlUrl });
  });

  it.each([
    [409, 'нельзя отменить'],
    [403, 'Нет прав'],
  ])('%i → явная ошибка', async (status, expected) => {
    const result = await cancelWorkflowRun('token', active, {
      fetchImpl: async () => json({ message: 'conflict' }, status),
    });
    expect(result).toMatchObject({ ok: false, status });
    if (!result.ok) expect(result.message).toContain(expected);
  });
});

describe('postIssueComment', () => {
  it('создаёт retry-комментарий и возвращает ссылку', async () => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toBe(`https://api.github.com/repos/${CORE_REPO}/issues/66/comments`);
      expect(JSON.parse(String(init?.body))).toEqual({ body: RETRY_COMMENT_BODY });
      return json({ id: 5, html_url: `https://github.com/${CORE_REPO}/issues/66#issuecomment-5` }, 201);
    });
    const result = await postIssueComment('token', 66, RETRY_COMMENT_BODY, { fetchImpl });
    expect(result).toEqual({
      ok: true,
      link: `https://github.com/${CORE_REPO}/issues/66#issuecomment-5`,
      detail: 'Комментарий к #66 создан.',
    });
  });

  it('валидирует номер задачи без запроса', async () => {
    const fetchImpl = vi.fn();
    const result = await postIssueComment('token', 0, RETRY_COMMENT_BODY, { fetchImpl });
    expect(result).toMatchObject({ ok: false, kind: 'validation' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('malformed 2xx без ссылки не считается успехом', async () => {
    const result = await postIssueComment('token', 66, 'x', { fetchImpl: async () => json({ nope: true }, 201) });
    expect(result).toMatchObject({ ok: false, kind: 'response' });
  });

  it('audit-запись уходит в канонический audit-issue с маркером и без токена', async () => {
    const bodies: string[] = [];
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toBe(
        `https://api.github.com/repos/${CANON_CORE_REPO}/issues/${KEY_AUDIT_ISSUE_NUMBER}/comments`,
      );
      const body = JSON.parse(String(init?.body)).body as string;
      bodies.push(body);
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer secret-token');
      expect(body).not.toContain('secret-token');
      return json({ html_url: `https://github.com/${CANON_CORE_REPO}/issues/${KEY_AUDIT_ISSUE_NUMBER}#issuecomment-7` }, 201);
    });
    const result = await writeAuditEntry(
      'secret-token',
      {
        actor: 'octo',
        action: 'retry',
        workflow: WORKFLOW_NAMES.publish,
        issue: 66,
        target: 'console',
        link: `https://github.com/${CORE_REPO}/issues/66#issuecomment-5`,
        at: '2026-12-11T20:02:00.000Z',
      },
      { fetchImpl },
    );
    expect(result).toMatchObject({ ok: true });
    expect(bodies[0]).toContain('<!-- console-audit v1 --> actor=@octo');
    expect(bodies[0]).toContain('action=retry');
  });
});

describe('loadRunsHistory', () => {
  it('фильтрует по именам workflow, сортирует по времени и изолирует ошибки per-repo', async () => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.pathname === `/repos/${CORE_REPO}/actions/runs`) {
        return json({
          workflow_runs: [
            runPayload({ id: 1, created_at: '2026-12-11T09:00:00Z', name: 'Deploy to GitHub Pages' }),
            runPayload({ id: 2, created_at: '2026-12-11T10:00:00Z' }),
            runPayload({ id: 3, created_at: '2026-12-11T08:00:00Z', name: 'not ours' }),
          ],
        });
      }
      if (url.pathname === '/repos/free-autonomy-harness/fah-work/actions/runs') {
        return json({ message: 'denied' }, 403);
      }
      throw new Error(`unexpected URL ${url.toString()}`);
    });
    const result = await loadRunsHistory(
      'token',
      [
        workflow(),
        workflow({ key: 'agent', name: WORKFLOW_NAMES.agent, repo: 'free-autonomy-harness/fah-work', workflowId: 202, path: '.github/workflows/agent.yml' }),
      ],
      { fetchImpl },
    );
    expect(result.runs.map((item) => item.id)).toEqual([2]);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain('fah-work');
    expect(result.errors[0]).toContain('403');
  });
});

describe('loadWorkflowCatalog', () => {
  function catalogFetch(options: {
    coreWorkflows: unknown[];
    workWorkflows?: unknown[];
    workManifest?: string;
  }): typeof fetch {
    return async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.pathname === `/repos/${CORE_REPO}/contents/targets/core.yml`) {
        return text(`alias: core\nrepo: ${CORE_REPO}\n`);
      }
      if (url.pathname === `/repos/${CORE_REPO}/contents/targets/work.yml`) {
        if (options.workManifest === undefined) return text('missing', 404);
        return text(options.workManifest);
      }
      if (url.pathname === `/repos/${CORE_REPO}/actions/workflows`) {
        return json({ workflows: options.coreWorkflows });
      }
      if (url.pathname === '/repos/free-autonomy-harness/fah-work/actions/workflows') {
        return json({ workflows: options.workWorkflows ?? [] });
      }
      throw new Error(`unexpected URL ${url.toString()}`);
    };
  }

  it('резолвит имена workflow по манифестам core/work', async () => {
    const result = await loadWorkflowCatalog('token', {
      fetchImpl: catalogFetch({
        coreWorkflows: [
          { id: 101, name: WORKFLOW_NAMES.dispatch, path: '.github/workflows/dispatch.yml', state: 'active' },
          { id: 102, name: WORKFLOW_NAMES.publish, path: '.github/workflows/publish.yml', state: 'active' },
        ],
        workManifest: 'alias: work\nrepo: free-autonomy-harness/fah-work\n',
        workWorkflows: [
          { id: 201, name: WORKFLOW_NAMES.agent, path: '.github/workflows/agent.yml', state: 'active' },
          { id: 202, name: WORKFLOW_NAMES.testUser, path: '.github/workflows/test-user.yml', state: 'active' },
        ],
      }),
    });
    expect(result.workflows.map((item) => item.key)).toEqual(['dispatch', 'publish', 'agent', 'testUser']);
    expect(result.workflows.find((item) => item.key === 'agent')?.repo).toBe('free-autonomy-harness/fah-work');
    expect(result.notes).toEqual([]);
  });

  it('нет манифеста work → note, отсутствующий workflow → note, раздел не падает', async () => {
    const result = await loadWorkflowCatalog('token', {
      fetchImpl: catalogFetch({
        coreWorkflows: [
          { id: 101, name: WORKFLOW_NAMES.dispatch, path: '.github/workflows/dispatch.yml', state: 'active' },
        ],
      }),
    });
    expect(result.workflows.map((item) => item.key)).toEqual(['dispatch']);
    expect(result.notes.some((note) => note.includes('work'))).toBe(true);
    expect(result.notes.some((note) => note.includes(WORKFLOW_NAMES.agent))).toBe(true);
  });
});

describe('loadOperatorStatus', () => {
  const WORK_REPO = 'free-autonomy-harness/fah-work';

  it('права читаются по каждому репо раздельно, default branch из core', async () => {
    const seen: string[] = [];
    const result = await loadOperatorStatus('token', [CORE_REPO, WORK_REPO], {
      fetchImpl: async (input) => {
        const url = new URL(String(input));
        seen.push(url.pathname);
        if (url.pathname === `/repos/${CORE_REPO}`) {
          return json({ default_branch: 'trunk', permissions: { push: true, admin: false } });
        }
        if (url.pathname === `/repos/${WORK_REPO}`) {
          return json({ default_branch: 'main', permissions: { push: false, admin: false } });
        }
        throw new Error(`unexpected URL ${url.toString()}`);
      },
    });
    expect(seen.sort()).toEqual([`/repos/${CORE_REPO}`, `/repos/${WORK_REPO}`].sort());
    expect(result.isOperator).toBe(true);
    expect(result.defaultBranch).toBe('trunk');
    expect(result.repos).toEqual([
      { repo: CORE_REPO, push: true, admin: false, defaultBranch: 'trunk' },
      { repo: WORK_REPO, push: false, admin: false, defaultBranch: 'main' },
    ]);
    // Права одного репо не распространяются на другое.
    expect(canOperateRepo(result, CORE_REPO)).toBe(true);
    expect(canOperateRepo(result, WORK_REPO)).toBe(false);
    expect(result.note).toContain(WORK_REPO);
  });

  it('test-user гейт учитывает fah-work, а не только core', async () => {
    const workflows = [
      workflow(),
      workflow({ key: 'testUser', name: WORKFLOW_NAMES.testUser, repo: WORK_REPO }),
    ];
    expect(operatorRepos(workflows)).toEqual([CORE_REPO, WORK_REPO]);

    const coreOnly = await loadOperatorStatus('token', operatorRepos(workflows), {
      fetchImpl: async (input) => {
        const url = new URL(String(input));
        if (url.pathname === `/repos/${CORE_REPO}`) return json({ permissions: { push: true } });
        return json({ permissions: { push: false, admin: false } });
      },
    });
    expect(canOperateRepo(coreOnly, WORK_REPO)).toBe(false);
    expect(canOperateRepo(coreOnly, CORE_REPO)).toBe(true);

    const workAdmin = await loadOperatorStatus('token', [WORK_REPO], {
      fetchImpl: async () => json({ permissions: { admin: true } }),
    });
    expect(canOperateRepo(workAdmin, WORK_REPO)).toBe(true);
  });

  it('без push-доступа и при ошибке → не оператор с явной note', async () => {
    const denied = await loadOperatorStatus('token', [CORE_REPO], {
      fetchImpl: async () => json({ permissions: { push: false, admin: false } }),
    });
    expect(denied.isOperator).toBe(false);
    expect(denied.note).toContain('только оператору');

    const failed = await loadOperatorStatus('token', [CORE_REPO], {
      fetchImpl: async () => json({ message: 'rate limited' }, 403),
    });
    expect(failed.isOperator).toBe(false);
    expect(failed.note).toContain('403');
    expect(failed.repos).toEqual([]);
  });

  it('parseRepoPermission: права и default branch; null → тихий read-only', () => {
    expect(
      parseRepoPermission(WORK_REPO, {
        permissions: { push: true, admin: false },
        default_branch: 'develop',
      }),
    ).toEqual({ repo: WORK_REPO, push: true, admin: false, defaultBranch: 'develop' });
    expect(parseRepoPermission(WORK_REPO, null)).toEqual({
      repo: WORK_REPO,
      push: false,
      admin: false,
      defaultBranch: 'main',
    });
    expect(parseRepoPermission(WORK_REPO, { permissions: { admin: true } })).toEqual({
      repo: WORK_REPO,
      push: false,
      admin: true,
      defaultBranch: 'main',
    });
  });

  it('повторы и пустые репо не дают лишних запросов; ошибка одного репо не скрывает права другого', async () => {
    const seen: string[] = [];
    const result = await loadOperatorStatus('token', [CORE_REPO, CORE_REPO, '', WORK_REPO, ''], {
      fetchImpl: async (input) => {
        const url = new URL(String(input));
        seen.push(url.pathname);
        if (url.pathname === `/repos/${CORE_REPO}`) {
          return json({ default_branch: 'trunk', permissions: { push: true, admin: false } });
        }
        return json({ message: 'rate limited' }, 403);
      },
    });
    expect(seen.sort()).toEqual([`/repos/${CORE_REPO}`, `/repos/${WORK_REPO}`].sort());
    expect(result.repos).toEqual([
      { repo: CORE_REPO, push: true, admin: false, defaultBranch: 'trunk' },
    ]);
    expect(result.isOperator).toBe(true);
    expect(result.note).toContain(WORK_REPO);
    expect(result.note).toContain('403');
  });

  it('defaultBranchForRepo берёт branch своего репо, для чужого и null — main', () => {
    const operator = {
      isOperator: true,
      defaultBranch: 'trunk',
      note: null,
      repos: [
        { repo: CORE_REPO, push: true, admin: false, defaultBranch: 'trunk' },
        { repo: WORK_REPO, push: false, admin: false, defaultBranch: 'develop' },
      ],
    };
    expect(defaultBranchForRepo(operator, WORK_REPO)).toBe('develop');
    expect(defaultBranchForRepo(operator, CORE_REPO)).toBe('trunk');
    expect(defaultBranchForRepo(operator, 'free-autonomy-harness/other')).toBe('main');
    expect(defaultBranchForRepo(null, WORK_REPO)).toBe('main');
  });

  it('non-record payload → ошибка в note, репо не попадает в права', async () => {
    const result = await loadOperatorStatus('token', [CORE_REPO, WORK_REPO], {
      fetchImpl: async (input) => {
        const url = new URL(String(input));
        if (url.pathname === `/repos/${CORE_REPO}`) {
          return json({ default_branch: 'main', permissions: { push: true, admin: false } });
        }
        return json('oops');
      },
    });
    expect(result.repos).toEqual([
      { repo: CORE_REPO, push: true, admin: false, defaultBranch: 'main' },
    ]);
    expect(result.note).toContain(
      `${WORK_REPO}: GitHub вернул неожиданный payload репозитория.`,
    );
  });

  it('AbortError пробрасывается наружу, а не превращается в note', async () => {
    const abort = new Error('The operation was aborted');
    abort.name = 'AbortError';
    await expect(
      loadOperatorStatus('token', [CORE_REPO], {
        fetchImpl: async () => {
          throw abort;
        },
      }),
    ).rejects.toBe(abort);
  });
});

describe('loadWorkflowInputsSchema', () => {
  it('парсит live-файл workflow, при ошибке отдаёт fallback с note', async () => {
    const ok = await loadWorkflowInputsSchema('token', workflow(), {
      fetchImpl: async () =>
        text('on:\n  workflow_dispatch:\n    inputs:\n      target:\n        required: true\n'),
    });
    expect(ok).toMatchObject({ source: 'workflow' });
    expect(ok.schema).toEqual([{ name: 'target', required: true, defaultValue: null, type: 'string' }]);

    const failed = await loadWorkflowInputsSchema('token', workflow(), {
      fetchImpl: async () => text('missing', 404),
    });
    expect(failed.source).toBe('fallback');
    expect(failed.schema).toEqual(FALLBACK_INPUT_SCHEMAS.dispatch);
    expect(failed.note).toContain('404');
  });
});
