import { useCallback, useEffect, useRef, useState } from 'react';
import type { ChangeEvent, FormEvent } from 'react';
import { accessFor, requireCapability } from '../access';
import {
  AUDIT_ISSUE_NUMBER,
  CORE_REPO,
  DISPATCHABLE_WORKFLOW_KEYS,
  FALLBACK_INPUT_SCHEMAS,
  RETRY_COMMENT_BODY,
  RUNS_HISTORY_LIMIT,
  WORKFLOW_NAMES,
  buildDispatchPayload,
  canOperateRepo,
  cancelWorkflowRun,
  defaultBranchForRepo,
  dispatchWorkflow,
  gateRunMutation,
  isActiveRun,
  loadOperatorStatus,
  loadRunsHistory,
  loadWorkflowCatalog,
  loadWorkflowInputsSchema,
  operatorRepos,
  postIssueComment,
  writeAuditEntry,
} from '../runs';
import type {
  DispatchableWorkflowKey,
  InputsSchemaResult,
  OperatorStatus,
  ResolvedWorkflow,
  RunRecord,
  WorkflowInput,
} from '../runs';
import type { Session } from '../auth/types';

const dateFormatter = new Intl.DateTimeFormat('ru-RU', {
  dateStyle: 'medium',
  timeStyle: 'short',
});

const AUDIT_ISSUE_URL = `https://github.com/${CORE_REPO}/issues/${AUDIT_ISSUE_NUMBER}`;

type FormValues = Partial<Record<DispatchableWorkflowKey, Record<string, string>>>;

interface RunsContext {
  workflows: ResolvedWorkflow[];
  notes: string[];
  runs: RunRecord[];
  historyErrors: string[];
  operator: OperatorStatus;
  schemas: Partial<Record<DispatchableWorkflowKey, InputsSchemaResult>>;
}

interface RunsSectionProps {
  /** null — гость: только публичная история прогонов, без операторских действий. */
  session: Session | null;
}

/**
 * Раздел «Прогоны»: история harness-workflow и ручные действия оператора
 * (dispatch/cancel/retry). Каждое действие пишет audit-запись в issue #15;
 * ошибки GitHub показываются явно и не затрагивают остальной дашборд.
 */
