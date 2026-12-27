import { describe, expect, it } from 'vitest';
import {
  classifyRunbookStatus,
  extractSecretNames,
  loadRunbook,
  loadRunbookViewerContext,
  parseRunbookManualTouches,
  runbookBlobUrl,
  runbookItemId,
  splitTableRow,
} from './runbook';
import { KEY_VAULT_REPO, RUNBOOK_PATH_CANDIDATES, RUNBOOK_REPO } from './config';

/**
 * Fixture повторяет форму реальной таблицы P4.3 из operator-runbook
 * (fah-docs, runbooks/operator-runbook.md): секция «Что остаётся руками», подзаголовок «Инвентарь»
 * и таблица из 5 колонок. Имена секретов — плейсхолдеры, чтобы статический
 * guard no-client-secrets не ловил настоящие имена в исходнике.
 */
const FIXTURE = [
  '# Ранбук оператора',
  '',
  'Какой-то текст до секции.',
  '',
  '# Что остаётся руками (инвентарь P4.3)',
  '',
  'Пояснение про правило раздела.',
  '',
  '## Инвентарь',
  '',
  '| Действие | Когда | Почему руками (API-невозможно / не автоматизировано) | Инструкция | Статус |',
  '|---|---|---|---|---|',
  '| Права Admin App в UI | перед живым прогоном | **API-невозможно** — права меняются только в UI | Org → Settings → GitHub Apps → права | `pull_requests: write` — **сделано** (2026-12-06) |',
  '| Секрет `MODEL_PROVIDER_KEY` (org, selected: work + core) | первичная установка | **API-невозможно** — ключ выдаёт провайдер | work → Settings → Secrets → `MODEL_PROVIDER_KEY`; для core — в список доступа | **work — сделано**; **core — владелец добавит 2026-12-11** |',
  '| Секреты `MESSENGER_BOT_TOKEN` для integrations | при подключении интеграции | **API-невозможно** | integrations → Settings → Secrets | **не сделано** (2026-12-11): ручной шаг владельца |',
  '| Новый target: запись в settings.yml | при новом проекте | **частично автоматизировано**: манифест — автоматом | PR в manage-settings руками | **частично сделано**: блок settings.yml — пока ручной PR |',
  '| Kill switch `META_EDIT_PAUSE` | вето на merge | **сознательное ручное действие** | Variables → `META_EDIT_PAUSE` = `true` | **сделано** (не задана = не на паузе) |',
  '| Пункт с экранированным \\| пайпом | всегда | **не автоматизировано** — шаг | инструкция с \\| внутри | **не автоматизировано** |',
  '',
  '## Чек-лист живых сценариев',
  '',
  '- [x] что-то автоматическое',
  '',
].join('\n');

