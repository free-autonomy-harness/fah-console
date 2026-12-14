import { describe, expect, it } from 'vitest';
import {
  fetchEventFeed,
  fetchModuleRegistry,
  latestEvents,
  parseEventFeed,
  parseModuleRegistry,
} from './eventBus';
import type { BusEvent } from './eventBus';

const RAW_BASE = 'https://raw.githubusercontent.com/free-autonomy-harness/harness-core/main/data/';
const PAGES_BASE = 'https://free-autonomy-harness.github.io/harness-core/data/';

function line(overrides: Record<string, unknown> = {}, index = 1): string {
  return JSON.stringify({
    type: `task.done`,
    title: `Событие ${index}`,
    detail: 'итог задачи',
    url: 'https://github.com/free-autonomy-harness/harness-core/issues/77',
    received_at: '2026-12-11T10:00:00Z',
    source: 'harness-core',
    ...overrides,
  });
}

function mockFetch(handlers: {
  statusByBase?: Record<string, number>;
  bodyByBase?: Record<string, string>;
  rejectBases?: string[];
}): typeof fetch {
  return (async (input: RequestInfo | URL) => {
    const url = String(input);
    const base = [...Object.keys(handlers.statusByBase ?? {}), ...Object.keys(handlers.bodyByBase ?? {})].find(
      (candidate) => url.startsWith(candidate),
    );
    if (base === undefined || handlers.rejectBases?.includes(base)) {
      throw new TypeError(`network down for ${url}`);
    }
    const status = handlers.statusByBase?.[base] ?? 200;
    const body = status === 200 ? (handlers.bodyByBase?.[base] ?? '') : 'error';
    return new Response(body, { status, headers: { 'Content-Type': 'text/plain' } });
  }) as typeof fetch;
}

describe('parseEventFeed', () => {
  it('читает валидный JSONL: поля события и ссылки сохраняются', () => {
    const parsed = parseEventFeed(
      [line({}, 1), line({ type: 'publish.ok', url: 'https://github.com/x/y/pull/9' }, 2)].join('\n'),
    );
    expect(parsed.malformedCount).toBe(0);
    expect(parsed.events).toHaveLength(2);
    expect(parsed.events[0]).toMatchObject({
      id: 'event-1',
      type: 'task.done',
      title: 'Событие 1',
      detail: 'итог задачи',
      receivedAt: '2026-12-11T10:00:00Z',
      source: 'harness-core',
    });
    expect(parsed.events[0]?.url).toContain('/issues/77');
    expect(parsed.events[1]?.url).toContain('/pull/9');
  });

  it('пустой файл и пробелы — валидная пустая лента без ошибок', () => {
    expect(parseEventFeed('')).toEqual({ events: [], malformedCount: 0 });
    expect(parseEventFeed('  \n\t\n')).toEqual({ events: [], malformedCount: 0 });
  });

  it('BOM и CRLF не ломают разбор', () => {
    const parsed = parseEventFeed(`\uFEFF${line()}\r\n${line({}, 2)}\r\n`);
    expect(parsed.events).toHaveLength(2);
    expect(parsed.malformedCount).toBe(0);
  });

  it('malformed-строка пропускается с подсчётом, соседние живут', () => {
    const parsed = parseEventFeed([line(), 'not json {', '[]', line({}, 2)].join('\n'));
    expect(parsed.events).toHaveLength(2);
    expect(parsed.malformedCount).toBe(2);
  });

  it('строки без type и title/detail считаются некорректными', () => {
    const parsed = parseEventFeed([JSON.stringify({ source: 'x' }), line()].join('\n'));
    expect(parsed.events).toHaveLength(1);
    expect(parsed.malformedCount).toBe(1);
  });

  it('файл из одних malformed-строк — ошибка формата (не тихая пустая лента)', () => {
    expect(() => parseEventFeed('garbage\n{"broken": true')).toThrow(/некорректны/);
  });

  it('не-https url и битая дата отбрасываются, но событие остаётся', () => {
    const parsed = parseEventFeed(
      line({ url: 'http://insecure.example/e', received_at: 'не дата', extra: 'ok' }),
    );
    expect(parsed.events[0]?.url).toBeNull();
    expect(parsed.events[0]?.receivedAt).toBeNull();
  });

  it('detail без title подставляется как заголовок, type без всего — как заголовок', () => {
    const byDetail = parseEventFeed(JSON.stringify({ type: 't', detail: 'только деталь' }));
    expect(byDetail.events[0]?.title).toBe('только деталь');
    const byType = parseEventFeed(JSON.stringify({ type: 'bus.restart' }));
    expect(byType.events[0]?.title).toBe('bus.restart');
    expect(byType.events[0]?.type).toBe('bus.restart');
  });
});

