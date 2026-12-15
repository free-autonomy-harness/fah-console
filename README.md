# fah-console

Target-репозиторий harness; задачи и надзор — в `fah-core` (target:console).

## Разработка

Vite-приложение (React + TypeScript) с входом через GitHub OAuth, base path
`/fah-console/`. После deploy-workflow страница доступна на
https://free-autonomy-harness.github.io/fah-console/

```bash
npm ci                  # установка строго по package-lock.json
npm run typecheck       # tsc --noEmit
npm test                # vitest run (однократный прогон)
npm run test:coverage   # vitest run --coverage (провайдер @vitest/coverage-v8)
npm run build           # production-сборка в dist/
npm run preview         # vite preview (учитывает base path)
npm run test:e2e        # Playwright-smoke против vite preview (base /fah-console/)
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

- `GET /repos/free-autonomy-harness/fah-core/contents/targets` — листинг
  каталога targets (contents API), единственный источник списка проектов:
  алиас — имя файла `*.yml` без расширения, посторонние записи (каталоги,
  README, `.yaml`) пропускаются, список сортируется. Новый leaf-проект
  появляется в дашборде сам, без правки кода консоли; сбой листинга — явная
  ошибка всего дашборда (остальные блоки работают);
- `GET /repos/free-autonomy-harness/fah-core/contents/targets/<alias>.yml`
  для каждого алиаса из листинга; из манифеста читаются `alias`, `repo`,
  опциональные `name`, `deployment.url` и `chronicle_url`;
- `GET /repos/free-autonomy-harness/fah-core/issues?state=all&labels=target:<alias>`
  с пагинацией; pull request'ы из смешанного issues API отфильтровываются;
- `GET /repos/free-autonomy-harness/fah-core/issues/<number>/comments` для
  связанных PR (progress-комментарий) и итога задачи: state-комментарий
  harness (`<!-- harness-state v1 -->` с JSON `summary`, fallback на строку
  «Сделано: …»).

Состояния выводятся из `harness:task`, `harness:active`/`harness:continue`,
`harness:done`, `harness:failed`/`harness:blocked` и
`harness:needs-approval`. Верхняя карточка объединяет последние `done` между
проектами. Отдельная ссылка ведёт на сайт хроники
https://free-autonomy-harness.github.io/fah-chronicle/ (репозиторий
`fah-chronicle`; в target-манифесте можно переопределить её полем
`chronicle_url`).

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
  "received_at":"2026-12-11T10:00:00Z","source":"fah-core"}`. Консоль показывает
  последние `EVENT_FEED_LIMIT` (20) событий, новые сверху, со ссылкой на issue/run/PR,
  временем `received_at` и источником.
- `data/modules.json` — реестр независимых модулей-репозиториев:
  `{"name":"fah-console","kind":"console","enabled":true,
  "healthcheck":"https://…","repo":"owner/name","readme":"README.md",
  "entrypoint":"src/main.tsx"}`. Для каждого модуля показывается статус
  «включён/отключён» (отсутствие `enabled` = включён), ссылки на репозиторий,
  README, entrypoint и healthcheck; отключённый или битый модуль отображается
  со статусом и не ломает страницу.

Хранилище ищется по кандидатам `EVENT_BUS_BASE_URL_CANDIDATES` (raw main-ветки
`fah-core`, затем GitHub Pages репозитория): первое успешное чтение выигрывает,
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
шины в `fah-core` (родительская задача P8): до публикации консоль показывает
пустые состояния, после — реальные события daily/publish и реестр модулей. Живая
проверка UI на проде возможна только после merge+deploy (external verifier).

## Создание репозитория через задачу харнесу

Кнопка «Создать репозиторий» есть на карточке каждой issue и в общей шапке
дашборда. Она открывает одну и ту же форму: имя — произвольный slug 2–31
символа (только `a-z`, `0-9` и дефис; обязательный префикс `harness-` не нужен
и не добавляется, правило зеркалит `AUTO_SLUG_RE` из fah-core), template
(`vite`) и короткое описание. При открытии с issue форма показывает
её номер, ссылку и исходный `target:<alias>`.

