import { useCallback, useEffect, useRef, useState } from 'react';
import {
  fetchCreateRepoStatus,
  type CreateRepoStatus,
} from '../createRepoStatus';

const POLL_INTERVAL_MS = 15000;

interface CreateRepoStatusPanelProps {
  accessToken: string;
  issueNumber: number;
  issueUrl: string;
  repositoryName: string;
  onRepositoryCreated?: () => void;
}

interface PanelState {
  status: CreateRepoStatus | null;
  error: string | null;
  loading: boolean;
}

/**
 * Отслеживает цепочку issue → triage → manage/repo-new для созданного issue.
 * Опрос только пока харнес не вынес вердикт; никакого ложного success:
 * репозиторий показывается только после harness:done / закрытия issue.
 */
export function CreateRepoStatusPanel({
  accessToken,
  issueNumber,
  issueUrl,
  repositoryName,
  onRepositoryCreated,
}: CreateRepoStatusPanelProps) {
  const [state, setState] = useState<PanelState>({ status: null, error: null, loading: true });
  const inFlight = useRef(false);
  const mounted = useRef(true);
  const completionNotified = useRef(false);

  const refresh = useCallback(async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    setState((current) => ({ ...current, loading: true }));
    const result = await fetchCreateRepoStatus(accessToken, issueNumber, repositoryName);
    if (mounted.current) {
      setState((current) =>
        result.ok
          ? { status: result.status, error: null, loading: false }
          : { status: current.status, error: result.message, loading: false },
      );
    }
    inFlight.current = false;
  }, [accessToken, issueNumber, repositoryName]);

  const phase = state.status?.phase ?? null;
  const terminal = phase === 'done' || phase === 'failed' || phase === 'needs-approval';

  useEffect(() => {
    completionNotified.current = false;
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
    void refresh();
    const timer = window.setInterval(() => {
      if (!terminal) void refresh();
    }, POLL_INTERVAL_MS);
    return () => {
      mounted.current = false;
      window.clearInterval(timer);
    };
  }, [refresh, terminal]);

  const status = state.status;

  return (
    <div className="repository-status-track" aria-live="polite">
      <div className="repository-status-track-head">
        <strong>Статус создания репозитория</strong>
        <button type="button" className="btn" onClick={() => void refresh()} disabled={state.loading}>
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
          страница обновляется автоматически (раз в 15 секунд). Если статус висит долго —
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
          <p><strong>Репозиторий создан харнесом.</strong>{status.reason !== null ? ` ${status.reason}` : ''}</p>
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
          </p>
        </div>
      )}

      <p className="repository-status-note">
        Источник статуса — issue <a href={status?.issueUrl ?? issueUrl} target="_blank" rel="noreferrer">#{issueNumber}</a> и
        его state-комментарии (harness-state v1). Консоль ничего не создаёт напрямую.
      </p>
    </div>
  );
}
