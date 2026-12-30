# Dialogue, audit intake, journey and rewards

Approved by user; CRM is existing Supabase. Preserve local adapter parity and existing bot flows.

1. Repair URL rendering and conversation fallbacks; keep quiz and handoff state.
2. Capture free-form audit request durably on the existing lead, then send configured calendar.
3. Use existing AI provider and active library catalogue to suggest a validated personal track.
4. Extend existing profiles with a compact journey/activity snapshot; use existing events for awards.
5. Add authenticated Telegram Mini App for track, progress and awards; existing host and database.
6. Extend existing reminders with next-step recommendations, opt-out and concurrency protection.
7. Verify with mocked Telegram/AI integration tests, auth tests, lint, typecheck and production build.

No deployment or production data writes performed by this implementation plan. Migration and deployment requirements will be reported explicitly.

Implemented: intake, conversational routing, catalogue-validated track, authenticated Mini App,
compact daily activity, atomic rewards/completion and claimed next-step reminders. The gift-link
callback also preserves later stages. No production schema or deployment was changed.

Verified: full Node suite, lint, production build; eight real public destinations from Supabase
responded HTTP 200. All migrations and repeatability/atomic claims were executed in isolated
PostgreSQL/WASM. Browser smoke test passed at 320 and 390 px with synthetic data and Telegram SDK.
Live Telegram clients and production cron deliveries remain deployment smoke checks.
Screenshots are in `.agent/artifacts/`.

The live Anthropic smoke check returned HTTP 400 / insufficient credits on the configured
account. Real response quality cannot be checked until its balance is replenished. Provider
failures are handled in dialogue, audit intake and material analysis without webhook retries;
saved requests, materials and tracks are retained. Regression coverage includes these failures.
Lint and production build passed after the failure handling changes; 31 test cases passed
(30 in the full suite, plus the subsequently added outage regression in the 12-case targeted suite).

Launch prerequisites: apply migration 014, deploy, configure the chosen AI provider, and explicitly
enable LIBRARY_FOLLOWUPS_ENABLED with CRON_SECRET for scheduled reminders. No production
migration, deployment, credit purchase or real Telegram message was performed.

Repository notes: documentation paths mentioned by AGENTS.md currently do not exist. Existing uncommitted storage optimizations and user documentation changes are preserved.

## Qwen follow-up (requested by user)

Use one provider switch in the existing generation boundary, preserving prompts, limits and
all bot/database flows. Configure AI_PROVIDER, QWEN_API_KEY, QWEN_BASE_URL, QWEN_MODEL.
The base URL is explicit because Model Studio keys/endpoints are regional and workspace-specific.
Update runtime readiness, env template, local fields and a short Russian setup guide. Add a
config-only / opt-in live CLI check. Verify request/response/error contracts for both providers,
then run the conversation/audit/track regressions with Qwen mocks, lint and production build.
No Qwen credential has been supplied; a real provider call remains a post-configuration check.
Implemented and verified: 39 tests in the full suite, 12 conversation/audit/journey cases
additionally run with Qwen mocks, ESLint and production build all passed. Config-only CLI
correctly reports the missing QWEN_API_KEY. Local provider is set to qwen; existing secrets
are retained. No live AI calls, database writes or deployment occurred in this follow-up.

## Журнал разработки — TRUE SPACE Revenue OS, 27 декабря 2026

- Ветка `feature/revenue-os-traffic-hub`, база `f310662`. В 020 синхронизированы проверки v1, отозваны унаследованные права записи и добавлена остановка кандидата с атомарной блокировкой `pending`-заданий. Добавлены общие фикстуры и автоматические тесты с двумя подключениями.
- Node.js 24.14.1 — 189 тестов, в том числе 77 новых тестов Traffic Hub. PostgreSQL 17.12 — 13 проверок, включая действительное параллельное выполнение, обе гонки остановки и модель прав legacy Supabase. ESLint, TypeScript и сборка Next.js прошли. Сборка выдала предупреждение о регионе локального QueueClient.
- На PGlite прошли повторные проверки Broadcast, Journey и Threads Agent Stars/Tribute через штатные сценарии миграций. Внешние вызовы заменены заглушками.
- [ExecPlan Traffic Hub](plans/traffic-hub.md) содержит инвентаризацию PostgREST, Storage и платежей, сравнение с TG Secretary, порядок перехода и условия отката. Аудит источников выполнен по Git. Проверки рабочего источника, Docker, переноса и восстановления собственной БД относятся к следующему этапу.
- Независимая проверка — PASS. Developer `/root/traffic_developer`, Supervisor `/root/traffic_supervisor`. Supervisor повторил 189 тестов Node, 13 тестов PostgreSQL, линтер и проверку типов. Коммит ядра — `005eb78`.

