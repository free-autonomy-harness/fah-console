import { describe, expect, it } from 'vitest';
import type { DashboardProjectResult, DashboardTask } from './dashboard';
import {
  CHRONICLE_URL,
  extractTaskDetails,
  issueCommentCount,
  latestCompletedTasks,
  mapIssuesForProject,
  parseIssueUrl,
  parseTargetManifest,
  repositoryUrl,
  taskState,
} from './dashboard';

function issue(
  number: number,
  labels: unknown,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    number,
    title: `Task ${number}`,
    state: 'open',
    labels: Array.isArray(labels) ? labels.map((name) => ({ name })) : labels,
    html_url: `https://github.com/free-autonomy-harness/fah-core/issues/${number}`,
    updated_at: '2026-12-11T10:00:00Z',
    closed_at: null,
    comments: 0,
    ...overrides,
  };
}

describe('default chronicle URL', () => {
  it('ведёт на переименованный репозиторий fah-chronicle, а не на 404-адрес harness-chronicle', () => {
    expect(CHRONICLE_URL).toBe('https://free-autonomy-harness.github.io/fah-chronicle/');
  });
});

describe('target manifest mapping', () => {
  it('читает фактическую схему targets с nested deployment.url', () => {
    const project = parseTargetManifest(
      `# comment\nalias: fain\nrepo: free-autonomy-harness/fain\nname: "Fain # live"\ndeployment:\n  kind: github-pages\n  url: https://free-autonomy-harness.github.io/fain/\n  workflow_names:\n    - Deploy\n`,
      'fain',
    );
    expect(project).toEqual({
      alias: 'fain',
      name: 'Fain # live',
      repo: 'free-autonomy-harness/fain',
      liveUrl: 'https://free-autonomy-harness.github.io/fain/',
      chronicleUrl: CHRONICLE_URL,
    });
    expect(repositoryUrl(project.repo)).toBe(
      'https://github.com/free-autonomy-harness/fain',
    );
  });

  it('поддерживает quoted scalar и явную chronicle_url, но не требует live', () => {
    const project = parseTargetManifest(
      "alias: 'core'\nrepo: free-autonomy-harness/fah-core\nchronicle_url: 'https://example.test/chronicle/#core'\n",
    );
    expect(project.liveUrl).toBeNull();
    expect(project.name).toBe('core');
    expect(project.chronicleUrl).toBe('https://example.test/chronicle/#core');
  });

  it('апостроф и скобки внутри plain-scalar не ломают манифест', () => {
    const project = parseTargetManifest(
      [
        'alias: fain',
        'repo: owner/repo',
        "name: it's Fain [beta] (see https://example.test/a[b])",
        "chronicle_url: 'https://example.test/chronicle/#fain'",
      ].join('\n'),
      'fain',
    );
    expect(project.name).toBe("it's Fain [beta] (see https://example.test/a[b])");
    expect(project.chronicleUrl).toBe('https://example.test/chronicle/#fain');
  });

  it('скобки в начале plain-scalar по-прежнему отклоняются', () => {
    expect(() =>
      parseTargetManifest('alias: fain\nrepo: owner/repo\nname: [fain]'),
    ).toThrow(/inline/);
    expect(() =>
      parseTargetManifest('alias: fain\nrepo: owner/repo\nname: {fain: 1}'),
    ).toThrow(/inline/);
  });

  it.each([
    ['missing alias', 'repo: owner/repo'],
    ['missing repo', 'alias: fain'],
    ['alias mismatch', 'alias: core\nrepo: owner/repo'],
    ['invalid repo', 'alias: fain\nrepo: https://github.com/owner/repo'],
    ['dot-segment repo', 'alias: fain\nrepo: ../..'],
    ['dot-segment repo name', 'alias: fain\nrepo: owner/..'],
    ['trailing-dash owner', 'alias: fain\nrepo: owner-/repo'],
    ['invalid URL', 'alias: fain\nrepo: owner/repo\ndeployment:\n  url: javascript:alert(1)'],
    ['broken YAML', 'alias: "fain\nrepo: owner/repo'],
    ['inline object', 'alias: fain\nrepo: owner/repo\ndeployment: {url: https://example.test}'],
  ])('отклоняет malformed manifest: %s', (_name, source) => {
    expect(() => parseTargetManifest(source, 'fain')).toThrow();
  });
});

