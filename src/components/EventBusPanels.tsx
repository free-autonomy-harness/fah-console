import { useCallback, useEffect, useState } from 'react';
import { EVENT_BUS_REFRESH_INTERVAL_MS, EVENT_FEED_LIMIT } from '../config';
import {
  fetchEventFeed,
  fetchModuleRegistry,
  latestEvents,
} from '../eventBus';
import type { BusEvent, BusFetchResult, BusModule } from '../eventBus';

const dateFormatter = new Intl.DateTimeFormat('ru-RU', {
  dateStyle: 'medium',
  timeStyle: 'short',
});

interface BusBlockState<T> {
  data: T | null;
  error: string | null;
  /** Число пропущенных парсером строк/записей: данные показаны с оговоркой. */
  skipped: number;
}

type BusState<T> = BusBlockState<T> & {
  /** Обновление вручную или по интервалу: блоки остаются на месте. */
  refreshing: boolean;
};

function initialState<T>(): BusState<T> {
  return { data: null, error: null, skipped: 0, refreshing: false };
}

/**
 * Блоки «События» и «Модули» из публичного хранилища шины (P8.1). Данные
 * общие для всех пользователей и не требуют OAuth-сессии. Каждый блок
 * изолирован: ошибка/пустой файл одного не влияет на другой и не ломает
 * страницу (403/404/сеть/malformed — явные состояния, не белый экран).
 */
