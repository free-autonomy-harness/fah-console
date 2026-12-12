import { useState } from 'react';
import { loadOAuthConfig, saveOAuthConfig } from '../auth/appConfig';
import { OAUTH_SCOPE } from '../auth/oauth';
import type { OAuthAppConfig } from '../auth/types';

interface LoginPageProps {
  /** Открывает Device Flow: запрос кода устройства и показ user_code. */
  onLogin: (config: OAuthAppConfig) => void;
}

export function LoginPage({ onLogin }: LoginPageProps) {
  const [stored] = useState(() => loadOAuthConfig());
  const [clientId, setClientId] = useState(() => stored?.clientId ?? '');
  const [saved] = useState(() => stored !== null);
  const [editing, setEditing] = useState(() => stored === null || stored.clientId.trim() === '');

  const ready = clientId.trim() !== '';

  const handleSave = (): void => {
    if (!ready) return;
    const next: OAuthAppConfig = { clientId: clientId.trim() };
    saveOAuthConfig(next);
    setClientId(next.clientId);
    setEditing(false);
  };

  const handleLogin = (): void => {
    if (!ready) return;
    onLogin({ clientId: clientId.trim() });
  };

  return (
    <main className="login">
      <h1>Вход в консоль</h1>
      <p className="login-lead">
        Вход через GitHub Device Flow: без паролей и без client_secret в браузере. GitHub покажет
        одноразовый код — введите его на github.com/login/device, и консоль сама получит сессию.
      </p>
      <button type="button" className="btn btn-primary" onClick={handleLogin} disabled={!ready}>
        Войти через GitHub
      </button>
      {!ready && (
        <p className="login-hint">
          Кнопка станет активной после настройки OAuth-приложения. Нужен только client_id:
          exchange-прокси и client_secret Device Flow не требуются.
        </p>
      )}

      {editing ? (
        <section className="oauth-config">
          <h2>Настройка OAuth-приложения</h2>
          <p>
            Приложение <code>fah-console</code>: GitHub → Settings → Developer settings → OAuth
            Apps → fah-console. Client ID публичный, вводить client_secret никуда не нужно:
            во frontend он не хранится и не передаётся.
          </p>
          <label>
            GitHub client_id
            <input
              value={clientId}
              onChange={(event) => setClientId(event.target.value)}
              placeholder="Ov23li..."
              autoComplete="off"
              spellCheck={false}
            />
          </label>
          <p>
            Callback URL для Device Flow не используется; в настройках приложения достаточно
            включить Device Flow. Access token получается поллингом с этим устройства.
          </p>
          <button type="button" className="btn" onClick={handleSave} disabled={!ready}>
            Сохранить
          </button>
          {saved && (
            <p className="login-hint">
              Прошлые настройки были сохранены в этом браузере и будут перезаписаны. Ранее
              настроенный exchange-прокси больше не нужен: сохраняется только client_id.
            </p>
          )}
        </section>
      ) : (
        <p className="login-hint">
          <button type="button" className="btn-link" onClick={() => setEditing(true)}>
            Изменить OAuth-настройки
          </button>
          {' · '}scope: <code>{OAUTH_SCOPE}</code>
          {' · '}вход через Device Flow
        </p>
      )}
    </main>
  );
}
