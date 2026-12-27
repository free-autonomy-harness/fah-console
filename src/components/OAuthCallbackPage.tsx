import { useEffect, useRef, useState } from 'react';
import { BASE_PATH } from '../config';
import { defaultRedirectUri, parseOAuthCallback, runWebFlowCallback } from '../auth/webFlow';
import type { OAuthAppConfig, OAuthError, Session } from '../auth/types';

interface OAuthCallbackPageProps {
  /** Публичная конфигурация OAuth (client_id + адрес обменного endpoint). */
  config: OAuthAppConfig | null;
  onSuccess: (session: Session) => void;
}

/**
 * Экран завершения входа: приложение открыто с возвратом GitHub
 * (?code=…&state=…). state сверяется со значением, сохранённым при старте
 * входа, code обменивается на токен серверным обменным endpoint (client_secret
 * есть только у него), сессия создаётся по GitHub user id. Обмен выполняется
 * ровно один раз; одноразовый code убирается из URL сразу после разбора.
 * Размонтирование экрана прерывает обмен/запрос профиля через AbortSignal:
 * отменённый запрос — тихий возврат, а не ошибка входа.
 */
export function OAuthCallbackPage({ config, onSuccess }: OAuthCallbackPageProps) {
  const [error, setError] = useState<OAuthError | null>(null);
  // Строгий режим и повторные рендеры не должны отправлять одноразовый code
  // повторно: защита по ref, плюс code стирается из URL до обмена.
  const started = useRef(false);
  // Жив ли экран сейчас: после настоящего unmount результат обмена не должен
  // вызывать onSuccess/setError (StrictMode remount возвращает active=true).
  const active = useRef(false);
  const controllerRef = useRef<AbortController | null>(null);
  const abortTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    active.current = true;
    // StrictMode в dev выполняет mount → cleanup → mount синхронно до paint:
    // повторный запуск эффекта снимает отложенный abort и не рвёт одноразовый
    // обмен, начатый первым запуском (code уже нельзя отправить повторно).
    if (abortTimer.current !== null) {
      clearTimeout(abortTimer.current);
      abortTimer.current = null;
    }
    if (!started.current) {
      started.current = true;
      const params = parseOAuthCallback(window.location.search);
      if (window.history.replaceState !== undefined) {
        window.history.replaceState(null, '', BASE_PATH);
      }
      const controller = new AbortController();
      controllerRef.current = controller;
      void runWebFlowCallback(config, params, {
        redirectUri: defaultRedirectUri(),
        signal: controller.signal,
      }).then((result) => {
        // Отмена при unmount: обмен уже не нужен, ошибку не показываем.
        if (!active.current || controller.signal.aborted) return;
        if (result.ok) {
          onSuccess(result.session);
          return;
        }
        setError(result.error);
      })
      .catch((cause: unknown) => {
        // Внешняя отмена (unmount) пробрасывается из runWebFlowCallback как
        // AbortError — это тихий возврат, а не ошибка входа.
        if (!active.current || controller.signal.aborted) return;
        if (cause instanceof Error && cause.name === 'AbortError') return;
        setError({
          code: 'token_exchange_failed',
          message:
            cause instanceof Error && cause.message !== ''
              ? cause.message
              : 'Обмен code на токен не удался.',
        });
      });
    }
    return () => {
      active.current = false;
      const controller = controllerRef.current;
      if (controller === null) return;
      // Отмена откладывается на макрозадачу, чтобы StrictMode-remount успел её
      // снять; настоящий unmount прерывает обмен до завершения запросов.
      if (abortTimer.current !== null) clearTimeout(abortTimer.current);
      abortTimer.current = setTimeout(() => {
        abortTimer.current = null;
        controller.abort();
      }, 0);
    };
  }, [config, onSuccess]);

  const backToLogin = (): void => {
    window.location.replace(BASE_PATH);
  };

  if (error !== null) {
    return (
      <main className="device">
        <h1>Вход не выполнен</h1>
        <p className="error-text">{error.message}</p>
        <p>
          Код ошибки: <code>{error.code}</code>
        </p>
        <p className="login-hint">
          Одноразовый code действителен 10 минут и используется один раз — начните вход заново.
        </p>
        <button type="button" className="btn btn-primary" onClick={backToLogin}>
          Вернуться в консоль
        </button>
      </main>
    );
  }

  return (
    <main className="device">
      <h1>Завершаем вход через GitHub…</h1>
      <p>Обмениваем одноразовый code на сессию: это делает серверный обменный endpoint, а не браузер.</p>
    </main>
  );
}
