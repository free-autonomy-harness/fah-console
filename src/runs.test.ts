import { describe, expect, it, vi } from 'vitest';
import {
  AUDIT_COMMENT_MARKER,
  AUDIT_ISSUE_NUMBER,
  CORE_REPO,
  FALLBACK_INPUT_SCHEMAS,
  RETRY_COMMENT_BODY,
  WORKFLOW_NAMES,
  buildAuditComment,
  buildDispatchPayload,
  canRetryRun,
  cancelWorkflowRun,
  dispatchNeedsFallbackConfirmation,
  dispatchWorkflow,
  effectiveInputValues,
  fallbackSchemaWarning,
  isActiveRun,
  isWorkflowDispatchable,
  loadOperatorStatus,
  loadRunsHistory,
  loadWorkflowCatalog,
  loadWorkflowInputsSchema,
  mapWorkflowList,
  mapWorkflowRun,
  nextSelectedKey,
  parseRetryableRunName,
  parseRunTargetIssue,
  parseWorkflowInputs,
  postIssueComment,
  sanitizeAuditValue,
  writeAuditEntry,
} from './runs';
import type { ResolvedWorkflow } from './runs';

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
    html_url: 'https://github.com/free-autonomy-harness/harness-core/actions/runs/9001',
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
    ['agent console issue-42', { target: 'console', issue: 42 }],
    ['issue-42', { target: null, issue: 42 }],
    ['Deploy to GitHub Pages', { target: null, issue: null }],
    ['work / agent run', { target: null, issue: null }],
    ['', { target: null, issue: null }],
  ])('разбирает %j → %j', (title, expected) => {
    expect(parseRunTargetIssue(title)).toEqual(expected);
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

describe('parseRetryableRunName / canRetryRun', () => {
  it('разбирает строгий run-name work / agent', () => {
    expect(parseRetryableRunName('agent console issue-42')).toEqual({ target: 'console', issue: 42 });
    expect(parseRetryableRunName('  agent FAIN issue-7  ')).toEqual({ target: 'fain', issue: 7 });
  });

  it.each(['console #66', '[console] P6.4', 'agent console', 'agent console issue-x', 'agent console issue-42 extra'])(
    'не считает известным run-name %j',
    (title) => {
      expect(parseRetryableRunName(title)).toBeNull();
    },
  );

  it('Retry предлагается только для workflow_dispatch с известным run-name, а не любого #N', () => {
    expect(canRetryRun({ event: 'workflow_dispatch', displayTitle: 'agent console issue-42' })).toBe(true);
    expect(canRetryRun({ event: 'workflow_dispatch', displayTitle: 'console #66' })).toBe(false);
    expect(canRetryRun({ event: 'issues', displayTitle: 'agent console issue-42' })).toBe(false);
    expect(canRetryRun({ event: 'push', displayTitle: '#66' })).toBe(false);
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

  it('читает boolean и choice (options-список), не путая их со следующим input', () => {
    const source = [
      'on:',
      '  workflow_dispatch:',
      '    inputs:',
      '      mode:',
      '        type: choice',
      '        options:',
      '          - quick',
      '          - full',
      '        default: quick',
      '      flag:',
      '        type: boolean',
      '        default: false',
    ].join('\n');
    expect(parseWorkflowInputs(source)).toEqual([
      { name: 'mode', required: false, defaultValue: 'quick', type: 'choice', options: ['quick', 'full'] },
      { name: 'flag', required: false, defaultValue: 'false', type: 'boolean' },
    ]);
  });

  it('сбрасывает current при новой inline-записи: поля не приписываются предыдущему input', () => {
    const source = [
      'on:',
      '  workflow_dispatch:',
      '    inputs:',
      '      first:',
      '        required: true',
      '      second: inline-description',
      '        default: leaked',
      '        type: boolean',
    ].join('\n');
    expect(parseWorkflowInputs(source)).toEqual([
      { name: 'first', required: true, defaultValue: null, type: 'string' },
    ]);
  });
});

describe('buildDispatchPayload', () => {
  const publishSchema = FALLBACK_INPUT_SCHEMAS.publish;

  it('применяет default из схемы и собирает inputs publish', () => {
    expect(
      buildDispatchPayload(publishSchema, {
        target: 'console',
        issue: '66',
        run_id: '9001',
        work_repo: 'free-autonomy-harness/harness-work',
      }),
    ).toEqual({
      ok: true,
      inputs: {
        target: 'console',
        issue: '66',
        run_id: '9001',
        work_repo: 'free-autonomy-harness/harness-work',
        force_merge: 'false',
      },
    });
  });

  it('требует обязательные поля publish и отклоняет нечисловые issue/run_id и плохой target', () => {
    const empty = buildDispatchPayload(publishSchema, {});
    expect(empty).toMatchObject({ ok: false });
    if (!empty.ok) expect(empty.errors.length).toBe(4);

    expect(
      buildDispatchPayload(publishSchema, {
        target: 'console',
        issue: 'abc',
        run_id: 'x',
        work_repo: 'free-autonomy-harness/harness-work',
      }),
    ).toEqual({
      ok: false,
      errors: [
        '«issue» должен быть целым числом без пробелов.',
        '«run_id» должен быть целым числом без пробелов.',
      ],
    });
    expect(
      buildDispatchPayload(publishSchema, {
        target: 'не target',
        issue: '66',
        run_id: '1',
        work_repo: 'free-autonomy-harness/harness-work',
      }),
    ).toEqual({
      ok: false,
      errors: ['«target» должен быть alias: только латиница, цифры, дефис и подчёркивание.'],
    });
  });

  it('fallback test-user: required live_url/issue_repo/issue и defaults boolean-полей', () => {
    const minimal = buildDispatchPayload(FALLBACK_INPUT_SCHEMAS.testUser, {
      live_url: 'https://free-autonomy-harness.github.io/harness-console/',
      issue: '66',
    });
    expect(minimal).toEqual({
      ok: true,
      inputs: {
        live_url: 'https://free-autonomy-harness.github.io/harness-console/',
        issue_repo: 'free-autonomy-harness/harness-core',
        issue: '66',
        spec_branch: 'main',
        merge_spec: 'false',
        dry_run: 'false',
      },
    });
    expect(buildDispatchPayload(FALLBACK_INPUT_SCHEMAS.testUser, { issue: '66' })).toMatchObject({ ok: false });
  });

  it('boolean input: только true/false, регистр нормализуется', () => {
    expect(
      buildDispatchPayload(FALLBACK_INPUT_SCHEMAS.testUser, {
        live_url: 'https://x.example/',
        issue: '1',
        merge_spec: 'TRUE',
      }),
    ).toMatchObject({ ok: true, inputs: { merge_spec: 'true' } });
    expect(
      buildDispatchPayload(FALLBACK_INPUT_SCHEMAS.testUser, {
        live_url: 'https://x.example/',
        issue: '1',
        merge_spec: 'yes',
      }),
    ).toEqual({
      ok: false,
      errors: ['«merge_spec»: boolean input принимает только true или false.'],
    });
  });

  it('choice input: значение обязано быть из options', () => {
    const schema = [
      { name: 'mode', required: true, defaultValue: null, type: 'choice', options: ['quick', 'full'] },
    ];
    expect(buildDispatchPayload(schema, { mode: 'full' })).toEqual({ ok: true, inputs: { mode: 'full' } });
    expect(buildDispatchPayload(schema, { mode: 'other' })).toEqual({
      ok: false,
      errors: ['«mode»: допустимые значения — quick, full.'],
    });
  });

  it('number input: нечисловое значение отклоняется', () => {
    const schema = [{ name: 'weight', required: true, defaultValue: null, type: 'number' }];
    expect(buildDispatchPayload(schema, { weight: '2.5' })).toEqual({ ok: true, inputs: { weight: '2.5' } });
    expect(buildDispatchPayload(schema, { weight: 'heavy' })).toEqual({
      ok: false,
      errors: ['«weight» должен быть числом.'],
    });
  });

  it('игнорирует значения полей вне схемы', () => {
    const result = buildDispatchPayload(FALLBACK_INPUT_SCHEMAS.dispatch, { reason: 'manual', hacker: 'pwn' });
    expect(result).toEqual({ ok: true, inputs: { reason: 'manual' } });
  });
});

describe('effectiveInputValues', () => {
  it('берёт введённое значение, иначе default схемы; пустые опускает', () => {
    const schema = [
      { name: 'repo', required: true, defaultValue: 'o/r', type: 'string' },
      { name: 'issue', required: false, defaultValue: null, type: 'string' },
      { name: 'flag', required: false, defaultValue: 'false', type: 'boolean' },
    ];
    expect(effectiveInputValues(schema, { issue: '7', flag: 'true' })).toEqual({
      repo: 'o/r',
      issue: '7',
      flag: 'true',
    });
    expect(effectiveInputValues(schema, {})).toEqual({ repo: 'o/r', flag: 'false' });
  });
});

describe('fallback dispatch guard', () => {
  it('предупреждает и требует подтверждение только для source=fallback', () => {
    expect(fallbackSchemaWarning('publish', 'fallback')).toContain('fallback');
    expect(fallbackSchemaWarning('publish', 'fallback')).toContain(WORKFLOW_NAMES.publish);
    expect(fallbackSchemaWarning('publish', 'workflow')).toBeNull();
    expect(dispatchNeedsFallbackConfirmation('fallback')).toBe(true);
    expect(dispatchNeedsFallbackConfirmation('workflow')).toBe(false);
  });
});

describe('isWorkflowDispatchable / nextSelectedKey', () => {
  it('запускать можно только active workflow', () => {
    expect(isWorkflowDispatchable({ state: 'active' })).toBe(true);
    expect(isWorkflowDispatchable({ state: 'disabled_manually' })).toBe(false);
    expect(isWorkflowDispatchable({ state: '' })).toBe(false);
  });

  it('сбрасывает выбор на первый доступный, когда текущий пропал', () => {
    expect(nextSelectedKey(['dispatch', 'publish'], 'testUser')).toBe('dispatch');
    expect(nextSelectedKey(['dispatch', 'publish'], 'publish')).toBe('publish');
    expect(nextSelectedKey([], 'dispatch')).toBeNull();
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
      link: 'https://github.com/free-autonomy-harness/harness-core/actions/workflows/dispatch.yml',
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

  it('audit-запись уходит в issue #15 с маркером и без токена', async () => {
    const bodies: string[] = [];
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toBe(
        `https://api.github.com/repos/${CORE_REPO}/issues/${AUDIT_ISSUE_NUMBER}/comments`,
      );
      const body = JSON.parse(String(init?.body)).body as string;
      bodies.push(body);
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer secret-token');
      expect(body).not.toContain('secret-token');
      return json({ html_url: `https://github.com/${CORE_REPO}/issues/${AUDIT_ISSUE_NUMBER}#issuecomment-7` }, 201);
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
  it('запрашивает runs каждого workflow отдельно, не теряя старые прогоны из-за одной общей страницы', async () => {
    const seen: string[] = [];
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      seen.push(`${url.pathname}?per_page=${url.searchParams.get('per_page')}`);
      if (url.pathname === `/repos/${CORE_REPO}/actions/workflows/101/runs`) {
        // Старый прогон dispatch: на общей странице /actions/runs его бы уже не было.
        return json({ workflow_runs: [runPayload({ id: 1, created_at: '2026-12-11T09:00:00Z' })] });
      }
      if (url.pathname === `/repos/${CORE_REPO}/actions/workflows/102/runs`) {
        return json({
          workflow_runs: [
            runPayload({ id: 2, name: WORKFLOW_NAMES.publish, created_at: '2026-12-11T10:00:00Z' }),
            runPayload({ id: 1, created_at: '2026-12-11T09:00:00Z' }),
          ],
        });
      }
      if (url.pathname === '/repos/free-autonomy-harness/harness-work/actions/workflows/202/runs') {
        return json({ message: 'denied' }, 403);
      }
      throw new Error(`unexpected URL ${url.toString()}`);
    });
    const result = await loadRunsHistory(
      'token',
      [
        workflow(),
        workflow({ key: 'publish', name: WORKFLOW_NAMES.publish, workflowId: 102, path: '.github/workflows/publish.yml' }),
        workflow({ key: 'agent', name: WORKFLOW_NAMES.agent, repo: 'free-autonomy-harness/harness-work', workflowId: 202, path: '.github/workflows/agent.yml' }),
      ],
      { fetchImpl },
    );
    expect(result.runs.map((item) => item.id)).toEqual([2, 1]);
    expect(seen).toEqual(
      expect.arrayContaining([
        `/repos/${CORE_REPO}/actions/workflows/101/runs?per_page=15`,
        `/repos/${CORE_REPO}/actions/workflows/102/runs?per_page=15`,
        '/repos/free-autonomy-harness/harness-work/actions/workflows/202/runs?per_page=15',
      ]),
    );
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain('harness-work');
    expect(result.errors[0]).toContain('403');
  });

  it('пустой каталог не делает запросов', async () => {
    const fetchImpl = vi.fn();
    await expect(loadRunsHistory('token', [], { fetchImpl })).resolves.toEqual({ runs: [], errors: [] });
    expect(fetchImpl).not.toHaveBeenCalled();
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
        return text('alias: core\nrepo: free-autonomy-harness/harness-core\n');
      }
      if (url.pathname === `/repos/${CORE_REPO}/contents/targets/work.yml`) {
        if (options.workManifest === undefined) return text('missing', 404);
        return text(options.workManifest);
      }
      if (url.pathname === `/repos/${CORE_REPO}/actions/workflows`) {
        return json({ workflows: options.coreWorkflows });
      }
      if (url.pathname === '/repos/free-autonomy-harness/harness-work/actions/workflows') {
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
        workManifest: 'alias: work\nrepo: free-autonomy-harness/harness-work\n',
        workWorkflows: [
          { id: 201, name: WORKFLOW_NAMES.agent, path: '.github/workflows/agent.yml', state: 'active' },
          { id: 202, name: WORKFLOW_NAMES.testUser, path: '.github/workflows/test-user.yml', state: 'active' },
        ],
      }),
    });
    expect(result.workflows.map((item) => item.key)).toEqual(['dispatch', 'publish', 'agent', 'testUser']);
    expect(result.workflows.find((item) => item.key === 'agent')?.repo).toBe('free-autonomy-harness/harness-work');
    expect(result.notes).toEqual([]);
  });

  it('нет манифеста work → явная ошибка каталога, отсутствующий workflow → note, раздел не падает', async () => {
    const result = await loadWorkflowCatalog('token', {
      fetchImpl: catalogFetch({
        coreWorkflows: [
          { id: 101, name: WORKFLOW_NAMES.dispatch, path: '.github/workflows/dispatch.yml', state: 'active' },
        ],
      }),
    });
    expect(result.workflows.map((item) => item.key)).toEqual(['dispatch']);
    expect(result.errors.some((error) => error.includes('targets/work.yml'))).toBe(true);
    expect(result.errors.some((error) => error.includes('«work»'))).toBe(true);
    expect(result.errors.some((error) => error.includes('404'))).toBe(true);
    expect(result.notes.some((note) => note.includes(WORKFLOW_NAMES.agent))).toBe(true);
  });

  it('workflow в состоянии disabled не считается запускаемым, но остаётся в каталоге с note', async () => {
    const result = await loadWorkflowCatalog('token', {
      fetchImpl: catalogFetch({
        coreWorkflows: [
          { id: 101, name: WORKFLOW_NAMES.dispatch, path: '.github/workflows/dispatch.yml', state: 'disabled_manually' },
        ],
        workManifest: 'alias: work\nrepo: free-autonomy-harness/harness-work\n',
      }),
    });
    const dispatch = result.workflows.find((item) => item.key === 'dispatch');
    expect(dispatch?.state).toBe('disabled_manually');
    expect(dispatch !== undefined && isWorkflowDispatchable(dispatch)).toBe(false);
    expect(result.notes.some((note) => note.includes('disabled_manually'))).toBe(true);
    expect(result.errors).toEqual([]);
  });
});

describe('loadOperatorStatus', () => {
  it('push-доступ → оператор, default branch из ответа', async () => {
    const result = await loadOperatorStatus('token', {
      fetchImpl: async () =>
        json({ default_branch: 'trunk', permissions: { push: true, admin: false } }),
    });
    expect(result).toEqual({ isOperator: true, defaultBranch: 'trunk', note: null });
  });

  it('без push-доступа и при ошибке → не оператор с явной note', async () => {
    const denied = await loadOperatorStatus('token', {
      fetchImpl: async () => json({ permissions: { push: false, admin: false } }),
    });
    expect(denied.isOperator).toBe(false);
    expect(denied.note).toContain('только оператору');

    const failed = await loadOperatorStatus('token', {
      fetchImpl: async () => json({ message: 'rate limited' }, 403),
    });
    expect(failed.isOperator).toBe(false);
    expect(failed.note).toContain('403');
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
