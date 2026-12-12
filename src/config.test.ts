import { describe, expect, it } from 'vitest';
import {
  APP_NAME,
  BASE_PATH,
  EVENT_BUS_BASE_URL_CANDIDATES,
  EVENT_FEED_FILE,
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
