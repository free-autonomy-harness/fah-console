import { useEffect, useRef, useState } from 'react';
import type { Session } from '../auth/types';
import { resolveOAuthConfig } from '../auth/appConfig';
import { WebFlowError } from '../auth/webFlow';
import { KEY_AUDIT_ISSUE_NUMBER, KEY_VAULT_REPO } from '../config';
import {
  ACTIONS_ADMIN_SCOPE,
  createKeyAuditComment,
  describeKeyAction,
  hasScope,
  isScopePermissionFailure,
  KEY_SLOTS_VARIABLE,
  loadKeyVaultState,
  MAX_KEY_SLOTS,
  MIN_KEY_SLOTS,
  parseSlotCount,
  performKeyAction,
  validateSecretName,
  validateSecretValue,
} from '../keyVault';
import { scopeList } from '../permissions';
import type {
  KeyActionInput,
  KeyActionResultSuccess,
  KeyAuditEntry,
  KeyVaultSnapshot,
  KeyVaultStateResult,
} from '../keyVault';
import { repositoryUrl } from '../dashboard';

interface KeyVaultPanelProps {
  session: Session;
  /** Запускает повторный вход с операторским scope (web flow; Device Flow — запасной вариант). */
  onOperatorReauth: () => void;
}

type LoadView =
  | { phase: 'loading' }
  | { phase: 'hidden' }
  | { phase: 'scope' }
  | { phase: 'ready'; snapshot: KeyVaultSnapshot }
  | { phase: 'error'; message: string };

type PendingAction =
  | { kind: 'add'; slot: number }
  | { kind: 'rotate'; secretName: string }
  | { kind: 'rename'; secretName: string }
  | { kind: 'delete'; secretName: string }
  | { kind: 'slots' };

type ResultView =
  | { phase: 'idle' }
  | { phase: 'busy' }
  | { phase: 'validation'; message: string }
  /** permission — GitHub ответил 403 (нет scope repo): форму не очищаем, предлагаем повторный вход. */
  | { phase: 'error'; message: string; permission?: boolean }
  | { phase: 'done'; result: KeyActionResultSuccess };

const dateFormatter = new Intl.DateTimeFormat('ru-RU', {
  dateStyle: 'medium',
  timeStyle: 'short',
});

/**
 * Время обновления для таблицы. Невалидный updated_at (битый ответ API)
 * не должен ронять рендер RangeError из Intl.format — показываем «неизвестно».
 */
export function formatUpdatedAt(updatedAt: string | null): string {
  if (updatedAt === null) return '—';
  const date = new Date(updatedAt);
  if (Number.isNaN(date.getTime())) return 'неизвестно';
  return dateFormatter.format(date);
}

