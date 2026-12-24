import { useCallback, useEffect, useRef, useState } from 'react';
import { APP_NAME, BASE_PATH, LIVE_URL } from '../config';
import type { Session } from '../auth/types';
import { accessFor, hasCapability } from '../access';
import { useChronicle } from '../chronicle/useChronicle';
import type { DashboardTask } from '../dashboard';
import { CHRONICLE_URL, latestCompletedTasks } from '../dashboard';
import {
  dashboardRefreshFailed,
  dashboardRefreshStarted,
  dashboardRefreshSucceeded,
  initialDashboardView,
} from '../dashboardView';
import { dashboardErrorMessage, isUnauthorizedError, loadDashboard } from '../githubDashboard';
import { permissionsFor, scopeList } from '../permissions';
import { navItemById, OPERATOR_SECTION_ANCHOR_ID } from '../consoleNav';
import type { ConsoleSectionId } from '../consoleNav';
import { CreateRepositoryForm } from './CreateRepositoryForm';
import { ProjectCard } from './DashboardProjects';
import { EventBusPanels } from './EventBusPanels';
import { KeyVaultPanel } from './KeyVaultPanel';
import { RunbookChecklist } from './RunbookChecklist';
import { RunsSection } from './RunsSection';
import { StartNavigation } from './StartNavigation';
import { TestUserResults } from './TestUserResults';

interface ConsolePageProps {
  /** null — гостевой режим: публичные данные без OAuth, без операторских действий. */
  session: Session | null;
  onSignOut: () => void;
  /** Переход к странице входа (гость нажимает «Войти через GitHub»). */
  onSignIn: () => void;
  /** Повторный вход с операторским scope (web flow; Device Flow — запасной вариант). */
  onOperatorReauth: () => void;
}

const dateFormatter = new Intl.DateTimeFormat('ru-RU', {
  dateStyle: 'medium',
  timeStyle: 'short',
});

