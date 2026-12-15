import { describe, expect, it } from 'vitest';
import {
  APP_NAME,
  BASE_PATH,
  EVENT_BUS_BASE_URL_CANDIDATES,
  EVENT_FEED_FILE,
  KEY_VAULT_REPO,
  MODULE_REGISTRY_FILE,
  RUNBOOK_PATH_CANDIDATES,
  RUNBOOK_REPO,
} from './config';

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