export function KeyVaultPanel({ session, onOperatorReauth }: KeyVaultPanelProps) {
  const [load, setLoad] = useState<LoadView>({ phase: 'loading' });
  const [nonce, setNonce] = useState(0);
  const [pending, setPending] = useState<PendingAction | null>(null);
  const [toName, setToName] = useState('');
  const [slotsDraft, setSlotsDraft] = useState('');
  const [result, setResult] = useState<ResultView>({ phase: 'idle' });
  const [busy, setBusy] = useState(false);
  const [reauthError, setReauthError] = useState<string | null>(null);
  const secretInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    loadKeyVaultState(session.accessToken, session.login, { signal: controller.signal })
      .then((state) => {
        if (active) setLoad(toLoadView(state, session));
      })
      .catch(() => {
        if (active) setLoad({ phase: 'hidden' });
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [session, nonce]);

  function reload(): void {
    setNonce((current) => current + 1);
  }

  function handleOperatorReauth(): void {
    const config = resolveOAuthConfig();
    if (config === null || config.clientId.trim() === '') {
      setReauthError('OAuth-приложение не настроено: укажите client_id на странице входа.');
      return;
    }
    // Повторный вход идёт через web flow с расширенным scope (Device Flow —
    // только запасной вариант; App сам выбирает поток).
    try {
      onOperatorReauth();
    } catch (cause) {
      // Сбой запуска web flow показываем в блоке, а не роняем клик-обработчик.
      if (cause instanceof WebFlowError) {
        setReauthError(cause.message);
        return;
      }
      throw cause;
    }
  }

  function startAction(next: PendingAction): void {
    // Смена действия — это другой секрет/слот: незавершённое значение из
    // предыдущей формы не должно переноситься в новое подтверждение.
    if (pending !== null && secretInputRef.current) secretInputRef.current.value = '';
    setResult({ phase: 'idle' });
    setReauthError(null);
    if (next.kind === 'rename') setToName(next.secretName);
    if (next.kind === 'slots' && parseSlotCount(slotsDraft) === null) {
      // Черновик не затираем: если оператор уже ввёл корректное количество,
      // подтверждение должно показать именно его; иначе подставляем текущее.
      setSlotsDraft(snapshot === null || snapshot.slotCount === null ? '' : String(snapshot.slotCount));
    }
    setPending(next);
  }

  function cancelPending(): void {
    if (busy) return;
    setPending(null);
    if (secretInputRef.current) secretInputRef.current.value = '';
  }

  async function confirmPending(): Promise<void> {
    if (pending === null || busy) return;
    setReauthError(null);
    const rawValue = secretInputRef.current?.value ?? '';

    if (pending.kind === 'slots') {
      const count = parseSlotCount(slotsDraft);
      if (count === null) {
        setResult({
          phase: 'validation',
          message: `Количество слотов — целое число от ${MIN_KEY_SLOTS} до ${MAX_KEY_SLOTS}.`,
        });
        return;
      }
      await runAction({ kind: 'slots', count, previous: snapshot?.slotCount ?? null });
      return;
    }

    if (pending.kind === 'delete') {
      await runAction({ kind: 'delete', secretName: pending.secretName });
      return;
    }

    if (pending.kind === 'rename') {
      const nameError = validateSecretName(toName);
      if (nameError !== null) {
        setResult({ phase: 'validation', message: nameError });
        return;
      }
      const valueError = validateSecretValue(rawValue);
      if (valueError !== null) {
        setResult({ phase: 'validation', message: valueError });
        return;
      }
      await runAction({ kind: 'rename', fromName: pending.secretName, toName, value: rawValue });
      return;
    }

    const valueError = validateSecretValue(rawValue);
    if (valueError !== null) {
      setResult({ phase: 'validation', message: valueError });
      return;
    }
    await runAction(
      pending.kind === 'add'
        ? { kind: 'add', slot: pending.slot, value: rawValue }
        : { kind: 'rotate', secretName: pending.secretName, value: rawValue },
    );
  }

  async function runAction(input: KeyActionInput): Promise<void> {
    setBusy(true);
    setResult({ phase: 'busy' });
    let outcome: Awaited<ReturnType<typeof performKeyAction>>;
    try {
      outcome = await performKeyAction(session.accessToken, session.login, input);
    } catch (cause) {
      // Исключение (например, отмена сигнала) не должно оставлять форму
      // навсегда заблокированной: busy сбрасывается в finally.
      setResult({
        phase: 'error',
        message: cause instanceof Error && cause.message !== '' ? cause.message : 'Действие не выполнено.',
      });
      return;
    } finally {
      setBusy(false);
    }
    if (outcome.ok) {
      // Значение удаляется из DOM только после успешной записи; при сбое
      // без ухода со страницы форма и значение остаются для повторной попытки
      // (гарантии после web-редиректа повторного входа нет — страница перезагружается).
      if (secretInputRef.current) secretInputRef.current.value = '';
      setPending(null);
      setResult({ phase: 'done', result: outcome });
    } else {
      // 403 (нет scope repo): пока страница остаётся открытой, pending и поле
      // значения не сбрасываем. Сам повторный вход перезагрузит страницу.
      setResult({
        phase: 'error',
        message: outcome.message,
        permission: isScopePermissionFailure(outcome),
      });
    }
    reload();
  }

  async function retryAudit(entry: KeyAuditEntry): Promise<void> {
    if (busy) return;
    setBusy(true);
    let outcome: Awaited<ReturnType<typeof createKeyAuditComment>>;
    try {
      outcome = await createKeyAuditComment(session.accessToken, entry);
    } catch (cause) {
      const message = cause instanceof Error && cause.message !== '' ? cause.message : 'Не удалось создать audit-комментарий.';
      setResult((current) =>
        current.phase === 'done'
          ? {
              phase: 'done',
              result: { ...current.result, audit: { ok: false, message } },
            }
          : current,
      );
      return;
    } finally {
      setBusy(false);
    }
    if (!outcome.ok) {
      setResult((current) =>
        current.phase === 'done'
          ? {
              phase: 'done',
              result: { ...current.result, audit: { ok: false, message: outcome.message } },
            }
          : current,
      );
      return;
    }
    setResult((current) =>
      current.phase === 'done'
        ? {
            phase: 'done',
            result: {
              ...current.result,
              audit: { ok: true, commentUrl: outcome.commentUrl },
            },
          }
        : current,
    );
  }

  if (load.phase === 'loading' || load.phase === 'hidden') return null;

  if (load.phase === 'scope') {
    return (
      <section className="key-vault" aria-labelledby="key-vault-title">
        <p className="eyebrow">Оператор · GitHub Actions</p>
        <h3 id="key-vault-title">Ключи провайдера</h3>
        <p className="key-vault-note">
          У вас admin-доступ к <code>{KEY_VAULT_REPO}</code>, но GitHub отвечает 403 на
          Actions secrets/variables API: нужен классический scope <code>repo</code>,
          которого текущая OAuth-сессия не имеет. Повторный вход запросит{' '}
          <code>read:user public_repo repo</code> (<code>repo</code> — именно он открывает
          secrets/variables; <code>public_repo</code> оставлен для совместимости).
        </p>
        <ActualScopes scopes={session.scopes} />
        {reauthError !== null && <p className="field-error" role="alert">{reauthError}</p>}
        <button type="button" className="btn btn-primary" onClick={handleOperatorReauth}>
          Войти с правами оператора
        </button>
      </section>
    );
  }

  if (load.phase === 'error') {
    return (
      <section className="key-vault" aria-labelledby="key-vault-title">
        <p className="eyebrow">Оператор · GitHub Actions</p>
        <h3 id="key-vault-title">Ключи провайдера</h3>
        <div className="repository-error" role="alert">
          <p>{load.message}</p>
        </div>
        <button type="button" className="btn" onClick={reload}>Повторить</button>
      </section>
    );
  }

  const snapshot = load.snapshot;
  const effectiveSlotsLine = `${snapshot.effectiveSlots} ${
    snapshot.effectiveSlots === 1 ? 'слот' : 'слотов'
  }`;
  const slotsLine =
    snapshot.slotCount === null
      ? snapshot.slotCountRaw !== null
        ? `не задана (некорректное значение) → ${effectiveSlotsLine}`
        : `не задана → ${effectiveSlotsLine}`
      : String(snapshot.slotCount);
  const description =
    pending === null ? null : describePending(pending, snapshot, toName, slotsDraft, session.login);

  return (
    <section className="key-vault" aria-labelledby="key-vault-title">
      <div className="section-heading">
        <div>
          <p className="eyebrow">Оператор · GitHub Actions</p>
          <h3 id="key-vault-title">Ключи провайдера ({KEY_VAULT_REPO})</h3>
        </div>
        <button type="button" className="btn btn-link" onClick={reload} disabled={busy}>
          Обновить
        </button>
      </div>
      <p className="key-vault-note">
        Слоты секретов <code>…_1..N</code> (или одиночный ключ без номера) и переменная{' '}
        <code>{KEY_SLOTS_VARIABLE}</code>. GitHub не отдаёт значения секретов: доступен только
        статус «задан» и время обновления. Значения не показываются, не сохраняются и не
        попадают в логи; перед записью значение шифруется sealed box публичным ключом
        репозитория. Каждое изменение фиксируется audit-комментарием в дневнике{' '}
        <a
          href={repositoryUrl(KEY_VAULT_REPO) + `/issues/${KEY_AUDIT_ISSUE_NUMBER}`}
          target="_blank"
          rel="noreferrer"
        >
          #{KEY_AUDIT_ISSUE_NUMBER}
        </a>.
      </p>
      {snapshot.orgSecretsUnavailable && (
        <p className="key-vault-note">
          org secrets недоступны или прочитаны не полностью (нужен доступ к организации):
          org-ключи могут отсутствовать в таблице, repo-секреты показаны как есть.
        </p>
      )}
      {snapshot.orgSecretNamesAll.length > 0 && (
        <p className="key-vault-note">
          org-ключи провайдера ({snapshot.orgProviderSecretNames.length}) в таблице только
          отображаются: панель их не редактирует.
          {snapshot.orgSecretNamesAll.length > snapshot.orgProviderSecretNames.length && (
            <>
              {' '}Всего org-секретов: {snapshot.orgSecretNamesAll.length}; остальные не относятся
              к ключам провайдера и в таблицу не входят.
            </>
          )}
        </p>
      )}

      <table className="key-slot-table">
        <thead>
          <tr>
            <th scope="col">Слот</th>
            <th scope="col">Секрет</th>
            <th scope="col">Статус</th>
            <th scope="col">Обновлён</th>
            <th scope="col">Действия</th>
          </tr>
        </thead>
        <tbody>
          {snapshot.slots.map((slot) => (
            <SlotRow
              key={slot.secretName}
              meta={slot}
              busy={busy}
              onAdd={() => startAction({ kind: 'add', slot: slot.slot })}
              onRotate={() => startAction({ kind: 'rotate', secretName: slot.secretName })}
              onRename={() => startAction({ kind: 'rename', secretName: slot.secretName })}
              onDelete={() => startAction({ kind: 'delete', secretName: slot.secretName })}
            />
          ))}
          {snapshot.extraSecrets.map((meta) => (
            <SlotRow
              key={meta.name}
              meta={meta}
              busy={busy}
              onRotate={() => startAction({ kind: 'rotate', secretName: meta.name })}
              onRename={() => startAction({ kind: 'rename', secretName: meta.name })}
              onDelete={() => startAction({ kind: 'delete', secretName: meta.name })}
            />
          ))}
        </tbody>
      </table>

      <div className="key-slots-count">
        <label htmlFor="key-slots-count-input">
          Количество слотов ({MIN_KEY_SLOTS}–{MAX_KEY_SLOTS}) — переменная{' '}
          <code>{KEY_SLOTS_VARIABLE}</code>: сейчас {slotsLine}
          <input
            id="key-slots-count-input"
            name="slotsCount"
            value={slotsDraft}
            inputMode="numeric"
            autoComplete="off"
            onChange={(event) => setSlotsDraft(event.target.value)}
            disabled={busy}
          />
        </label>
        <button
          type="button"
          className="btn"
          disabled={busy}
          onClick={() => startAction({ kind: 'slots' })}
        >
          Изменить количество слотов
        </button>
      </div>

      {pending !== null && description !== null && (
        <div className="key-action-confirm">
          <h4>Подтвердите изменение — будет изменено:</h4>
          <p><strong>{description.headline}</strong></p>
          <ul>
            {description.lines.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
          {needsSecretValue(pending) && (
            <label htmlFor="key-secret-value">
              {pending.kind === 'rename' ? 'Значение для нового секрета' : 'Значение ключа'}
              <input
                id="key-secret-value"
                name="secretValue"
                type="password"
                ref={secretInputRef}
                autoComplete="new-password"
                spellCheck={false}
                disabled={busy}
              />
              <span className="field-hint">
                Поле очищается после успешной записи. При ошибке значение остаётся
                на этой странице; повторный вход перезагрузит её, и значение нужно
                ввести снова. Значение не попадает в состояние компонента,
                localStorage и логи — только в шифротекст запроса к GitHub.
              </span>
            </label>
          )}
          {pending.kind === 'rename' && (
            <label htmlFor="key-secret-new-name">
              Новое имя секрета
              <input
                id="key-secret-new-name"
                name="secretNewName"
                value={toName}
                autoComplete="off"
                spellCheck={false}
                onChange={(event) => setToName(event.target.value)}
                disabled={busy}
              />
            </label>
          )}
          {pending.kind === 'slots' && (
            <p className="field-hint">
              Значение переменной — целое число. Слоты вне нового количества остаются в GitHub
              как есть и остаются видны в таблице.
            </p>
          )}
          <div className="key-action-buttons">
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => void confirmPending()}
              disabled={busy}
            >
              {pending.kind === 'delete'
                ? 'Удалить ключ'
                : pending.kind === 'slots'
                  ? 'Записать количество слотов'
                  : 'Записать ключ'}
            </button>
            <button type="button" className="btn" onClick={cancelPending} disabled={busy}>
              Отмена
            </button>
          </div>
        </div>
      )}

      {result.phase === 'busy' && (
        <p className="repository-status" role="status">Выполняем запрос к GitHub…</p>
      )}
      {result.phase === 'validation' && (
        <p className="field-error" role="alert">{result.message}</p>
      )}
      {result.phase === 'error' && (
        <div className="repository-error" role="alert">
          <strong>Действие не выполнено.</strong>
          <p>{result.message}</p>
          {result.permission === true && (
            <>
              <ActualScopes scopes={session.scopes} />
              <p>
                Запись не выполнена. Пока вы не ушли со страницы, введённое значение
                остаётся в форме. Actions secrets/variables требуют классический scope{' '}
                <code>repo</code> — повторный вход перезагрузит страницу, поэтому после
                входа введите значение заново и повторите действие.
              </p>
              <button type="button" className="btn btn-primary" onClick={handleOperatorReauth}>
                Войти с правами оператора
              </button>
              {reauthError !== null && <p className="field-error" role="alert">{reauthError}</p>}
            </>
          )}
        </div>
      )}
      {result.phase === 'done' && (
        <DoneReport
          result={result.result}
          onRetryAudit={() => void retryAudit(result.result.auditEntry)}
        />
      )}
    </section>
  );
}

function needsSecretValue(pending: PendingAction): boolean {
  return pending.kind === 'add' || pending.kind === 'rotate' || pending.kind === 'rename';
}

/** Текст подтверждения из текущих черновиков; значение ключа сюда не входит. */
function describePending(
  pending: PendingAction,
  snapshot: KeyVaultSnapshot,
  toName: string,
  slotsDraft: string,
  actorLogin: string,
): { headline: string; lines: string[] } {
  switch (pending.kind) {
    case 'add':
      return describeKeyAction({ kind: 'add', slot: pending.slot, value: '' }, actorLogin);
    case 'rotate':
      return describeKeyAction(
        { kind: 'rotate', secretName: pending.secretName, value: '' },
        actorLogin,
      );
    case 'rename':
      return describeKeyAction(
        { kind: 'rename', fromName: pending.secretName, toName, value: '' },
        actorLogin,
      );
    case 'delete':
      return describeKeyAction({ kind: 'delete', secretName: pending.secretName }, actorLogin);
    case 'slots':
      return describeKeyAction(
        { kind: 'slots', count: parseSlotCount(slotsDraft) ?? 0, previous: snapshot.slotCount },
        actorLogin,
      );
  }
}

function SlotRow({
  meta,
  busy,
  onAdd,
  onRotate,
  onRename,
  onDelete,
}: {
  meta: KeyVaultSnapshot['slots'][number] | KeyVaultSnapshot['extraSecrets'][number];
  busy: boolean;
  onAdd?: () => void;
  onRotate: () => void;
  onRename: () => void;
  onDelete: () => void;
}) {
  const isSlotRow = 'slot' in meta && 'set' in meta;
  const set = isSlotRow ? meta.set : true;
  const source = isSlotRow ? meta.source : null;
  const name = isSlotRow ? meta.secretName : meta.name;
  return (
    <tr>
      <td>{isSlotRow ? meta.slot : '—'}</td>
      <td><code>{name}</code></td>
      <td>
        <span className={`key-slot-status ${set ? 'is-set' : 'is-unset'}`}>
          {set ? 'задан' : 'не задан'}
        </span>
        {source !== null && (
          <span className="key-slot-source">{source === 'org' ? 'org' : 'repo'}</span>
        )}
      </td>
      <td>{formatUpdatedAt(meta.updatedAt)}</td>
      <td className="key-slot-actions">
        {source === 'org' ? (
          <span className="key-slot-hint">org-ключ: только отображение</span>
        ) : (
          <>
            {isSlotRow && !set && onAdd !== undefined && (
              <button type="button" className="btn-link" onClick={onAdd} disabled={busy}>
                добавить
              </button>
            )}
            {set && (
              <>
                <button type="button" className="btn-link" onClick={onRotate} disabled={busy}>
                  ротировать
                </button>
                <button type="button" className="btn-link" onClick={onRename} disabled={busy}>
                  переименовать
                </button>
                <button type="button" className="btn-link" onClick={onDelete} disabled={busy}>
                  удалить
                </button>
              </>
            )}
          </>
        )}
      </td>
    </tr>
  );
}

function DoneReport({
  result,
  onRetryAudit,
}: {
  result: KeyActionResultSuccess;
  onRetryAudit: () => void;
}) {
  return (
    <div className={`repository-success ${result.complete ? '' : 'key-vault-partial'}`} role="status">
      <p>
        <strong>{result.message}</strong>
        {!result.complete && ' Выполнено частично.'}
      </p>
      <ul className="key-vault-steps">
        {result.steps.map((step) => (
          <li key={step.label}>
            {step.ok ? '✓' : '✗'} {step.label}
            {step.status !== undefined ? ` (HTTP ${step.status})` : ''}
          </li>
        ))}
      </ul>
      {result.audit.ok ? (
        <p>
          audit: <a href={result.audit.commentUrl} target="_blank" rel="noreferrer">
            комментарий в дневнике #{KEY_AUDIT_ISSUE_NUMBER} ↗
          </a>
        </p>
      ) : (
        <div className="key-vault-audit-warning" role="alert">
          <p>
            Изменение применено, но audit-комментарий в дневнике #{KEY_AUDIT_ISSUE_NUMBER} не
            создан: {result.audit.message}
          </p>
          <button type="button" className="btn" onClick={onRetryAudit}>
            Повторить создание audit
          </button>
        </div>
      )}
      <p className="repository-status-note">
        Статус слотов в таблице перечитан из GitHub как «задан/нет»; значение секрета GitHub API
        не отдаёт и в UI оно не показывается.
      </p>
    </div>
  );
}

/** Фактические scope текущей OAuth-сессии (как их выдаёт GitHub, через запятую/пробел). */
function ActualScopes({ scopes }: { scopes: string }) {
  const list = scopeList(scopes);
  return (
    <p className="key-vault-note">
      Фактические scope сессии:{' '}
      {list.length === 0
        ? 'GitHub не выдал ни одного scope'
        : list.map((scope) => (
            <code key={scope} className="permission-scope">
              {scope}
            </code>
          ))}
    </p>
  );
}

function toLoadView(state: KeyVaultStateResult, session: Session): LoadView {
  if (!state.ok) {
    if (state.isAdmin !== true) return { phase: 'hidden' };
    if (state.kind === 'permission' && !hasScope(session.scopes, ACTIONS_ADMIN_SCOPE)) {
      // Права на репозиторий подтверждены — дело в scope текущей сессии.
      return { phase: 'scope' };
    }
    return { phase: 'error', message: state.message };
  }
  if (!state.snapshot.isAdmin) return { phase: 'hidden' };
  if (!hasScope(session.scopes, ACTIONS_ADMIN_SCOPE)) return { phase: 'scope' };
  return { phase: 'ready', snapshot: state.snapshot };
}
