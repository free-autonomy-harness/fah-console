# harness-console

Target-репозиторий harness; задачи и надзор — в `harness-core` (target:console).

## Разработка

Vite-приложение (React + TypeScript) с входом через GitHub OAuth, base path
`/harness-console/`. После deploy-workflow страница доступна на
https://free-autonomy-harness.github.io/harness-console/

```bash
npm ci                  # установка строго по package-lock.json
npm run typecheck       # tsc --noEmit
npm test                # vitest run (однократный прогон)
npm run test:coverage   # vitest run --coverage (провайдер @vitest/coverage-v8)
npm run build           # production-сборка в dist/
npm run preview         # vite preview (учитывает base path)
npm run test:e2e        # Playwright-smoke против vite preview (base /harness-console/)
```

Браузерный smoke (`app.browser.e2e.ts`, `@playwright/test` в devDependencies)
проверяет: логин-страницу без ошибок консоли, отрисовку операторского блока
при замоканном GitHub API (слоты «задан/не задан»), полный цикл оператора —
добавление, ротацию, переименование (PUT нового имени + DELETE старого),
удаление и изменение количества слотов `HARNESS_KEY_SLOTS` — с перечитыванием
статуса «задан/не задан» после каждой операции и без утечки значения ключа
в DOM/localStorage/audit-запрос, отказ при 403 (без ложного успеха) и скрытие
блока для не-оператора. GitHub API подменяется маршрутами Playwright, реальные
записи не выполняются. Нужны браузер Playwright (или
`PLAYWRIGHT_CHROMIUM_EXECUTABLE=/path/to/chrome`) и `npm run build`.
Дополнительно внешний verifier харнеса выполняет свой browser smoke против
деплоя.

## Live-дашборд FAH

После OAuth основным содержимым консоли является дашборд проектов и задач, а не
локальная демо-хроника. Дашборд выполняет только GET-запросы к GitHub REST с
access token текущей сессии в `Authorization` header (отдельный операторский
блок ключей описан ниже и использует запись):

- `GET /repos/free-autonomy-harness/harness-core/contents/targets/<alias>.yml`
  для `fain`, `console`, `integrations`, `core`; из манифеста читаются `alias`,
  `repo`, опциональные `name`, `deployment.url` и `chronicle_url`;
- `GET /repos/free-autonomy-harness/harness-core/issues?state=all&labels=target:<alias>`
  с пагинацией; pull request'ы из смешанного issues API отфильтровываются;
- `GET /repos/free-autonomy-harness/harness-core/issues/<number>/comments` для
  связанных PR (progress-комментарий) и итога задачи: state-комментарий
  harness (`<!-- harness-state v1 -->` с JSON `summary`, fallback на строку
  «Сделано: …»).

Состояния выводятся из `harness:task`, `harness:active`/`harness:continue`,
`harness:done`, `harness:failed`/`harness:blocked` и
`harness:needs-approval`. Верхняя карточка объединяет последние `done` между
проектами. Отдельная ссылка ведёт на
https://free-autonomy-harness.github.io/harness-chronicle/.

Ошибка манифеста, issues или comments изолируется в соответствующей карточке:
остальные проекты и локальная хроника продолжают работать. Ответы 401/403/404,
сетевые сбои, пустые и malformed payload имеют явный error/empty state; сессия
при ошибке API не удаляется автоматически. Live-ссылка показывается только если
она действительно задана в target-манифесте.

## События и модули из шины (P8.1)

Под дашбордом есть блок «События и модули FAH» (`src/components/EventBusPanels.tsx`,
логика в `src/eventBus.ts`) — это отдельный поток данных из event-bus, не дублирующий
dashboard-issues. Данные публичные: консоль выполняет только GET без
`Authorization` (в блоке нет и не может быть токенов шины), поэтому блок работает
в рамках той же OAuth-сессии и не зависит от прав пользователя.

Хранилище шины публикует два файла (константы в `src/config.ts`):

- `data/events.jsonl` — append-only JSONL-лог, новые события дописываются в конец:
  `{"type":"task.done","title":"…","detail":"…","url":"https://… (issue/run/PR)",
  "received_at":"2026-12-11T10:00:00Z","source":"harness-core"}`. Консоль показывает
  последние `EVENT_FEED_LIMIT` (20) событий, новые сверху, со ссылкой на issue/run/PR,
  временем `received_at` и источником.
- `data/modules.json` — реестр независимых модулей-репозиториев:
  `{"name":"harness-console","kind":"console","enabled":true,
  "healthcheck":"https://…","repo":"owner/name","readme":"README.md",
  "entrypoint":"src/main.tsx"}`. Для каждого модуля показывается статус
  «включён/отключён» (отсутствие `enabled` = включён), ссылки на репозиторий,
  README, entrypoint и healthcheck; отключённый или битый модуль отображается
  со статусом и не ломает страницу.