export function ConsolePage({ session, onSignOut, onSignIn, onOperatorReauth }: ConsolePageProps) {
  const access = accessFor(session);
  // Доверие к сессии решает accessFor, а не presence объекта Session:
  // сессия с userId вне контракта (0, NaN, дробь) классифицируется как гость,
  // и её профиль/токен нельзя использовать ни для чтения, ни для записи.
  const trustedSession = access.mode === 'authenticated' ? session : null;
  const isGuest = trustedSession === null;
  const canCreateRepository = hasCapability(access, 'createRepository');
  const canReadPrivateData = hasCapability(access, 'readPrivateData');
  const canManageKeys = hasCapability(access, 'manageKeys');
  const canEditChronicle = hasCapability(access, 'editChronicle');
  // Операторские узлы гейтятся capability, а не presence сессии:
  // permissions → readPrivateData, keys и operator-region (runbook показывает
  // admin-контекст и имена секретов repo ключей) → manageKeys,
  // local chronicle → editChronicle.
  const { entries, error: chronicleError, add, remove } = useChronicle(trustedSession);
  const [draft, setDraft] = useState('');
  const [dashboardView, setDashboardView] = useState(initialDashboardView);
  const [repositoryFormOpen, setRepositoryFormOpen] = useState(false);
  const [repositorySource, setRepositorySource] = useState<DashboardTask | null>(null);
  const [activeSection, setActiveSection] = useState<ConsoleSectionId>('overview');
  const dashboardController = useRef<AbortController | null>(null);

  const refreshDashboard = useCallback(async (): Promise<void> => {
    dashboardController.current?.abort();
    const controller = new AbortController();
    dashboardController.current = controller;
    // Не обнуляем проекты: во время обновления на экране остаётся прошлый снимок.
    setDashboardView((current) => dashboardRefreshStarted(current));
    try {
      // null-токен — гостевой режим: дашборд читается анонимно из публичного
      // GitHub API (лимит ниже, приватные репозитории ответят 404/403).
      const result = await loadDashboard(trustedSession?.accessToken ?? null, { signal: controller.signal });
      if (!controller.signal.aborted) setDashboardView(dashboardRefreshSucceeded(result));
    } catch (cause: unknown) {
      if (controller.signal.aborted || (cause instanceof Error && cause.name === 'AbortError')) {
        return;
      }
      if (!isGuest && isUnauthorizedError(cause)) {
        // 401: OAuth-сессия мертва — выкидываем из залогиненного состояния,
        // а не показываем дашборд с вечной ошибкой.
        onSignOut();
        return;
      }
      // Сюда попадает и сбой листинга targets: без списка проектов дашборд
      // не загружается вовсе, причина (401/403/404/сеть) показывается явно.
      // Stale-данные при этом не стираются.
      const suffix = isGuest
        ? 'Гостевой режим: данные читаются без токена GitHub (лимит 60 запросов в час); войдите для полного доступа.'
        : 'Локальная хроника по-прежнему доступна.';
      setDashboardView((current) =>
        dashboardRefreshFailed(
          current,
          `Не удалось загрузить дашборд: ${dashboardErrorMessage(cause)} ${suffix}`,
        ),
      );
    } finally {
      if (dashboardController.current === controller) dashboardController.current = null;
    }
  }, [trustedSession?.accessToken, isGuest, onSignOut]);

  useEffect(() => {
    void refreshDashboard();
    return () => dashboardController.current?.abort();
  }, [refreshDashboard]);

  const handleAdd = (): void => {
    if (add(draft)) setDraft('');
  };

  // Единственная точка открытия формы: radio-выбор и контекст источника
  // синхронизируются всегда — кнопкой дашборда, карточкой проекта и nav.
  // Гостю форма недоступна: кнопки скрыты, а прямой вызов — тихо отклоняется.
  const openRepositoryForm = (task: DashboardTask | null): void => {
    if (!canCreateRepository) return;
    setRepositorySource(task);
    setRepositoryFormOpen(true);
    setActiveSection('create-repository');
  };

  const closeRepositoryForm = (): void => {
    setRepositoryFormOpen(false);
    setRepositorySource(null);
    if (activeSection === 'create-repository') setActiveSection('overview');
  };

  const handleSelectSection = (id: ConsoleSectionId): void => {
    setActiveSection(id);
    // Уже открытую форму повторный выбор пункта не пересоздаёт: иначе сброс
    // в openRepositoryForm(null) молча терял бы repositorySource и введённые
    // поля формы, открытой по конкретной задаче проекта.
    if (id === 'create-repository' && !repositoryFormOpen) openRepositoryForm(null);
    scrollToSection(navItemById(id).anchorId);
  };

  const completed = latestCompletedTasks(dashboardView.projects ?? [], 6);
  // Приватные данные (user id, scopes, права) — только по capability
  // readPrivateData и подтверждённой сессии; повреждённый userId не даёт ни того, ни другого.
  const permissions =
    canReadPrivateData && trustedSession !== null ? permissionsFor(trustedSession) : null;
  const scopes =
    canReadPrivateData && trustedSession !== null ? scopeList(trustedSession.scopes) : [];

  return (
    <main className="console">
      <header className="console-header">
        <div className="console-brand">
          <img
            className="console-logo"
            src={`${BASE_PATH}logo.png`}
            onError={(event) => {
              event.currentTarget.onerror = null;
              event.currentTarget.src = `${BASE_PATH}logo.svg`;
            }}
            alt=""
            width={48}
            height={48}
          />
          <div>
            <p className="eyebrow">Free Autonomy Harness</p>
            <h1>{APP_NAME}</h1>
          </div>
        </div>
        <div className="user-box">
          {trustedSession === null ? (
            <>
              <span className="guest-badge" title="Публичный просмотр без OAuth-сессии">
                Гость
              </span>
              <button type="button" className="btn btn-primary" onClick={onSignIn}>
                Войти через GitHub
              </button>
            </>
          ) : (
            <>
              {trustedSession.avatarUrl !== null && (
                <img
                  className="avatar"
                  src={trustedSession.avatarUrl}
                  alt=""
                  width={40}
                  height={40}
                  referrerPolicy="no-referrer"
                />
              )}
              <div>
                <div className="user-login">@{trustedSession.login}</div>
                <div className="user-name">{trustedSession.name ?? String(trustedSession.userId)}</div>
              </div>
              <button type="button" className="btn" onClick={onSignOut}>
                Выйти
              </button>
            </>
          )}
        </div>
      </header>

      {isGuest && (
        <section className="guest-banner" role="status" aria-label="Гостевой режим">
          <strong>Гостевой режим:</strong> видны только публичные данные GitHub (issues, PR,
          прогоны — только чтение). Операторские действия — создание репозитория, ключи,
          запуск workflow — скрыты.{' '}
          <button type="button" className="btn-link" onClick={onSignIn}>
            Войти
          </button>
          , чтобы получить полный доступ.
        </section>
      )}

      <StartNavigation value={activeSection} onSelect={handleSelectSection} access={access} />

      {trustedSession !== null && permissions !== null && (
        <section
          className="permissions"
          aria-labelledby="permissions-title"
          data-user-id={permissions.userId}
        >
          <h2 id="permissions-title">Ваши права</h2>
          <ul>
            <li>
              Данные привязаны к GitHub user id: <code>{trustedSession.userId}</code> (логин{' '}
              <code>@{trustedSession.login}</code> может смениться — записи останутся вашими).
            </li>
            <li>
              OAuth-scopes сессии:{' '}
              {scopes.length === 0 ? (
                <span className="permissions-none">GitHub не выдал ни одного scope</span>
              ) : (
                scopes.map((scope) => (
                  <code key={scope} className="permission-scope">
                    {scope}
                  </code>
                ))
              )}
            </li>
            <li>
              Личная хроника:{' '}
              {permissions.canReadChronicle && permissions.canEditChronicle ? (
                'доступна — чтение и запись'
              ) : permissions.canReadChronicle ? (
                'только чтение'
              ) : (
                'нет доступа'
              )}
            </li>
          </ul>
        </section>
      )}

      <section
        className="dashboard"
        id={navItemById('overview').anchorId}
        aria-labelledby="dashboard-title"
        aria-busy={dashboardView.projects === null}
      >
        <div className="dashboard-intro">
          <div>
            <p className="eyebrow">{isGuest ? 'GitHub · публичный режим' : 'GitHub · OAuth-сессия'}</p>
            <h2 id="dashboard-title">Проекты и задачи FAH</h2>
            <p>
              {isGuest
                ? 'Манифесты targets и задачи fah-core: публичные данные GitHub, без входа и без операторских действий.'
                : 'Манифесты targets и задачи fah-core, загруженные через вашу OAuth-сессию.'}
            </p>
          </div>
          <div className="dashboard-actions">
            {canCreateRepository && !repositoryFormOpen && (
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => openRepositoryForm(null)}
              >
                Создать репозиторий
              </button>
            )}
            <a className="chronicle-site-link" href={CHRONICLE_URL} target="_blank" rel="noreferrer">
              Сайт хроники ↗
            </a>
          </div>
        </div>

        {repositoryFormOpen && canCreateRepository && trustedSession !== null && (
          <div id={navItemById('create-repository').anchorId}>
            <CreateRepositoryForm
              key={repositorySource === null ? 'dashboard' : `${repositorySource.projectAlias}-${repositorySource.number}`}
              access={access}
              accessToken={trustedSession.accessToken}
              sourceTask={repositorySource}
              onClose={closeRepositoryForm}
              onRepositoryCreated={refreshDashboard}
            />
          </div>
        )}

        {dashboardView.error !== null && <p className="dashboard-error" role="alert">{dashboardView.error}</p>}
        {dashboardView.projects === null ? (
          <p className="dashboard-loading" role="status">Загружаем проекты и задачи из GitHub…</p>
        ) : (
          <>
            <section className="recent-card" aria-labelledby="recent-title">
              <div className="section-heading">
                <h3 id="recent-title">Последние выполненные задачи</h3>
                <span>{completed.length}</span>
              </div>
              {completed.length === 0 ? (
                <p className="empty-state">
                  Выполненные задачи не найдены или данные fah-core сейчас недоступны.
                </p>
              ) : (
                <ol className="recent-list">
                  {completed.map((task) => (
                    <li key={`${task.projectAlias}-${task.number}`}>
                      <div className="recent-heading">
                        <a href={task.issueUrl} target="_blank" rel="noreferrer">
                          {task.projectAlias}#{task.number} — {task.title}
                        </a>
                        <time dateTime={task.closedAt ?? task.updatedAt}>
                          {formatDate(task.closedAt ?? task.updatedAt)}
                        </time>
                      </div>
                      <p className="task-summary">
                        {task.summary ?? 'Финальный итог не опубликован или пока недоступен.'}
                      </p>
                      <div className="task-links">
                        <a href={task.issueUrl} target="_blank" rel="noreferrer">Issue</a>
                        {task.prUrl !== null && (
                          <a href={task.prUrl} target="_blank" rel="noreferrer">
                            PR #{task.prNumber}
                          </a>
                        )}
                      </div>
                    </li>
                  ))}
                </ol>
              )}
            </section>

            <div className="projects-grid">
              {dashboardView.projects.map((result) => (
                <ProjectCard
                  key={result.alias}
                  result={result}
                  access={access}
                  onCreateRepository={canCreateRepository ? openRepositoryForm : undefined}
                />
              ))}
            </div>
          </>
        )}
      </section>

      {canManageKeys && trustedSession !== null && (
        <div id={navItemById('keys').anchorId}>
          <KeyVaultPanel session={trustedSession} onOperatorReauth={onOperatorReauth} />
        </div>
      )}

      <div id={navItemById('runs').anchorId}>
        <RunsSection session={trustedSession} />
      </div>

      <TestUserResults session={trustedSession} />

      {canManageKeys && trustedSession !== null && (
        <section
          className="operator-region"
          id={OPERATOR_SECTION_ANCHOR_ID}
          aria-labelledby="operator-title"
        >
          <div className="section-heading">
            <div>
              <p className="eyebrow">Редкие и ручные функции</p>
              <h2 id="operator-title">Оператору</h2>
            </div>
          </div>
          <p className="operator-region-note">
            Runbook и ручные шаги вынесены из основного сценария: выберите их здесь, когда
            они действительно нужны.
          </p>
          <RunbookChecklist session={trustedSession} />
        </section>
      )}

      <EventBusPanels />

      {canEditChronicle && trustedSession !== null && (
      <section className="chronicle local-chronicle">
        <p className="eyebrow">Дополнительный локальный блок</p>
        <h2>Локальная демо-хроника</h2>
        <p className="local-note">
          Это записи только текущего браузера, а не live-данные FAH. Основной дашборд находится выше.
        </p>
        <div className="chronicle-form">
          <textarea
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            placeholder="Что произошло?"
            rows={3}
          />
          <button
            type="button"
            className="btn btn-primary"
            onClick={handleAdd}
            disabled={draft.trim() === ''}
          >
            Добавить запись
          </button>
        </div>
        {chronicleError !== null && (
          <p className="chronicle-error" role="alert">{chronicleError}</p>
        )}
        {entries.length === 0 ? (
          <p className="chronicle-empty">
            Пока пусто. Записи привязаны к GitHub user id {trustedSession.userId}.
          </p>
        ) : (
          <ul className="chronicle-list">
            {entries.map((entry) => (
              <li key={entry.id}>
                <div className="entry-meta">
                  <time dateTime={entry.createdAt}>
                    {new Date(entry.createdAt).toLocaleString()}
                  </time>
                  <button type="button" className="btn-link" onClick={() => remove(entry.id)}>
                    удалить
                  </button>
                </div>
                <p className="entry-text">{entry.text}</p>
              </li>
            ))}
          </ul>
        )}
      </section>
      )}

      <footer className="console-footer">
        base path: <code>{BASE_PATH}</code> · <a href={LIVE_URL}>{LIVE_URL}</a>
      </footer>
    </main>
  );
}

function formatDate(value: string): string {
  return dateFormatter.format(new Date(value));
}

/** Прокрутка к разделу стартового выбора; повтор в rAF — для формы, которая монтируется по выбору. */
function scrollToSection(anchorId: string): void {
  const scroll = (): void => {
    try {
      document.getElementById(anchorId)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    } catch {
      // Окружения без scrollIntoView (jsdom в тестах) — выбор уже отмечен радио-группой.
    }
  };
  scroll();
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(scroll);
}
