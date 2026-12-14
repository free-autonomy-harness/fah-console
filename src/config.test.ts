import { describe, expect, it } from 'vitest';
import {
  APP_NAME,
  BASE_PATH,
  EVENT_BUS_BASE_URL_CANDIDATES,
  EVENT_BUS_REPO,
  EVENT_FEED_FILE,
  MODULE_REGISTRY_BASE_URL_CANDIDATES,
  MODULE_REGISTRY_FILE,
} from './config';

describe('app config', () => {
  it('использует base path GitHub Pages', () => {
    expect(BASE_PATH).toBe('/harness-console/');
    expect(BASE_PATH.startsWith('/')).toBe(true);
    expect(BASE_PATH.endsWith('/')).toBe(true);
  });

  it('содержит корректное имя приложения', () => {
    expect(APP_NAME).toBe('harness-console');
  });

  it('хранилище шины: fah-connection, только https-кандидаты с хвостом-каталогом и контрактные имена файлов', () => {
    expect(EVENT_BUS_REPO).toBe('free-autonomy-harness/fah-connection');
    for (const candidates of [EVENT_BUS_BASE_URL_CANDIDATES, MODULE_REGISTRY_BASE_URL_CANDIDATES]) {
      expect(candidates.length).toBeGreaterThan(0);
      for (const candidate of candidates) {
        expect(candidate.startsWith('https://')).toBe(true);
        expect(candidate.endsWith('/')).toBe(true);
        expect(candidate).toContain('fah-connection');
      }
    }
    // Лента живёт в data/, реестр модулей fah-connection — в корне репозитория.
    expect(EVENT_BUS_BASE_URL_CANDIDATES[0]).toBe(`https://raw.githubusercontent.com/${EVENT_BUS_REPO}/main/data/`);
    expect(MODULE_REGISTRY_BASE_URL_CANDIDATES[0]).toBe(`https://raw.githubusercontent.com/${EVENT_BUS_REPO}/main/`);
    expect(EVENT_FEED_FILE).toBe('events.jsonl');
    expect(MODULE_REGISTRY_FILE).toBe('modules.json');
  });
});