describe('parseRunbookManualTouches', () => {
  it('каждая строка таблицы P4.3 становится пунктом (ничего не теряется)', () => {
    const items = parseRunbookManualTouches(FIXTURE);
    expect(items).toHaveLength(6);
    expect(items.map((item) => item.action)).toEqual([
      'Права Admin App в UI',
      'Секрет `MODEL_PROVIDER_KEY` (org, selected: work + core)',
      'Секреты `MESSENGER_BOT_TOKEN` для integrations',
      'Новый target: запись в settings.yml',
      'Kill switch `META_EDIT_PAUSE`',
      'Пункт с экранированным | пайпом',
    ]);
  });

  it('колонки ложатся по именам шапки, а не по позиции', () => {
    const items = parseRunbookManualTouches(FIXTURE);
    const first = items[0]!;
    expect(first.when).toBe('перед живым прогоном');
    expect(first.why).toContain('API-невозможно');
    expect(first.instruction).toContain('Org → Settings');
    expect(first.status).toContain('сделано');
  });

  it('line указывает на реальную строку таблицы для deep-link #L<n>', () => {
    const items = parseRunbookManualTouches(FIXTURE);
    const lines = FIXTURE.split('\n');
    for (const item of items) {
      expect(lines[item.line - 1]).toContain(item.action.split('`')[0]!.slice(0, 12));
    }
    expect(items[0]!.line).toBe(13);
    expect(runbookBlobUrl(RUNBOOK_REPO, 'runbooks/operator-runbook.md', items[0]!.line)).toBe(
      'https://github.com/free-autonomy-harness/fah-docs/blob/main/runbooks/operator-runbook.md#L13',
    );
  });

  it('id стабилен и различается между пунктами', () => {
    const items = parseRunbookManualTouches(FIXTURE);
    expect(runbookItemId(items[0]!.action)).toBe(items[0]!.id);
    expect(runbookItemId('  Права Admin App в UI ')).toBe(items[0]!.id);
    expect(new Set(items.map((item) => item.id)).size).toBe(items.length);
    expect(parseRunbookManualTouches(FIXTURE)[0]!.id).toBe(items[0]!.id);
  });

  it('извлекает имена секретов/переменных из backtick-токенов', () => {
    const items = parseRunbookManualTouches(FIXTURE);
    expect(items[1]!.secrets).toEqual(['MODEL_PROVIDER_KEY']);
    expect(items[2]!.secrets).toEqual(['MESSENGER_BOT_TOKEN']);
    expect(items[4]!.secrets).toEqual(['META_EDIT_PAUSE']);
    expect(items[0]!.secrets).toEqual([]);
  });

  it('бросает ошибку, если секции P4.3 нет', () => {
    expect(() => parseRunbookManualTouches('# Другой документ\n\nтекст')).toThrow(/Что остаётся руками/);
  });

  it('бросает ошибку, если в секции нет таблицы с нужной шапкой', () => {
    const md = '# Что остаётся руками (инвентарь P4.3)\n\n| А | Б |\n|---|---|\n| 1 | 2 |\n';
    expect(() => parseRunbookManualTouches(md)).toThrow(/нет таблицы/);
  });

  it('бросает ошибку на строке с неверным числом колонок — пункт не теряется молча', () => {
    const md = [
      '# Что остаётся руками (инвентарь P4.3)',
      '',
      '| Действие | Когда | Почему руками | Инструкция | Статус |',
      '|---|---|---|---|---|',
      '| только две | колонки |',
    ].join('\n');
    expect(() => parseRunbookManualTouches(md)).toThrow(/ожидалось 5 колонок/);
  });

  it('бросает ошибку на пустой колонке «Действие» и на пустой таблице', () => {
    const emptyAction = [
      '# Что остаётся руками (инвентарь P4.3)',
      '',
      '| Действие | Когда | Почему руками | Инструкция | Статус |',
      '|---|---|---|---|---|',
      '|  | когда | почему | инструкция | статус |',
    ].join('\n');
    expect(() => parseRunbookManualTouches(emptyAction)).toThrow(/пустая колонка/);
    const emptyTable = [
      '# Что остаётся руками (инвентарь P4.3)',
      '',
      '| Действие | Когда | Почему руками | Инструкция | Статус |',
      '|---|---|---|---|---|',
    ].join('\n');
    expect(() => parseRunbookManualTouches(emptyTable)).toThrow(/пуста/);
  });

  it('читает таблицу внутри секции и игнорирует таблицы после неё', () => {
    const md = FIXTURE + '\n| Ложная | Таблица |\n|---|---|\n| x | y |\n';
    expect(parseRunbookManualTouches(md)).toHaveLength(6);
  });
});

describe('classifyRunbookStatus', () => {
  it('«сделано» сворачивается, явные маркеры оставляют пункт активным', () => {
    expect(classifyRunbookStatus('**сделано** (2026-12-08)')).toBe('done');
    expect(classifyRunbookStatus('**сделано без отдельного секрета** (2026-12-08)')).toBe('done');
    expect(classifyRunbookStatus('**не сделано** (2026-12-11): ручной шаг владельца')).toBe('open');
    expect(classifyRunbookStatus('**не автоматизировано** (см. кандидат)')).toBe('open');
    expect(classifyRunbookStatus('**частично сделано**: блок — пока ручной PR')).toBe('open');
    expect(classifyRunbookStatus('**work — сделано**; **core — владелец добавит**')).toBe('open');
    expect(classifyRunbookStatus('**сделано (код)**; живой прогон впереди')).toBe('open');
    expect(classifyRunbookStatus('просто текст без маркера')).toBe('unknown');
  });
});