describe('latestEvents', () => {
  const events: BusEvent[] = [1, 2, 3, 4, 5].map((index) => ({
    id: `event-${index}`,
    type: 't',
    title: String(index),
    detail: null,
    url: null,
    receivedAt: null,
    source: null,
  }));

  it('возвращает хвост лога — самые новые сверху', () => {
    expect(latestEvents(events, 3).map((event) => event.title)).toEqual(['5', '4', '3']);
  });

  it('limit больше длины — все события; limit 0 — пусто', () => {
    expect(latestEvents(events, 50)).toHaveLength(5);
    expect(latestEvents(events, 0)).toEqual([]);
  });
});

describe('parseModuleRegistry', () => {
  it('читает реестр: имя, kind, enabled, healthcheck, ссылки', () => {
    const parsed = parseModuleRegistry(
      JSON.stringify([
        {
          name: 'harness-console',
          kind: 'console',
          enabled: true,
          healthcheck: 'https://free-autonomy-harness.github.io/harness-console/',
          repo: 'free-autonomy-harness/harness-console',
          readme: 'README.md',
          entrypoint: 'src/main.tsx',
        },
      ]),
    );
    expect(parsed.malformedCount).toBe(0);
    const mod = parsed.modules[0]!;
    expect(mod.name).toBe('harness-console');
    expect(mod.kind).toBe('console');
    expect(mod.enabled).toBe(true);
    expect(mod.healthcheckUrl).toContain('harness-console/');
    expect(mod.repoUrl).toBe('https://github.com/free-autonomy-harness/harness-console');
    expect(mod.readmeUrl).toBe('https://github.com/free-autonomy-harness/harness-console/blob/HEAD/README.md');
    expect(mod.entrypointUrl).toBe('https://github.com/free-autonomy-harness/harness-console/blob/HEAD/src/main.tsx');
  });

  it('enabled по умолчанию true, false читается как отключённый модуль', () => {
    const parsed = parseModuleRegistry(
      JSON.stringify([{ name: 'a' }, { name: 'b', enabled: false }, { name: 'c', enabled: true }]),
    );
    expect(parsed.modules.map((mod) => mod.enabled)).toEqual([true, false, true]);
  });

  it('не-массив и битый JSON — ошибка формата', () => {
    expect(() => parseModuleRegistry('{"name":"x"}')).toThrow(/массивом/);
    expect(() => parseModuleRegistry('nope')).toThrow(/JSON/);
  });

  it('записи без имени и не-объекты пропускаются с подсчётом — страница не падает', () => {
    const parsed = parseModuleRegistry(
      JSON.stringify([{ name: 'ok' }, { kind: 'no-name' }, 'string-entry', 42, null]),
    );
    expect(parsed.modules.map((mod) => mod.name)).toEqual(['ok']);
    expect(parsed.malformedCount).toBe(4);
  });

  it('healthcheck-строка без https не превращается в ссылку', () => {
    const parsed = parseModuleRegistry(JSON.stringify([{ name: 'm', healthcheck: 'cron: ok' }]));
    const mod = parsed.modules[0]!;
    expect(mod.healthcheck).toBe('cron: ok');
    expect(mod.healthcheckUrl).toBeNull();
  });

  it('читает объектную форму fah-connection {version, modules:[...]}', () => {
    const parsed = parseModuleRegistry(
      JSON.stringify({
        version: 1,
        modules: [
          {
            name: 'console',
            kind: 'ui',
            entrypoint: 'fah_connection.console:consume',
            healthcheck: 'fah_connection.console:healthcheck',
            repo: 'free-autonomy-harness/fah-connection',
            enabled: true,
          },
          { name: 'telegram', kind: 'connector', enabled: false },
        ],
      }),
    );
    expect(parsed.malformedCount).toBe(0);
    expect(parsed.modules.map((mod) => [mod.name, mod.enabled])).toEqual([
      ['console', true],
      ['telegram', false],
    ]);
    // Python entrypoint/healthcheck из fah-connection не являются путями к файлам.
    expect(parsed.modules[0]!.entrypointUrl).toBeNull();
    expect(parsed.modules[0]!.healthcheckUrl).toBeNull();
  });

  it('объект без modules и объект с modules не-массивом — ошибка формата', () => {
    expect(() => parseModuleRegistry('{"version":1}')).toThrow(/modules/);
    expect(() => parseModuleRegistry('{"version":1,"modules":"nope"}')).toThrow(/modules/);
  });

  it('readme/entrypoint https-ссылкой идёт как есть, мусор отбрасывается', () => {
    const parsed = parseModuleRegistry(
      JSON.stringify([
        { name: 'm', repo: 'o/r', readme: 'https://example.com/README', entrypoint: '/abs/path' },
      ]),
    );
    const mod = parsed.modules[0]!;
    expect(mod.readmeUrl).toBe('https://example.com/README');
    expect(mod.entrypointUrl).toBeNull();
  });
});