Хранилище ищется по кандидатам `EVENT_BUS_BASE_URL_CANDIDATES` (raw main-ветки
`harness-core`, затем GitHub Pages репозитория): первое успешное чтение выигрывает,
как в `RUNBOOK_PATH_CANDIDATES`. Ответ 404 от всех кандидатов означает «шина пока
ничего не публиковала» — это пустое состояние, а не ошибка. Обновление: вручную по
кнопке «Обновить» и автоматически раз в `EVENT_BUS_REFRESH_INTERVAL_MS` (60 с).

Изоляция ошибок та же, что у дашборда: 403/500/сеть и malformed-файл дают явный
error state внутри своего блока (лента и реестр независимы), остальная страница
продолжает работать. Толерантный парсинг: отдельные malformed-строки JSONL и записи
реестра без имени пропускаются с подсчётом («пропущено некорректных строк: N»);
файл, в котором нет ни одной корректной строки, — ошибка формата, а не тихая
пустая лента. Не-https `url` и непарсящиеся даты отбрасываются по одному полю,
событие остаётся.

Публикация самих файлов `data/events.jsonl` и `data/modules.json` — обязанность
шины в `harness-core` (родительская задача P8): до публикации консоль показывает
пустые состояния, после — реальные события daily/publish и реестр модулей. Живая
проверка UI на проде возможна только после merge+deploy (external verifier).

## Создание репозитория через задачу харнесу

Кнопка «Создать репозиторий» на дашборде открывает форму: имя
(`harness-<slug>`, только `a-z`, `0-9`, дефис и подчёркивание, не длиннее 100
символов), target/template (`vite` или `leaf`) и короткое описание.

По submit консоль создаёт **только issue** в `free-autonomy-harness/harness-core`
OAuth-токеном текущей сессии (`POST /repos/free-autonomy-harness/harness-core/issues`)
с детерминированным текстом `создай репо \`harness-<slug>\``, `template: …` и
описанием. Прямого создания репозитория из браузера нет и не было; запуск
выполняет существующий контур issue → triage → manage/repo-new. Issue создаётся
без labels: GitHub может молча отбросить labels у пользователя без push-доступа,
поэтому запуск возможен по тексту тела, а лейбл (если нужен) вешает on-open
automation.

После ответа консоль показывает ссылку на созданную issue, статус «отправлено
харнесу» и панель отслеживания цепочки (`src/createRepoStatus.ts`,
`CreateRepoStatusPanel`). Панель раз в 15 секунд (и по кнопке «Проверить
сейчас») читает issue и её state-комментарии (`harness-state v1`) и показывает
одну из фаз: `pending` (ждём triage), `active` (харнес выполняет
manage/repo-new), `done` (репозиторий создан — ссылка из ответа харнеса либо,
если харнес её не опубликовал, вычисленный адрес, помеченный как неподтверждённый),
`failed`/`needs-approval` (причина из ответа харнеса дословно: дубликат имени,
`HARNESS_AUTOCREATE_REPOS` выключен, дневной лимит, clarify) и следующий шаг.
Ложного success нет: репозиторий не показывается как созданный до `harness:done`
или закрытия issue харнесом, тихие ошибки опроса показываются как «статус не
получен», а не как успех. Ошибки создания issue (нет прав, дубликат имени)
показываются текстом из ответа GitHub; не-JSON и malformed 2xx-ответы тоже не
считаются созданием issue. Опрос — только GET; консоль ничего не создаёт напрямую.

### Живой прогон (выполняет оператор / external verifier после merge+deploy)

1. Подготовить `harness-core`: `HARNESS_AUTOCREATE_REPOS` включён, дневной лимит
   не исчерпан, on-open automation вешает labels.
2. В live-консоли под оператором создать issue через форму с именем
   `harness-console-e2e` и template `leaf`; убедиться, что labels при создании
   не отправляются (запуск по тексту `create_repo`).
3. Наблюдать панель статуса до фазы `done`; сверить ссылку на репозиторий
   `free-autonomy-harness/harness-console-e2e`. Если цепочка встала — причина и
   следующий шаг видны в панели (failed/needs-approval), false success не
   показывается.
