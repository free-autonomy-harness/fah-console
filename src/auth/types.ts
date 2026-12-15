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
 * Вход выполняется через GitHub Authorization Code Flow (web flow): client_id
 * публичный, а client_secret держит только серверный обменный endpoint.
 */
export interface OAuthAppConfig {
  /** Client ID GitHub OAuth App — публичное значение. */
  clientId: string;
  /**
   * URL серверного обменного endpoint, который единственный владеет
   * client_secret и меняет code на access token. Пусто/не задан — web-flow
   * вход недоступен, кнопка входа остаётся неактивной с инструкцией.
   */
  exchangeUrl?: string;
}

export interface OAuthError {
  code:
    | /** OAuth-приложение не настроено (нет client_id). */ 'config_missing'
    | /** Пользователь отклонил запрос на github.com. */ 'access_denied'
    | /** Код устройства истёк до подтверждения. */ 'device_code_expired'
    | /** Сбой запросов Device Flow (сеть, неожиданный ответ). */ 'device_flow_failed'
    | /** Сбой запуска web flow (например, недоступна криптослучайность). */ 'web_flow_failed'
    | /** state из callback не совпал с сохранённым при старте входа. */ 'state_mismatch'
    | /** Обмен code на токен не удался (endpoint, сеть, ответ GitHub). */ 'token_exchange_failed'
    | /** Профиль /user недоступен по полученному токену. */ 'profile_failed'
    | /** Вход отменён пользователем или размонтированием страницы. */ 'cancelled';
  message: string;
}

export type AuthResult =
  | { ok: true; session: Session }
  | { ok: false; error: OAuthError };