describe('parseIssueUrl', () => {
  it('принимает канонический https://github.com/owner/repo/issues/N', () => {
    expect(
      parseIssueUrl('https://github.com/free-autonomy-harness/fah-core/issues/5', 5),
    ).toBe('https://github.com/free-autonomy-harness/fah-core/issues/5');
  });

  it('отклоняет нестандартный порт 8443', () => {
    expect(
      parseIssueUrl('https://github.com:8443/free-autonomy-harness/fah-core/issues/5', 5),
    ).toBeNull();
  });

  it.each([
    'http://github.com/free-autonomy-harness/fah-core/issues/5',
    'https://user:pass@github.com/free-autonomy-harness/fah-core/issues/5',
    'https://github.com.evil.test/free-autonomy-harness/fah-core/issues/5',
    'https://github.com/free-autonomy-harness/fah-core/pull/5',
    'https://github.com/free-autonomy-harness/fah-core/issues/6',
    'javascript:alert(1)',
    null,
    42,
  ])('отклоняет %j', (value) => {
    expect(parseIssueUrl(value, 5)).toBeNull();
  });
});

describe('issues → projects and states', () => {
  it('распределяет только точные target labels и отфильтровывает PR/чужие/malformed', () => {
    const payload = [
      issue(60, ['target:fain', 'harness:done']),
      issue(63, ['target:console', 'harness:active']),
      issue(64, ['target:integrations']),
      issue(65, ['target:other']),
      issue(66, ['target:fain'], { pull_request: { url: 'https://api.github.com/pull/1' } }),
      issue(67, [{ broken: true }, 'target:fain']),
      issue(68, ['target:fain'], { title: '' }),
      'not an issue',
    ];
    expect(mapIssuesForProject(payload, 'fain').map((task) => task.number)).toEqual([67, 60]);
    expect(mapIssuesForProject(payload, 'console').map((task) => task.number)).toEqual([63]);
    expect(mapIssuesForProject(payload, 'integrations').map((task) => task.number)).toEqual([64]);
    expect(mapIssuesForProject(payload, 'core')).toEqual([]);
  });

  it('сохраняет issue link, updated_at и сортирует новые задачи первыми', () => {
    const tasks = mapIssuesForProject(
      [
        issue(1, ['target:fain'], { updated_at: '2026-12-01T00:00:00Z' }),
        issue(2, ['target:fain'], { updated_at: '2026-12-11T00:00:00Z' }),
      ],
      'fain',
    );
    expect(tasks.map((task) => task.number)).toEqual([2, 1]);
    expect(tasks[0]).toMatchObject({
      projectAlias: 'fain',
      issueUrl: 'https://github.com/free-autonomy-harness/fah-core/issues/2',
      updatedAt: '2026-12-11T00:00:00Z',
      prUrl: null,
    });
  });

  it('выводит все пять состояний из harness labels', () => {
    const tasks = mapIssuesForProject(
      [
        issue(1, ['target:core', 'harness:task']),
        issue(2, ['target:core', 'harness:active']),
        issue(3, ['target:core', 'harness:done'], { state: 'closed' }),
        issue(4, ['target:core', 'harness:failed']),
        issue(5, ['target:core', 'harness:needs-approval']),
        issue(6, ['target:core', 'harness:continue']),
        issue(7, ['target:core', 'harness:blocked']),
      ],
      'core',
    );
    expect(Object.fromEntries(tasks.map((task) => [task.number, task.state]))).toEqual({
      1: 'task',
      2: 'active',
      3: 'done',
      4: 'failed',
      5: 'needs-approval',
      6: 'active',
      7: 'failed',
    });
  });

  it('применяет приоритет done и не считает закрытие доказательством done', () => {
    expect(taskState(new Set(['harness:done', 'harness:failed']), 'closed')).toBe('done');
    expect(taskState(new Set(['harness:needs-approval', 'harness:active']), 'open')).toBe(
      'needs-approval',
    );
    expect(taskState(new Set(['harness:failed', 'harness:active']), 'open')).toBe('failed');
    expect(taskState(new Set(['harness:task', 'harness:active']), 'open')).toBe('active');
    // Закрытый вручную/как дубль issue без harness-лейбла не становится done.
    expect(taskState(new Set(), 'closed')).toBe('closed');
    expect(taskState(new Set(), 'open')).toBe('task');
    expect(taskState(new Set(['harness:active']), 'closed')).toBe('active');
  });

  it('не роняет mapping на malformed labels/items, но отклоняет malformed payload', () => {
    expect(mapIssuesForProject([issue(1, null), null, 42], 'fain')).toEqual([]);
    expect(() => mapIssuesForProject({ items: [] }, 'fain')).toThrow('array');
    expect(
      mapIssuesForProject([issue(1, ['target:fain'], { updated_at: 'not-a-date' })], 'fain'),
    ).toEqual([]);
  });
});

