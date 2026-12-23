import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import type { AccessPolicy } from '../access';
import { hasCapability } from '../access';
import { CORE_REPO } from '../config';
import {
  createIssue,
  isIssueSubmissionLocked,
  loadRepositoryLabels,
  MAX_ISSUE_BODY_LENGTH,
  MAX_ISSUE_TITLE_LENGTH,
  REPO_SLUG_PATTERN,
  targetLabel,
} from '../issueTasks';
import type { IssueTargetOption, IssueValidationErrors } from '../issueTasks';

interface CreateIssueFormProps {
  access: AccessPolicy;
  accessToken: string;
  /** Known targets (alias + repo): target-лейбл и repo-селектор без ручного ввода. */
  targets?: readonly IssueTargetOption[];
  /** Репозиторий для ручного режима, если targets не переданы. */
  initialRepo?: string;
  onClose?: () => void;
  onCreated?: (issue: CreatedIssue) => void;
}

export interface CreatedIssue {
  repo: string;
  issueNumber: number;
  issueUrl: string;
}

/** Значение селектора для ручного ввода repo вместо известного target'а. */
const CUSTOM_REPO_OPTION = '__custom__';

type LabelsState =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'ready'; labels: string[] }
  | { status: 'error'; message: string };

type SubmissionState =
  | { status: 'idle' }
  | { status: 'submitting' }
  | { status: 'error'; message: string }
  | { status: 'created'; repo: string; issueNumber: number; issueUrl: string };

/**
 * Форма создания issue в target-репозитории (C-4, fah-core#289 PR2).
 *
 * Гость не видит форму вовсе: capability-guard возвращает null до рендера,
 * а не прячет разметку CSS'ом. Токен, черновик и выбранные labels живут только
 * в состоянии компонента; localStorage не используется.
 */
