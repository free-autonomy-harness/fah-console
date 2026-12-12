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

## Вход через GitHub OAuth (Device Flow)

Вход без паролей и без Client Secret во frontend: GitHub Device Flow
(RFC 8628 в реализации GitHub, `src/auth/oauth.ts`), без локальных аккаунтов и
без redirect/callback. Сессия привязана к неизменяемому GitHub user id; личная
хроника и права владельца ключуются по нему (логин может смениться — данные не
теряются).

После входа в шапке консоли виден блок «Ваши права»: привязка данных к GitHub
user id, выданные сессии OAuth-scopes и доступ к личной хронике (чтение и
запись). Права вычисляются только из серверно подтверждённого профиля
(`src/permissions.ts`), а не из клиентского ввода; при смене аккаунта блок
показывает user id, scopes и хронику нового пользователя.

Поток (`runDeviceFlow`):

1. Страница входа отправляет `POST https://github.com/login/device/code` с
   публичным `client_id` и `scope=read:user public_repo` (`public_repo` нужен
   для создания issue в публичном harness-core). Тело form-encoded и заголовки
   CORS-safelisted — запрос не требует preflight с origin GitHub Pages.
2. Консоль показывает `user_code` (с кнопкой копирования) и ссылку на
   `verification_uri`; если GitHub прислал `verification_uri_complete`, даёт и
   прямую ссылку с подставленным кодом.
3. Поллинг `POST https://github.com/login/oauth/access_token` с
   `grant_type=urn:ietf:params:oauth:grant-type:device_code`: `authorization_pending`
   — ждать `interval` и опрашивать снова; `slow_down` — увеличить интервал на
   5 секунд; `expired_token`/`access_denied` — явные ошибки в UI; локальный
   дедлайн по `expires_in` дублирует истечение. Поллинг останавливается
   кнопкой «Отмена» и при размонтировании страницы.
4. Токеном запрашивается `GET https://api.github.com/user`, создаётся сессия
   (user id, логин, имя, аватар, scope) и сохраняется в localStorage этого
   браузера. Выход удаляет сессию.

В UI нет ни client_secret, ни exchange-прокси: конфигурация консоли — только
публичный `client_id`. Если он не задан, страница входа показывает понятную
инструкцию (где взять client_id приложения `fah-console`), а не молчаливую
ошибку. Повторный вход оператора блока ключей («Войти с правами оператора»)
идёт через тот же Device Flow с scope `read:user public_repo repo`.

### Настройка (один раз, оператором)

1. OAuth App `fah-console` уже создан (Settings → Developer settings →
   OAuth Apps → fah-console); Client ID есть у оператора.
2. В настройках приложения включите Device Flow (галочка «Enable Device Flow»).
3. Callback URL для Device Flow не вызывается: можно оставить уже
   зарегистрированный `https://free-autonomy-harness.github.io/harness-console/`,
   вход через код устройства его не использует.
4. Client Secret в консоли не вводится, не хранится и никуда не отправляется:
   держите его только в настройках приложения на GitHub (для возможного
   будущего серверного fallback, см. ниже). Если раньше в этом браузере был
   сохранён адрес exchange-прокси — он больше не используется, на странице
   входа достаточно `client_id`.

### CORS GitHub Device Flow на Pages

Браузер на `https://free-autonomy-harness.github.io` выполняет POST-запросы к
`github.com/login/device/code` и `github.com/login/oauth/access_token`
напрямую. Запросы сделаны CORS-simple (form-encoded тело, только safelisted
заголовки), поэтому preflight не выполняется; читаемость ответа зависит от
`Access-Control-Allow-Origin` на стороне GitHub. Песочница харнеса не имеет
сетевого доступа к github.com, поэтому live-проверка — шаг оператора /
external verifier после merge+deploy:

```bash
# Ответ должен содержать access-control-allow-origin, разрешающий origin Pages:
curl -s -i -X POST https://github.com/login/device/code \
  -H 'Origin: https://free-autonomy-harness.github.io' \
  -H 'Accept: application/json' \
  --data 'client_id=<CLIENT_ID>&scope=read%3Auser'
```

и живой вход в деплой консоли: user_code отображается, после ввода его на
github.com/login/device консоль попадает в dashboard без ручного exchange.
Если GitHub не отдаст CORS-заголовки (запрос уйдёт, но ответ будет непрочитаем
— в консоли браузера `TypeError: Failed to fetch`), fallback — минимальный
serverless `exchange` endpoint на любом доступном HTTPS-хостинге (не
Cloudflare Worker: он недоступен), который единственный держит Client Secret
и проксирует `login/oauth/access_token`; контракт и пример прокси сохранены в
истории репозитория (README до перевода на Device Flow). Client Secret при
этом возвращается только на сервер, во frontend и localStorage его по-прежнему
нет.

### Безопасность

- Запрашиваются минимальные scope `read:user public_repo`: профиль плюс
  создание issue в публичном harness-core; доступ к приватным репозиториям не
  запрашивается (операторский повторный вход дополнительно запрашивает `repo`
  осознанно).
- `client_secret` и другие секреты в клиентский бандл не встраиваются
  (проверка `no-client-secrets` в CI харнеса); в Device Flow они не нужны вовсе.
- Access token сессии хранится в localStorage — компромисс полностью
  статического приложения (Pages без бэкенда). Для чувствительных данных
  сервер должен сам выполнять OAuth-обмен и выпускать HttpOnly session
  cookie; модули `src/auth/` изолируют логику и рассчитаны на такую замену.
- Device Flow-запросы не содержат state/redirect: защита пользователя —
  одноразовый user_code, который он вводит сам на github.com; отказ
  (`access_denied`) и истечение (`expired_token`) показываются как явные ошибки.

### Проверки

Юнит-тесты Vitest покрывают: формирование `POST device/code` (client_id+scope
form-encoded, без секретов), разбор ответа (device_code, user_code,
verification_uri, defaults), машину поллинга (`authorization_pending` → пауза
`interval`, `slow_down` → +5 c, `expired_token`, `access_denied`, неизвестные
ошибки), локальное истечение по `expires_in`, отмену опроса (null без
запросов), полный `runDeviceFlow` (device/code → user_code → токен → профиль
→ сессия; config_missing без сети; отказ/отмена/провал профиля как AuthResult),
legacy-конфигурацию с exchangeUrl (clientId сохраняется), а также
создание create_repo-задачи:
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
с замоканным GitHub API. E2E также проверяет вход через Device Flow: понятную
инструкцию при отсутствии client_id (приложение `fah-console`, секрет не
нужен), запрос `device/code` (публичный client_id + scope), показ user_code,
поллинг `authorization_pending` → `access_token` (grant_type Device Flow,
device_code, без client_secret), отмену без сессии, смену аккаунта (вход A →
запись в личной хронике → выход → вход B (запись A не видна, права и scopes
соответствуют B) → возврат к A; каждый вход — новый код устройства) и отказ
`access_denied` — явная ошибка без сессии и токена.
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
живой round-trip требует включённого Device Flow в OAuth App `fah-console` и
live-проверки CORS на Pages (см. выше).