По submit консоль создаёт **только issue** в `free-autonomy-harness/fah-core`
OAuth-токеном текущей сессии (`POST /repos/free-autonomy-harness/fah-core/issues`)
с детерминированным текстом `создай репо \`<slug>\``, целой строкой
`template: …` (triage её сейчас не читает) и описанием. Прямого создания репозитория из браузера нет и не
было. Дальше работает существующий контур: issue → triage харнеса →
manage/repo-new. Текст `create_repo` в теле — только маркер для triage-ветки
создания; запуск задачи выполняется по labels, которые triage вешает сам
(`target:<alias>`, `harness:task` и т.п.). Issue создаётся без labels: GitHub
может молча отбросить labels у пользователя без push-доступа, поэтому
классификация — работа triage, а не консоли. Форма предлагает только template
`vite` (target-репо под задачу): `_dispatch_repo_new` всегда создаёт
vite-репозиторий. `leaf` (служебный лист) консоль не создаёт вовсе — только
ручной trusted dispatch.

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

При переходе в `done` панель автоматически перезагружает весь dashboard-источник
`contents/targets`. Новый репозиторий появляется карточкой только после того,
как `manage/repo-new` опубликовал корректный `targets/<alias>.yml`: консоль не
добавляет оптимистичную карточку по одному POST issue. Кнопка «Обновить список
проектов» в финальном статусе повторяет чтение, если публикация манифеста стала
доступна позже. Ссылка на созданный репозиторий при этом остаётся видна даже
при ошибке повторной загрузки дашборда.

### Живой прогон (выполняет оператор / external verifier после merge+deploy)

1. Подготовить `fah-core`: `HARNESS_AUTOCREATE_REPOS` включён, дневной лимит
   не исчерпан, on-open automation вешает labels.
2. В live-консоли под оператором нажать «Создать репозиторий» на карточке issue,
   выбрать template `vite` и ввести имя `console-e2e`; убедиться, что
   labels при создании не отправляются (labels вешает triage харнеса, а не консоль).
3. Наблюдать панель статуса до фазы `done`; сверить ссылку на репозиторий
   `free-autonomy-harness/console-e2e`. После автоматического
   перечитывания `contents/targets` проверить появление его target-карточки в
   списке проектов; при более поздней публикации манифеста нажать «Обновить
   список проектов». Если цепочка встала — причина и следующий шаг видны в
   панели (failed/needs-approval), false success не показывается.