export function CreateIssueForm({
  access,
  accessToken,
  targets = [],
  initialRepo,
  onClose,
  onCreated,
}: CreateIssueFormProps) {
  const [selection, setSelection] = useState<string>(
    targets.length > 0 ? targets[0].alias : CUSTOM_REPO_OPTION,
  );
  const [customRepo, setCustomRepo] = useState(initialRepo ?? CORE_REPO);
  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const [selectedLabels, setSelectedLabels] = useState<readonly string[]>([]);
  const [labelsState, setLabelsState] = useState<LabelsState>({ status: 'idle' });
  const [fieldErrors, setFieldErrors] = useState<IssueValidationErrors>({});
  const [submission, setSubmission] = useState<SubmissionState>({ status: 'idle' });
  // Ref-guard закрывает гонку двойного submit до перерисовки с disabled.
  const submitting = useRef(false);

  const selectedTarget = targets.find((target) => target.alias === selection) ?? null;
  const repo = selectedTarget === null ? customRepo.trim() : selectedTarget.repo;
  const targetAlias = selectedTarget?.alias ?? null;
  const locked = isIssueSubmissionLocked(submission.status);
  const canCreate = hasCapability(access, 'createRepository');

  useEffect(() => {
    if (!canCreate || !REPO_SLUG_PATTERN.test(repo)) {
      setLabelsState({ status: 'idle' });
      return;
    }
    const controller = new AbortController();
    setLabelsState({ status: 'loading' });
    setSelectedLabels([]);
    loadRepositoryLabels(accessToken, repo, { signal: controller.signal })
      .then((result) => {
        if (controller.signal.aborted) return;
        setLabelsState(
          result.ok
            ? { status: 'ready', labels: result.labels }
            : { status: 'error', message: result.message },
        );
      })
      .catch((cause: unknown) => {
        if (controller.signal.aborted || (cause instanceof Error && cause.name === 'AbortError')) {
          return;
        }
        setLabelsState({ status: 'error', message: 'Не удалось загрузить labels репозитория.' });
      });
    return () => controller.abort();
  }, [canCreate, accessToken, repo]);

  const resetResult = (): void => {
    setSubmission((current) =>
      isIssueSubmissionLocked(current.status) ? current : { status: 'idle' },
    );
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (submitting.current || locked) return;
    submitting.current = true;
    setFieldErrors({});
    setSubmission({ status: 'submitting' });
    try {
      const result = await createIssue(
        accessToken,
        { repo, title, body, labels: selectedLabels, targetAlias },
        { access },
      );
      if (result.ok) {
        setSubmission({
          status: 'created',
          repo: result.repo,
          issueNumber: result.issueNumber,
          issueUrl: result.issueUrl,
        });
        onCreated?.({
          repo: result.repo,
          issueNumber: result.issueNumber,
          issueUrl: result.issueUrl,
        });
        // После успеха форма очищается и блокируется: вторая issue не нужна.
        setTitle('');
        setBody('');
        return;
      }
      setFieldErrors(result.fieldErrors ?? {});
      setSubmission({ status: 'error', message: result.message });
    } finally {
      submitting.current = false;
    }
  };

  // Доступ проверяется и здесь, и в createIssue: скрытие формы не является
  // единственной защитой от прямого вызова действия.
  if (!canCreate) return null;

  const autoTargetLabel = targetAlias !== null && repo === CORE_REPO ? targetLabel(targetAlias) : null;

  const handleTargetChange = (value: string): void => {
    if (value === CUSTOM_REPO_OPTION && selectedTarget !== null) {
      // Переход в ручной режим начинается с текущего repo, а не с пустого поля.
      setCustomRepo(selectedTarget.repo);
    }
    setSelection(value);
    setFieldErrors((current) => ({ ...current, repo: undefined }));
    resetResult();
  };

  return (
    <section className="repository-card" aria-labelledby="create-issue-title">
      <div className="repository-card-heading">
        <div>
          <p className="eyebrow">Новая issue</p>
          <h3 id="create-issue-title">Создать issue</h3>
        </div>
        {onClose !== undefined && (
          <button type="button" className="btn" onClick={onClose}>
            Закрыть
          </button>
        )}
      </div>
      <p className="repository-intro">
        Issue создаётся вашим OAuth-токеном прямо в выбранном репозитории GitHub.
        Токен и черновик не сохраняются в браузере; список labels читается заново
        при каждом изменении репозитория.
      </p>
      <form className="repository-form" onSubmit={(event) => void handleSubmit(event)} noValidate>
        <div className="repository-form-grid">
          {targets.length > 0 && (
            <label htmlFor="issue-target">
              Проект (target)
              <select
                id="issue-target"
                name="target"
                value={selection}
                onChange={(event) => handleTargetChange(event.target.value)}
                disabled={locked}
              >
                {targets.map((target) => (
                  <option key={target.alias} value={target.alias}>
                    {target.alias} · {target.repo}
                  </option>
                ))}
                <option value={CUSTOM_REPO_OPTION}>Другой репозиторий…</option>
              </select>
            </label>
          )}
          <label htmlFor="issue-repo">
            Репозиторий
            <input
              id="issue-repo"
              name="repo"
              value={repo}
              onChange={(event) => {
                setCustomRepo(event.target.value);
                setFieldErrors((current) => ({ ...current, repo: undefined }));
                resetResult();
              }}
              readOnly={selectedTarget !== null}
              placeholder="free-autonomy-harness/fah-core"
              autoComplete="off"
              spellCheck={false}
              aria-invalid={fieldErrors.repo !== undefined}
              aria-describedby={fieldErrors.repo === undefined ? 'issue-repo-hint' : 'issue-repo-error'}
              disabled={locked}
            />
            <span id="issue-repo-hint" className="field-hint">
              owner/name. Issue создаётся только в этом репозитории, target-репо не меняется.
            </span>
            {fieldErrors.repo !== undefined && (
              <span id="issue-repo-error" className="field-error">{fieldErrors.repo}</span>
            )}
          </label>
        </div>
        <label htmlFor="issue-title">
          Заголовок
          <input
            id="issue-title"
            name="title"
            value={title}
            onChange={(event) => {
              setTitle(event.target.value);
              setFieldErrors((current) => ({ ...current, title: undefined }));
              resetResult();
            }}
            placeholder="Коротко: что нужно сделать"
            autoComplete="off"
            maxLength={MAX_ISSUE_TITLE_LENGTH}
            aria-invalid={fieldErrors.title !== undefined}
            aria-describedby={fieldErrors.title === undefined ? undefined : 'issue-title-error'}
            disabled={locked}
          />
          {fieldErrors.title !== undefined && (
            <span id="issue-title-error" className="field-error">{fieldErrors.title}</span>
          )}
        </label>
        <label htmlFor="issue-body">
          Описание (markdown)
          <textarea
            id="issue-body"
            name="body"
            value={body}
            onChange={(event) => {
              setBody(event.target.value);
              setFieldErrors((current) => ({ ...current, body: undefined }));
              resetResult();
            }}
            rows={6}
            maxLength={MAX_ISSUE_BODY_LENGTH}
            placeholder="Контекст, ожидаемый результат, ссылки…"
            aria-invalid={fieldErrors.body !== undefined}
            aria-describedby={fieldErrors.body === undefined ? undefined : 'issue-body-error'}
            disabled={locked}
          />
          {fieldErrors.body !== undefined && (
            <span id="issue-body-error" className="field-error">{fieldErrors.body}</span>
          )}
        </label>

        <fieldset className="issue-labels" disabled={locked}>
          <legend>Labels репозитория</legend>
          <p className="field-hint">
            Выберите repo — labels загрузятся из GitHub. Список читается заново, ничего не кешируется.
          </p>
          {autoTargetLabel !== null && (
            <p className="field-hint">
              К issue автоматически добавится <code>{autoTargetLabel}</code>: triage харнеса
              направит её в проект <code>{targetAlias}</code>.
            </p>
          )}
          {labelsState.status === 'idle' && (
            <p className="field-hint">Укажите корректный репозиторий, чтобы загрузить labels.</p>
          )}
          {labelsState.status === 'loading' && <p role="status">Загружаем labels…</p>}
          {labelsState.status === 'error' && (
            <p className="field-error" role="alert">{labelsState.message}</p>
          )}
          {labelsState.status === 'ready' && labelsState.labels.length === 0 && (
            <p className="field-hint">В репозитории нет labels.</p>
          )}
          {labelsState.status === 'ready' &&
            labelsState.labels.map((label) => (
              <label key={label} className="issue-label-option">
                <input
                  type="checkbox"
                  name="labels"
                  value={label}
                  checked={selectedLabels.includes(label)}
                  onChange={() => {
                    setSelectedLabels((current) =>
                      current.includes(label)
                        ? current.filter((item) => item !== label)
                        : [...current, label],
                    );
                    resetResult();
                  }}
                />
                {label}
              </label>
            ))}
          {fieldErrors.labels !== undefined && (
            <span className="field-error">{fieldErrors.labels}</span>
          )}
        </fieldset>

        <button type="submit" className="btn btn-primary" disabled={locked}>
          {submission.status === 'submitting'
            ? 'Создаём issue…'
            : submission.status === 'created'
              ? 'Issue создана'
              : 'Создать issue'}
        </button>
      </form>

      {submission.status === 'submitting' && (
        <p className="repository-status" role="status">Создаём issue в {repo}…</p>
      )}
      {submission.status === 'error' && (
        <div className="repository-error" role="alert">
          <strong>Issue не создана.</strong>
          <p>{submission.message}</p>
        </div>
      )}
      {submission.status === 'created' && (
        <div className="repository-success" role="status">
          <p><strong>Issue создана</strong> в <code>{submission.repo}</code>.</p>
          <div className="repository-links">
            <a href={submission.issueUrl} target="_blank" rel="noreferrer">
              Issue #{submission.issueNumber} ↗
            </a>
          </div>
          <p className="repository-status-note">
            Форма очищена и заблокирована после отправки: повторный submit не создаст вторую
            issue. Для новой issue закройте панель.
          </p>
        </div>
      )}
    </section>
  );
}
