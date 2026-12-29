import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  BenchesResults,
  BenchesResultsView,
  benchConclusionLabel,
  benchSourceLabel,
} from './BenchesResults';
import type { BenchEntry } from '../benches';

/**
 * Раздел «Бенчи» в jsdom-независимом виде: React рендерится в статическую
 * разметку (в репозитории нет jsdom/Testing Library — тот же приём, что в
 * consoleUx.test.tsx и testUser.test.ts). Интерактив и реальные ширины
 * проверяет Playwright e2e.
 */

const ENTRY: BenchEntry = {
  id: 52447363395,
  runId: 52447363395,
  source: 'agent',
  title: 'agent console issue-42',
  runUrl: 'https://github.com/free-autonomy-harness/fah-work/actions/runs/52447363395',
  createdAt: '2026-12-28T10:00:00Z',
  runStatus: 'completed',
  runConclusion: 'success',
  benchConclusion: 'success',
  targetLabel: 'console',
  issueNumber: 42,
};

describe('BenchesResultsView: честные состояния loading/error/empty/ready', () => {
  it('loading: статус загрузки, без данных', () => {
    const html = renderToStaticMarkup(<BenchesResultsView state={{ phase: 'loading' }} />);
    expect(html).toContain('id="section-benches-results"');
    expect(html).toContain('aria-busy="true"');
    expect(html).toContain('role="status"');
    expect(html).toContain('Загружаем бенчи');
    expect(html).not.toContain('bench-item');
  });

  it('error: явная причина и кнопка повтора', () => {
    const html = renderToStaticMarkup(
      <BenchesResultsView
        state={{ phase: 'error', message: 'GitHub вернул ошибку 500.' }}
        onRetry={() => undefined}
      />,
    );
    expect(html).toContain('role="alert"');
    expect(html).toContain('GitHub вернул ошибку 500.');
    expect(html).toContain('Повторить');
    expect(html).not.toContain('bench-item');
  });

  it('empty: понятное пустое состояние, без фейковых результатов', () => {
    const html = renderToStaticMarkup(
      <BenchesResultsView
        state={{
          phase: 'ready',
          result: { ok: true, entries: [], workflowRunsUrl: null, warnings: [], runsUnavailable: false },
        }}
      />,
    );
    expect(html).toContain('Бенчей пока нет');
    expect(html).toContain('work / agent');
    expect(html).toContain('Bench report');
    expect(html).not.toContain('bench-item');
  });

  it('empty + runsUnavailable: не утверждаем «прогонов нет», показываем предупреждение', () => {
    const html = renderToStaticMarkup(
      <BenchesResultsView
        state={{
          phase: 'ready',
          result: {
            ok: true,
            entries: [],
            workflowRunsUrl: null,
            warnings: ['Прогоны work / agent не загрузились: GitHub API вернул ошибку 500.'],
            runsUnavailable: true,
          },
        }}
      />,
    );
    expect(html).toContain('сейчас недоступны');
    expect(html).not.toContain('Бенчей пока нет');
  });

  it('warning по jobs: записи остаются видны, warning показан', () => {
    const html = renderToStaticMarkup(
      <BenchesResultsView
        state={{
          phase: 'ready',
          result: {
            ok: true,
            entries: [{ ...ENTRY, benchConclusion: 'pending' }],
            workflowRunsUrl: 'https://github.com/free-autonomy-harness/fah-work/actions/workflows/agent.yml',
            warnings: ['Шаги прогона 52447363395 не загрузились: GitHub API вернул ошибку 500.'],
            runsUnavailable: false,
          },
        }}
      />,
    );
    expect(html).toContain('role="alert"');
    expect(html).toContain('не загрузились');
    expect(html).toContain('Бенч: ещё нет итога');
    expect(html).toContain('agent console issue-42');
  });

  it('ready: заголовок, итог бенча текстом, дата, цель/issue, ссылка на прогон', () => {
    const html = renderToStaticMarkup(
      <BenchesResultsView
        state={{
          phase: 'ready',
          result: {
            ok: true,
            entries: [
              ENTRY,
              { ...ENTRY, id: 2, runId: 2, title: 'agent fah-core issue-7', benchConclusion: 'failure' },
              { ...ENTRY, id: 3, runId: 3, title: 'agent work issue-8', benchConclusion: 'skipped' },
              { ...ENTRY, id: 4, runId: 4, title: 'agent docs issue-9', benchConclusion: 'not-found' },
            ],
            workflowRunsUrl: 'https://github.com/free-autonomy-harness/fah-work/actions/workflows/agent.yml',
            warnings: [],
            runsUnavailable: false,
          },
        }}
      />,
    );
    expect(html).toContain('Бенчи');
    expect(html).toContain('Bench report');
    expect(html).toContain('work / agent');
    expect(html).toContain('Бенч: успешно');
    expect(html).toContain('Бенч: ошибка');
    expect(html).toContain('Бенч: пропущен');
    expect(html).toContain('Бенч: шаг не найден');
    expect(html).toContain('цель: console');
    expect(html).toContain('issue #42');
    expect(html).toContain(
      'href="https://github.com/free-autonomy-harness/fah-work/actions/runs/52447363395"',
    );
    expect(html).toContain('все прогоны');
    expect(html.match(/bench-item/g) ?? []).toHaveLength(4);
  });

  it('ссылка на прогон: небезопасный/не-https URL не попадает в href (fail-closed)', () => {
    const html = renderToStaticMarkup(
      <BenchesResultsView
        state={{
          phase: 'ready',
          result: {
            ok: true,
            entries: [
              { ...ENTRY, runUrl: 'javascript:alert(1)' },
              { ...ENTRY, id: 6, runId: 6, title: 'agent http issue-1', runUrl: 'http://evil.example/run' },
              { ...ENTRY, id: 7, runId: 7, title: 'agent data issue-2', runUrl: 'data:text/html,<script>1</script>' },
            ],
            workflowRunsUrl: null,
            warnings: [],
            runsUnavailable: false,
          },
        }}
      />,
    );
    expect(html).not.toContain('javascript:');
    expect(html).not.toContain('href="http://evil.example');
    expect(html).not.toContain('data:text/html');
    expect(html).toContain('agent http issue-1');
  });
});