4. Удалить тестовый репозиторий только доверенным процессом: `manage /
   repo-new` с `mode=delete` (не вручную), и зафиксировать удаление в дневнике
   (issue #15 в fah-core).
5. Записать результат живого прогона в дневник #15; браузерный verify против
   деплоя выполняет внешний verifier.

## Прогоны и audit-дневник

Раздел «Прогоны» консоли работает с существующими GitHub Actions workflow —
бизнес-логика dispatch/publish в JS не дублируется:

- **История** последних 15 прогонов `core / dispatch`, `core / publish` и
  `work / agent`: статус/conclusion, время, ссылка на run и target/issue,
  распознанные из `display_title` (`console #66`, `[console] …`, `#66`).
  Репозитории workflow берутся из target-манифестов алиасов `core` и `work`
  (плюс `fah-core` как кандидат), а сами workflow ищутся точным совпадением
  имени через `GET /actions/workflows` — пути и id файлов не хардкодятся.
- **Ручной запуск** `core / dispatch`, `core / publish` и `work / test-user`
  через `workflow_dispatch` на default branch. Поля формы читаются из
  live-файла workflow (`workflow_dispatch.inputs`); если файл недоступен или не
  парсится, используется базовая схема (`target`, `issue`, для publish ещё
  `run_id`) с явной note. Ответ GitHub на неподходящие inputs (422) показывается
  текстом, а не маскируется под успех.
- **Отмена** активного прогона (`queued`/`in_progress`) через
  `POST /actions/runs/{id}/cancel`; 409 «уже завершён» и ошибки прав видны явно.
- **Retry** выполняется комментарием `/harness retry` к задаче из
  `display_title` — запускается существующий контур харнеса, ничего нового
  консоль не выдумывает.
- **Только оператор**: права определяются по `GET /repos/free-autonomy-harness/fah-core`
  (`permissions.push`/`admin`) для OAuth-токена текущей сессии. Не-оператор видит
  историю, но кнопки действий скрыты с объяснением; GitHub остаётся источником
  истины — 401/403/404/409/422 показываются как есть.
- **Audit-дневник**: каждое действие (dispatch/cancel/retry) дописывает
  комментарий в issue #15 с маркером `<!-- console-audit v1 -->`: actor, action,
  workflow, run/issue, target, время, ссылка. Значения вычищаются от строк,
  похожих на токены; токен сессии в audit не попадает. Консоль только
  добавляет свои комментарии и не трогает harness-state и чужие данные.

Ошибки раздела изолированы: недоступный каталог workflow, история или audit не
ломают дашборд и локальную хронику.

## Стартовый экран и результаты test-user (P6.5)

Сразу после входа сверху — короткий выбор основного сценария
(`src/components/StartNavigation.tsx`, пункты в `src/consoleNav.ts`):
«Обзор», «Создать репозиторий», «Ключи провайдера», «Прогоны»,
«Результаты test-user» — с пояснением каждого действия. Выбор сделан
доступным radio-контролом: один `<label>` на пункт (клик по всей карточке),
нативные стрелки клавиатуры, focus-подсветка всей зоны нажатия
(`:focus-within`) и checked-подсветка карточки; текст не рвётся по буквам.
Сетка адаптивна: при 320/375 px одна колонка, на широком экране —
аккуратные колонки равной ширины, горизонтального скролла нет
(проверяется e2e на 320/375/768). Выбор прокручивает страницу к якорю
раздела; «Создать репозиторий» дополнительно открывает форму.
Операторские редкие функции (runbook, ручные шаги) вынесены из основного
сценария в отдельный раздел «Оператору» ниже и доступны по одноимённой
ссылке под выбором. Глобальное правило полей больше не растягивает
checkbox/radio на всю ширину — чекбоксы чек-листа и radio-карточки
остаются компактными контролами рядом с подписью.

Раздел «Результаты test-user» (`src/testUser.ts`,
`src/components/TestUserResults.tsx`) показывает реальные данные
существующих контуров харнеса, только GET токеном сессии:

- сводки вердиктов из дневника fah-core (#15): комментарии с маркером
  `<!-- test-user:verdict -->` (проект, вердикт, дата, расхождения, живой
  URL, ишью) — тот же источник, что дневной дайджест `core / daily`;
- последние прогоны workflow `work / test-user` в fah-work (резолвится
  каталогом раздела «Прогоны» через манифесты targets): время,
  статус/conclusion, ссылка на run, краткая причина при неуспехе;
- обогащение из учредительного issue проекта: последний полный вердикт
  с маркером `<!-- harness-test-user v1 -->` даёт краткую причину
  (первый пункт «Сломано/раздражает») и ссылки на PR, если они опубликованы.

Состояния честные: loading — «Загружаем…», нет данных — понятный empty
(в том числе когда test-user на паузе и его задачи не создаются),
недоступны оба источника — error с причиной и кнопкой «Повторить»,
недоступен один — данные другого плюс предупреждение. Пара
«вердикт ↔ конкретный прогон» не выдумывается: daily диспатчит проекты
в одну секунду, поэтому вердикты и прогоны показываются отдельными
списками со своими ссылками (issue/дневник/живой проект/PR/run).

## Операторский блок: ключи провайдера (только для admin)

На дашборде есть блок «Ключи провайдера» для репозитория
`free-autonomy-harness/fah-core` (константы в `src/config.ts`). Обычным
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
  в памяти, не попадает; поле очищается только после успешной записи. При
  ошибке (например, 403 без scope `repo`) значение остаётся в форме на текущей
  странице; повторный вход перезагружает страницу, поэтому после входа его
  нужно ввести снова.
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
  `repo` либо fine-grained токен с Secrets: write и Variables: write), показывает
  фактические scope текущей сессии, не очищает введённое значение, пока страница
  не перезагружена, и предлагает повторный вход с `repo` («Войти с правами
  оператора»);
  без `repo` GitHub возвращает 403 на secrets/variables API, поэтому повторный
  вход идёт через web flow с расширенным scope. Обычная сессия входа
  запрашивает только `read:user public_repo`.
## Вход через GitHub OAuth (Authorization Code Flow)

Вход без паролей через стандартный GitHub web flow (`src/auth/webFlow.ts`):
кнопка «Войти через GitHub» редиректит на `github.com/login/oauth/authorize`,
GitHub возвращает пользователя на адрес приложения с одноразовым
`?code=…&state=…`, серверный обменный endpoint меняет code на access token
(client_secret есть только у него), сессия привязывается к неизменяемому
GitHub user id; личная хроника и права владельца ключуются по нему (логин
может смениться — данные не теряются). В блоке оператора и на экране ошибки
403 показываются фактические scope текущей сессии и причина отказа (не
хватает классического `repo` для Actions secrets/variables); введённое в
форму значение при 403 не сбрасывается, пока страница не перезагружена.

После входа в шапке консоли виден блок «Ваши права»: привязка данных к GitHub
user id, выданные сессии OAuth-scopes и доступ к личной хронике (чтение и
запись). Права вычисляются только из серверно подтверждённого профиля
(`src/permissions.ts`), а не из клиентского ввода; при смене аккаунта блок
показывает user id, scopes и хронику нового пользователя.

Поток (`startWebFlowLogin` → `OAuthCallbackPage`):

1. Страница входа сохраняет в sessionStorage одноразовый state (16 случайных
   байт через `crypto.getRandomValues`) и делает
   `window.location.assign` на
   `https://github.com/login/oauth/authorize?client_id=…&redirect_uri=…&scope=read:user public_repo&state=…&allow_signup=true`.
   `redirect_uri` — origin страницы плюс base path
   (`https://free-autonomy-harness.github.io/fah-console/` в проде); он
   обязан совпадать с Callback URL OAuth-приложения. В authorize-запросе
   секрета нет и быть не может.
2. GitHub возвращает пользователя на `redirect_uri` с `code` и `state`, либо
   с `error=access_denied&error_description=…`, если запрос отклонён.
3. `OAuthCallbackPage` разбирает параметры, сверяет `state` со значением из
   sessionStorage (mismatch — явная ошибка, сессии нет и обмен не вызывается),
   стирает `code` из URL (`history.replaceState`) и отправляет
   `POST code + redirect_uri` на обменный endpoint (`exchangeUrl` из
   настроек). Тело form-encoded и заголовки CORS-safelisted — запрос не
   требует preflight.
4. Обменный endpoint — единственный держатель client_secret — вызывает
   `POST https://github.com/login/oauth/access_token` с `client_id`,
   `client_secret`, `code`, `redirect_uri` и возвращает консоли
   `{access_token, token_type, scope}`; ошибки GitHub (например,
   `bad_verification_code`: code истёк или уже использован) отдаются как
   `{error, error_description}` с HTTP 400.
5. Токеном запрашивается `GET https://api.github.com/user`, создаётся сессия
   (user id, логин, имя, аватар, scope) и сохраняется в localStorage этого
   браузера. Выход удаляет сессию.

Ключи хранятся с префиксом `fah-console:`. При первом чтении после
переименования `harness-console` → `fah-console` срабатывает одноразовая
legacy-миграция: если нового ключа нет, значение читается из
`harness-console:` (сессия, `oauth:app-config` с client_id и exchangeUrl,
отметки runbook, хроника и прочие ключи), копируется в новый префикс, а
legacy-ключ удаляется только после подтверждённой записи. Существующий
новый ключ всегда имеет приоритет над legacy.

В UI нет client_secret и он не может там появиться: клиентская сборка не
содержит секрета (guard `no-client-secrets` в CI харнеса), обмен выполняется
только через настроенный серверный endpoint. Если client_id или адрес
обменного endpoint не заданы, кнопка входа неактивна и на странице входа
показана понятная инструкция.

### Повторный вход оператора блока ключей

Кнопка «Войти с правами оператора» (блок «Ключи провайдера») в первую
очередь использует web flow: если в настройках заданы client_id и обменный
endpoint, консоль делает обычный редирект на `authorized`-адрес с scope
`read:user public_repo repo` — возврат и обмен идут по тому же пути, что и
обычный вход (`startWebFlowLogin` → callback → новый токен с `repo`).
Device flow остаётся только явным запасным вариантом, когда обменный endpoint
не настроен: из браузера запросы к `github.com/login/device/code`
блокируются CORS — GitHub не отдаёт соответствующие заголовки, поэтому fetch
падает с «Failed to fetch» (`device_flow_failed`); экран `DeviceCodePage`
предупреждает об этом честно и предлагает настроить обменный endpoint.
Scope `repo` нужен GitHub для Actions secrets/variables: без него запись
ключей возвращает 403, а консоль показывает фактические scope сессии и
оставляет введённое значение в форме до ухода со страницы. После возврата
из повторного входа страница перезагружена, поэтому значение нужно ввести
заново.

### Обменный endpoint: референсная реализация

`oauth_exchange_server.py` — минимальный HTTP-сервис (только stdlib,
Python 3.10+), который хранит client_secret и делает обмен:

```bash
GITHUB_CLIENT_ID=Ov23li… GITHUB_CLIENT_SECRET=*** \
EXCHANGE_ALLOWED_ORIGINS=https://free-autonomy-harness.github.io \
PORT=8787 python3 oauth_exchange_server.py
```

- принимает только `POST /token` (form-encoded `code` и `redirect_uri`,
  JSON-ответы, `Cache-Control: no-store`) и `GET /healthz` для проверки;
- CORS-allowlist по Origin (`EXCHANGE_ALLOWED_ORIGINS`), чужой Origin — 403;
- пересылает в GitHub `grant_type=authorization_code` с `client_id` и
  `client_secret`, отдаёт клиенту токен либо ошибку GitHub как есть;
- секрет и выданные токены не пишутся в логи; конфигурация только через
  переменные окружения, при отсутствии секрета сервис не стартует.
  (`GITHUB_TOKEN_URL` переопределяется только для отладки/интеграционной
  проверки против стаба GitHub.)

В проде сервис ставится за TLS-терминирующим прокси (nginx/caddy/LB) на любом
доступном HTTPS-хостинге; секрет — в env/secret-manager хостинга, не в
репозитории и не в клиентском бандле. Контракт зафиксирован тестами:
клиентская сторона — `src/auth/webFlow.test.ts`, серверная — интеграционная
проверка против стаба GitHub (обмен, ошибки, CORS, отсутствие секрета в логах).

### Настройка (один раз, оператором)

1. OAuth App `fah-console` (Settings → Developer settings → OAuth Apps →
   fah-console): Callback URL = `https://free-autonomy-harness.github.io/fah-console/`
   — совпадает с `redirect_uri`, который шлёт консоль. Device Flow включать не
   обязательно: повторный вход оператора идёт тем же web flow с scope `repo`
   (Device Flow — только запасной вариант и из браузера падает на CORS).
2. Развернуть обменный endpoint (см. выше) с `GITHUB_CLIENT_ID` /
   `GITHUB_CLIENT_SECRET` и allowlist origin Pages.
3. На странице входа консоли ввести client_id и адрес обменного endpoint —
   оба значения публичные, сохраняются в localStorage этого браузера.

### Безопасность

- Запрашиваются минимальные scope `read:user public_repo`: профиль плюс
  создание issue в публичном fah-core; доступ к приватным репозиториям
  не запрашивается (операторский повторный вход дополнительно запрашивает
  `repo` осознанно).
- `state` — 16 случайных байт в sessionStorage, сверяется при callback и
  используется один раз: подмена callback (`state` не совпал), отказ
  (`access_denied`) и ошибки обмена показываются как явные ошибки без
  создания сессии и без запроса на обмен.
- `client_secret` не встраивается в клиентский бандл и не хранится в
  браузере (проверка `no-client-secrets` в CI харнеса): секрет вводится
  только в настройках обменного endpoint на сервере.
- Access token сессии хранится в localStorage — компромисс полностью
  статического приложения (Pages без бэкенда). Для чувствительных данных
  сервер должен сам выполнять OAuth-обмен и выпускать HttpOnly session
  cookie; модули `src/auth/` изолируют логику и рассчитаны на такую замену.

### Live-проверка (оператор / external verifier после merge+deploy)

Песочница харнеса не имеет сетевого доступа к github.com и к обменному
endpoint, поэтому живой вход проверяется против деплоя: настроить OAuth App
и endpoint по шагам выше, в консоли нажать «Войти через GitHub» — редирект на
github.com, после подтверждения возврат на
`/fah-console/` и дашборд под своим аккаунтом (user id в блоке «Ваши
права» соответствует аккаунту GitHub). Отказ на github.com и истёкший code
показывают явную ошибку без сессии.

### Проверки

Юнит-тесты Vitest (`src/auth/webFlow.test.ts`) покрывают: формирование
authorize-URL (client_id, redirect_uri, scope, state, allow_signup, без
секретов), старт входа (state 32 hex из crypto, сохранение в sessionStorage,
вызов редиректа, config_missing без client_id и без адреса endpoint, разные
state на два старта), разбор callback (`code`+`state`, `access_denied` с
описанием, неполный callback, посторонние параметры, пустой search), обмен
code на токен (form-encoded `code`+`redirect_uri` без client_secret, разбор
access_token/scope, ошибки endpoint — 4xx с error, не-JSON, сетевой сбой,
2xx без access_token, пустой/некорректный/не-http адрес — config_missing без
сети) и полный `runWebFlowCallback` (state сверён → обмен → профиль → сессия
с GitHub user id и scopes из ответа endpoint; mismatch/отсутствие state —
без сети; access_denied; сбой обмена; сбой профиля; config_missing).
Конфигурация (`src/auth/appConfig.test.ts`): roundtrip client_id +
exchangeUrl с обрезкой пробелов, чтение legacy-настроек эпохи Device Flow
(без exchangeUrl), null/битый JSON/объект не той формы. Legacy-миграция
namespace localStorage (`src/auth/storage.test.ts`): сессия, конфиг,
отметки runbook и хроника переносятся в `fah-console:` без потери, legacy
удаляется только после подтверждённой записи, при неудачной записи
fallback-чтение из legacy продолжается. Device Flow
(`src/auth/oauth.test.ts`) остаётся покрытым как запасной вариант входа.

Сквозной браузерный сценарий `npm run test:e2e` (замоканные GitHub API,
authorize и обменный endpoint): понятная инструкция при отсутствии client_id
и адреса endpoint (секрет в браузер не вводится), клик по кнопке — редирект
на `github.com/login/oauth/authorize` с корректными client_id/redirect_uri/
scope и непредсказуемым state без client_secret, callback с code запускает
ровно один обмен (form-encoded code + redirect_uri), сессия создаётся с
user id из GitHub-профиля, URL очищается от code/state; смена аккаунта
(вход A → запись в личной хронике → выход → вход B: запись A не видна, права
и scopes соответствуют B → возврат к A; каждый вход — новый state и свой
code, обмен по code как на настоящем endpoint); отказ `access_denied` и
подменённый `state` — явная ошибка без сессии и без единого запроса на
обмен. Повторный вход оператора идёт через web flow с операторским
scope (`read:user public_repo repo`): редирект на перехваченный authorize,
возврат по тому же пути, блок ключей разблокируется; при недоступном обменном endpoint остаётся
запасной Device Flow (`DeviceCodePage`) с честным предупреждением про CORS —
в браузере запросы к github.com/login/device/code падают с «Failed to fetch».
Legacy-миграция `harness-console:` → `fah-console:` покрыта отдельным
сценарием: сессия, client_id+exchangeUrl, отметки runbook и хроника
переносятся без потери. Отдельный create_repo-сценарий
открывает форму кнопкой на карточке issue, выбирает template, отправляет заявку,
получает `harness:done` и проверяет появление нового target в повторном листинге.
Операторский блок ключей и шина также покрыты; реальный вход в живом деплое —
шаг оператора / external verifier (см. выше).
