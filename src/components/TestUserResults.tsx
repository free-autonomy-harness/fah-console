import { useCallback, useEffect, useRef, useState } from 'react';
import type { Session } from '../auth/types';
import { TEST_USER_DIARY_ISSUE_NUMBER, TEST_USER_REPO } from '../config';
import { isKnownVerdict, loadTestUserResults, verdictLabel } from '../testUser';
import type { TestUserLoadResult } from '../testUser';

const dateFormatter = new Intl.DateTimeFormat('ru-RU', {
  dateStyle: 'medium',
  timeStyle: 'short',
});

const DIARY_URL = `https://github.com/${TEST_USER_REPO}/issues/${TEST_USER_DIARY_ISSUE_NUMBER}`;

export type TestUserViewState =
  | { phase: 'loading' }
  | { phase: 'error'; message: string }
  | { phase: 'ready'; result: Extract<TestUserLoadResult, { ok: true }> };

interface TestUserResultsViewProps {
  state: TestUserViewState;
  onRetry?: () => void;
}

/**
 * Презентационное отображение результатов test-user: loading/empty/error
 * честно различаются, фейковых результатов при отсутствии данных нет.
 */
export function TestUserResultsView({ state, onRetry }: TestUserResultsViewProps) {
  return (
    <section className="test-user-card" id="section-test-user-results" aria-labelledby="test-user-title" aria-busy={state.phase === 'loading'}>
      <div className="section-heading">
        <div>
          <p className="eyebrow">Ежедневный test-user · дневник и прогоны</p>
          <h3 id="test-user-title">Результаты test-user</h3>
        </div>
        {onRetry !== undefined && state.phase !== 'loading' && (
          <button type="button" className="btn" onClick={onRetry}>
            Обновить
          </button>
        )}
      </div>
      <p className="test-user-intro">
        Последние сводки вердиктов из{' '}
        <a href={DIARY_URL} target="_blank" rel="noreferrer">
          дневника #{TEST_USER_DIARY_ISSUE_NUMBER}
        </a>{' '}
        и последние прогоны workflow <code>work / test-user</code>. Если test-user сейчас на
        паузе, раздел честно покажет пустое состояние.
      </p>

      {state.phase === 'loading' && (
        <p className="test-user-loading" role="status">
          Загружаем результаты test-user…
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

      {state.phase === 'ready' && <TestUserReady result={state.result} />}
    </section>
  );
}

function TestUserReady({ result }: { result: Extract<TestUserLoadResult, { ok: true }> }) {
  const { verdicts, runs, warnings, workflowRunsUrl } = result;
  const nothing = verdicts.length === 0 && runs.length === 0;
  // Упавший источник нельзя описывать как пустой: «нет свежих сводок» верно,
  // только если дневник загрузился и сводок действительно нет (и наоборот
  // для прогонов). Флаги ставит загрузчик; fallback по тексту warning —
  // для результатов, собранных вручную (SSR-тесты).
  const diaryUnavailable =
    result.diaryUnavailable ?? warnings.some((warning) => warning.includes('дневник'));
  const runsUnavailable =
    result.runsUnavailable ?? warnings.some((warning) => warning.includes('Прогоны'));

  return (
    <>
      {warnings.map((warning) => (
        <p key={warning} className="test-user-warning" role="alert">
          {warning}
        </p>
      ))}

      {nothing && !diaryUnavailable && !runsUnavailable && (
        <p className="empty-state test-user-empty">
          Результатов test-user пока нет: в дневнике #{TEST_USER_DIARY_ISSUE_NUMBER} нет свежих
          сводок вердиктов, а последние прогоны <code>work / test-user</code> не найдены. Это
          ожидаемо, если test-user или создание его задач сейчас на паузе, — появятся здесь после
          следующего ежедневного прогона.
        </p>
      )}

      {nothing && diaryUnavailable && !runsUnavailable && (
        <p className="empty-state test-user-empty">
          Последние прогоны <code>work / test-user</code> не найдены, а сводки из дневника
          сейчас недоступны — см. предупреждение выше.
        </p>
      )}

      {nothing && runsUnavailable && !diaryUnavailable && (
        <p className="empty-state test-user-empty">
          В дневнике #{TEST_USER_DIARY_ISSUE_NUMBER} свежих сводок вердиктов пока нет, а
          последние прогоны сейчас недоступны — см. предупреждение выше.
        </p>
      )}

      {verdicts.length === 0 && runs.length > 0 && !diaryUnavailable && (
        <p className="empty-state test-user-empty">
          Сводок вердиктов в дневнике пока нет (возможно, test-user на паузе), но последние
          прогоны workflow уже видны ниже.
        </p>
      )}

      {verdicts.length > 0 && (
        <ol className="test-user-list">
          {verdicts.map((entry) => (
            <li key={`${entry.commentUrl}-${entry.createdAt}`} className="test-user-item">
              <div className="test-user-heading">
                <span className="test-user-project">{entry.project ?? 'проект не указан'}</span>
                <span
                  className={`verdict-chip ${verdictClass(entry.verdictToken)}`}
                  title={entry.verdictRaw ?? undefined}
                >
                  {entry.verdictToken ?? 'нет вердикта'} · {verdictLabel(entry.verdictToken)}
                </span>
              </div>
              <p className="test-user-meta">
                <time dateTime={entry.createdAt}>{formatDate(entry.createdAt)}</time>
                {entry.dateLabel !== null && <span>дата сводки: {entry.dateLabel}</span>}
                {entry.mismatches !== null && <span>расхождений: {entry.mismatches}</span>}
                {entry.tasks !== null && <span>новых задач: {entry.tasks}</span>}
              </p>
              {entry.reason !== null && <p className="test-user-reason">{entry.reason}</p>}
              <p className="test-user-links">
                {entry.issueUrl !== null && (
                  <a href={entry.issueUrl} target="_blank" rel="noreferrer">
                    Issue{entry.issueNumber !== null ? ` #${entry.issueNumber}` : ''} ↗
                  </a>
                )}
                {entry.liveUrl !== null && (
                  <a href={entry.liveUrl} target="_blank" rel="noreferrer">
                    Живой проект ↗
                  </a>
                )}
                <a href={entry.commentUrl} target="_blank" rel="noreferrer">
                  Сводка в дневнике ↗
                </a>
                {entry.prLinks.map((pr) => (
                  <a key={pr.url} href={pr.url} target="_blank" rel="noreferrer">
                    PR #{pr.number} ↗
                  </a>
                ))}
              </p>
            </li>
          ))}
        </ol>
      )}

      {runs.length > 0 && (
        <div className="test-user-runs">
          <h4 className="test-user-runs-title">
            Последние прогоны work / test-user{' '}
            {workflowRunsUrl !== null && (
              <a href={workflowRunsUrl} target="_blank" rel="noreferrer">
                все прогоны ↗
              </a>
            )}
          </h4>
          <ol className="test-user-run-list">
            {runs.map((run) => (
              <li key={run.id} className="test-user-run-item">
                <a href={run.htmlUrl} target="_blank" rel="noreferrer">
                  work / test-user · run {run.runNumber > 0 ? `#${run.runNumber}` : run.id}
                </a>
                <span className={`run-state ${runStateClass(run.status, run.conclusion)}`}>
                  {run.status}
                  {run.conclusion !== null ? ` · ${run.conclusion}` : ''}
                </span>
                <time dateTime={run.createdAt}>{formatDate(run.createdAt)}</time>
                {run.failureReason !== null && <span className="test-user-run-reason">{run.failureReason}</span>}
              </li>
            ))}
          </ol>
        </div>
      )}
    </>
  );
}

interface TestUserResultsProps {
  /** null — гость: только публичные данные дневника и прогонов, без токена. */
  session: Session | null;
}

export function TestUserResults({ session }: TestUserResultsProps) {
  const accessToken = session?.accessToken ?? null;
  const [view, setView] = useState<TestUserViewState>({ phase: 'loading' });
  const [nonce, setNonce] = useState(0);
  const controllerRef = useRef<AbortController | null>(null);

  const load = useCallback(
    async (signal: AbortSignal): Promise<void> => {
      setView({ phase: 'loading' });
      try {
        const result = await loadTestUserResults(accessToken, { signal });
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
          message: 'Не удалось загрузить результаты test-user. Остальные части консоли работают; попробуйте «Повторить».',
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

  return <TestUserResultsView state={view} onRetry={retry} />;
}

function verdictClass(token: string | null): string {
  if (!isKnownVerdict(token)) return 'verdict-unknown';
  return `verdict-${token}`;
}

function runStateClass(status: string, conclusion: string | null): string {
  if (status === 'queued' || status === 'in_progress' || status === 'waiting' || status === 'pending') {
    return 'run-state-active';
  }
  if (conclusion === 'success') return 'run-state-success';
  if (conclusion === 'failure' || conclusion === 'timed_out' || conclusion === 'startup_failure') {
    return 'run-state-failed';
  }
  if (conclusion === 'cancelled') return 'run-state-cancelled';
  return 'run-state-default';
}

function formatDate(value: string): string {
  return dateFormatter.format(new Date(value));
}
