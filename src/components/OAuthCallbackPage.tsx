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
 */
export function OAuthCallbackPage({ config, onSuccess }: OAuthCallbackPageProps) {
  const [error, setError] = useState<OAuthError | null>(null);
  // Строгий режим и повторные рендеры не должны отправлять одноразовый code
  // повторно: защита по ref, плюс code стирается из URL до обмена.
  const started = useRef(false);

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    const params = parseOAuthCallback(window.location.search);
    if (window.history.replaceState !== undefined) {
      window.history.replaceState(null, '', BASE_PATH);
    }
    void runWebFlowCallback(config, params, { redirectUri: defaultRedirectUri() }).then((result) => {
      if (result.ok) {
        onSuccess(result.session);
        return;
      }
      setError(result.error);
    });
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
