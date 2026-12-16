import type { OAuthAppConfig } from './types';

/**
 * Встроенная публичная конфигурация OAuth-приложения, зашитая в бандл деплоя.
 *
 * Оба значения публичные и не являются секретами: client_id виден в URL-адресе
 * авторизации, адрес обменного endpoint — в каждом запросе на обмен code.
 * client_secret здесь не место — он живёт только на серверном обменном
 * endpoint (см. oauth_exchange_server.py).
 *
 * Оператор один раз вписывает сюда client_id из GitHub → Settings →
 * Developer settings → OAuth Apps → fah-console и адрес задеплоенного
 * обменного endpoint и коммитит. После деплоя страница входа сводится к
 * кнопке «Войти через GitHub» — никакой формы настройки пользователь не видит.
 * Локальное значение из localStorage имеет приоритет над встроенным
 * (переопределение для отладки); пустая строка = встроенной конфигурации нет,
 * показывается ручная настройка (см. LoginPage).
 */
export const BAKED_OAUTH_CLIENT_ID = '';
export const BAKED_OAUTH_EXCHANGE_URL = '';

/**
 * Встроенная конфигурация или null, если оператор её ещё не зашил.
 * Оба поля обязательны: client_id без обменного endpoint (или наоборот)
 * бесполезны, поэтому частично заполненная конфигурация считается отсутствующей.
 */
export function bakedOAuthConfig(
  clientId: string = BAKED_OAUTH_CLIENT_ID,
  exchangeUrl: string = BAKED_OAUTH_EXCHANGE_URL,
): OAuthAppConfig | null {
  const id = clientId.trim();
  const url = exchangeUrl.trim();
  if (id === '' || url === '') return null;
  return { clientId: id, exchangeUrl: url };
}
