import { useCallback, useEffect, useRef, useState } from 'react';
import { CORE_REPO } from '../config';
import {
  fetchCreateRepoStatus,
  isTerminalPhase,
  pollDelayMs,
  type CreateRepoPhase,
  type CreateRepoStatus,
} from '../createRepoStatus';
import { parseIssueUrl } from '../dashboard';

interface CreateRepoStatusPanelProps {
  accessToken: string;
  issueNumber: number;
  issueUrl: string;
  repositoryName: string;
  /** Таймаут одного запроса статуса, мс (по умолчанию DEFAULT_FETCH_TIMEOUT_MS). */
  timeoutMs?: number;
  onRepositoryCreated?: () => void;
}

interface PanelState {
  status: CreateRepoStatus | null;
  error: string | null;
  loading: boolean;
}

/**
 * Отслеживает цепочку issue → triage → manage/repo-new для созданного issue.
 *
 * Опрос идёт с backoff и прекращается только на терминальных фазах
 * (done/final failed): needs-approval не терминален, харнес ждёт ответа в
 * issue. Никакого ложного success: закрытый issue без подтверждения харнеса
 * показывается нейтрально (unknown), а не «репозиторий создан».
 */
export function CreateRepoStatusPanel({
  accessToken,
  issueNumber,
  issueUrl,
  repositoryName,
  timeoutMs,
  onRepositoryCreated,
}: CreateRepoStatusPanelProps) {
  const [state, setState] = useState<PanelState>({ status: null, error: null, loading: true });
  const inFlight = useRef(false);
  const mounted = useRef(true);
  const completionNotified = useRef(false);
  const attempt = useRef(0);
  const phaseRef = useRef<CreateRepoPhase | null>(null);
  const timer = useRef<number | null>(null);
  const controllerRef = useRef<AbortController | null>(null);
  const inFlightController = useRef<AbortController | null>(null);

  const clearTimer = (): void => {
    if (timer.current !== null) {
      window.clearTimeout(timer.current);
      timer.current = null;
    }
  };

  const scheduleNext = useCallback((): void => {
    clearTimer();
    if (!mounted.current || isTerminalPhase(phaseRef.current)) return;
    const delay = pollDelayMs(phaseRef.current, attempt.current);
    attempt.current += 1;
    timer.current = window.setTimeout(() => {
      timer.current = null;
      void refreshRef.current();
    }, delay);
  }, []);

  const refresh = useCallback(async (): Promise<void> => {
    const controller = controllerRef.current;
    if (controller === null || controller.signal.aborted) return;
    if (inFlight.current) return;
    inFlight.current = true;
    inFlightController.current = controller;
    setState((current) => ({ ...current, loading: true }));
    try {
      const result = await fetchCreateRepoStatus(accessToken, issueNumber, repositoryName, {
        signal: controller.signal,
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      });
      if (!mounted.current || controller.signal.aborted) return;
      const nextPhase = result.ok ? result.status.phase : phaseRef.current;
      // Смена фазы сбрасывает backoff: новый этап цепочки опрашивается с базовой паузы.
      if (nextPhase !== phaseRef.current) attempt.current = 0;
      phaseRef.current = nextPhase;
      setState((current) =>
        result.ok
          ? { status: result.status, error: null, loading: false }
          : { status: current.status, error: result.message, loading: false },
      );
    } catch (cause) {
      // Отмена при unmount (или смене issue): тихий возврат, без ошибки в UI.
      if (controller.signal.aborted || (cause instanceof Error && cause.name === 'AbortError')) {
        return;
      }
      if (mounted.current) {
        setState((current) => ({
          ...current,
          error:
            cause instanceof Error && cause.message !== ''
              ? cause.message
              : 'Не удалось получить статус создания репозитория.',
          loading: false,
        }));
      }
    } finally {
      if (inFlightController.current === controller) {
        inFlightController.current = null;
        inFlight.current = false;
      }
      if (mounted.current && controllerRef.current === controller && !controller.signal.aborted) {
        scheduleNext();
      }
    }
  }, [accessToken, issueNumber, repositoryName, timeoutMs, scheduleNext]);

  // setTimeout-цепочка ссылается на актуальный refresh через ref: сам эффект
  // не перезапускается на каждый ответ, поэтому backoff не сбрасывается.
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;

  const phase = state.status?.phase ?? null;
  const terminal = isTerminalPhase(phase);

  const refreshNow = (): void => {
    attempt.current = 0;
    void refresh();
  };

  useEffect(() => {
    completionNotified.current = false;
    attempt.current = 0;
    phaseRef.current = null;
  }, [issueNumber, repositoryName]);

  useEffect(() => {
    if (
      phase === 'done' &&
      onRepositoryCreated !== undefined &&
      !completionNotified.current
    ) {
      completionNotified.current = true;
      onRepositoryCreated();
    }
  }, [onRepositoryCreated, phase]);

  useEffect(() => {
    mounted.current = true;
    const controller = new AbortController();
    controllerRef.current = controller;
    void refresh();
    return () => {
      mounted.current = false;
      clearTimer();
      controller.abort();
      if (inFlightController.current === controller) {
        inFlightController.current = null;
        inFlight.current = false;
      }
      if (controllerRef.current === controller) controllerRef.current = null;
    };
  }, [refresh]);

  // Fallback-ссылка на issue тоже идёт в <a href>: принимаем только настоящий
  // issue-URL этого номера на github.com, иначе — канонический адрес fah-core.
  const fallbackIssueUrl =
    parseIssueUrl(issueUrl, issueNumber) ?? `https://github.com/${CORE_REPO}/issues/${issueNumber}`;

  const status = state.status;

  return (
    <div className="repository-status-track" aria-live="polite">
      <div className="repository-status-track-head">
        <strong>Статус создания репозитория</strong>
        <button type="button" className="btn" onClick={refreshNow} disabled={state.loading}>
          {state.loading ? 'Проверяем…' : 'Проверить сейчас'}
        </button>
      </div>

      {state.error !== null && (
        <p className="repository-error" role="alert">
          Статус не получен: {state.error} Последнее известное состояние показано ниже; нажмите «Проверить сейчас» для повтора.
        </p>
      )}

      {status === null && state.error === null && (
        <p className="repository-status" role="status">Запрашиваем статус issue #{issueNumber} у GitHub…</p>
      )}

      {status?.phase === 'pending' && (
        <p className="repository-status" role="status">
          Issue #{issueNumber} ждёт triage харнеса. Обычно ответ появляется за несколько минут;
          страница обновляется автоматически с нарастающей паузой. Если статус висит долго —
          откройте issue и проверьте labels triage (<code>{'target:<alias>'}</code>,
          <code>harness:task</code>) и его комментарии.
        </p>
      )}
      {status?.phase === 'active' && (
        <p className="repository-status" role="status">
          Харнес выполняет задачу: create_repo-заявка ушла в manage/repo-new.
          Ссылка на репозиторий появится здесь после завершения.
        </p>
      )}
      {status?.phase === 'done' && (
        <div className="repository-success" role="status">
          <p>
            <strong>
              {status.repositoryUrlConfirmed
                ? 'Репозиторий создан харнесом.'
                : 'Харнес отметил задачу выполненной, но ссылку на репозиторий не опубликовал.'}
            </strong>
            {status.reason !== null ? ` ${status.reason}` : ''}
          </p>
          {status.repositoryUrl !== null && (
            <a href={status.repositoryUrl} target="_blank" rel="noreferrer">
              {status.repositoryUrlConfirmed ? 'Открыть созданный репозиторий' : 'Ожидаемый адрес репозитория (имя подтверждено задачей, не ответом харнеса)'} ↗
            </a>
          )}
          {onRepositoryCreated !== undefined && (
            <button type="button" className="btn" onClick={onRepositoryCreated}>
              Обновить список проектов
            </button>
          )}
        </div>
      )}
      {status?.phase === 'unknown' && (
        <div className="repository-status repository-status-unknown" role="status">
          <strong>Issue закрыт без подтверждения харнеса.</strong>
          <p>
            Репозиторий НЕ считается созданным: ни harness:done, ни ссылка на репозиторий
            в ответе харнеса не найдены. Откройте issue и проверьте, чем он закрыт.
          </p>
          <a href={status.issueUrl} target="_blank" rel="noreferrer">Issue #{issueNumber} ↗</a>
        </div>
      )}
      {status?.phase === 'failed' && (
        <div className="repository-error" role="alert">
          <strong>Харнес остановился с ошибкой.</strong>
          <p>
            Причина из ответа харнеса: {status.reason ?? 'текст причины не опубликован — откройте issue и прочитайте ответ.'}
          </p>
          <p>
            Типичные причины: HARNESS_AUTOCREATE_REPOS выключен, дневной лимит созданий исчерпан,
            репозиторий с таким именем уже существует. Исправьте причину (включите autocreate /
            дождитесь сброса лимита / выберите другое имя) и создайте новую заявку или попросите
            оператора переоткрыть issue.
          </p>
        </div>
      )}
      {status?.phase === 'needs-approval' && (
        <div className="repository-error" role="alert">
          <strong>Харнес просит подтверждение (clarify).</strong>
          <p>
            Вопрос харнеса: {status.reason ?? 'текст вопроса не опубликован — откройте issue.'}
          </p>
          <p>
            Ответьте в issue — после ответа харнес продолжит сам. До ответа репозиторий не создаётся.
            Опрос продолжается с увеличенной паузой.
          </p>
        </div>
      )}

      {!terminal && status !== null && (
        <p className="repository-status-note" role="status">
          Опрос продолжается автоматически (следующая проверка — с backoff до 2 минут).
        </p>
      )}

      <p className="repository-status-note">
        Источник статуса — issue <a href={status?.issueUrl ?? fallbackIssueUrl} target="_blank" rel="noreferrer">#{issueNumber}</a> и
        его state-комментарии (harness-state v1). Консоль ничего не создаёт напрямую.
      </p>
    </div>
  );
}