describe('fetchEventFeed / fetchModuleRegistry', () => {
  it('200: парсит тело и возвращает события', async () => {
    const result = await fetchEventFeed({
      baseUrlCandidates: [RAW_BASE],
      fetchImpl: mockFetch({ bodyByBase: { [RAW_BASE]: line() } }),
    });
    expect(result.ok && result.value.events).toHaveLength(1);
  });

  it('200 с пустым телом — пустая лента (ok)', async () => {
    const result = await fetchEventFeed({
      baseUrlCandidates: [RAW_BASE],
      fetchImpl: mockFetch({ bodyByBase: { [RAW_BASE]: '' } }),
    });
    expect(result).toEqual({ ok: true, value: { events: [], malformedCount: 0 } });
  });

  it('404 — пустое состояние, а не ошибка', async () => {
    const result = await fetchEventFeed({
      baseUrlCandidates: [RAW_BASE],
      fetchImpl: mockFetch({ statusByBase: { [RAW_BASE]: 404 } }),
    });
    expect(result).toEqual({ ok: true, value: { events: [], malformedCount: 0 } });
  });

  it('403/500 — http-ошибка с пояснением', async () => {
    const forbidden = await fetchEventFeed({
      baseUrlCandidates: [RAW_BASE],
      fetchImpl: mockFetch({ statusByBase: { [RAW_BASE]: 403 } }),
    });
    expect(forbidden.ok).toBe(false);
    expect(!forbidden.ok && forbidden.kind).toBe('http');
    expect(!forbidden.ok && forbidden.status).toBe(403);
    expect(!forbidden.ok && forbidden.message).toContain('403');

    const server = await fetchEventFeed({
      baseUrlCandidates: [RAW_BASE],
      fetchImpl: mockFetch({ statusByBase: { [RAW_BASE]: 500 } }),
    });
    expect(!server.ok && server.status).toBe(500);
  });

  it('сетевой сбой на всех кандидатах — network-ошибка', async () => {
    const result = await fetchEventFeed({
      baseUrlCandidates: [RAW_BASE, PAGES_BASE],
      fetchImpl: mockFetch({ rejectBases: [RAW_BASE, PAGES_BASE] }),
    });
    expect(result.ok).toBe(false);
    expect(!result.ok && result.kind).toBe('network');
  });

  it('первый кандидат 404 — консоль обращается ко второму (Pages) и получает данные', async () => {
    const seen: string[] = [];
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = String(input);
      seen.push(url);
      if (url.startsWith(RAW_BASE)) return new Response('404: Not Found', { status: 404 });
      return new Response(line(), { status: 200 });
    }) as typeof fetch;
    const result = await fetchEventFeed({ baseUrlCandidates: [RAW_BASE, PAGES_BASE], fetchImpl });
    expect(seen).toHaveLength(2);
    expect(result.ok && result.value.events).toHaveLength(1);
  });

  it('битый JSONL при 200 — format-ошибка', async () => {
    const result = await fetchEventFeed({
      baseUrlCandidates: [RAW_BASE],
      fetchImpl: mockFetch({ bodyByBase: { [RAW_BASE]: 'garbage' } }),
    });
    expect(result.ok).toBe(false);
    expect(!result.ok && result.kind).toBe('format');
  });

  it('AbortError пробрасывается дальше (для отмены в React-эффекте)', async () => {
    const abort = new AbortController();
    const fetchImpl = (async (_input: RequestInfo | URL) => {
      abort.abort();
      throw new DOMException('The operation was aborted.', 'AbortError');
    }) as typeof fetch;
    await expect(
      fetchEventFeed({ baseUrlCandidates: [RAW_BASE], fetchImpl, signal: abort.signal }),
    ).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('fetchModuleRegistry: 200 массив, 403 — ошибка, 404 — пустой реестр', async () => {
    const ok = await fetchModuleRegistry({
      baseUrlCandidates: [RAW_BASE],
      fetchImpl: mockFetch({ bodyByBase: { [RAW_BASE]: JSON.stringify([{ name: 'm' }]) } }),
    });
    expect(ok.ok && ok.value.modules).toHaveLength(1);

    const forbidden = await fetchModuleRegistry({
      baseUrlCandidates: [RAW_BASE],
      fetchImpl: mockFetch({ statusByBase: { [RAW_BASE]: 403 } }),
    });
    expect(!forbidden.ok && forbidden.message).toContain('403');

    const empty = await fetchModuleRegistry({
      baseUrlCandidates: [RAW_BASE],
      fetchImpl: mockFetch({ statusByBase: { [RAW_BASE]: 404 } }),
    });
    expect(empty).toEqual({ ok: true, value: { modules: [], malformedCount: 0 } });
  });
});
