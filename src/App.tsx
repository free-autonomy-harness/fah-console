import { useCallback, useEffect, useState } from 'react';
import { DeviceCodePage } from './components/DeviceCodePage';
import { OAuthCallbackPage } from './components/OAuthCallbackPage';
import { ConsolePage } from './components/ConsolePage';
import { LoginPage } from './components/LoginPage';
import { resolveOAuthConfig } from './auth/appConfig';
import { OPERATOR_OAUTH_SCOPE } from './auth/oauth';
import { chooseLoginFlow } from './auth/loginFlow';
import { parseOAuthCallback, startWebFlowLogin, WebFlowError } from './auth/webFlow';
import { useSession } from './auth/useSession';
import type { OAuthAppConfig, Session } from './auth/types';

type View =
  /**
   * Консоль открыта всегда и по умолчанию: без сессии — гостевой режим с
   * публичными данными, после входа — та же страница с операторскими
   * возможностями. Отдельная «страница входа» — только по явному запросу.
   */
  | { kind: 'console' }
  /** Страница входа по явному запросу гостя («Войти через GitHub»). */
  | { kind: 'login' }
  /** Возврат из GitHub с ?code=…&state=…: завершение Authorization Code Flow. */
  | { kind: 'callback'; config: OAuthAppConfig | null }
  /** Запасной повторный вход оператора через Device Flow (scope с repo). */
  | { kind: 'device'; config: OAuthAppConfig | null; scope: string };

export function App() {
  const { session, signIn, signOut } = useSession();
  const [view, setView] = useState<View>({ kind: 'console' });

  useEffect(() => {
    // Возврат из GitHub продолжает вход даже при активной сессии: повторный
    // вход (например, смена аккаунта) заменяет сессию целиком.
    if (parseOAuthCallback(window.location.search).kind !== 'none') {
      setView({ kind: 'callback', config: resolveOAuthConfig() });
      return;
    }
    // По умолчанию — консоль: с сессией операторская, без — гостевая.
    // Страница входа открывается только по явному действию пользователя.
    setView((current) =>
      current.kind === 'login' || current.kind === 'device' ? current : { kind: 'console' },
    );
    // Сессия читается один раз при монтировании; дальнейшие переходы — по входу/выходу.
  }, [session]);

  const handleCallbackSuccess = useCallback(
    (nextSession: Session): void => {
      signIn(nextSession);
      setView({ kind: 'console' });
    },
    [signIn],
  );

  const handleDeviceCancel = useCallback((): void => {
    // Device Flow остался только запасным вариантом повторного входа оператора:
    // он начинается из консоли, поэтому отмена возвращает в гостевой/свою консоль.
    setView({ kind: 'console' });
  }, []);

  const startLogin = useCallback((): void => {
    setView({ kind: 'login' });
  }, []);

  const startOperatorReauth = useCallback((): void => {
    const config = resolveOAuthConfig();
    // Основной путь — web flow через серверный обменный endpoint: браузер
    // редиректится на github.com/login/oauth/authorize с операторским scope
    // (read:user public_repo repo). Device Flow — только явный запасной вариант:
    // браузерные запросы к github.com/login/device/code падают с «Failed to fetch» (CORS).
    if (chooseLoginFlow(config) === 'web' && config !== null) {
      try {
        const started = startWebFlowLogin(config, { scope: OPERATOR_OAUTH_SCOPE });
        if (started.ok) return;
      } catch (cause) {
        // WebFlowError запуска не должен ронять click-handler: деградируем
        // в запасной Device Flow ниже, а не показываем белую страницу.
        if (!(cause instanceof WebFlowError)) throw cause;
      }
    }
    setView({ kind: 'device', config, scope: OPERATOR_OAUTH_SCOPE });
  }, []);

  const handleSignOut = useCallback((): void => {
    signOut();
    // После выхода — гостевая консоль, а не страница входа.
    setView({ kind: 'console' });
  }, [signOut]);

  if (view.kind === 'callback') {
    return <OAuthCallbackPage config={view.config} onSuccess={handleCallbackSuccess} />;
  }
  if (view.kind === 'device') {
    return (
      <DeviceCodePage
        config={view.config}
        scope={view.scope}
        onSuccess={handleCallbackSuccess}
        onCancel={handleDeviceCancel}
      />
    );
  }
  if (view.kind === 'login') {
    // Гость может передумать и вернуться к публичному просмотру без входа.
    return <LoginPage onBack={() => setView({ kind: 'console' })} />;
  }
  return (
    <ConsolePage
      key={session?.userId ?? 'guest'}
      session={session}
      onSignOut={handleSignOut}
      onSignIn={startLogin}
      onOperatorReauth={startOperatorReauth}
    />
  );
}
