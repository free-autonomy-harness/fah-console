import type { AccessPolicy } from '../access';
import { hasCapability } from '../access';
import { CHRONICLE_URL, repositoryUrl } from '../dashboard';
import type { DashboardProjectResult, DashboardTask } from '../dashboard';

const dateFormatter = new Intl.DateTimeFormat('ru-RU', {
  dateStyle: 'medium',
  timeStyle: 'short',
});

/**
 * Общие issue-карточки гостя и авторизованного пользователя. Privileged action
 * существует в DOM только при capability и обработчике — не CSS-hide.
 */
export function ProjectCard({
  result,
  access,
  onCreateRepository,
}: {
  result: DashboardProjectResult;
  access: AccessPolicy;
  onCreateRepository?: (task: DashboardTask) => void;
}) {
  const { alias, project, manifestError, issuesError, tasks } = result;
  return (
    <section className="project-card" aria-labelledby={`project-${alias}`} data-access={access.mode}>
      <div className="project-heading">
        <div>
          <h3 id={`project-${alias}`}>{project?.name ?? alias}</h3>
          <code>target:{alias}</code>
        </div>
        <span className="task-count">{tasks.length}</span>
      </div>

      <div className="project-links">
        {project !== null && (
          <a href={repositoryUrl(project.repo)} target="_blank" rel="noreferrer">
            {project.repo}
          </a>
        )}
        {project?.liveUrl != null ? (
          <a href={project.liveUrl} target="_blank" rel="noreferrer">Live ↗</a>
        ) : (
          <span>Live не настроен</span>
        )}
        <a href={project?.chronicleUrl ?? CHRONICLE_URL} target="_blank" rel="noreferrer">
          Хроника ↗
        </a>
      </div>

      {manifestError !== null && (
        <p className="project-error" role="alert">Манифест: {manifestError}</p>
      )}
      {issuesError !== null ? (
        <p className="project-error" role="alert">Задачи: {issuesError}</p>
      ) : tasks.length === 0 ? (
        <p className="empty-state">Нет задач с меткой target:{alias}.</p>
      ) : (
        <ul className="task-list">
          {tasks.map((task) => (
            <TaskRow
              key={task.number}
              task={task}
              access={access}
              onCreateRepository={onCreateRepository}
            />
          ))}
        </ul>
      )}
    </section>
  );
}

function TaskRow({
  task,
  access,
  onCreateRepository,
}: {
  task: DashboardTask;
  access: AccessPolicy;
  onCreateRepository?: (task: DashboardTask) => void;
}) {
  const canCreateRepository =
    hasCapability(access, 'createRepository') && onCreateRepository !== undefined;
  return (
    <li className="task-item">
      <div className="task-heading">
        <a href={task.issueUrl} target="_blank" rel="noreferrer">#{task.number}</a>
        <span className={`task-state state-${task.state}`}>{task.state}</span>
      </div>
      <p className="task-title">{task.title}</p>
      <div className="task-meta">
        <time dateTime={task.updatedAt}>обновлено {formatDate(task.updatedAt)}</time>
        {task.prUrl !== null && (
          <a href={task.prUrl} target="_blank" rel="noreferrer">PR #{task.prNumber}</a>
        )}
      </div>
      {task.detailsError !== null && (
        <p className="task-detail-error">PR и итог недоступны: {task.detailsError}</p>
      )}
      {canCreateRepository && (
        <div className="task-actions">
          <button
            type="button"
            className="btn task-create-repository"
            aria-label={`Создать репозиторий по задаче #${task.number}`}
            onClick={() => onCreateRepository(task)}
          >
            Создать репозиторий
          </button>
        </div>
      )}
    </li>
  );
}

function formatDate(value: string): string {
  return dateFormatter.format(new Date(value));
}