## Журнал разработки — TRUE SPACE Revenue OS, этап 2.3

- Реализация в `feature/revenue-os-traffic-hub` от `611563f`. Добавлены нативный адаптер `postgres`, роли двух БД, закрытый файловый доступ с SHA-256, операторский CLI и синтетическая репетиция. Рабочий Supabase остаётся доступен через прежний драйвер.
- `node scripts/verify-revenue-postgres.mjs` — код 0 на PostgreSQL 17.12, PostgREST 14.8 и age 1.3.2. Проверены 18 RPC, 22 операции чтения и отдельные конкурентные записи через оба драйвера, оплата и возвраты, TLS, разделение ролей, перенос и сверка 23 таблиц. Из шифрованных архивов восстановлены NeuroSeller и синтетическая БД TG Secretary с проверкой ACL. Проверено восстановление и закрытое чтение HTML. Оба цикла бэкапа и восстановления заняли 10 488–11 909 мс на синтетике.
- `node --test tests/*.test.mjs` — 189/189. `npm.cmd run lint`, `npx.cmd tsc --noEmit`, `npm.cmd run build` и три сценария PGlite — код 0. Compose 2.40.3 прошёл `config --format json`. Docker Engine недоступен. Рабочая сеть, схема источника, развёртывание и переключение остаются отдельным этапом.
- По итогам ревью карточка хранилища показывает PostgreSQL. Репетиция подтверждает, что незнакомая таблица в `public` останавливает экспорт до создания архива и манифеста. `neuroseller_schema_migrations` остаётся отдельным исключением для служебных метаданных.

- Независимая проверка этапа 2.3 — PASS после одного цикла исправлений. Developer `/root/postgres_developer`, Supervisor `/root/postgres_supervisor`. Исправлены подпись PostgreSQL на главной и отказ экспорта при неизвестной таблице. Supervisor повторил 189 тестов Node, 13 проверок Traffic Hub на PostgreSQL 17.12, линтер, TypeScript, сборку, три сценария на PGlite и проверки Compose и shell. Полная репетиция с TLS, PostgREST и age прошла. Сверены 23 таблицы, обе БД и закрытый HTML восстановлены. Две синтетические проверки резервного копирования и восстановления заняли суммарно 26 440 мс. Запуск Docker Engine, рабочий источник и реальные миграции TG Secretary остаются отдельными проверками допуска к переключению.

## Traffic Hub Stage 3

Migration 021 adds scoped source intake, evidence-based qualification jobs, an operator digest and confirmed internal preparation in the existing Next.js application. The [ExecPlan](plans/traffic-hub.md) and [source contract](../docs/TRAFFIC_HUB.md) document requirements and the local verification path. Public traffic activation, external CRM writes, notifications and outreach require separate authorization.

- Developer `/root/traffic_stage_developer`, Supervisor `/root/traffic_stage_supervisor`. Итог — PASS после одного цикла исправлений. Независимые регрессии воспроизвели пересечение ключей с 020 и подготовку по устаревшей квалификации. Исправлены обе границы и проверены повторно.
- `node scripts/verify-revenue-postgres.mjs` на PostgreSQL 17.12, PostgREST 14.8, TLS и age — код 0 на исправленной версии. Проверены два синтетических источника через рабочие обработчики, конкурентная обработка, отзыв ключей, исключения и повторы после сбоев. Сверены 30 таблиц, импортирован снимок 020 с префиксным событием, восстановлены две синтетические БД и закрытый HTML. Обе проверки резервного копирования и восстановления заняли суммарно 11 016 мс.
- Независимо прошли 189 тестов Node, 13 регрессий Traffic Hub на PostgreSQL, линтер, TypeScript, сборка Next.js и три сценария PGlite с заглушками. На исправленной версии повторены полный нативный прогон, линтер, TypeScript и `git diff --check`. Реальные интеграции и проверка Docker вынесены в согласованные следующие этапы.

## TRUE SPACE Revenue OS, этап 4 — 29 декабря 2026

