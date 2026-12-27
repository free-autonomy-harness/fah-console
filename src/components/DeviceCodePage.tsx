import { useEffect, useRef, useState } from 'react';
import { DEVICE_FLOW_CORS_NOTE, runDeviceFlow } from '../auth/oauth';
import type { DeviceCodeInfo } from '../auth/oauth';
import type { OAuthAppConfig, OAuthError, Session } from '../auth/types';

interface DeviceCodePageProps {
  /** Публичная конфигурация OAuth (client_id); null/пустой даёт понятную ошибку. */
  config: OAuthAppConfig | null;
  scope: string;
  onSuccess: (session: Session) => void;
  onCancel: () => void;
}

/** Заметка о том, что Device Flow — только запасной вариант из-за CORS. */
function FallbackNote() {
  return (
    <p className="login-hint">
      Device Flow — запасной вариант входа. {DEVICE_FLOW_CORS_NOTE}{' '}
      Если вход не начинается, вернитесь на страницу входа и настройте обменный endpoint:
      основной вход пойдёт через серверный обменный endpoint.
    </p>
  );
}

/**
 * Экран Device Flow: показывает user_code от GitHub, опрашивает access token
 * и завершает вход. Поллинг останавливается при размонтировании экрана или
 * по кнопке «Отмена» — страница не продолжает ходить в сеть сама по себе.
 */
export function DeviceCodePage({ config, scope, onSuccess, onCancel }: DeviceCodePageProps) {
  const [device, setDevice] = useState<DeviceCodeInfo | null>(null);
  const [waiting, setWaiting] = useState(false);
  const [error, setError] = useState<OAuthError | null>(null);
  const [copied, setCopied] = useState(false);
  const copiedTimer = useRef<number | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    void runDeviceFlow(config, {
      scope,
      signal: controller.signal,
      onDeviceCode: (info) => {
        if (!active || controller.signal.aborted) return;
        setDevice(info);
        setWaiting(true);
      },
      isCancelled: () => !active || controller.signal.aborted,
    })
      .then((result) => {
        if (!active || controller.signal.aborted) return;
        if (result.ok) {
          onSuccess(result.session);
          return;
        }
        setError(result.error);
      })
      .catch((cause: unknown) => {
        // Отмена при unmount — тихий возврат, а не ошибка входа.
        if (!active || controller.signal.aborted) return;
        if (cause instanceof Error && cause.name === 'AbortError') return;
        setError({
          code: 'device_flow_failed',
          message:
            cause instanceof Error && cause.message !== ''
              ? cause.message
              : 'Не удалось выполнить вход через Device Flow.',
        });
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [config, scope, onSuccess]);

  useEffect(() => {
    return () => {
      if (copiedTimer.current !== null) window.clearTimeout(copiedTimer.current);
    };
  }, []);

  const copyUserCode = async (): Promise<void> => {
    if (device === null) return;
    try {
      await navigator.clipboard.writeText(device.userCode);
      setCopied(true);
      if (copiedTimer.current !== null) window.clearTimeout(copiedTimer.current);
      copiedTimer.current = window.setTimeout(() => setCopied(false), 2500);
    } catch {
      // Clipboard недоступен (например, без HTTPS) — код и так виден на экране.
      setCopied(false);
    }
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
          Можно начать вход заново: код устройства одноразовый, новый код не связан со старым.
        </p>
        <FallbackNote />
        <button type="button" className="btn btn-primary" onClick={onCancel}>
          Вернуться в консоль
        </button>
      </main>
    );
  }

  if (device === null) {
    return (
      <main className="device">
        <h1>Запрашиваем код устройства…</h1>
        <p>Обращаемся к github.com/login/device/code за одноразовым кодом входа.</p>
        <FallbackNote />
        <button type="button" className="btn" onClick={onCancel}>
          Отмена
        </button>
      </main>
    );
  }

  return (
    <main className="device">
      <h1>Подтвердите вход на GitHub</h1>
      <ol className="device-steps">
        <li>
          Откройте{' '}
          <a href={device.verificationUri} target="_blank" rel="noreferrer">
            {device.verificationUri}
          </a>{' '}
          и войдите, если ещё не вошли.
          {device.verificationUriComplete !== null && (
            <>
              {' '}
              Или откройте{' '}
              <a href={device.verificationUriComplete} target="_blank" rel="noreferrer">
                прямую ссылку — код подставлен автоматически
              </a>
              .
            </>
          )}
        </li>
        <li>
          Введите одноразовый код:{' '}
          <code className="device-user-code">{device.userCode}</code>
          <button type="button" className="btn-link device-copy" onClick={() => void copyUserCode()}>
            {copied ? 'Скопировано' : 'Копировать код'}
          </button>
        </li>
        <li>Разрешите доступ приложению fah-console — консоль завершит вход сама.</li>
      </ol>
      <p className="device-status" role="status" aria-live="polite">
        {waiting ? 'Ожидаем подтверждение на github.com…' : 'Получаем код устройства…'}
      </p>
      <FallbackNote />
      <button type="button" className="btn" onClick={onCancel}>
        Отмена
      </button>
    </main>
  );
}
