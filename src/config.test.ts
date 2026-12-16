import { describe, expect, it } from 'vitest';
import {
  APP_NAME,
  BASE_PATH,
  CORE_REPO,
  EVENT_BUS_BASE_URL_CANDIDATES,
  EVENT_BUS_REPO,
  EVENT_FEED_FILE,
  KEY_AUDIT_ISSUE_NUMBER,
  KEY_VAULT_REPO,
  MODULE_REGISTRY_FILE,
  RUNBOOK_PATH_CANDIDATES,
  RUNBOOK_REPO,
} from './config';
import { AUDIT_ISSUE_NUMBER, CORE_REPO as RUNS_CORE_REPO } from './runs';

describe('app config', () => {
  it('использует base path GitHub Pages', () => {
    expect(BASE_PATH).toBe('/fah-console/');
    expect(BASE_PATH.startsWith('/')).toBe(true);
    expect(BASE_PATH.endsWith('/')).toBe(true);
  });

  it('содержит корректное имя приложения', () => {
    expect(APP_NAME).toBe('fah-console');
  });

  it('runbook: fah-docs (не key vault fah-core), primary-путь runbooks/, legacy — только вторичный', () => {
    expect(RUNBOOK_REPO).toBe('free-autonomy-harness/fah-docs');
    expect(RUNBOOK_REPO).not.toBe(KEY_VAULT_REPO);
    expect(KEY_VAULT_REPO).toBe('free-autonomy-harness/fah-core');
    expect(RUNBOOK_PATH_CANDIDATES[0]).toBe('runbooks/operator-runbook.md');
    expect(RUNBOOK_PATH_CANDIDATES).toContain('core/docs/operator-runbook.md');
    expect(RUNBOOK_PATH_CANDIDATES.indexOf('core/docs/operator-runbook.md')).toBeGreaterThan(0);
    expect(RUNBOOK_PATH_CANDIDATES).not.toContain('docs/operator-runbook.md');
  });

  it('CORE_REPO определён один раз и переиспользуется модулями', () => {
    expect(CORE_REPO).toBe('free-autonomy-harness/fah-core');
    expect(KEY_VAULT_REPO).toBe(CORE_REPO);
    expect(RUNBOOK_REPO).toBe('free-autonomy-harness/fah-docs');
    expect(EVENT_BUS_REPO).toBe(CORE_REPO);
    expect(RUNS_CORE_REPO).toBe(CORE_REPO);
    expect(AUDIT_ISSUE_NUMBER).toBe(KEY_AUDIT_ISSUE_NUMBER);
  });

  it('хранилище шины: только https-кандидаты с хвостом-каталогом и контрактные имена файлов', () => {
    expect(EVENT_BUS_BASE_URL_CANDIDATES.length).toBeGreaterThan(0);
    for (const candidate of EVENT_BUS_BASE_URL_CANDIDATES) {
      expect(candidate.startsWith('https://')).toBe(true);
      expect(candidate.endsWith('/')).toBe(true);
    }
    expect(EVENT_FEED_FILE).toBe('events.jsonl');
    expect(MODULE_REGISTRY_FILE).toBe('modules.json');
  });
});