- База ветки `d5a04fd`. Миграция 022 и `/api/traffic/v1/engagement` добавляют историю действий и владельца коммуникации по Telegram ID. Секретарь, Чувачок, владелец и Business Tracker используют разные права. CRM NeuroSeller и действующие офферы читаются по ссылкам на исходные записи. Атрибуция и ограничения Traffic Hub используются только для подтверждённой личности.
- Сценарии включают квалификацию, выраженное разрешение контакта, ожидание 24 часа, назначение и подготовку следующего шага, перехват владельцем, отказ, повтор и откат. Локальный клиент `scripts/revenue-engagement.mjs` использует тот же контракт. Боевые отправки, изменение аккаунтов и подключение внешнего Tracker требуют отдельной пилотной проверки.
- `node --test` — 193/193. `node scripts/verify-traffic-hub-postgres.mjs` — 13/13. Линтер с исключением локальной папки инструментов `.data`, TypeScript и сборка Next.js — код 0. Сборка выдала прежнее предупреждение о регионе локальной Vercel Queue. Проверки PGlite для Broadcast, Journey и Stars/Tribute прошли с заглушками HTTP.
- `node scripts/verify-revenue-postgres.mjs` на PostgreSQL 17.12 с TLS, PostgREST 14.8 и age 1.3.2 — код 0 у Developer `/root/revenue_integration_developer`. Проверены Stage 3, Stage 4 через рабочие HTTP-обработчики и локальный клиент, ACL, перенос 32 таблиц, импорт 019–021 в 022, шифрованное копирование и восстановление двух временных БД. Использовалась синтетика.
- Первый независимый прогон выявил рассогласование поздней привязки после отказа. 022 теперь применяет отказ до выдачи квитанции и постановки задания. Точный повтор сохраняет историческую квитанцию. Повторный прогон трёх сценариев PGlite прошёл. Для прежней проверки рассылок также устранена недетерминированность миллисекундной границы в тестовых данных. Логика рассылок осталась прежней.
- Итоговый независимый Supervisor `/root/revenue_integration_supervisor` — PASS после одного цикла исправлений. На замороженной версии повторены полный PostgreSQL/PostgREST/TLS/age-прогон, 81 целевой тест Node, проверки CLI на loopback, линтер, типы и Git diff. Два сценария восстановления заняли суммарно 8 848 мс.

## TRUE SPACE Revenue OS, этап 5 — 29 декабря 2026

- Ветки от `6ab9da0` (Revenue OS) и `048374f` (TG Secretary V1). Миграция 023 и Alembic `v1_revenue_bridge` подключают структурированный журнал TG Secretary к общему API. Просроченное согласие, устаревшая версия входящего или каталога, конкурирующий владелец и отказ закрывают допуск. Неизвестный исход требует сверки владельцем.
- На нативном PostgreSQL 17 проверены явное согласие для согласованной даты и контекстного срока, свежесть согласия после входящего, полномочия, конкурентные операции и сверка доставки. `python -B scripts/verify-local-postgres.py` в TG Secretary завершился с кодом 0. После регрессии на устаревший ретрай результат — 91 passed, 1 skipped (отдельный сквозной сценарий).
- Сквозной сценарий использует настоящий Runtime, loopback HTTP и действующий CLI. Telegram и Qwen синтетические. Продажи представлены операторским CLI. Доступ установленного Dot к CLI и клиентская доставка требуют отдельной проверки.
- На сквозном прогоне код 0 подтвердил работу Runtime, HTTP и CLI и повторную сверку уже записанного исхода. Полный прогон до исправления совместимости с Python 3.10 прошёл все проверки PostgreSQL, включая 34 таблицы, импорт 019–022 и зашифрованное восстановление двух БД с ACL, затем остановился на первом HTTP-вызове Runtime. Исправлены общий таймаут HTTP и разбор UTC на Python 3.10.

- Независимый Supervisor `/root/lifecycle_supervisor` — PASS после одного цикла исправлений. На окончательном коде полный `node scripts/verify-revenue-postgres.mjs` с реальными PostgreSQL 17.12, TLS, PostgREST, age и двумя worktree завершился с кодом 0. Проверены 18 RPC, права, миграции 019–022 в 023, сверка 34 таблиц и восстановление обеих тестовых БД. Сквозной сценарий прошёл за 23,04 с. Повторены 193 теста Node, ESLint, сборка с TypeScript, строгий OpenSpec, 91 отдельный тест TG Secretary на PostgreSQL и три регрессии по итогам ревью.

## TRUE SPACE Revenue OS, этап 6 — 30 декабря 2026

- Базы веток Revenue OS `fe35235` и TG Secretary `15c725f`. Миграция 024 и Alembic `v1_revenue_ownership` отделяют назначение диалога от подготовки реактивации. Автоматизация сверяет происхождение отражённого сообщения по области доверенной квитанции. Чужое или неопределённое отражение удерживает диалог. Версия ответственности инвалидирует результат Qwen и черновик при перехвате и последующем возврате.
- Developer `/root/coordination_developer`, Supervisor `/root/coordination_supervisor`. Итоговый независимый PASS после одного цикла исправлений. Полный `node scripts/verify-revenue-postgres.mjs` на PostgreSQL 17.12, TLS, PostgREST, age и с фактическим TG Runtime завершился с кодом 0. Проверены 18 RPC, 35 таблиц, обновление снимков 019–023 до 024, права и восстановление обеих тестовых баз. Отдельная проверка миграций TG Secretary и pytest на PostgreSQL завершились с кодом 0, 91 тест прошёл. Сквозной тест из полного прогона покрывает отдельно пропущенный сценарий.
- Прошли проверка типов, Next.js build, ESLint, CLI tests и строгая валидация OpenSpec. Источник доверенных квитанций реального Dot и доставка Telegram остаются условиями допуска к внешней проверке.