4. Удалить тестовый репозиторий только доверенным процессом: `manage /
   repo-new` с `mode=delete` (не вручную), и зафиксировать удаление в дневнике
   (issue #15 в harness-core).
5. Записать результат живого прогона в дневник #15; браузерный verify против
   деплоя выполняет внешний verifier.

## Операторский блок: ключи провайдера (только для admin)

На дашборде есть блок «Ключи провайдера» для репозитория
`free-autonomy-harness/harness-core` (константы в `src/config.ts`). Обычным
пользователям блок не показывается; показывается только после подтверждения
GitHub, что у сессии есть admin-доступ к репозиторию (`GET /repos/...`,
`permissions.admin`), плюс необязательный allowlist логинов
`KEY_OPERATOR_LOGINS` в `src/config.ts`. Окончательное enforcement — на
стороне GitHub; клиентское гейтирование — только косметика.

Что делает блок:

- Показывает слоты секретов `N`VIDIA_API_KEY_1..N (имя собирается в рантайме,
  поэтому статический guard не видит полный литерал), статус «задан/не задан» и
  время обновления (`GET /repos/.../actions/secrets`, значения секретов API
  не отдаёт, поэтому маска не показывается), плюс переменную
  `HARNESS_KEY_SLOTS` (`GET /repos/.../actions/variables/HARNESS_KEY_SLOTS`).
- Добавление, ротация, переименование, удаление ключа и изменение количества
  слотов — через GitHub Actions secrets/variables API тем же OAuth-токеном
  пользователя. Значение вводится в поле без записи в state/localStorage и
  шифруется sealed box (libsodium, `crypto_box_seal`) публичным ключом
  репозитория (`GET .../actions/secrets/public-key`) перед отправкой
  (`PUT .../actions/secrets/<name>`). Открытый текст никуда, кроме libsodium
  в памяти, не попадает; поле очищается до отправки запроса.
- Переименование: GitHub не умеет переименовывать секреты — создаётся новый
  секрет и удаляется старый; если удаление не удалось, результат помечается
  как частичный, а не как успех.
- Перед записью показывается, что изменится (репозиторий, действие, слот,
  actor); само значение в подтверждение не входит. После записи создаётся
  audit-комментарий в дневнике (`POST /repos/.../issues/15/comments`) с
  действием, репозиторием, слотом, временем и actor — без значений. Если
  audit не создался, изменение считается применённым, а UI предлагает
  повторить audit.
- При ответе 403 блок сообщает, какой scope/право нужен (классический scope
  `repo` либо fine-grained токен с Secrets: write и Variables: write) и не
  делает вид, что запись удалась. Обычная сессия входа запрашивает только
  `read:user public_repo`, поэтому оператору показывается кнопка повторного
  входа с `repo` («Войти с правами оператора»).

## Вход через GitHub OAuth

Вход без паролей: authorization code flow GitHub, без локальных аккаунтов.
Сессия привязана к неизменяемому GitHub user id; личная хроника и права
владельца ключуются по нему (логин может смениться — данные не теряются).

После входа в шапке консоли виден блок «Ваши права»: привязка данных к GitHub
user id, выданные сессии OAuth-scopes и доступ к личной хронике (чтение и
запись). Права вычисляются только из серверно подтверждённого профиля
(`src/permissions.ts`), а не из клиентского ввода; при смене аккаунта блок
показывает user id, scopes и хронику нового пользователя.

Поток:

1. Страница входа сохраняет одноразовый `state` (sessionStorage) и
   перенаправляет на `https://github.com/login/oauth/authorize` с
   `client_id`, `redirect_uri` и `scope=read:user public_repo` (`public_repo` нужен
   для создания issue в публичном harness-core).
2. GitHub возвращает `?code=...&state=...` на адрес консоли (callback).
   Параметры сразу стираются из URL, `state` проверяется на совпадение и
   одноразовость.
3. `code` обменивается на access token **только через серверный
   exchange-прокси**: `client_secret` в браузер не попадает и в клиентском
   коде не хранится.
4. Токеном запрашивается `GET https://api.github.com/user`, создаётся сессия
   (user id, логин, имя, аватар, scope) и сохраняется в localStorage этого
   браузера. Выход удаляет сессию.

### Настройка (один раз, оператором)

1. Создайте GitHub OAuth App: Settings → Developer settings → OAuth Apps.
2. Callback URL: `https://free-autonomy-harness.github.io/harness-console/`
   (для локальной разработки — `http://localhost:<port>/harness-console/`).
3. Разверните exchange-прокси, держащий `GITHUB_CLIENT_SECRET` на сервере.
   Контракт: `POST <proxy>` с JSON `{"code": "...", "redirect_uri": "..."}`,
   ответ — JSON `{"access_token": "...", "scope": "read:user public_repo"}` либо
   `{"error": "...", "error_description": "..."}`. Прокси обязан проверять
   origin и одноразовость кода и не логировать коды и токены.
4. На странице входа консоли введите `client_id` и URL прокси — значения
   сохраняются в localStorage браузера (это публичные данные, не секреты).

Минимальный пример прокси (Cloudflare Worker; секреты только в env воркера):

```js
export default {
  async fetch(request, env) {
    const cors = {
      'Access-Control-Allow-Origin': 'https://free-autonomy-harness.github.io',
      'Access-Control-Allow-Headers': 'Content-Type, Accept',
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
    };
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: cors });
    }
    if (request.method !== 'POST') {
      return new Response('method not allowed', { status: 405, headers: cors });
    }
    const { code, redirect_uri } = await request.json();
    const github = await fetch('https://github.com/login/oauth/access_token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        client_id: env.GITHUB_CLIENT_ID,
        client_secret: env.GITHUB_CLIENT_SECRET,
        code,
        redirect_uri,
      }),
    });
    return new Response(await github.text(), {
      status: github.status,
      headers: { ...cors, 'Content-Type': 'application/json' },
    });
  },
};
```

### Безопасность

- Запрашиваются минимальные scope `read:user public_repo`: профиль плюс
  создание issue в публичном harness-core; доступ к приватным репозиториям не
  запрашивается.
- `client_secret` и другие секреты в клиентский бандл не встраиваются
  (проверка `no-client-secrets` в CI харнеса).
- Access token сессии хранится в localStorage — компромисс полностью
  статического приложения (Pages без бэкенда). Для чувствительных данных
  сервер должен сам выполнять OAuth-обмен и выпускать HttpOnly session
  cookie; модули `src/auth/` изолируют логику и рассчитаны на такую замену.
- Хроника хранится локально по ключу `chronicle:<github user id>`: два
  пользователя на одном браузере не видят записи друг друга, правка доступна
  только владельцу сессии. Серверную авторизацию в продакшене нужно
  проверять по серверной сессии, а не по присланному клиентом id.

### Проверки

Юнит-тесты Vitest покрывают: генерацию и одноразовость `state`, сборку
authorize URL без секретов, отказ при поддельном `state` и при
`access_denied`, обмен кода через прокси (JSON и form-encoded), блокировку
повторного использования `code`, создание сессии по профилю, изоляцию
хроники между user id и права гостя, а также создание create_repo-задачи:
валидацию имени/template/описания, детерминированный текст issue без labels,
ошибки GitHub (403/422/duplicate/HARNESS_AUTOCREATE_REPOS/clarify) без ложного
success, malformed 2xx и сетевые сбои. Отдельно покрыт опрос цепочки
create_repo (`createRepoStatus`): pending/active/done/failed/needs-approval,
причина из state-комментария, подтверждённая и вычисленная ссылки на
репозиторий, ошибки 401/403/404/500/сети без ложного success. Операторский блок ключей покрыт тестами:
состояния слотов (задан/нет), маскирование, sealed-box roundtrip,
add/rotate/rename/delete/HARNESS_KEY_SLOTS, 403 без ложного успеха и audit,
частичный rename, audit-комментарий без значений. Сквозной браузерный сценарий
(логин → панель → полный цикл оператора: add/rotate/rename/delete/слоты с
перечитыванием статуса «задан/не задан», sealed-box запись без утечки значения
в DOM/localStorage/audit; 403 без ложного успеха) покрыт `npm run test:e2e`
с замоканным GitHub API. E2E также проверяет старт входа неавторизованным
(authorize-переход на github.com с публичным client_id, callback на этот деплой,
scope `read:user public_repo` и одноразовым state в sessionStorage) и смену
аккаунта: вход A → запись в личной хронике → выход → вход B (запись A не видна,
права и scopes соответствуют B) → возврат к A (хроника A вернулась); каждый
обмен code уходит на exchange-прокси без client_secret и токенов.
Браузерный сценарий цепочки create_repo (форма → issue → статусы харнеса:
`done` со ссылкой на репозиторий, `harness:blocked` с причиной
HARNESS_AUTOCREATE_REPOS, 422 при создании issue) также покрыт `npm run test:e2e`.
Блоки шины покрыты unit-тестами (`src/eventBus.test.ts`: JSONL — валидные строки,
пустой файл, BOM/CRLF, malformed-строки, не-https url; реестр — не-массив, записи
без имени, disabled-модули; fetch-обёртка — 403/500/404, сетевой сбой, перебор
кандидатов адреса, format-ошибка, AbortError) и `npm run test:e2e`: лента и реестр
видны (включая отключённый модуль), кнопка «Обновить» перечитывает хранилище,
периодическое обновление по 60-секундному интервалу (ускорено `page.clock`),
403/malformed дают ошибки внутри блоков без падения страницы, пустое хранилище
(404) — пустые состояния без ошибок, чтение идёт без `Authorization`.
Сетевые вызовы в тестах замоканы:
живой round-trip требует настроенного OAuth App и exchange-прокси (см. выше).