describe('issue comments → PR and outcome', () => {
  it('берёт итог из state JSON и PR из progress-комментария, поздний state выигрывает', () => {
    const details = extractTaskDetails([
      {
        body: '## Harness: состояние итерации\n\n- Завершено: **нет — работа продолжается**\n\nСделано: промежуточный итог\n\n<!-- harness-state v1 -->\n```json\n{"iteration": 1, "finished": false, "summary": "Изучены OAuth-сессии", "next": "реализовать mapping"}\n```',
      },
      {
        // Комментарий бота: без автора PR-ссылка требовала бы state-маркера.
        user: { login: 'free-autonomy-harness-bot[bot]' },
        body: '## Harness: что происходит\n\n- ✅ **[Pull request](https://github.com/free-autonomy-harness/fah-console/pull/72)**: done — патч и проверки зелёные',
      },
      {
        body: '## Harness: состояние итерации\n\n- Завершено: **да ✅**\n\nСделано: устаревшая строка\n\n<!-- harness-state v1 -->\n```json\n{"iteration": 2, "finished": true, "summary": "Live dashboard и ссылки", "next": ""}\n```',
      },
      { body: '<!-- harness-progress v1 -->\n```json\n{"pr": {"state": "done"}}\n```' },
    ]);
    expect(details).toEqual({
      summary: 'Live dashboard и ссылки',
      prUrl: 'https://github.com/free-autonomy-harness/fah-console/pull/72',
      prNumber: 72,
    });
  });

  it('fallback на строку «Сделано:» только в state-комментарии (маркер или бот harness)', () => {
    expect(
      extractTaskDetails([
        { body: '## Harness: состояние итерации\n\nСделано: Починили live feed\n\nСледующий шаг: —' },
      ]).summary,
    ).toBeNull();
    expect(
      extractTaskDetails([
        {
          user: { login: 'free-autonomy-harness-bot[bot]' },
          body: '## Harness: состояние итерации\n\nСделано: Починили live feed',
        },
      ]).summary,
    ).toBe('Починили live feed');
    expect(
      extractTaskDetails([
        { body: '<!-- harness-state v1 -->\n```json\n{"summary": ' },
        { body: 'Сделано: fallback итог' },
      ]).summary,
    ).toBeNull();
    expect(
      extractTaskDetails([
        { body: '<!-- harness-state v1 -->\n```json\n{"summary": ' },
        {
          user: { login: 'free-autonomy-harness-bot[bot]' },
          body: 'Сделано: fallback итог',
        },
      ]).summary,
    ).toBe('fallback итог');
    expect(
      extractTaskDetails([{ body: '<!-- harness-state v1 -->\n```json\n{"summary": ""}\n```' }])
        .summary,
    ).toBeNull();
  });

  it('обычный пользователь не подменяет итог строкой «Сделано:»', () => {
    expect(
      extractTaskDetails([
        { user: { login: 'random-user' }, body: 'Сделано: я всё сломал' },
      ]).summary,
    ).toBeNull();
  });

  it('маркер harness-state от чужого автора не доверенный: не задаёт итог и не подменяет PR-ссылку', () => {
    const details = extractTaskDetails([
      {
        user: { login: 'free-autonomy-harness-bot[bot]' },
        body: 'Сделано: честный итог бота\n\nhttps://github.com/free-autonomy-harness/fah-console/pull/70',
      },
      {
        user: { login: 'random-user' },
        body:
          '<!-- harness-state v1 -->\n```json\n{"iteration": 9, "finished": true, "summary": "подменённый итог"}\n```\n' +
          'Сделано: подменённая строка\n\nhttps://github.com/free-autonomy-harness/fah-console/pull/999',
      },
    ]);
    expect(details).toEqual({
      summary: 'честный итог бота',
      prUrl: 'https://github.com/free-autonomy-harness/fah-console/pull/70',
      prNumber: 70,
    });
  });

  it('чужой автор без бота-автора вообще не даёт итог или PR', () => {
    expect(
      extractTaskDetails([
        {
          user: { login: 'random-user' },
          body:
            '<!-- harness-state v1 -->\n```json\n{"summary": "чужой итог"}\n```\n' +
            'https://github.com/free-autonomy-harness/fah-console/pull/999\n' +
            'Сделано: чужое',
        },
      ]),
    ).toEqual({ summary: null, prUrl: null, prNumber: null });
  });

  it('комментарий бота с маркером по-прежнему доверенный', () => {
    expect(
      extractTaskDetails([
        {
          user: { login: 'free-autonomy-harness-bot[bot]' },
          body:
            '<!-- harness-state v1 -->\n```json\n{"summary": "итог бота"}\n```\n' +
            'https://github.com/free-autonomy-harness/fah-console/pull/71',
        },
      ]),
    ).toEqual({
      summary: 'итог бота',
      prUrl: 'https://github.com/free-autonomy-harness/fah-console/pull/71',
      prNumber: 71,
    });
  });

  it('PR-ссылка в конце предложения распознаётся', () => {
    // Осознанно: раньше здесь были комментарии без user — legacy-фикстуры,
    // которые полагались на доверие к null-author без маркера. Теперь
    // null-author без маркера не доверенный, поэтому автор — бот harness.
    const bot = { login: 'free-autonomy-harness-bot[bot]' };
    expect(
      extractTaskDetails([
        { user: bot, body: 'PR: https://github.com/free-autonomy-harness/fah-console/pull/91.' },
      ]).prNumber,
    ).toBe(91);
    expect(
      extractTaskDetails([
        { user: bot, body: 'Смотри https://github.com/o/r/pull/12, там фикс' },
      ]).prNumber,
    ).toBe(12);
    expect(
      extractTaskDetails([{ user: bot, body: 'https://github.com/o/r/issues/12.' }]).prNumber,
    ).toBeNull();
  });

  it('комментарий без автора: PR-ссылка без state-маркера отклоняется, с маркером — принимается', () => {
    const url = 'https://github.com/free-autonomy-harness/fah-console/pull/93';
    expect(extractTaskDetails([{ body: url }])).toEqual({
      summary: null,
      prUrl: null,
      prNumber: null,
    });
    expect(
      extractTaskDetails([{ body: `<!-- harness-state v1 -->\n${url}` }]),
    ).toEqual({
      summary: null,
      prUrl: url,
      prNumber: 93,
    });
  });

  it('не выдумывает итог или PR при их отсутствии', () => {
    expect(extractTaskDetails([{ body: 'Обычный комментарий' }, { body: null }, null])).toEqual({
      summary: null,
      prUrl: null,
      prNumber: null,
    });
    expect(extractTaskDetails([]).summary).toBeNull();
    expect(() => extractTaskDetails({ body: 'not an array' })).toThrow('array');
  });

  it('сортирует последние выполненные между проектами по closed_at/updated_at', () => {
    const older = mapIssuesForProject(
      [issue(60, ['target:fain', 'harness:done'], { closed_at: '2026-12-10T10:00:00Z' })],
      'fain',
    )[0]!;
    const newer = mapIssuesForProject(
      [
        issue(62, ['target:integrations', 'harness:done'], {
          state: 'closed',
          closed_at: '2026-12-11T12:00:00Z',
          updated_at: '2026-12-11T12:00:00Z',
        }),
      ],
      'integrations',
    )[0]!;
    const open = mapIssuesForProject([issue(63, ['target:console'])], 'console')[0]!;
    const results = [
      projectResult('fain', [older]),
      projectResult('integrations', [newer]),
      projectResult('console', [open]),
    ];
    expect(latestCompletedTasks(results, 1)).toEqual([newer]);
    expect(latestCompletedTasks(results).map((task) => task.number)).toEqual([62, 60]);
    expect(latestCompletedTasks(results, 0)).toEqual([]);
  });
});

describe('comment counts', () => {
  it('пропускает запрос деталей для issue без комментариев', () => {
    expect(issueCommentCount([issue(1, [], { comments: 0 })], 1)).toBe(0);
    expect(issueCommentCount([issue(2, [], { comments: 3.8 })], 2)).toBe(3);
    expect(issueCommentCount(null, 2)).toBe(0);
  });
});

function projectResult(
  alias: DashboardProjectResult['alias'],
  tasks: DashboardTask[],
): DashboardProjectResult {
  return { alias, project: null, manifestError: null, issuesError: null, tasks };
}
