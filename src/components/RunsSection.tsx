import { useCallback, useEffect, useRef, useState } from 'react';
import type { ChangeEvent, FormEvent } from 'react';
import {
  AUDIT_ISSUE_NUMBER,
  CORE_REPO,
  DISPATCHABLE_WORKFLOW_KEYS,
  FALLBACK_INPUT_SCHEMAS,
  RETRY_COMMENT_BODY,
  RUNS_HISTORY_LIMIT,
  WORKFLOW_NAMES,
  buildDispatchPayload,
  canRetryRun,
  cancelWorkflowRun,
  dispatchNeedsFallbackConfirmation,
  dispatchWorkflow,
  effectiveInputValues,
  fallbackSchemaWarning,
  isActiveRun,
  isWorkflowDispatchable,
  loadOperatorStatus,
  loadRunsHistory,
  loadWorkflowCatalog,
  loadWorkflowInputsSchema,
  nextSelectedKey,
  parseRetryableRunName,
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
  catalogErrors: string[];
  runs: RunRecord[];
  historyErrors: string[];
  operator: OperatorStatus;
  schemas: Partial<Record<DispatchableWorkflowKey, InputsSchemaResult>>;
}

interface RunsSectionProps {
  session: Session;
}

/**
 * Раздел «Прогоны»: история harness-workflow и ручные действия оператора
 * (dispatch/cancel/retry). Каждое действие пишет audit-запись в issue #15;
 * ошибки GitHub показываются явно и не затрагивают остальной дашборд.
 */