export function RunsSection({ session }: RunsSectionProps) {
  const accessToken = session?.accessToken ?? null;
  const access = accessFor(session);
  const [context, setContext] = useState<RunsContext | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [actionInfo, setActionInfo] = useState<string | null>(null);
  const [actionWarning, setActionWarning] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [formValues, setFormValues] = useState<FormValues>({});
  const [selectedKey, setSelectedKey] = useState<DispatchableWorkflowKey>('dispatch');
  const controllerRef = useRef<AbortController | null>(null);

  const load = useCallback(
    async (signal: AbortSignal): Promise<void> => {
      setLoading(true);
      setLoadError(null);
      try {
        // Гость: токен null — читательские вызовы идут без Authorization к
        // публичным данным; мутирующие действия скрыты, isOperator=false.
        const catalog = await loadWorkflowCatalog(accessToken, { signal });
        if (signal.aborted) return;
        // Права проверяются по каждому репозиторию workflow отдельно:
        // test-user живёт в fah-work и требует push именно там.
        const operator = await loadOperatorStatus(
          accessToken,
          operatorRepos(catalog.workflows),
          { signal },
        );
        const [history, schemaEntries] = await Promise.all([
          loadRunsHistory(accessToken, catalog.workflows, { signal }),
          // Гостю формы запуска не нужны: схемы workflow не запрашиваем.
          accessToken === null
            ? Promise.resolve([] as Array<[DispatchableWorkflowKey, InputsSchemaResult | null]>)
            : Promise.all(
                DISPATCHABLE_WORKFLOW_KEYS.map(async (key): Promise<[DispatchableWorkflowKey, InputsSchemaResult | null]> => {
                  const resolved = catalog.workflows.find((workflow) => workflow.key === key);
                  if (resolved === undefined) return [key, null];
                  return [key, await loadWorkflowInputsSchema(accessToken, resolved, { signal })];
                }),
              ),
        ]);
        if (signal.aborted) return;
        const schemas: Partial<Record<DispatchableWorkflowKey, InputsSchemaResult>> = {};
        for (const [key, schema] of schemaEntries) {
          if (schema !== null) schemas[key] = schema;
        }
        setContext({
          workflows: catalog.workflows,
          notes: catalog.notes,
          runs: history.runs,
          historyErrors: history.errors,
          operator,
          schemas,
        });
      } catch (cause: unknown) {
        if (signal.aborted || (cause instanceof Error && cause.name === 'AbortError')) return;
        setLoadError('Не удалось загрузить раздел «Прогоны». Остальные части консоли работают; попробуйте «Обновить».');
      } finally {
        if (!signal.aborted) setLoading(false);
      }
    },
    [accessToken],
  );

  useEffect(() => {
    const controller = new AbortController();
    controllerRef.current = controller;
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  const dispatchable = DISPATCHABLE_WORKFLOW_KEYS.map((key) => ({
    key,
    workflow: context?.workflows.find((item) => item.key === key) ?? null,
  })).filter((entry): entry is { key: DispatchableWorkflowKey; workflow: ResolvedWorkflow } => entry.workflow !== null);

  const schemaResult = context?.schemas[selectedKey] ?? null;
  const schema = schemaResult?.schema ?? FALLBACK_INPUT_SCHEMAS[selectedKey];
  const currentValues = formValues[selectedKey] ?? {};

  const handleRefresh = (): void => {
    if (busy !== null) return;
    controllerRef.current?.abort();
    const controller = new AbortController();
    controllerRef.current = controller;
    void load(controller.signal);
  };

  const setFieldValue = (event: ChangeEvent<HTMLInputElement>): void => {
    const { name, value } = event.target;
    setFormValues((current) => ({
      ...current,
      [selectedKey]: { ...(current[selectedKey] ?? {}), [name]: value },
    }));
    setActionError(null);
  };

  const auditAndFinish = async (
    busyKey: string,
    okMessage: string,
    entry: Parameters<typeof writeAuditEntry>[1],
  ): Promise<void> => {
    // auditAndFinish вызывается только после успешных действий, которые
    // сами требуют сессию; гостю сюда путь закрыт.
    if (session === null) return;
    // Audit-пост — тоже мутация раздела: capability writeRuns проверяется и здесь.
    requireCapability(access, 'writeRuns');
    const audit = await writeAuditEntry(session.accessToken, entry);
    if (audit.ok) {
      setActionInfo(`${okMessage} Audit-запись добавлена в issue #15.`);
      setActionWarning(null);
    } else {
      setActionInfo(okMessage);
      setActionWarning(`Действие выполнено, но audit-запись в issue #15 не записана: ${audit.message}`);
    }
    setBusy((current) => (current === busyKey ? null : current));
    controllerRef.current?.abort();
    const controller = new AbortController();
    controllerRef.current = controller;
    void load(controller.signal);
  };

  const failAction = (busyKey: string, message: string): void => {
    setActionError(message);
    setBusy((current) => (current === busyKey ? null : current));
  };

  const handleDispatch = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (busy !== null || context === null) return;
    const entry = dispatchable.find((item) => item.key === selectedKey);
    if (entry === undefined) return;
    const gate = gateRunMutation(
      access,
      context.operator,
      entry.workflow.repo,
      `Нет push-доступа к ${entry.workflow.repo}: запуск «${entry.workflow.name}» недоступен.`,
    );
    if (!gate.ok) {
      setActionError(gate.message);
      return;
    }
    // Второй гейт гарантирует writeRuns, а он есть только у OAuth-сессии.
    if (session === null) return;
    const busyKey = `dispatch:${selectedKey}`;
    setBusy(busyKey);
    setActionError(null);
    setActionInfo(null);
    setActionWarning(null);
    const payload = buildDispatchPayload(schema, currentValues);
    if (!payload.ok) {
      failAction(busyKey, payload.errors.join(' '));
      return;
    }
    const ref = defaultBranchForRepo(context.operator, entry.workflow.repo);
    const result = await dispatchWorkflow(session.accessToken, entry.workflow, ref, payload.inputs);
    if (!result.ok) {
      failAction(busyKey, result.message);
      return;
    }
    const issueNumber = Number(currentValues.issue ?? Number.NaN);
    await auditAndFinish(busyKey, result.detail, {
      actor: session.login,
      action: 'dispatch',
      workflow: entry.workflow.name,
      repo: entry.workflow.repo,
      runId: result.runId ?? null,
      issue: Number.isInteger(issueNumber) && issueNumber > 0 ? issueNumber : null,
      target: currentValues.target ?? null,
      link: result.link,
      at: new Date().toISOString(),
    });
  };

  const handleCancel = async (run: RunRecord): Promise<void> => {
    if (busy !== null) return;
    const gate = gateRunMutation(
      access,
      context?.operator ?? null,
      run.repo,
      `Нет push-доступа к ${run.repo}: отмена прогона недоступна.`,
    );
    if (!gate.ok) {
      setActionError(gate.message);
      return;
    }
    // Второй гейт гарантирует writeRuns, а он есть только у OAuth-сессии.
    if (session === null) return;
    const busyKey = `cancel:${run.id}`;
    setBusy(busyKey);
    setActionError(null);
    setActionInfo(null);
    setActionWarning(null);
    const result = await cancelWorkflowRun(session.accessToken, run);
    if (!result.ok) {
      failAction(busyKey, result.message);
      return;
    }
    await auditAndFinish(busyKey, result.detail, {
      actor: session.login,
      action: 'cancel',
      workflow: run.workflowName,
      repo: run.repo,
      runId: run.id,
      issue: run.issue,
      target: run.target,
      link: result.link,
      at: new Date().toISOString(),
    });
  };

  const handleRetry = async (run: RunRecord): Promise<void> => {
    if (busy !== null) return;
    if (run.issue === null) {
      setActionError(`У прогона ${run.id} не распознан номер задачи: retry-комментарий некуда писать.`);
      return;
    }
    const gate = gateRunMutation(
      access,
      context?.operator ?? null,
      CORE_REPO,
      `Нет push-доступа к ${CORE_REPO}: retry-комментарий недоступен.`,
    );
    if (!gate.ok) {
      setActionError(gate.message);
      return;
    }
    // Второй гейт гарантирует writeRuns, а он есть только у OAuth-сессии.
    if (session === null) return;
    const busyKey = `retry:${run.id}`;
    setBusy(busyKey);
    setActionError(null);
    setActionInfo(null);
    setActionWarning(null);
    const result = await postIssueComment(session.accessToken, run.issue, RETRY_COMMENT_BODY);
    if (!result.ok) {
      failAction(busyKey, result.message);
      return;
    }
    await auditAndFinish(busyKey, `Retry отправлен: «${RETRY_COMMENT_BODY}» в #${run.issue}.`, {
      actor: session.login,
      action: 'retry',
      workflow: run.workflowName,
      repo: run.repo,
      runId: run.id,
      issue: run.issue,
      target: run.target,
      link: result.link,
      at: new Date().toISOString(),
    });
  };

  const isOperator = context?.operator.isOperator === true;
  const runs = context?.runs ?? [];
  const selectedWorkflow = dispatchable.find((entry) => entry.key === selectedKey)?.workflow ?? null;
  const canDispatchSelected =
    selectedWorkflow !== null && canOperateRepo(context?.operator ?? null, selectedWorkflow.repo);
  const operator = context?.operator ?? null;

  return (
    <section className="runs-card" aria-labelledby="runs-title">
      <div className="section-heading">
        <div>
          <p className="eyebrow">GitHub Actions</p>
          <h3 id="runs-title">Прогоны</h3>
        </div>
        <div className="runs-heading-actions">
          <span className={`runs-operator-badge ${isOperator ? 'is-operator' : ''}`}>
            {isOperator ? 'оператор' : 'только чтение'}
          </span>
          <button type="button" className="btn" onClick={handleRefresh} disabled={busy !== null}>
            Обновить
          </button>
        </div>
      </div>

      <p className="runs-intro">
        {session === null ? (
          <>
            Публичная история последних {RUNS_HISTORY_LIMIT} прогонов{' '}
            <code>{WORKFLOW_NAMES.dispatch}</code>, <code>{WORKFLOW_NAMES.publish}</code> и{' '}
            <code>{WORKFLOW_NAMES.agent}</code>. Операторские действия (запуск, отмена,
            retry) скрыты: войдите через GitHub, чтобы получить доступ.
          </>
        ) : (
          <>
            История последних {RUNS_HISTORY_LIMIT} прогонов{' '}
            <code>{WORKFLOW_NAMES.dispatch}</code>, <code>{WORKFLOW_NAMES.publish}</code> и{' '}
            <code>{WORKFLOW_NAMES.agent}</code>. Ручной запуск, отмена и retry выполняются
            существующими workflow и комментариями через ваш OAuth-токен; каждое действие
            фиксируется в{' '}
            <a href={AUDIT_ISSUE_URL} target="_blank" rel="noreferrer">
              audit-дневнике #{AUDIT_ISSUE_NUMBER}
            </a>
            .
          </>
        )}
      </p>

      {loading && <p className="runs-loading" role="status">Загружаем каталог workflow и историю прогонов…</p>}
      {loadError !== null && <p className="runs-action-error" role="alert">{loadError}</p>}

      {context !== null && !loading && (
        <>
          {context.notes.map((note) => (
            <p key={note} className="runs-note">{note}</p>
          ))}
          {context.historyErrors.map((error) => (
            <p key={error} className="runs-action-error" role="alert">{error}</p>
          ))}

          {operator !== null && operator.repos.length > 0 && (
            <ul className="runs-permissions" aria-label="Права по репозиториям workflow">
              {operator.repos.map((permission) => (
                <li key={permission.repo}>
                  <code>{permission.repo}</code>:{' '}
                  {permission.admin ? 'admin' : permission.push ? 'push' : 'только чтение'}
                </li>
              ))}
            </ul>
          )}

          {isOperator && dispatchable.length > 0 ? (
            <form className="runs-form" onSubmit={(event) => void handleDispatch(event)} noValidate>
              <div className="runs-form-grid">
                <label htmlFor="runs-workflow">
                  Workflow для запуска
                  <select
                    id="runs-workflow"
                    name="workflow"
                    value={selectedKey}
                    onChange={(event) => setSelectedKey(event.target.value as DispatchableWorkflowKey)}
                    disabled={busy !== null}
                  >
                    {dispatchable.map((entry) => (
                      <option key={entry.key} value={entry.key}>{entry.workflow.name}</option>
                    ))}
                  </select>
                </label>
                {schema.map((field) => (
                  <label key={field.name} htmlFor={`runs-input-${field.name}`}>
                    {field.name}
                    {field.required ? ' *' : ''}
                    <input
                      id={`runs-input-${field.name}`}
                      name={field.name}
                      value={currentValues[field.name] ?? field.defaultValue ?? ''}
                      onChange={setFieldValue}
                      placeholder={field.defaultValue ?? undefined}
                      inputMode={isNumericInput(field) ? 'numeric' : undefined}
                      autoComplete="off"
                      spellCheck={false}
                      disabled={busy !== null}
                    />
                    {field.required ? <span className="field-hint">обязательный input workflow</span> : <span className="field-hint">необязательный</span>}
                  </label>
                ))}
              </div>
              <button
                type="submit"
                className="btn btn-primary"
                disabled={busy !== null || !canDispatchSelected}
              >
                {busy === `dispatch:${selectedKey}` ? 'Запускаем…' : 'Запустить прогон'}
              </button>
              {!canDispatchSelected && selectedWorkflow !== null && (
                <p className="runs-note">
                  Нет push-доступа к <code>{selectedWorkflow.repo}</code>: запуск
                  «{selectedWorkflow.name}» недоступен, история остаётся видимой.
                </p>
              )}
              {schemaResult?.note !== null && schemaResult?.note !== undefined && (
                <p className="runs-note">{schemaResult.note}</p>
              )}
            </form>
          ) : (
            <p className="runs-note">
              {context.operator.note ?? 'Ручной запуск недоступен: workflow для запуска не найдены.'}
            </p>
          )}

          {runs.length === 0 ? (
            <p className="empty-state">Прогоны harness-workflow не найдены или сейчас недоступны.</p>
          ) : (
            <ol className="runs-list">
              {runs.map((run) => (
                <li key={`${run.repo}-${run.id}`} className="run-item">
                  <div className="run-heading">
                    <a href={run.htmlUrl} target="_blank" rel="noreferrer">
                      {run.workflowName} · run {run.runNumber > 0 ? `#${run.runNumber}` : run.id}
                    </a>
                    <span className={`run-state ${runStateClass(run)}`}>
                      {run.status}{run.conclusion !== null ? ` · ${run.conclusion}` : ''}
                    </span>
                  </div>
                  <p className="run-title">{run.displayTitle}</p>
                  <div className="run-meta">
                    <time dateTime={run.createdAt}>{formatDate(run.createdAt)}</time>
                    <span className="run-tags">
                      {run.target !== null && <code>target:{run.target}</code>}
                      {run.issue !== null && (
                        <a href={`https://github.com/${CORE_REPO}/issues/${run.issue}`} target="_blank" rel="noreferrer">
                          #{run.issue}
                        </a>
                      )}
                    </span>
                  </div>
                  {isOperator && (
                    <div className="run-actions">
                      {isActiveRun(run.status) && canOperateRepo(operator, run.repo) && (
                        <button
                          type="button"
                          className="btn"
                          onClick={() => void handleCancel(run)}
                          disabled={busy !== null}
                        >
                          {busy === `cancel:${run.id}` ? 'Отменяем…' : 'Отменить'}
                        </button>
                      )}
                      {run.issue !== null && canOperateRepo(operator, CORE_REPO) && (
                        <button
                          type="button"
                          className="btn"
                          onClick={() => void handleRetry(run)}
                          disabled={busy !== null}
                        >
                          {busy === `retry:${run.id}` ? 'Отправляем…' : `Retry в #${run.issue}`}
                        </button>
                      )}
                    </div>
                  )}
                </li>
              ))}
            </ol>
          )}
        </>
      )}

      {actionInfo !== null && <p className="runs-action-ok" role="status">{actionInfo}</p>}
      {actionWarning !== null && <p className="runs-note" role="alert">{actionWarning}</p>}
      {actionError !== null && <p className="runs-action-error" role="alert">{actionError}</p>}
    </section>
  );
}

function isNumericInput(field: WorkflowInput): boolean {
  const name = field.name.toLowerCase();
  return field.type === 'number' || /^(issue|run_id|runid|pr|pr_number|issue_number|run_number)$/.test(name) || /_id$/.test(name);
}

function runStateClass(run: RunRecord): string {
  if (isActiveRun(run.status)) return 'run-state-active';
  if (run.conclusion === 'success') return 'run-state-success';
  if (run.conclusion === 'failure' || run.conclusion === 'timed_out' || run.conclusion === 'startup_failure') {
    return 'run-state-failed';
  }
  if (run.conclusion === 'cancelled') return 'run-state-cancelled';
  return 'run-state-default';
}

function formatDate(value: string): string {
  return dateFormatter.format(new Date(value));
}