## TRUE SPACE Revenue OS, этапы 7 и 8 — 30 декабря 2026

- Threads Outreach `4082103` использует существующие результаты поиска и квалификации. Два синтетических наблюдения прошли рабочий HTTP-обработчик и сохранились за одним кандидатом PostgreSQL. Повтор вернул прежние квитанции. Исходящие сценарии прошли прежние тесты с заглушками.
- По метаданным и заголовкам рабочих реестров подтверждён фактический диапазон Business Tracker. Сквозная проверка использовала настоящий Revenue API с ролью Tracker и синтетический ответ Sheets. Проверены несовпадающий диапазон, частичный сбой, нулевые и пустые значения и раздельные валюты.
- Developers `/root/threads_bridge_developer` и `/root/tracker_bridge_developer`, Supervisor `/root/connectors_supervisor`. Оба этапа получили независимый PASS после одного цикла исправлений. `node --test tests/*.test.mjs` — 204/204. Целевые проверки двух CLI — 15/15, ESLint прошёл. Дополнительный совместный PostgreSQL-прогон завершился с кодом 0.

## TRUE SPACE Revenue OS, интеграционный пилот — 30 декабря 2026

- Базы Revenue `eeeffb8`, Threads `4082103`, TG Secretary `74919da`. Общий прогон входит в `node scripts/verify-revenue-postgres.mjs --integration-pilot`. Проверка Чувачка включается отдельно через `--dot-pilot`. `--dot-pilot-mock` маркирует техническую репетицию как `scripted_cli`.
- Рабочий коннектор Threads подтвердил авторизованную сессию. Одна публикация публичного официального аккаунта прошла CLI источника, настоящий HTTP-обработчик и одноразовую PostgreSQL со схемой 024. Повтор вернул прежнюю квитанцию. Наблюдение не содержало согласия или подтверждённой идентичности. В Git вошли только синтетические фикстуры.
- Через подключённый Google-коннектор прочитан фактический диапазон `'Воронка — экспорт'!A2:K18`, сверены заголовки, строка итога, типы счётчиков и денежных полей. Проверено, что ячейка импорта в «Мои материалы» доступна и показывает подключённую сводку. Содержимое рабочих строк и числовые итоги в Git и тестовую БД не переносились. Собственный CLI ждёт отдельный read-only OAuth.
- Threads `535f45d` фиксирует точное тело пакетов и выбранный origin. Supervisor `/root/pilot_threads_supervisor` подтвердил PASS после исправления нормализации длины ссылки. Проверены повтор после потери части квитанций, остановка при конфликте, завершение после успешного результата, совместимость предыдущих команд и сценарий Outreach с заглушками. Линтер изменённых скриптов запущен из установленных зависимостей основного workspace.
- Проверка рабочего пространства Чувачка остановилась при запуске браузерного инструмента из-за несовместимой структуры `agents` в локальной конфигурации Codex. Протокол запуска на компьютере пользователя описан в контракте. Действующая Telegram-сессия и фактический источник доверенной квитанции не проверялись. Для TenChat готов контракт ручной контролируемой передачи и синтетическая проверка.

- Общий пилот под Node.js 24.14.1 и PostgreSQL 16.16 завершился с кодом 0. Проверены синтетический диалог в TG Secretary (1 сквозной pytest), миграции 022–024, роли PostgreSQL, повтор событий Threads и TenChat, частичный отказ Business Tracker, передача ответственности и отказ от контакта. Повторены 204 теста Node.js и ESLint изменённых скриптов. Сокращённый режим не запускал PostgREST и зашифрованное резервирование.
- Репетиция `--dot-pilot-mock` подтвердила чтение каталога и дела, затем запись `propose/share_learning` в PostgreSQL. Режим `--dot-pilot` без подключения завершился с кодом 1 по тайм-ауту. Временный файл ключа удалён, одноразовый сервер остановлен. Сам Чувачок и доставка Telegram остаются вне этого подтверждения.
- Supervisor `/root/stage9_pilot_supervisor` — PASS для синтетического пилота. Независимо прошли общий прогон, репетиция CLI, 204 теста Node.js, TypeScript, ESLint и поиск типовых форматов секретов. Threads проверен на `535f45d`, TG Secretary на `74919da`.