export function EventBusPanels() {
  const [events, setEvents] = useState<BusState<BusEvent[]>>(initialState);
  const [modules, setModules] = useState<BusState<BusModule[]>>(initialState);
  const [reloadToken, setReloadToken] = useState(0);

  const refresh = useCallback(() => {
    setReloadToken((token) => token + 1);
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    let active = true;

    const load = async <T,>(
      current: BusState<T>,
      setState: (next: BusState<T>) => void,
      request: () => Promise<BusFetchResult<{ items: T; skipped: number }>>,
    ): Promise<void> => {
      const isReload = current.data !== null;
      if (isReload) setState({ ...current, refreshing: true });
      try {
        const result = await request();
        if (!active) return;
        if (result.ok) {
          setState({ data: result.value.items, error: null, skipped: result.value.skipped, refreshing: false });
        } else {
          // При сбое перечитывания сохраняем последние удачные данные.
          setState({
            data: current.data,
            error: result.message,
            skipped: 0,
            refreshing: false,
          });
        }
      } catch (cause) {
        if (!active || (cause instanceof Error && cause.name === 'AbortError')) return;
        setState({ data: current.data, error: 'Не удалось загрузить данные шины.', skipped: 0, refreshing: false });
      }
    };

    void load(events, setEvents, () =>
      fetchEventFeed({ signal: controller.signal }).then((result) =>
        result.ok
          ? { ok: true as const, value: { items: latestEvents(result.value.events, EVENT_FEED_LIMIT), skipped: result.value.malformedCount } }
          : result,
      ),
    );
    void load(modules, setModules, () =>
      fetchModuleRegistry({ signal: controller.signal }).then((result) =>
        result.ok
          ? {
              ok: true as const,
              value: { items: result.value.modules, skipped: result.value.malformedCount },
            }
          : result,
      ),
    );

    const interval = window.setInterval(refresh, EVENT_BUS_REFRESH_INTERVAL_MS);
    return () => {
      active = false;
      controller.abort();
      window.clearInterval(interval);
    };
    // Текущее состояние читается на старте эффекта: refresh и интервал
    // поднимают reloadToken, эффект перезапускается уже с свежим state.
  }, [reloadToken, refresh]);

  return (
    <section className="event-bus" aria-labelledby="event-bus-title">
      <div className="event-bus-head">
        <div>
          <p className="eyebrow">Хранилище шины · публичные данные</p>
          <h2 id="event-bus-title">События и модули FAH</h2>
          <p>
            Лента событий и реестр независимых модулей из event-bus; обновляются сами и по кнопке.
          </p>
        </div>
        <button
          type="button"
          className="btn"
          onClick={refresh}
          disabled={events.refreshing || modules.refreshing}
        >
          Обновить
        </button>
      </div>

      <div className="event-bus-grid">
        <div className="event-bus-card" aria-busy={events.data === null && events.error === null}>
          <h3>События</h3>
          {events.data === null && events.error === null && (
            <p className="bus-loading" role="status">
              Загружаем ленту событий из хранилища шины…
            </p>
          )}
          {events.error !== null && (
            <p className="bus-error" role="alert">
              {events.error}
            </p>
          )}
          {events.data !== null &&
            (events.data.length === 0 ? (
              <p className="empty-state">
                Шина пока не публиковала событий: хранилище пусто или событийный поток ещё не настроен.
              </p>
            ) : (
              <>
                {events.skipped > 0 && (
                  <p className="bus-note">
                    Пропущено некорректных строк ленты: {events.skipped}.
                  </p>
                )}
                <ul className="event-list">
                  {events.data.map((event) => (
                    <li key={event.id} className="event-item">
                      <div className="event-heading">
                        <span className={`bus-kind kind-${event.type.replace(/[^a-z0-9-]/gi, '')}`}>
                          {event.type}
                        </span>
                        {event.url !== null ? (
                          <a href={event.url} target="_blank" rel="noreferrer">
                            {event.title}
                          </a>
                        ) : (
                          <span className="event-title">{event.title}</span>
                        )}
                      </div>
                      {event.detail !== null && <p className="event-detail">{event.detail}</p>}
                      <div className="event-meta">
                        {event.receivedAt !== null && (
                          <time dateTime={event.receivedAt}>{dateFormatter.format(new Date(event.receivedAt))}</time>
                        )}
                        {event.source !== null && <span>источник: {event.source}</span>}
                      </div>
                    </li>
                  ))}
                </ul>
              </>
            ))}
        </div>

        <div className="event-bus-card" aria-busy={modules.data === null && modules.error === null}>
          <h3>Модули</h3>
          {modules.data === null && modules.error === null && (
            <p className="bus-loading" role="status">
              Загружаем реестр модулей из хранилища шины…
            </p>
          )}
          {modules.error !== null && (
            <p className="bus-error" role="alert">
              {modules.error}
            </p>
          )}
          {modules.data !== null &&
            (modules.data.length === 0 ? (
              <p className="empty-state">
                Реестр модулей пуст: модули ещё не зарегистрированы в шине.
              </p>
            ) : (
              <>
                {modules.skipped > 0 && (
                  <p className="bus-note">Пропущено некорректных записей реестра: {modules.skipped}.</p>
                )}
                <ul className="module-list">
                  {modules.data.map((module) => (
                    <li
                      key={module.name}
                      className={`module-item${module.enabled ? '' : ' is-disabled'}`}
                      data-enabled={String(module.enabled)}
                    >
                      <div className="module-heading">
                        <span className="module-name">{module.name}</span>
                        <span className={`bus-status ${module.enabled ? 'is-on' : 'is-off'}`}>
                          {module.enabled ? 'включён' : 'отключён'}
                        </span>
                      </div>
                      {module.kind !== null && <div className="module-kind">тип: {module.kind}</div>}
                      <div className="module-links">
                        {module.repoUrl !== null && (
                          <a href={module.repoUrl} target="_blank" rel="noreferrer">
                            репозиторий
                          </a>
                        )}
                        {module.readmeUrl !== null && (
                          <a href={module.readmeUrl} target="_blank" rel="noreferrer">
                            README
                          </a>
                        )}
                        {module.entrypointUrl !== null && (
                          <a href={module.entrypointUrl} target="_blank" rel="noreferrer">
                            entrypoint
                          </a>
                        )}
                        {module.healthcheckUrl !== null && (
                          <a href={module.healthcheckUrl} target="_blank" rel="noreferrer">
                            healthcheck ↗
                          </a>
                        )}
                        {module.healthcheck !== null && module.healthcheckUrl === null && (
                          <span className="module-healthcheck">{module.healthcheck}</span>
                        )}
                      </div>
                    </li>
                  ))}
                </ul>
              </>
            ))}
        </div>
      </div>
    </section>
  );
}
