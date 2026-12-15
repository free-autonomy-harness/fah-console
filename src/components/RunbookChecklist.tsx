import { useCallback, useEffect, useMemo, useState } from 'react';
import type { Session } from '../auth/types';
import { KEY_VAULT_REPO, RUNBOOK_REPO } from '../config';
import type { RunbookItem, RunbookStatusKind, RunbookViewerContext } from '../runbook';
import { loadRunbook, loadRunbookViewerContext, repositorySecretsUrl, runbookBlobUrl } from '../runbook';
import { RunbookMarksStore } from '../runbookMarks';
import type { RunbookMarks } from '../runbookMarks';

interface RunbookChecklistProps {
  session: Session;
}

type View =
  | { phase: 'loading' }
  | { phase: 'error'; message: string }
  | { phase: 'ready'; items: RunbookItem[]; path: string };

const STATUS_LABEL: Record<RunbookStatusKind, string> = {
  done: 'сделано',
  open: 'актуально',
  unknown: 'статус не ясен',
};

export function RunbookChecklist({ session }: RunbookChecklistProps) {
  const [view, setView] = useState<View>({ phase: 'loading' });
  const [nonce, setNonce] = useState(0);
  const [viewer, setViewer] = useState<RunbookViewerContext>({ isAdmin: null, secretNames: null });
  const marksStore = useMemo(() => new RunbookMarksStore(), []);
  const [marks, setMarks] = useState<RunbookMarks>(() => marksStore.list(session.userId));

  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    setView({ phase: 'loading' });
    loadRunbook(session.accessToken, { signal: controller.signal })
      .then((result) => {
        if (active) setView({ phase: 'ready', items: result.items, path: result.path });
      })
      .catch((cause: unknown) => {
        if (!active || (cause instanceof Error && cause.name === 'AbortError')) return;
        setView({
          phase: 'error',
          message:
            cause instanceof Error
              ? cause.message
              : 'Не удалось загрузить чек-лист ручных шагов из operator-runbook.',
        });
      });
    loadRunbookViewerContext(session.accessToken, { signal: controller.signal })
      .then((context) => {
        if (active) setViewer(context);
      })
      .catch(() => {
        if (active) setViewer({ isAdmin: null, secretNames: null });
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [session.accessToken, nonce]);

  const toggleMark = useCallback(
    (item: RunbookItem, done: boolean): void => {
      marksStore.set(session.userId, item.id, done ? 'done' : 'open');
      setMarks(marksStore.list(session.userId));
    },
    [marksStore, session.userId],
  );

  const isDone = useCallback(
    (item: RunbookItem): boolean => {
      const mark = marks[item.id];
      if (mark === 'done') return true;
      if (mark === 'open') return false;
      return item.statusKind === 'done';
    },
    [marks],
  );

  const reload = (): void => setNonce((current) => current + 1);

  return (
    <section className="runbook" aria-labelledby="runbook-title" aria-busy={view.phase === 'loading'}>
      <div className="section-heading">
        <div>
          <p className="eyebrow">P6 · только чтение</p>
          <h3 id="runbook-title">Что остаётся руками</h3>
        </div>
        <button type="button" className="btn btn-link" onClick={reload}>
          Обновить
        </button>
      </div>
      <p className="runbook-note">
        Живой чек-лист из <code>operator-runbook.md</code> в репозитории <code>{RUNBOOK_REPO}</code> —
        без копии в консоли. Отметки «выполнено» сохраняются только локально у вашего профиля
        (@{session.login}, user id {session.userId}) и никуда не отправляются.
      </p>

      {view.phase === 'loading' && (
        <p className="dashboard-loading" role="status">Загружаем ручные шаги из runbook…</p>
      )}

      {view.phase === 'error' && (
        <div className="repository-error" role="alert">
          <p>{view.message}</p>
        </div>
      )}

      {view.phase === 'ready' && (
        <RunbookList
          items={view.items}
          path={view.path}
          viewer={viewer}
          marks={marks}
          isDone={isDone}
          onToggle={toggleMark}
        />
      )}
    </section>
  );
}

interface RunbookListProps {
  items: RunbookItem[];
  path: string;
  viewer: RunbookViewerContext;
  marks: RunbookMarks;
  isDone: (item: RunbookItem) => boolean;
  onToggle: (item: RunbookItem, done: boolean) => void;
}

function RunbookList({ items, path, viewer, isDone, onToggle }: RunbookListProps) {
  const open = items.filter((item) => !isDone(item));
  const done = items.filter((item) => isDone(item));
  return (
    <div className="runbook-body">
      <p className="runbook-source">
        Источник: <code>{path}</code> · актуальных пунктов: {open.length} из {items.length}
        {viewer.isAdmin === true &&
          ` · вы оператор (admin): права проверены в репозитории секретов ${KEY_VAULT_REPO}`}
        {viewer.isAdmin === false &&
          ` · у вас нет admin-доступа к репозиторию секретов ${KEY_VAULT_REPO}: только чтение`}
      </p>
      {open.length === 0 ? (
        <p className="empty-state">Все ручные шаги отмечены выполненными.</p>
      ) : (
        <ul className="runbook-list">
          {open.map((item) => (
            <RunbookRow
              key={item.id}
              item={item}
              path={path}
              viewer={viewer}
              done={false}
              onToggle={onToggle}
            />
          ))}
        </ul>
      )}
      {done.length > 0 && (
        <details className="runbook-done">
          <summary>Выполненные ({done.length})</summary>
          <ul className="runbook-list">
            {done.map((item) => (
              <RunbookRow
                key={item.id}
                item={item}
                path={path}
                viewer={viewer}
                done={true}
                onToggle={onToggle}
              />
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}

interface RunbookRowProps {
  item: RunbookItem;
  path: string;
  viewer: RunbookViewerContext;
  done: boolean;
  onToggle: (item: RunbookItem, done: boolean) => void;
}

function RunbookRow({ item, path, viewer, done, onToggle }: RunbookRowProps) {
  const needsYou =
    !done && viewer.isAdmin === true && (item.secrets.length > 0 || item.statusKind === 'open');
  return (
    <li className={`runbook-item ${done ? 'is-done' : ''}`}>
      <label className="runbook-check">
        <input
          type="checkbox"
          checked={done}
          onChange={(event) => onToggle(item, event.target.checked)}
          aria-label={`отметить выполненным: ${item.action}`}
        />
        <span className="runbook-action">{item.action}</span>
      </label>
      <div className="runbook-badges">
        <span className={`runbook-status status-${item.statusKind}`}>{STATUS_LABEL[item.statusKind]}</span>
        {needsYou && <span className="runbook-badge-you">нужен вам (оператор)</span>}
        {!done && viewer.isAdmin === false && item.statusKind !== 'done' && (
          <span className="runbook-badge-operator">шаг оператора</span>
        )}
        {item.secrets.map((name) => (
          <span key={name} className="runbook-secret" title="Статус секрета в репозитории (имя, не значение)">
            <code>{name}</code>{' '}
            {viewer.secretNames === null
              ? 'статус неизвестен'
              : viewer.secretNames.has(name)
                ? 'задан в репозитории'
                : 'нет в репозитории'}
          </span>
        ))}
      </div>
      <details className="runbook-detail">
        <summary>когда · почему руками · инструкция · статус</summary>
        <dl>
          <dt>Когда</dt>
          <dd>{item.when || '—'}</dd>
          <dt>Почему руками</dt>
          <dd>{item.why || '—'}</dd>
          <dt>Инструкция</dt>
          <dd>{item.instruction || '—'}</dd>
          <dt>Статус в runbook</dt>
          <dd>{item.status || '—'}</dd>
        </dl>
      </details>
      <div className="runbook-links">
        <a href={runbookBlobUrl(RUNBOOK_REPO, path, item.line)} target="_blank" rel="noreferrer">
          runbook · строка {item.line} ↗
        </a>
        {item.secrets.length > 0 && (
          <a href={repositorySecretsUrl(KEY_VAULT_REPO)} target="_blank" rel="noreferrer">
            секреты в GitHub ↗
          </a>
        )}
      </div>
    </li>
  );
}