export function RunsSection({ session }: RunsSectionProps) {
  const [context, setContext] = useState<RunsContext | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [actionInfo, setActionInfo] = useState<string | null>(null);
  const [actionWarning, setActionWarning] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [formValues, setFormValues] = useState<FormValues>({});
  const [selectedKey, setSelectedKey] = useState<DispatchableWorkflowKey>('dispatch');
  const [fallbackConfirmed, setFallbackConfirmed] = useState(false);
  const controllerRef = useRef<AbortController | null>(null);

  const load = useCallback(
    async (signal: AbortSignal): Promise<void> => {
      setLoading(true);
      setLoadError(null);
      try {
        const [catalog, operator] = await Promise.all([
          loadWorkflowCatalog(session.accessToken, { signal }),
          loadOperatorStatus(session.accessToken, { signal }),
        ]);
        const [history, schemaEntries] = await Promise.all([
          loadRunsHistory(session.accessToken, catalog.workflows, { signal }),
          Promise.all(
            DISPATCHABLE_WORKFLOW_KEYS.map(async (key): Promise<[DispatchableWorkflowKey, InputsSchemaResult | null]> => {
              const resolved = catalog.workflows.find((workflow) => workflow.key === key);
              if (resolved === undefined) return [key, null];
              return [key, await loadWorkflowInputsSchema(session.accessToken, resolved, { signal })];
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
          catalogErrors: catalog.errors,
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
    [session.accessToken],
  );

  useEffect(() => {
    const controller = new AbortController();
    controllerRef.current = controller;
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  // Неактивный (disabled) workflow остаётся в истории, но не в форме запуска.
  const dispatchable = DISPATCHABLE_WORKFLOW_KEYS.map((key) => ({
    key,
    workflow: context?.workflows.find((item) => item.key === key) ?? null,
  })).filter(
    (entry): entry is { key: DispatchableWorkflowKey; workflow: ResolvedWorkflow } =>
      entry.workflow !== null && isWorkflowDispatchable(entry.workflow),
  );
  const dispatchableKeys = dispatchable.map((entry) => entry.key);
  const dispatchableSignature = dispatchableKeys.join(',');

  // Каталог перезагрузился: сбросить выбор на первый доступный workflow.
  useEffect(() => {
    const next = nextSelectedKey(dispatchableKeys, selectedKey);
    if (next !== null && next !== selectedKey) setSelectedKey(next);
  }, [dispatchableSignature, selectedKey]);

  useEffect(() => {
    setFallbackConfirmed(false);
  }, [selectedKey]);

  const schemaResult = context?.schemas[selectedKey] ?? null;
  const schema = schemaResult?.schema ?? FALLBACK_INPUT_SCHEMAS[selectedKey];
  const currentValues = formValues[selectedKey] ?? {};
  // UI и dispatch payload используют одно effective-значение: введённое или default.
  const effectiveValues = effectiveInputValues(schema, currentValues);
  const fallbackWarning = schemaResult === null ? null : fallbackSchemaWarning(selectedKey, schemaResult.source);
  const fallbackBlocked =
    schemaResult !== null && dispatchNeedsFallbackConfirmation(schemaResult.source) && !fallbackConfirmed;
  const selectedEntry = dispatchable.find((entry) => entry.key === selectedKey) ?? null;

  const handleRefresh = (): void => {
    if (busy !== null) return;
    controllerRef.current?.abort();
    const controller = new AbortController();
    controllerRef.current = controller;
    void load(controller.signal);
  };

  const setFieldValue = (event: ChangeEvent<HTMLInputElement | HTMLSelectElement>): void => {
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
    const entry = selectedEntry;
    if (entry === null) {
      setActionError('Workflow для запуска не найден в каталоге: нажмите «Обновить» и выберите доступный workflow.');
      return;
    }
    const busyKey = `dispatch:${selectedKey}`;
    setBusy(busyKey);
    setActionError(null);
    setActionInfo(null);
    setActionWarning(null);
    const payload = buildDispatchPayload(schema, effectiveValues);
    if (!payload.ok) {
      failAction(busyKey, payload.errors.join(' '));
      return;
    }
    const ref = context.operator.defaultBranch || 'main';
    const result = await dispatchWorkflow(session.accessToken, entry.workflow, ref, payload.inputs);
    if (!result.ok) {
      failAction(busyKey, result.message);
      return;
    }
    const issueNumber = Number(effectiveValues.issue ?? Number.NaN);
    await auditAndFinish(busyKey, result.detail, {
      actor: session.login,
      action: 'dispatch',
      workflow: entry.workflow.name,
      repo: entry.workflow.repo,
      runId: null,
      issue: Number.isInteger(issueNumber) && issueNumber > 0 ? issueNumber : null,
      target: effectiveValues.target ?? null,
      link: result.link,
      at: new Date().toISOString(),
    });
  };

  const handleCancel = async (run: RunRecord): Promise<void> => {
    if (busy !== null) return;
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
    const retry = parseRetryableRunName(run.displayTitle);
    if (retry === null) {
      setActionError(
        `У прогона ${run.id} нет строгого известного run-name с номером задачи: retry-комментарий некуда писать.`,
      );
      return;
    }
    const busyKey = `retry:${run.id}`;
    setBusy(busyKey);
    setActionError(null);
    setActionInfo(null);
    setActionWarning(null);
    const result = await postIssueComment(session.accessToken, retry.issue, RETRY_COMMENT_BODY);
    if (!result.ok) {
      failAction(busyKey, result.message);
      return;
    }
    await auditAndFinish(busyKey, `Retry отправлен: «${RETRY_COMMENT_BODY}» в #${retry.issue}.`, {
      actor: session.login,
      action: 'retry',
      workflow: run.workflowName,
      repo: run.repo,
      runId: run.id,
      issue: retry.issue,
      target: retry.target ?? run.target,
      link: result.link,
      at: new Date().toISOString(),
    });
  };

  const isOperator = context?.operator.isOperator === true;
  const runs = context?.runs ?? [];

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
        История последних {RUNS_HISTORY_LIMIT} прогонов{' '}
        <code>{WORKFLOW_NAMES.dispatch}</code>, <code>{WORKFLOW_NAMES.publish}</code> и{' '}
        <code>{WORKFLOW_NAMES.agent}</code>. Ручной запуск, отмена и retry выполняются
        существующими workflow и комментариями через ваш OAuth-токен; каждое действие
        фиксируется в{' '}
        <a href={AUDIT_ISSUE_URL} target="_blank" rel="noreferrer">
          audit-дневнике #{AUDIT_ISSUE_NUMBER}
        </a>.
      </p>

      {loading && <p className="runs-loading" role="status">Загружаем каталог workflow и историю прогонов…</p>}
      {loadError !== null && <p className="runs-action-error" role="alert">{loadError}</p>}

      {context !== null && !loading && (
        <>
          {context.catalogErrors.map((error) => (
            <p key={error} className="runs-action-error" role="alert">{error}</p>
          ))}
          {context.notes.map((note) => (
            <p key={note} className="runs-note">{note}</p>
          ))}
          {context.historyErrors.map((error) => (
            <p key={error} className="runs-action-error" role="alert">{error}</p>
          ))}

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
                {selectedEntry === null && (
                  <p className="runs-action-error" role="alert">
                    Workflow «{WORKFLOW_NAMES[selectedKey]}» недоступен: выберите другой workflow или нажмите «Обновить».
                  </p>
                )}
                {schema.map((field) => (
                  <label key={field.name} htmlFor={`runs-input-${field.name}`}>
                    {field.name}
                    {field.required ? ' *' : ''}
                    {field.type === 'boolean' ? (
                      <select
                        id={`runs-input-${field.name}`}
                        name={field.name}
                        value={effectiveValues[field.name] ?? 'false'}
                        onChange={setFieldValue}
                        disabled={busy !== null}
                      >
                        <option value="false">false</option>
                        <option value="true">true</option>
                      </select>
                    ) : field.type === 'choice' && (field.options?.length ?? 0) > 0 ? (
                      <select
                        id={`runs-input-${field.name}`}
                        name={field.name}
                        value={effectiveValues[field.name] ?? field.options![0]!}
                        onChange={setFieldValue}
                        disabled={busy !== null}
                      >
                        {field.options!.map((option) => (
                          <option key={option} value={option}>{option}</option>
                        ))}
                      </select>
                    ) : (
                      <input
                        id={`runs-input-${field.name}`}
                        name={field.name}
                        value={effectiveValues[field.name] ?? ''}
                        onChange={setFieldValue}
                        placeholder={field.defaultValue ?? undefined}
                        inputMode={isNumericInput(field) ? 'numeric' : undefined}
                        autoComplete="off"
                        spellCheck={false}
                        disabled={busy !== null}
                      />
                    )}
                    {field.required ? <span className="field-hint">обязательный input workflow</span> : <span className="field-hint">необязательный</span>}
                  </label>
                ))}
              </div>
              {fallbackWarning !== null && (
                <p className="runs-note" role="alert">{fallbackWarning}</p>
              )}
              {schemaResult !== null && dispatchNeedsFallbackConfirmation(schemaResult.source) && (
                <label className="runs-fallback-confirm">
                  <input
                    type="checkbox"
                    checked={fallbackConfirmed}
                    onChange={(event) => setFallbackConfirmed(event.target.checked)}
                    disabled={busy !== null}
                  />
                  Запустить по fallback-схеме inputs (может быть неполной)
                </label>
              )}
              <button type="submit" className="btn btn-primary" disabled={busy !== null || fallbackBlocked}>
                {busy === `dispatch:${selectedKey}` ? 'Запускаем…' : 'Запустить прогон'}
              </button>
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
                      {isActiveRun(run.status) && (
                        <button
                          type="button"
                          className="btn"
                          onClick={() => void handleCancel(run)}
                          disabled={busy !== null}
                        >
                          {busy === `cancel:${run.id}` ? 'Отменяем…' : 'Отменить'}
                        </button>
                      )}
                      {canRetryRun(run) && (
                        <button
                          type="button"
                          className="btn"
                          onClick={() => void handleRetry(run)}
                          disabled={busy !== null}
                        >
                          {busy === `retry:${run.id}`
                            ? 'Отправляем…'
                            : `Retry в #${parseRetryableRunName(run.displayTitle)?.issue ?? run.issue}`}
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