describe('BenchesResults: контейнер и подписи', () => {
  it('без сессии (гость) рендерит стартовое loading-состояние', () => {
    const html = renderToStaticMarkup(<BenchesResults session={null} />);
    expect(html).toContain('Загружаем бенчи');
    expect(html).toContain('role="status"');
  });

  it('подписи итогов бенча — человеческий текст для каждого состояния', () => {
    expect(benchConclusionLabel('success')).toBe('успешно');
    expect(benchConclusionLabel('failure')).toBe('ошибка');
    expect(benchConclusionLabel('skipped')).toBe('пропущен');
    expect(benchConclusionLabel('pending')).toBe('ещё нет итога');
    expect(benchConclusionLabel('not-found')).toBe('шаг не найден');
  });

  it('подписи источника: agent и harness2-lab', () => {
    expect(benchSourceLabel('agent')).toBe('agent');
    expect(benchSourceLabel('lab')).toBe('harness2-lab');
  });

  it('ready: метка источника у каждой строки, lab-строка со своим итогом и без target/issue', () => {
    const html = renderToStaticMarkup(
      <BenchesResultsView
        state={{
          phase: 'ready',
          result: {
            ok: true,
            entries: [
              ENTRY,
              {
                ...ENTRY,
                id: 7001,
                runId: 7001,
                source: 'lab',
                title: 'fah-shell / harness2-lab',
                runUrl: 'https://github.com/free-autonomy-harness/fah-shell/actions/runs/7001',
                benchConclusion: 'skipped',
                targetLabel: null,
                issueNumber: null,
              },
            ],
            workflowRunsUrl: 'https://github.com/free-autonomy-harness/fah-work/actions/workflows/agent.yml',
            labRunsUrl: 'https://github.com/free-autonomy-harness/fah-shell/actions/workflows/harness2-lab.yml',
            warnings: [],
            runsUnavailable: false,
          },
        }}
      />,
    );
    expect(html).toContain('источник: agent');
    expect(html).toContain('источник: harness2-lab');
    expect(html).toContain('fah-shell / harness2-lab');
    expect(html).toContain('прогоны лаборатории');
    expect(html).toContain(
      'href="https://github.com/free-autonomy-harness/fah-shell/actions/workflows/harness2-lab.yml"',
    );
    expect(html.match(/bench-item/g) ?? []).toHaveLength(2);
  });
});