describe('splitTableRow', () => {
  it('не режет по экранированному пайпу и снимает внешние пайпы', () => {
    expect(splitTableRow('| a \\| b | c |')).toEqual(['a | b', 'c']);
    expect(splitTableRow('a | b')).toEqual(['a', 'b']);
    expect(splitTableRow('|---|---|')).toEqual(['---', '---']);
  });
});

describe('extractSecretNames', () => {
  it('берёт только UPPER_SNAKE токены в backticks и отбрасывает кодовые константы', () => {
    expect(
      extractSecretNames('`APP_ID` и `HARNESS_OPERATOR`, `обычный текст`, `PUT`, `BASE_PATH`, `OAUTH_SCOPE`, `a1`'),
    ).toEqual(['APP_ID', 'HARNESS_OPERATOR']);
  });
});

function jsonResponse(status: number, body: string): Response {
  return new Response(body, { status, headers: { 'Content-Type': 'text/plain' } });
}

describe('loadRunbook', () => {
  it('пробует кандидатов пути по порядку и парсит первый не-404', async () => {
    const requested: string[] = [];
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = String(input);
      requested.push(url);
      if (url.includes(RUNBOOK_PATH_CANDIDATES[0])) return jsonResponse(404, '{"message":"Not Found"}');
      return jsonResponse(200, FIXTURE);
    }) as typeof fetch;
    const result = await loadRunbook('token-123', { fetchImpl });
    expect(result.path).toBe(RUNBOOK_PATH_CANDIDATES[1]);
    expect(result.items).toHaveLength(6);
    expect(requested).toHaveLength(2);
    expect(requested[0]).toContain(`/repos/${RUNBOOK_REPO}/contents/${RUNBOOK_PATH_CANDIDATES[0]}`);
    expect(requested[0]).toContain(
      '/repos/free-autonomy-harness/fah-docs/contents/runbooks/operator-runbook.md',
    );
  });

  it('шлёт токен только в Authorization header и просит raw-текст', async () => {
    let seenHeaders: Headers | null = null;
    const fetchImpl = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      seenHeaders = new Headers(init?.headers);
      return jsonResponse(200, FIXTURE);
    }) as typeof fetch;
    await loadRunbook('token-abc', { fetchImpl });
    expect(seenHeaders).not.toBeNull();
    expect(seenHeaders!.get('Authorization')).toBe('Bearer token-abc');
    expect(seenHeaders!.get('Accept')).toContain('raw');
  });

  it('если все кандидаты 404 — понятная ошибка', async () => {
    const fetchImpl = (async () => jsonResponse(404, '{}')) as typeof fetch;
    await expect(loadRunbook('t', { fetchImpl })).rejects.toThrow(/не найден/);
  });

  it('403/401 не маскируются, ошибка runbook-формата пробрасывается', async () => {
    const forbidden = (async () => jsonResponse(403, '{}')) as typeof fetch;
    await expect(loadRunbook('t', { fetchImpl: forbidden })).rejects.toThrow(/403/);
    const bad = (async () => jsonResponse(200, '# нет секции\n')) as typeof fetch;
    await expect(loadRunbook('t', { fetchImpl: bad })).rejects.toThrow(/Что остаётся руками/);
  });
});

