import { useCallback, useEffect, useState } from 'react';
import { DeviceCodePage } from './components/DeviceCodePage';
import { ConsolePage } from './components/ConsolePage';
import { LoginPage } from './components/LoginPage';
import { loadOAuthConfig } from './auth/appConfig';
import { OAUTH_SCOPE, OPERATOR_OAUTH_SCOPE } from './auth/oauth';
import { useSession } from './auth/useSession';
import type { OAuthAppConfig, Session } from './auth/types';

type View =
  | { kind: 'loading' }
  | { kind: 'login' }
  | { kind: 'device'; config: OAuthAppConfig | null; scope: string; returnTo: 'login' | 'console' }
  | { kind: 'console' };

export function App() {
  const { session, signIn, signOut } = useSession();
  const [view, setView] = useState<View>({ kind: 'loading' });

  useEffect(() => {
    setView(session !== null ? { kind: 'console' } : { kind: 'login' });
    // Сессия читается один раз при монтировании; дальнейшие переходы — по входу/выходу.
  }, []);

  const handleDeviceSuccess = useCallback(
    (nextSession: Session): void => {
      signIn(nextSession);
      setView({ kind: 'console' });
    },
    [signIn],
  );

  const handleDeviceCancel = useCallback((): void => {
    setView((current) => {
      if (current.kind !== 'device') return current;
      // Возврат на экран, с которого начался вход; отмена не удаляет сессию.
      return current.returnTo === 'console' && session !== null
        ? { kind: 'console' }
        : { kind: 'login' };
    });
  }, [session]);

  const startLogin = useCallback((config: OAuthAppConfig): void => {
    setView({ kind: 'device', config, scope: OAUTH_SCOPE, returnTo: 'login' });
  }, []);

  const startOperatorReauth = useCallback((): void => {
    setView({
      kind: 'device',
      config: loadOAuthConfig(),
      scope: OPERATOR_OAUTH_SCOPE,
      returnTo: 'console',
    });
  }, []);

  const handleSignOut = (): void => {
    signOut();
    setView({ kind: 'login' });
  };

  if (view.kind === 'loading') {
    return (
      <main className="loading">
        <h1>Загрузка…</h1>
      </main>
    );
  }
  if (view.kind === 'device') {
    return (
      <DeviceCodePage
        config={view.config}
        scope={view.scope}
        onSuccess={handleDeviceSuccess}
        onCancel={handleDeviceCancel}
      />
    );
  }
  if (view.kind === 'login' || session === null) {
    return <LoginPage onLogin={startLogin} />;
  }
  return (
    <ConsolePage
      key={session.userId}
      session={session}
      onSignOut={handleSignOut}
      onOperatorReauth={startOperatorReauth}
    />
  );
}
