import { useCallback, useEffect, useRef, useState } from 'react';
import type { Session } from '../auth/types';
import {
  BENCH_ENTRIES_LIMIT,
  BENCH_LAB_RUN_STEP_PREFIX,
  BENCH_LAB_STEP_PREFIX,
  BENCH_LAB_WORKFLOW_NAME,
  BENCH_RUNS_LIMIT,
  BENCH_STEP_PREFIX,
  BENCH_WORKFLOW_NAME,
  SHELL_REPO,
  WORK_REPO,
} from '../config';
import { loadBenchEntries } from '../benches';
import type { BenchConclusion, BenchEntry, BenchesLoadResult, BenchSource } from '../benches';
import { safeHttpsUrl } from '../testUser';

const dateFormatter = new Intl.DateTimeFormat('ru-RU', {
  dateStyle: 'medium',
  timeStyle: 'short',
});

const WORKFLOW_NAME = BENCH_WORKFLOW_NAME;

export type BenchesViewState =
  | { phase: 'loading' }
  | { phase: 'error'; message: string }
  | { phase: 'ready'; result: Extract<BenchesLoadResult, { ok: true }> };

interface BenchesResultsViewProps {
  state: BenchesViewState;
  onRetry?: () => void;
}

/** Человеческая подпись итога бенча (текст, не только цвет). */
export function benchConclusionLabel(conclusion: BenchConclusion): string {
  switch (conclusion) {
    case 'success':
      return 'успешно';
    case 'failure':
      return 'ошибка';
    case 'skipped':
      return 'пропущен';
    case 'pending':
      return 'ещё нет итога';
    case 'not-found':
      return 'шаг не найден';
    default:
      return conclusion;
  }
}

/** Короткая метка источника записи для строки списка. */
export function benchSourceLabel(source: BenchSource): string {
  switch (source) {
    case 'agent':
      return 'agent';
    case 'lab':
      return 'harness2-lab';
    default:
      return source;
  }
}

/** Человеческое описание шага, по итогу которого получен статус бенча. */
function benchStepTitle(source: BenchSource): string {
  return source === 'lab'
    ? `Итог шага ${BENCH_LAB_STEP_PREFIX} (Harness² lab, fallback — ${BENCH_LAB_RUN_STEP_PREFIX})`
    : `Итог шага ${BENCH_STEP_PREFIX} (Harness2 bench)`;
}

function benchConclusionClass(conclusion: BenchConclusion): string {
  switch (conclusion) {
    case 'success':
      return 'run-state-success';
    case 'failure':
      return 'run-state-failed';
    case 'skipped':
      return 'bench-state-skipped';
    case 'pending':
      return 'run-state-active';
    case 'not-found':
      return 'run-state-default';
    default:
      return 'run-state-default';
  }
}

/**
 * Презентационное отображение бенчей: loading/empty/error честно
 * различаются, фейковых результатов при отсутствии данных нет.
 */
export function BenchesResultsView({ state, onRetry }: BenchesResultsViewProps) {
  return (
    <section
      className="test-user-card"
      id="section-benches-results"
      aria-labelledby="benches-title"
      aria-busy={state.phase === 'loading'}
    >
      <div className="section-heading">
        <div>
          <p className="eyebrow">Harness2 bench · живые прогоны агента и лаборатории</p>
          <h3 id="benches-title">Бенчи</h3>
        </div>
        {onRetry !== undefined && state.phase !== 'loading' && (
          <button type="button" className="btn" onClick={onRetry}>
            Обновить
          </button>
        )}
      </div>
      <p className="test-user-intro">
        Результаты шага <code>Bench report</code> из последних {BENCH_RUNS_LIMIT} прогонов
        workflow <code>{WORKFLOW_NAME}</code> в{' '}
        <a href={`https://github.com/${WORK_REPO}/actions`} target="_blank" rel="noreferrer">
          {WORK_REPO}
        </a>{' '}
        и шагов <code>{BENCH_LAB_STEP_PREFIX}</code>/<code>{BENCH_LAB_RUN_STEP_PREFIX}</code> из прогонов
        workflow <code>{BENCH_LAB_WORKFLOW_NAME}</code> в{' '}
        <a href={`https://github.com/${SHELL_REPO}/actions`} target="_blank" rel="noreferrer">
          {SHELL_REPO}
        </a>
        ; в списке — последние {BENCH_ENTRIES_LIMIT} записей обоих источников. Если прогонов или
        итога шага ещё нет, раздел честно покажет это состояние.
      </p>

      {state.phase === 'loading' && (
        <p className="test-user-loading" role="status">
          Загружаем бенчи…
        </p>
      )}

      {state.phase === 'error' && (
        <div className="test-user-error" role="alert">
          <p>{state.message}</p>
          {onRetry !== undefined && (
            <button type="button" className="btn" onClick={onRetry}>
              Повторить
            </button>
          )}
        </div>
      )}

      {state.phase === 'ready' && <BenchesReady result={state.result} />}
    </section>
  );
}

