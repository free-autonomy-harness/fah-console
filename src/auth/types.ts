/** Сессия пользователя консоли. Привязана к неизменяемому GitHub user id. */
export interface Session {
  /** Неизменяемый числовой идентификатор GitHub-пользователя (ключ данных). */
  userId: number;
  /** Текущий логин — может измениться, ключом данных не является. */
  login: string;
  name: string | null;
  avatarUrl: string | null;
  /** OAuth access token; хранится только в этом браузере. */
  accessToken: string;
  /** Scope, выданные GitHub (например, "read:user"). */
  scopes: string;
  /** ISO-время создания сессии. */
  createdAt: string;
}

/**
 * Публичная конфигурация OAuth-приложения; секретов здесь нет и быть не должно.
 * Вход выполняется через GitHub Device Flow: нужен только client_id,
 * client_secret и exchange-прокси не участвуют вовсе.
 */
export interface OAuthAppConfig {
  /** Client ID GitHub OAuth App — публичное значение. */
  clientId: string;
}

export interface OAuthError {
  code:
    | /** OAuth-приложение не настроено (нет client_id). */ 'config_missing'
    | /** Пользователь отклонил запрос на github.com. */ 'access_denied'
    | /** Код устройства истёк до подтверждения. */ 'device_code_expired'
    | /** Сбой запросов Device Flow (сеть, неожиданный ответ). */ 'device_flow_failed'
    | /** Профиль /user недоступен по полученному токену. */ 'profile_failed'
    | /** Вход отменён пользователем или размонтированием страницы. */ 'cancelled';
  message: string;
}

export type AuthResult =
  | { ok: true; session: Session }
  | { ok: false; error: OAuthError };
