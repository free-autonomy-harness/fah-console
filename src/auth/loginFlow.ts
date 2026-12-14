import { OPERATOR_OAUTH_SCOPE } from './oauth';
import type { OAuthAppConfig } from './types';

/**
 * Какой поток входа использовать. Web flow (Authorization Code Flow через
 * серверный обменный endpoint) — основной: браузер никогда не видит
 * client_secret, а GitHub корректно отвечает на redirect-навигацию.
 * Device Flow остаётся только явным запасным вариантом: из браузера
 * запросы к github.com/login/device/code падают с «Failed to fetch»,
 * потому что GitHub не отдаёт для них CORS-заголовки.
 */
export type LoginFlowKind = 'web' | 'device';

/** Web flow доступен, когда заданы client_id и адрес обменного endpoint. */
export function chooseLoginFlow(config: OAuthAppConfig | null | undefined): LoginFlowKind {
  if (
    config !== null &&
    config !== undefined &&
    config.clientId.trim() !== '' &&
    (config.exchangeUrl ?? '').trim() !== ''
  ) {
    return 'web';
  }
  return 'device';
}

/**
 * Scope повторного входа оператора: profile + public repo + классический
 * repo — именно его требует GitHub для Actions secrets/variables API
 * (github.com/rest/actions/… возвращает 403 без repo).
 */
export const OPERATOR_REAUTH_SCOPE = OPERATOR_OAUTH_SCOPE;