function BenchesReady({ result }: { result: Extract<BenchesLoadResult, { ok: true }> }) {
  const { entries, warnings, workflowRunsUrl, labRunsUrl, runsUnavailable } = result;
  const unavailable = runsUnavailable ?? warnings.some((warning) => warning.includes('Прогоны'));

  return (
    <>
      {warnings.map((warning) => (
        <p key={warning} className="test-user-warning" role="alert">
          {warning}
        </p>
      ))}

      {entries.length === 0 && !unavailable && (
        <p className="empty-state test-user-empty">
          Бенчей пока нет: последние прогоны <code>{WORKFLOW_NAME}</code> не найдены или ещё не
          завершились. Результаты появятся здесь после ближайшего прогона агента с шагом{' '}
          <code>Bench report</code>.
        </p>
      )}

      {entries.length === 0 && unavailable && (
        <p className="empty-state test-user-empty">
          Прогоны <code>{WORKFLOW_NAME}</code> сейчас недоступны — см. предупреждение выше.
        </p>
      )}

      {entries.length > 0 && (
        <div className="test-user-runs">
          <h4 className="test-user-runs-title">
            Последние прогоны агента и лаборатории{' '}
            {workflowRunsUrl !== null && (
              <a href={workflowRunsUrl} target="_blank" rel="noreferrer">
                все прогоны ↗
              </a>
            )}
            {labRunsUrl !== null && labRunsUrl !== undefined && (
              <>
                {' '}
                <a href={labRunsUrl} target="_blank" rel="noreferrer">
                  прогоны лаборатории ↗
                </a>
              </>
            )}
          </h4>
          <ol className="test-user-run-list">
            {entries.map((entry) => (
              <BenchItem key={`${entry.source}-${entry.runId}`} entry={entry} />
            ))}
          </ol>
        </div>
      )}
    </>
  );
}

/**
 * Defense-in-depth перед `<a href>`: даже запись, собранная не загрузчиком
 * (SSR/ручной объект), рендерит только валидированные https-ссылки.
 */
function BenchItem({ entry }: { entry: BenchEntry }) {
  const runUrl = safeHttpsUrl(entry.runUrl);
  return (
    <li className="test-user-run-item bench-item" data-bench-conclusion={entry.benchConclusion}>
      <div className="bench-row">
        {runUrl !== null ? (
          <a href={runUrl} target="_blank" rel="noreferrer">
            {entry.title}
          </a>
        ) : (
          <span className="bench-title">{entry.title}</span>
        )}
        <span
          className={`run-state ${benchConclusionClass(entry.benchConclusion)}`}
          title={benchStepTitle(entry.source)}
        >
          Бенч: {benchConclusionLabel(entry.benchConclusion)}
        </span>
      </div>
      <p className="test-user-meta">
        <time dateTime={entry.createdAt}>{formatDate(entry.createdAt)}</time>
        <span className="bench-source">источник: {benchSourceLabel(entry.source)}</span>
        {entry.targetLabel !== null && <span>цель: {entry.targetLabel}</span>}
        {entry.issueNumber !== null && <span>issue #{entry.issueNumber}</span>}
        <span>
          прогон: {entry.runStatus}
          {entry.runConclusion !== null ? ` · ${entry.runConclusion}` : ''}
        </span>
      </p>
    </li>
  );
}

interface BenchesResultsProps {
  /** null — гость: публичные прогоны агента читаются без токена. */
  session: Session | null;
}

export function BenchesResults({ session }: BenchesResultsProps) {
  const accessToken = session?.accessToken ?? null;
  const [view, setView] = useState<BenchesViewState>({ phase: 'loading' });
  const [nonce, setNonce] = useState(0);
  const controllerRef = useRef<AbortController | null>(null);

  const load = useCallback(
    async (signal: AbortSignal): Promise<void> => {
      setView({ phase: 'loading' });
      try {
        const result = await loadBenchEntries(accessToken, { signal });
        if (signal.aborted) return;
        setView(
          result.ok
            ? { phase: 'ready', result }
            : { phase: 'error', message: result.message },
        );
      } catch (cause: unknown) {
        if (signal.aborted || (cause instanceof Error && cause.name === 'AbortError')) return;
        setView({
          phase: 'error',
          message: 'Не удалось загрузить бенчи. Остальные части консоли работают; попробуйте «Повторить».',
        });
      }
    },
    [accessToken],
  );

  useEffect(() => {
    const controller = new AbortController();
    controllerRef.current = controller;
    void load(controller.signal);
    return () => controller.abort();
  }, [load, nonce]);

  const retry = (): void => {
    controllerRef.current?.abort();
    setNonce((current) => current + 1);
  };

  return <BenchesResultsView state={view} onRetry={retry} />;
}

function formatDate(value: string): string {
  return dateFormatter.format(new Date(value));
}
