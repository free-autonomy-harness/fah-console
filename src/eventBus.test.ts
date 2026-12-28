import { describe, expect, it } from 'vitest';
import {
  EVENT_FEED_SCHEMA,
  fetchEventFeed,
  fetchModuleRegistry,
  latestEvents,
  parseEventFeed,
  parseModuleRegistry,
} from './eventBus';
import type { BusEvent } from './eventBus';

const RAW_BASE = 'https://raw.githubusercontent.com/free-autonomy-harness/fah-core/main/data/';
const PAGES_BASE = 'https://free-autonomy-harness.github.io/fah-core/data/';

function line(overrides: Record<string, unknown> = {}, index = 1): string {
  return JSON.stringify({
    type: `task.done`,
    title: `Событие ${index}`,
    detail: 'итог задачи',
    url: 'https://github.com/free-autonomy-harness/fah-core/issues/77',
    received_at: '2026-12-11T10:00:00Z',
    source: 'fah-core',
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
      source: 'fah-core',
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

  it('строки без type и title/detail считаются некорректными, но не роняют файл', () => {
    const parsed = parseEventFeed([JSON.stringify({ source: 'x' }), line()].join('\n'));
    expect(parsed.events).toHaveLength(1);
    expect(parsed.malformedCount).toBe(1);
    // Валидный JSONL без type/title не фатален: это пропущенные строки.
    expect(parseEventFeed(JSON.stringify({ source: 'x' }))).toEqual({
      events: [],
      malformedCount: 1,
    });
    expect(
      parseEventFeed([JSON.stringify({ source: 'x' }), JSON.stringify({ n: 1 })].join('\n')),
    ).toEqual({ events: [], malformedCount: 2 });
  });

  it('id события берётся из записи, иначе из позиции строки; дубли не схлопываются', () => {
    const parsed = parseEventFeed(
      [
        line({ id: 'evt-7' }),
        line({}, 2),
        line({ id: 'evt-7' }),
      ].join('\n'),
    );
    expect(parsed.events.map((event) => event.id)).toEqual(['evt-7', 'event-2', 'evt-7#3']);
  });

  it('файл из одних malformed-строк — ошибка формата (не тихая пустая лента)', () => {
    expect(() => parseEventFeed('garbage\n[1,2]')).toThrow(/некорректны/);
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

describe('fah-event/v1 consumer contract (T103)', () => {
  const canonicalLine = (overrides: Record<string, unknown> = {}): string =>
    JSON.stringify({ schema: EVENT_FEED_SCHEMA, type: 'task.done', title: 'Каноническое событие', ...overrides });

  it('canonical minimal: schema + type + title достаточно, остальные поля пустые', () => {
    const parsed = parseEventFeed(canonicalLine());
    expect(parsed.malformedCount).toBe(0);
    expect(parsed.events[0]).toMatchObject({
      type: 'task.done',
      title: 'Каноническое событие',
      detail: null,
      url: null,
      receivedAt: null,
      source: null,
      runId: null,
    });
  });

  it('canonical full: id, url, received_at, source, run_id сохраняются без потерь', () => {
    const parsed = parseEventFeed(
      canonicalLine({
        detail: 'полная запись',
        url: 'https://github.com/free-autonomy-harness/fah-core/issues/77',
        received_at: '2026-12-18T12:00:00Z',
        source: 'fah-work',
        run_id: 'run-42',
        id: 'evt-42',
      }),
    );
    expect(parsed.events[0]).toEqual({
      id: 'evt-42',
      type: 'task.done',
      title: 'Каноническое событие',
      detail: 'полная запись',
      url: 'https://github.com/free-autonomy-harness/fah-core/issues/77',
      receivedAt: '2026-12-18T12:00:00Z',
      source: 'fah-work',
      runId: 'run-42',
    });
  });

  it('legacy без schema: прежние терпимость, fallback title/detail и run_id', () => {
    const byDetail = parseEventFeed(JSON.stringify({ type: 'legacy.ok', detail: 'деталь-заголовок', run_id: 'run-9' }));
    expect(byDetail.malformedCount).toBe(0);
    expect(byDetail.events[0]?.title).toBe('деталь-заголовок');
    expect(byDetail.events[0]?.runId).toBe('run-9');
    const byType = parseEventFeed(JSON.stringify({ type: 'bus.restart' }));
    expect(byType.events[0]?.title).toBe('bus.restart');
    const bareTitle = parseEventFeed(JSON.stringify({ title: 'только заголовок' }));
    expect(bareTitle.events[0]?.type).toBe('unknown');
    // Пустой type при непустом title legacy по-прежнему терпит.
    const emptyType = parseEventFeed(JSON.stringify({ type: '   ', title: 'Заголовок' }));
    expect(emptyType.malformedCount).toBe(0);
    expect(emptyType.events[0]).toMatchObject({ type: 'unknown', title: 'Заголовок' });
  });

  it('чужая schema отбрасывается построчно и не роняет feed', () => {
    const mixed = parseEventFeed(
      [
        canonicalLine(),
        JSON.stringify({ schema: 'fah-event/v2', type: 't', title: 'чужой' }),
        canonicalLine({ type: 'publish.ok', title: 'Второе' }),
        canonicalLine(),
      ].join('\n'),
    );
    expect(mixed.events.map((event) => event.title)).toEqual(['Каноническое событие', 'Второе', 'Каноническое событие']);
    expect(mixed.malformedCount).toBe(1);
    // schema: null и не-строка — тоже не fah-event/v1.
    const variants = parseEventFeed(
      [
        JSON.stringify({ schema: null, type: 't', title: 'T' }),
        JSON.stringify({ schema: 123, type: 't', title: 'T' }),
      ].join('\n'),
    );
    expect(variants).toEqual({ events: [], malformedCount: 2 });
    // Лента из одних чужих schema — пустая лента, а не формат-ошибка.
    const onlyForeign = parseEventFeed(JSON.stringify({ schema: 'fah-event/v2', type: 't', title: 'T' }));
    expect(onlyForeign).toEqual({ events: [], malformedCount: 1 });
  });

  it('canonical требует непустые type и title: отсутствие или пустота — malformed-строка', () => {
    const noTitle = parseEventFeed([canonicalLine({ title: undefined }), canonicalLine()].join('\n'));
    expect(noTitle.events).toHaveLength(1);
    expect(noTitle.malformedCount).toBe(1);

    const noType = parseEventFeed([canonicalLine({ type: undefined }), canonicalLine()].join('\n'));
    expect(noType.events).toHaveLength(1);
    expect(noType.malformedCount).toBe(1);

    const emptyFields = parseEventFeed(
      [canonicalLine({ type: '  ', title: 'T' }), canonicalLine({ type: 'T', title: '' })].join('\n'),
    );
    expect(emptyFields).toEqual({ events: [], malformedCount: 2 });
  });

  it('run_id не теряется: строка попадает в runId, не-строка отбрасывается', () => {
    const parsed = parseEventFeed([canonicalLine({ run_id: 'run-2026-12-18' }), canonicalLine({ run_id: 42 })].join('\n'));
    expect(parsed.events[0]?.runId).toBe('run-2026-12-18');
    expect(parsed.events[1]?.runId).toBeNull();
    expect(parsed.malformedCount).toBe(0);
  });

  it('повторный id в canonical-записях даёт уникальные React-key', () => {
    const parsed = parseEventFeed(
      [canonicalLine({ id: 'evt-7', title: 'первый' }), canonicalLine({ id: 'evt-7', title: 'второй' })].join('\n'),
    );
    expect(parsed.events.map((event) => event.id)).toEqual(['evt-7', 'evt-7#2']);
  });

  it('смешанная лента: canonical + legacy + чужая schema + malformed JSON', () => {
    const parsed = parseEventFeed(
      [
        canonicalLine({ type: 'a.start', title: 'A' }),
        'not json {',
        JSON.stringify({ type: 'legacy.ok', detail: 'legacy fallback' }),
        JSON.stringify({ schema: 'fah-event/v2', type: 'x', title: 'чужой' }),
        canonicalLine({ type: undefined, title: 'без type' }),
        canonicalLine({ type: 'a.done', title: 'B', run_id: 'run-1' }),
      ].join('\n'),
    );
    expect(parsed.events.map((event) => [event.type, event.title, event.runId])).toEqual([
      ['a.start', 'A', null],
      ['legacy.ok', 'legacy fallback', null],
      ['a.done', 'B', 'run-1'],
    ]);
    expect(parsed.malformedCount).toBe(3);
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
    runId: null,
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
          name: 'fah-console',
          kind: 'console',
          enabled: true,
          healthcheck: 'https://free-autonomy-harness.github.io/fah-console/',
          repo: 'free-autonomy-harness/fah-console',
          readme: 'README.md',
          entrypoint: 'src/main.tsx',
        },
      ]),
    );
    expect(parsed.malformedCount).toBe(0);
    const mod = parsed.modules[0]!;
    expect(mod.name).toBe('fah-console');
    expect(mod.kind).toBe('console');
    expect(mod.enabled).toBe(true);
    expect(mod.healthcheckUrl).toContain('fah-console/');
    expect(mod.repoUrl).toBe('https://github.com/free-autonomy-harness/fah-console');
    expect(mod.readmeUrl).toBe('https://github.com/free-autonomy-harness/fah-console/blob/HEAD/README.md');
    expect(mod.entrypointUrl).toBe('https://github.com/free-autonomy-harness/fah-console/blob/HEAD/src/main.tsx');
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

  it('отклоняет нестрогие repo-slug (dot-сегменты, ../..) в repoUrl и fileUrl', () => {
    const parsed = parseModuleRegistry(
      JSON.stringify([
        { name: 'dotdot', repo: '../..', readme: 'README.md' },
        { name: 'owner-dotdot', repo: 'owner/..', readme: 'README.md' },
        { name: 'leading-dash', repo: '-owner/repo' },
        { name: 'ok', repo: 'o/r', readme: 'README.md' },
      ]),
    );
    expect(parsed.malformedCount).toBe(0);
    const byName = Object.fromEntries(parsed.modules.map((mod) => [mod.name, mod]));
    expect(byName.dotdot?.repoUrl).toBeNull();
    expect(byName.dotdot?.readmeUrl).toBeNull();
    expect(byName['owner-dotdot']?.repoUrl).toBeNull();
    expect(byName['owner-dotdot']?.readmeUrl).toBeNull();
    expect(byName['leading-dash']?.repoUrl).toBeNull();
    expect(byName.ok?.repoUrl).toBe('https://github.com/o/r');
    expect(byName.ok?.readmeUrl).toBe('https://github.com/o/r/blob/HEAD/README.md');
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

  it('отклоняет dot-segments и обходные пути в readme/entrypoint (не уводит в чужой репозиторий)', () => {
    const parsed = parseModuleRegistry(
      JSON.stringify([
        { name: 'escape', repo: 'free-autonomy-harness/fah-core', readme: '../../fah-docs/README.md' },
        { name: 'dot', repo: 'o/r', readme: './README.md', entrypoint: 'docs/../x.md' },
        { name: 'encoded', repo: 'o/r', readme: '%2e%2e/%2e%2e/x.md', entrypoint: '..%2fx.md' },
        { name: 'backslash', repo: 'o/r', readme: '..\\..\\x.md' },
        { name: 'ok', repo: 'o/r', readme: 'docs/x.md', entrypoint: 'README.md' },
      ]),
    );
    expect(parsed.malformedCount).toBe(0);
    const byName = Object.fromEntries(parsed.modules.map((mod) => [mod.name, mod]));
    expect(byName.escape?.readmeUrl).toBeNull();
    expect(byName.dot?.readmeUrl).toBeNull();
    expect(byName.dot?.entrypointUrl).toBeNull();
    expect(byName.encoded?.readmeUrl).toBeNull();
    expect(byName.encoded?.entrypointUrl).toBeNull();
    expect(byName.backslash?.readmeUrl).toBeNull();
    expect(byName.ok?.readmeUrl).toBe('https://github.com/o/r/blob/HEAD/docs/x.md');
    expect(byName.ok?.entrypointUrl).toBe('https://github.com/o/r/blob/HEAD/README.md');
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

  it('лента запрашивается с cache: no-store', async () => {
    const inits: RequestInit[] = [];
    const fetchImpl = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      inits.push(init ?? {});
      return new Response(line(), { status: 200 });
    }) as typeof fetch;
    const result = await fetchEventFeed({ baseUrlCandidates: [RAW_BASE], fetchImpl });
    expect(result.ok).toBe(true);
    expect(inits[0]?.cache).toBe('no-store');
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

  it('сбой чтения тела (response.text() reject TypeError) — network-ошибка, а не пустая лента', async () => {
    const fetchImpl = (async () => {
      const response = new Response(line(), { status: 200 });
      response.text = () => Promise.reject(new TypeError('stream broke'));
      return response;
    }) as typeof fetch;
    const result = await fetchEventFeed({
      baseUrlCandidates: [RAW_BASE],
      fetchImpl,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.kind).toBe('network');
    expect(result.message).toContain('прочитать');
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

  it('зависший fetch отменяется таймаутом → network, а не вечное ожидание', async () => {
    const hangingFetch = ((_input: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
      })) as typeof fetch;
    const result = await fetchEventFeed({
      baseUrlCandidates: [RAW_BASE],
      fetchImpl: hangingFetch,
      timeoutMs: 5,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.kind).toBe('network');
    expect(result.message).toContain('5 мс');
  });

  it('зависшее тело ответа отменяется тем же таймаутом → network', async () => {
    const fetchImpl = (async (_input: RequestInfo | URL, init?: RequestInit) =>
      ({
        ok: true,
        status: 200,
        headers: new Headers(),
        text: () =>
          new Promise<string>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
          }),
      }) as unknown as Response) as typeof fetch;
    const result = await fetchModuleRegistry({
      baseUrlCandidates: [RAW_BASE],
      fetchImpl,
      timeoutMs: 5,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.kind).toBe('network');
    expect(result.message).toContain('5 мс');
  });

  it('внешний AbortSignal отменяет зависший fetch как AbortError', async () => {
    const controller = new AbortController();
    const hangingFetch = ((_input: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
      })) as typeof fetch;
    const promise = fetchEventFeed({
      baseUrlCandidates: [RAW_BASE],
      fetchImpl: hangingFetch,
      signal: controller.signal,
      timeoutMs: 10_000,
    });
    controller.abort(new DOMException('aborted by unmount', 'AbortError'));
    await expect(promise).rejects.toMatchObject({ name: 'AbortError' });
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
