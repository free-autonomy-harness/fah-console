import { useRef, useState } from 'react';
import type { FormEvent } from 'react';
import type { AccessPolicy } from '../access';
import { hasCapability } from '../access';
import {
  createRepositoryTask,
  isRepositorySubmissionLocked,
  MAX_REPOSITORY_DESCRIPTION_LENGTH,
  MAX_REPOSITORY_NAME_LENGTH,
  REPOSITORY_TEMPLATES,
} from '../repositoryTasks';
import type {
  RepositoryTaskValidationErrors,
  RepositoryTemplate,
} from '../repositoryTasks';
import type { DashboardTask } from '../dashboard';
import { CORE_REPO } from '../config';
import { CreateRepoStatusPanel } from './CreateRepoStatus';

interface CreateRepositoryFormProps {
  access: AccessPolicy;
  accessToken: string;
  sourceTask?: DashboardTask | null;
  onClose?: () => void;
  onRepositoryCreated?: () => void;
}

type SubmissionState =
  | { status: 'idle' }
  | { status: 'submitting' }
  | { status: 'error'; message: string }
  | {
      status: 'sent';
      issueNumber: number;
      issueUrl: string;
      repositoryName: string;
      repositoryUrl: string;
    };

export function CreateRepositoryForm({
  access,
  accessToken,
  sourceTask = null,
  onClose,
  onRepositoryCreated,
}: CreateRepositoryFormProps) {
  const [name, setName] = useState('');
  const [template, setTemplate] = useState<RepositoryTemplate>('vite');
  const [description, setDescription] = useState('');
  const [fieldErrors, setFieldErrors] = useState<RepositoryTaskValidationErrors>({});
  const [submission, setSubmission] = useState<SubmissionState>({ status: 'idle' });
  // Ref-guard закрывает гонку двойного submit до перерисовки с disabled.
  const submitting = useRef(false);
  const locked = isRepositorySubmissionLocked(submission.status);

  const resetResult = (): void => {
    setSubmission((current) =>
      isRepositorySubmissionLocked(current.status) ? current : { status: 'idle' },
    );
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (submitting.current || locked) return;
    submitting.current = true;
    setFieldErrors({});
    setSubmission({ status: 'submitting' });
    try {
      const result = await createRepositoryTask(accessToken, {
        name,
        template,
        description,
        sourceIssue: sourceTask?.number ?? null,
      }, { access });
      if (result.ok) {
        setSubmission({ status: 'sent', ...result });
        // После успеха форма очищается и блокируется: второй issue не нужен.
        setDescription('');
        setName('');
        return;
      }
      setFieldErrors(result.fieldErrors ?? {});
      setSubmission({ status: 'error', message: result.message });
    } finally {
      submitting.current = false;
    }
  };

  // Доступ проверяется и здесь, и в createRepositoryTask: скрытие кнопки не
  // является единственной защитой от submit/прямого вызова действия.
  if (!hasCapability(access, 'createRepository')) return null;

  return (
    <section className="repository-card" aria-labelledby="create-repository-title">
      <div className="repository-card-heading">
        <div>
          <p className="eyebrow">Новая задача харнесу</p>
          <h3 id="create-repository-title">Создать репозиторий</h3>
        </div>
        {onClose !== undefined && (
          <button type="button" className="btn" onClick={onClose}>
            Закрыть
          </button>
        )}
      </div>
      {sourceTask !== null && (
        <p className="repository-source">
          По задаче <a href={sourceTask.issueUrl} target="_blank" rel="noreferrer">
            #{sourceTask.number}
          </a>{' '}
          · <code>target:{sourceTask.projectAlias}</code>
        </p>
      )}
      <p className="repository-intro">
        Консоль создаёт issue в <code>{CORE_REPO}</code>.
        Дальше его разбирает triage харнеса: он вешает labels и запускает задачу,
        а репозиторий создаёт доверенный workflow <code>manage/repo-new</code>.
        Текст <code>create_repo</code> в теле — только маркер для triage;
        прямого создания репозитория из браузера нет.
      </p>
      <form className="repository-form" onSubmit={(event) => void handleSubmit(event)} noValidate>
        <div className="repository-form-grid">
          <label htmlFor="repository-name">
            Имя репозитория
            <input
              id="repository-name"
              name="name"
              value={name}
              onChange={(event) => {
                setName(event.target.value);
                setFieldErrors((current) => ({ ...current, name: undefined }));
                resetResult();
              }}
              placeholder="my-project"
              autoComplete="off"
              autoFocus
              spellCheck={false}
              maxLength={MAX_REPOSITORY_NAME_LENGTH}
              aria-invalid={fieldErrors.name !== undefined}
              aria-describedby={fieldErrors.name === undefined ? 'repository-name-hint' : 'repository-name-error'}
              disabled={locked}
            />
            <span id="repository-name-hint" className="field-hint">
              Slug 2–31 символа: a-z, 0-9 и дефис. Префикс harness- не обязателен.
            </span>
            {fieldErrors.name !== undefined && (
              <span id="repository-name-error" className="field-error">{fieldErrors.name}</span>
            )}
          </label>
          <label htmlFor="repository-template">
            Template
            <select
              id="repository-template"
              name="template"
              value={template}
              onChange={(event) => {
                setTemplate(event.target.value as RepositoryTemplate);
                setFieldErrors((current) => ({ ...current, template: undefined }));
                resetResult();
              }}
              aria-invalid={fieldErrors.template !== undefined}
              aria-describedby={fieldErrors.template === undefined ? 'repository-template-hint' : undefined}
              disabled={locked}
            >
              {REPOSITORY_TEMPLATES.map((option) => (
                <option key={option} value={option}>{option}</option>
              ))}
            </select>
            <span id="repository-template-hint" className="field-hint">
              vite — target-репо под задачу; leaf (служебный лист) консоль пока
              не создаёт — triage всегда запускает vite-репо.
            </span>
            {fieldErrors.template !== undefined && (
              <span className="field-error">{fieldErrors.template}</span>
            )}
          </label>
        </div>
        <label htmlFor="repository-description">
          Короткое описание задачи
          <textarea
            id="repository-description"
            name="description"
            value={description}
            onChange={(event) => {
              setDescription(event.target.value);
              setFieldErrors((current) => ({ ...current, description: undefined }));
              resetResult();
            }}
            rows={3}
            maxLength={MAX_REPOSITORY_DESCRIPTION_LENGTH}
            placeholder="Что должно получиться в новом репозитории?"
            aria-invalid={fieldErrors.description !== undefined}
            aria-describedby={fieldErrors.description === undefined ? undefined : 'repository-description-error'}
            disabled={locked}
          />
          {fieldErrors.description !== undefined && (
            <span id="repository-description-error" className="field-error">
              {fieldErrors.description}
            </span>
          )}
        </label>
        <button
          type="submit"
          className="btn btn-primary"
          disabled={locked}
        >
          {submission.status === 'submitting'
            ? 'Отправляем харнесу…'
            : submission.status === 'sent'
              ? 'Заявка отправлена'
              : 'Создать репозиторий'}
        </button>
      </form>

      {submission.status === 'submitting' && (
        <p className="repository-status" role="status">Создаём issue в fah-core…</p>
      )}
      {submission.status === 'error' && (
        <div className="repository-error" role="alert">
          <strong>Задача не отправлена.</strong>
          <p>{submission.message}</p>
        </div>
      )}
      {submission.status === 'sent' && (
        <div className="repository-success" role="status">
          <p><strong>отправлено харнесу</strong> — issue создан, репозиторий ещё не создан.</p>
          <p className="repository-status-note">
            Форма очищена и заблокирована после отправки: повторный submit не создаст второй issue.
            Для новой заявки закройте панель.
          </p>
          <div className="repository-links">
            <a href={submission.issueUrl} target="_blank" rel="noreferrer">
              Issue #{submission.issueNumber} и ответ харнеса ↗
            </a>
          </div>
          <p className="repository-status-note">
            Отправка не означает создание репозитория. Дубликат имени, выключенный
            HARNESS_AUTOCREATE_REPOS, дневной лимит или clarify видны ниже по статусу issue;
            репозиторий появится только после ответа харнеса.
          </p>
          <CreateRepoStatusPanel
            accessToken={accessToken}
            issueNumber={submission.issueNumber}
            issueUrl={submission.issueUrl}
            repositoryName={submission.repositoryName}
            onRepositoryCreated={onRepositoryCreated}
          />
        </div>
      )}
    </section>
  );
}
