import { useState } from 'react';
import { BASE_PATH } from '../config';
import { loadOAuthConfig, saveOAuthConfig } from '../auth/appConfig';
import { bakedOAuthConfig } from '../auth/defaultOAuthConfig';
import { OAUTH_SCOPE } from '../auth/oauth';
import { startWebFlowLogin, WebFlowError } from '../auth/webFlow';
import type { OAuthAppConfig } from '../auth/types';

interface LoginPageProps {
  /** Вернуться к гостевому просмотру консоли без входа. */
  onBack?: () => void;
}

export function LoginPage({ onBack }: LoginPageProps) {
  const [stored] = useState(() => loadOAuthConfig());
  const [baked] = useState(() => bakedOAuthConfig());
  // Эффективная конфигурация: локальное переопределение из localStorage,
  // иначе — зашитая в бандл деплоя публичная конфигурация, иначе null.
  const effective = stored ?? baked;
  const [clientId, setClientId] = useState(() => effective?.clientId ?? '');
  const [exchangeUrl, setExchangeUrl] = useState(() => effective?.exchangeUrl ?? '');
  const [saved, setSaved] = useState(() => stored !== null);
  const [editing, setEditing] = useState(() => effective === null);
  const [loginError, setLoginError] = useState<string | null>(null);

  const clientReady = clientId.trim() !== '';
  // Web flow требует оба публичных значения: client_id приложения и адрес
  // серверного обменного endpoint (client_secret в браузере не хранится).
  const ready = clientReady && exchangeUrl.trim() !== '';
  const bakedActive = baked !== null && stored === null;

  const handleSave = (): void => {
    if (!clientReady) return;
    const next: OAuthAppConfig = { clientId: clientId.trim(), exchangeUrl: exchangeUrl.trim() };
    saveOAuthConfig(next);
    setClientId(next.clientId);
    setExchangeUrl(next.exchangeUrl ?? '');
    setSaved(true);
    setEditing(false);
  };

  const handleLogin = (): void => {
    if (!ready) return;
    const config: OAuthAppConfig = { clientId: clientId.trim(), exchangeUrl: exchangeUrl.trim() };
    // Локальное переопределение сохраняем только если оно отличается от
    // зашитой конфигурации: повторный вход через зашитые настройки не должен
    // плодить записи в localStorage.
    const matchesBaked =
      baked !== null &&
      config.clientId === baked.clientId &&
      config.exchangeUrl === (baked.exchangeUrl ?? '');
    if (!matchesBaked) {
      saveOAuthConfig(config);
    }
    try {
      const started = startWebFlowLogin(config);
      if (!started.ok) {
        setLoginError(started.error.message);
        return;
      }
    } catch (cause) {
      // Сбой запуска web flow показываем на странице входа, а не роняем обработчик.
      if (cause instanceof WebFlowError) {
        setLoginError(cause.message);
        return;
      }
      throw cause;
    }
    setLoginError(null);
  };

  return (
    <main className="login">
      {onBack !== undefined && (
        <p className="login-back">
          <button type="button" className="btn-link" onClick={onBack}>
            ← Вернуться к консоли (гостевой режим)
          </button>
        </p>
      )}
      <img
        className="login-logo"
        src={`${BASE_PATH}logo.png`}
        onError={(event) => {
          event.currentTarget.onerror = null;
          event.currentTarget.src = `${BASE_PATH}logo.svg`;
        }}
        alt=""
        width={64}
        height={64}
      />
      <h1>Вход в консоль</h1>
      <p className="login-lead">
        Вход через GitHub без паролей: консоль перенаправит вас на
        github.com/login/oauth/authorize, GitHub вернёт одноразовый code, а серверный обменный
        endpoint (единственный, у кого есть client_secret) обменяет его на сессию. Сессия
        привязывается к неизменяемому GitHub user id.
      </p>
      <button type="button" className="btn btn-primary" onClick={handleLogin} disabled={!ready}>
        Войти через GitHub
      </button>
      {loginError !== null && <p className="field-error" role="alert">{loginError}</p>}
      {!ready && (
        <p className="login-hint">
          Вход не настроен: оператору нужно зашить публичные client_id и адрес обменного endpoint
          в сборку (src/auth/defaultOAuthConfig.ts) или ввести их ниже один раз для этого браузера.
          Client secret в браузере не вводится, не хранится и никуда не отправляется.
        </p>
      )}
      {ready && bakedActive && (
        <p className="login-hint">
          OAuth-приложение настроено в сборке деплоя. Вход выполняется через Authorization Code
          Flow; дополнительных настроек на этом устройстве не требуется.
        </p>
      )}

      {editing ? (
        <section className="oauth-config">
          <h2>Настройка OAuth-приложения</h2>
          <p>
            Приложение <code>fah-console</code>: GitHub → Settings → Developer settings → OAuth
            Apps → fah-console. Client ID публичный; Callback URL приложения должен совпадать с
            адресом этой страницы. Client secret вводится только в настройках обменного endpoint
            на сервере. Эти значения сохраняются в этом браузере и имеют приоритет над зашитыми
            в сборку; чтобы вернуться к зашитым, очистите хранилище сайта.
          </p>
          <label>
            GitHub client_id
            <input
              value={clientId}
              onChange={(event) => setClientId(event.target.value)}
              placeholder="идентификатор OAuth App, Например Iv23li…"
              autoComplete="off"
              spellCheck={false}
            />
          </label>
          <label>
            Адрес обменного endpoint (token exchange)
            <input
              value={exchangeUrl}
              onChange={(event) => setExchangeUrl(event.target.value)}
              placeholder="https://адрес-обменного-endpoint/token"
              autoComplete="off"
              spellCheck={false}
            />
          </label>
          <p>
            Обменный endpoint принимает POST с code и redirect_uri, а GitHub отдаёт ему access
            token только вместе с client_secret. Референсная реализация —{' '}
            <code>oauth_exchange_server.py</code> в корне репозитория.
          </p>
          <button type="button" className="btn" onClick={handleSave} disabled={!clientReady}>
            Сохранить
          </button>
          {saved && (
            <p className="login-hint">
              Прошлые настройки были сохранены в этом браузере и будут перезаписаны. Вход выполняется
              через Authorization Code Flow: Device Flow остаётся только запасным вариантом
              повторного входа оператора, когда web flow недоступен.
            </p>
          )}
          {baked !== null && (
            <button type="button" className="btn-link" onClick={() => setEditing(false)}>
              Скрыть настройки
            </button>
          )}
        </section>
      ) : (
        <p className="login-hint">
          <button type="button" className="btn-link" onClick={() => setEditing(true)}>
            {baked !== null ? 'Переопределить OAuth-настройки локально' : 'Изменить OAuth-настройки'}
          </button>
          {' · '}scope: <code>{OAUTH_SCOPE}</code>
          {' · '}вход через Authorization Code Flow
        </p>
      )}
    </main>
  );
}
