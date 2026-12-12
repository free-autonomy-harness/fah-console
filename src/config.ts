export const APP_NAME = 'harness-console';

/** Base path приложения на GitHub Pages. */
export const BASE_PATH = '/harness-console/';

/** Итоговый URL после deploy-workflow. */
export const LIVE_URL = 'https://free-autonomy-harness.github.io/harness-console/';

/**
 * Репозиторий, в Actions secrets/variables которого живут ключи провайдера
 * (слоты + HARNESS_KEY_SLOTS) и где ведётся issue-дневник harness.
 */
export const KEY_VAULT_REPO = 'free-autonomy-harness/harness-core';

/** Номер issue-дневника, в который пишутся audit-комментарии операций с ключами. */
export const KEY_AUDIT_ISSUE_NUMBER = 15;

/**
 * Дополнительный allowlist логинов операторов блока ключей. Пустой список:
 * оператор — любой пользователь, чей admin-доступ к репозиторию ключей
 * подтверждает GitHub (GET /repos). Впишите логины, чтобы ограничить круг
 * дополнительно к admin-правам; настоящий enforcement всё равно на GitHub.
 */
export const KEY_OPERATOR_LOGINS: readonly string[] = [];

/**
 * Runbook оператора живёт в том же репозитории, что и key vault
 * (единственный источник ручных шагов P4.3 — консоль его не дублирует).
 */
export const RUNBOOK_REPO = KEY_VAULT_REPO;

/**
 * Кандидаты пути runbook внутри RUNBOOK_REPO: первое существующее
 * (не 404) выигрывает, чтобы UI не зависел от раскладки файлов в core.
 */
export const RUNBOOK_PATH_CANDIDATES = [
  'core/docs/operator-runbook.md',
  'docs/operator-runbook.md',
] as const;

/** Заголовок секции runbook с инвентарём ручных касаний P4.3. */
export const RUNBOOK_SECTION_TITLE = 'Что остаётся руками';