describe('loadRunbook / loadRunbookViewerContext: таймаут и отмена', () => {
  it('зависший fetch в loadRunbook отменяется таймаутом и даёт RunbookRequestError', async () => {
    const hangingFetch = ((_input: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
      })) as typeof fetch;
    await expect(loadRunbook('token', { fetchImpl: hangingFetch, timeoutMs: 5 })).rejects.toThrow(
      /не ответил за 5 мс/,
    );
  });

  it('внешний AbortSignal отменяет loadRunbook (AbortError пробрасывается как есть)', async () => {
    const controller = new AbortController();
    const hangingFetch = ((_input: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
      })) as typeof fetch;
    const promise = loadRunbook('token', { fetchImpl: hangingFetch, signal: controller.signal });
    controller.abort(new DOMException('aborted by unmount', 'AbortError'));
    await expect(promise).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('зависший fetch в loadRunbookViewerContext отменяется таймаутом → контекст неизвестен, без зависания', async () => {
    const hangingFetch = ((_input: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
      })) as typeof fetch;
    const context = await loadRunbookViewerContext('token', {
      fetchImpl: hangingFetch,
      timeoutMs: 5,
    });
    expect(context).toEqual({ isAdmin: null, secretNames: null });
  });

  it('внешний AbortSignal пробрасывается из loadRunbookViewerContext как AbortError', async () => {
    const controller = new AbortController();
    const hangingFetch = ((_input: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
      })) as typeof fetch;
    const promise = loadRunbookViewerContext('token', {
      fetchImpl: hangingFetch,
      signal: controller.signal,
    });
    controller.abort(new DOMException('aborted by unmount', 'AbortError'));
    await expect(promise).rejects.toMatchObject({ name: 'AbortError' });
  });
});

describe('loadRunbookViewerContext', () => {
  it('admin fah-core: ровно два запроса к key vault и ноль к fah-docs', async () => {
    const requested: string[] = [];
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = String(input);
      requested.push(url);
      if (url.endsWith(`/repos/${KEY_VAULT_REPO}`)) {
        return jsonResponse(200, JSON.stringify({ permissions: { admin: true } }));
      }
      if (url.includes(`/repos/${KEY_VAULT_REPO}/actions/secrets`)) {
        return jsonResponse(
          200,
          JSON.stringify({ secrets: [{ name: 'slot_key_1' }, { name: 'OTHER_SECRET' }] }),
        );
      }
      return jsonResponse(404, '{"message":"Not Found"}');
    }) as typeof fetch;

    const context = await loadRunbookViewerContext('token-admin', { fetchImpl });

    expect(context.isAdmin).toBe(true);
    expect(context.secretNames).toEqual(new Set(['SLOT_KEY_1', 'OTHER_SECRET']));
    expect(requested).toHaveLength(2);
    for (const url of requested) {
      expect(url).toContain(`/repos/${KEY_VAULT_REPO}`);
      expect(url).not.toContain(RUNBOOK_REPO);
    }
  });

  it('non-admin fah-core: isAdmin false, секреты не читаются', async () => {
    const requested: string[] = [];
    const fetchImpl = (async (input: RequestInfo | URL) => {
      requested.push(String(input));
      return jsonResponse(200, JSON.stringify({ permissions: { admin: false, push: false } }));
    }) as typeof fetch;

    const context = await loadRunbookViewerContext('token-user', { fetchImpl });

    expect(context).toEqual({ isAdmin: false, secretNames: null });
    expect(requested).toHaveLength(1);
    expect(requested[0]).toContain(`/repos/${KEY_VAULT_REPO}`);
    expect(requested[0]).not.toContain(RUNBOOK_REPO);
  });

  it('404/403 на репозиторий: контекст неизвестен, секреты не читаются', async () => {
    for (const status of [404, 403]) {
      const requested: string[] = [];
      const fetchImpl = (async (input: RequestInfo | URL) => {
        requested.push(String(input));
        return jsonResponse(status, '{"message":"denied"}');
      }) as typeof fetch;

      const context = await loadRunbookViewerContext('token', { fetchImpl });

      expect(context).toEqual({ isAdmin: null, secretNames: null });
      expect(requested).toHaveLength(1);
      expect(requested[0]).toContain(`/repos/${KEY_VAULT_REPO}`);
    }
  });

  it('secrets 403: isAdmin true, список секретов неизвестен', async () => {
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith(`/repos/${KEY_VAULT_REPO}`)) {
        return jsonResponse(200, JSON.stringify({ permissions: { admin: true } }));
      }
      return jsonResponse(403, '{"message":"Resource not accessible"}');
    }) as typeof fetch;

    const context = await loadRunbookViewerContext('token-admin', { fetchImpl });

    expect(context).toEqual({ isAdmin: true, secretNames: null });
  });
});
