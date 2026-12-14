import { describe, expect, it, vi } from 'vitest';
import { parseTargetManifest } from './dashboard';
import {
  AUDIT_COMMENT_MARKER,
  AUDIT_ISSUE_NUMBER,
  CORE_REPO,
  FALLBACK_INPUT_SCHEMAS,
  RETRY_COMMENT_BODY,
  WORKFLOW_NAMES,
  buildAuditComment,
  buildDispatchPayload,
  cancelWorkflowRun,
  dispatchWorkflow,
  isActiveRun,
  loadOperatorStatus,
  loadRunsHistory,
  loadWorkflowCatalog,
  loadWorkflowInputsSchema,
  mapWorkflowList,
  mapWorkflowRun,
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
      if (url.pathname === '/repos/free-autonomy-harness/harness-work/actions/runs') {
        return json({ message: 'denied' }, 403);
      }
      throw new Error(`unexpected URL ${url.toString()}`);
    });
    const result = await loadRunsHistory(
      'token',
      [
        workflow(),
        workflow({ key: 'agent', name: WORKFLOW_NAMES.agent, repo: 'free-autonomy-harness/harness-work', workflowId: 202, path: '.github/workflows/agent.yml' }),
      ],
      { fetchImpl },
    );
    expect(result.runs.map((item) => item.id)).toEqual([2]);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain('harness-work');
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

// Зеркало реального манифеста: free-autonomy-harness/harness-core:targets/work.yml
// (добавлен PR#256). Консоль в проде читает target-манифесты из harness-core через
// contents API, поэтому тест не должен зависеть от локальной копии в консоли:
// мок отдаёт ожидаемое содержимое core-манифеста, и любая правка в core,
// не отражённая здесь, видна как расхождение константы с реальностью.
const WORK_TARGET_MANIFEST_MIRROR = `# Воркер harness'а (fah-work): AI-цепочка моделей, патч артефактом.
# Манифест нужен core, потому что консоль резолвит target-манифесты из
# harness-core через contents API; локальный манифест в work — только эталон.
alias: work
repo: free-autonomy-harness/harness-work
branch: main
require_native_ci: true
require_external_verify: true
# Python-воркер: режим добавляет compile/tests/artefacts/secrets к проверкам.
mode: python
verify:
  - name: unit-tests
    # Штатный вход work-репо: зависимости + bash-раннер поверх unittest.
    run: |
      pip install -r requirements.txt
      bash tests/test_runner.sh
    timeout_seconds: 600
`;

describe('work target manifest', () => {
  it('зеркало core/targets/work.yml парсится и work / agent резолвится в harness-work', async () => {
    const project = parseTargetManifest(WORK_TARGET_MANIFEST_MIRROR, 'work');
    expect(project).toMatchObject({
      alias: 'work',
      repo: 'free-autonomy-harness/harness-work',
    });
    expect(project.liveUrl).toBeNull();

    const result = await loadWorkflowCatalog('token', {
      fetchImpl: async (input: RequestInfo | URL) => {
        const url = new URL(String(input));
        if (url.pathname === `/repos/${CORE_REPO}/contents/targets/core.yml`) {
          return text('alias: core\nrepo: free-autonomy-harness/harness-core\n');
        }
        if (url.pathname === `/repos/${CORE_REPO}/contents/targets/work.yml`) {
          return text(WORK_TARGET_MANIFEST_MIRROR);
        }
        if (url.pathname === `/repos/${CORE_REPO}/actions/workflows`) {
          return json({
            workflows: [
              { id: 101, name: WORKFLOW_NAMES.dispatch, path: '.github/workflows/dispatch.yml', state: 'active' },
              { id: 102, name: WORKFLOW_NAMES.publish, path: '.github/workflows/publish.yml', state: 'active' },
            ],
          });
        }
        if (url.pathname === `/repos/${project.repo}/actions/workflows`) {
          return json({
            workflows: [
              { id: 201, name: WORKFLOW_NAMES.agent, path: '.github/workflows/agent.yml', state: 'active' },
              { id: 202, name: WORKFLOW_NAMES.testUser, path: '.github/workflows/test-user.yml', state: 'active' },
            ],
          });
        }
        throw new Error(`unexpected URL ${url.toString()}`);
      },
    });

    expect(result.notes).toEqual([]);
    expect(result.workflows.find((item) => item.key === 'agent')).toMatchObject({
      name: WORKFLOW_NAMES.agent,
      repo: 'free-autonomy-harness/harness-work',
    });
    expect(result.workflows.find((item) => item.key === 'testUser')).toMatchObject({
      name: WORKFLOW_NAMES.testUser,
      repo: 'free-autonomy-harness/harness-work',
    });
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
