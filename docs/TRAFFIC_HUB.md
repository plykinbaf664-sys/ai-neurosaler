# Traffic Hub v1

Traffic Hub runs in the existing Next.js server. It uses the native PostgreSQL Traffic Hub connection and migration 021. This contract covers synthetic and authorized sources. Credential issuance, deployment, external CRM writes, notifications, and outreach require separate operational approval.

## Credentials

Provision each source with its own `ingest` credential. A source is fixed by the credential. The request supplies the observation channel separately. The migrator provisions credentials in `public.traffic_credentials` with a stable non-secret actor label, one scope, and SHA-256 of the complete opaque token. Generate 32 random bytes and encode them as unpadded base64url after the `th1_` prefix. Give the raw token to the source via its secret store. Audit and backup contain only the digest, actor and credential ID. Treat encrypted snapshots and credential digests as sensitive.

For a source, grant `verified_platforms` only for platforms on which it can establish control of the exact stable provider account identifier. Grant `may_assert_permission` only to sources that can capture express contact permission for the specific verified channel. Keep names, display handles, similarity, and unverified account references out of `verified`. Use separate `read` and `operate` credentials for operators. An operator may have both credentials with the same actor label. Rotation creates a new key for that actor. Revocation sets `revoked_at` on the old key and takes effect on subsequent requests, including replays. The server never accepts an actor or credential scope from the request body.

All requests use `Authorization: Bearer th1_…`. POST requests use `Content-Type: application/json`. Responses are private and use `Cache-Control: no-store`.

## Ingest

POST `/api/traffic/v1/observations` accepts one observation or `{"events":[...]}`. A request may contain 1–25 observations and at most 128 KiB (UTF-8). Every observation uses the following fields. An adapter should assign a stable event ID before attempting delivery.

```json
{
  "schemaVersion": 1,
  "eventId": "form-observation-781",
  "channel": "telegram",
  "subjectId": "connector-account-28",
  "observedAt": "2026-12-20T10:20:30.000Z",
  "evidenceUrl": "https://example.test/evidence/781",
  "signals": [
    { "code": "consulting_need", "quote": "We need help reviewing our sales handoff." },
    { "code": "contact_permission", "quote": "Please contact me on this Telegram account." }
  ],
  "verified": [
    { "platform": "telegram", "id": "example-provider-account-id", "verificationRef": "synthetic-proof-781" }
  ]
}
```

Use a lowercase slug for channel and platform, a canonical UTC timestamp with milliseconds, and an HTTPS evidence reference without a query or fragment. `subjectId` is a stable source-local account identifier. Supply the customer or partner's exact relevant excerpts where possible and minimize personal information. The allowed signal codes are `consulting_need`, `education_need`, `partnership_offer`, `request_contact`, `contact_permission` and `do_not_contact`. Quotes up to 500 characters support those claims. Use empty arrays for missing signals or verified identifiers. Up to 12 signals and four explicit verified identifiers are accepted per observation. The server stores the evidence exactly as submitted and does not fetch the URL or send data to an AI provider.

Malformed observations reject the entire batch with 400. Results are listed in input order. An accepted observation starts background work, `suppressed` keeps evidence without scheduling outbound work, and `exception` preserves the evidence for review. Exact replays on the same source and event ID return the original receipt with `replayed: true`. A changed replay returns 409 with all item results. Valid siblings still commit and the changed observation is audited alongside the original. 401 indicates missing, unknown or revoked credentials. 403 indicates the wrong scope. 413 indicates an oversized request and 415 indicates the wrong content type. Retry 503 on delivery failure with the original event IDs and contents.

Platform claims with a valid verification grant can link independent sources and platforms. A claim that conflicts with another established identity is quarantined and holds the affected candidates for review. Migration 020 IDs have no verification provenance. A trusted claim overlapping one of those IDs creates a quarantined case rather than adopting the old mapping. First attribution means the source and observed timestamp attached to the first accepted candidate record. An older timestamp on a later event stays visible in its evidence.

## Background work and operator use

Set `TRAFFIC_POSTGRES_URL` on the server. The cron endpoint, GET `/api/cron/traffic-hub`, uses the existing `CRON_SECRET` and requires `TRAFFIC_WORKER_ENABLED=1`. The checked-in Vercel schedule is daily at 12:30 UTC. An authorized host scheduler may invoke the same endpoint more frequently to meet a shorter qualification target. Each invocation handles up to 50 jobs within a 20-second processing budget. The database atomically processes one observation per statement. A broken connection rolls back unfinished work. A handled database error retries with backoff and records a critical exception after five failed attempts. Observe queue age and failed counts when setting cadence and capacity.

The worker derives Consulting, Education, Both or Unknown from explicit need signals. It routes leads and partners separately, records reason codes, and ranks an explicit contact request higher for leads. Missing evidence and contradictory lead/partner evidence create exceptions. The candidate detail connects the classification to the original evidence. A clean qualified lead can automatically receive a route proposal with evidence references for internal CRM and outreach preparation. CRM readiness requires a verified/authorized subject. Outreach readiness additionally requires explicit permission from an authorized source for that verified channel. Every proposal records that external actions are disabled. New evidence cancels active preparations and blocks readiness while qualification is pending, including retry delays. A clean completed qualification restores proposal visibility automatically when the candidate has no other hold. Pause, suppression, and open or identity-contested exceptions also gate preparation.

GET `/api/traffic/v1/operations` requires a read credential. It returns queue health, a bounded digest of candidates with qualification summaries ordered by the last qualification or operator state update, and open exceptions with critical items first. GET with `?candidateId=<uuid>` returns first attribution, classification, proposal, observation excerpts, exception details, the current preparation gate, recent operator actions and existing preparations. Evidence and exception records can contain sensitive content. Read credentials should be restricted to operators authorized to inspect it.

POST to the same path requires an operate credential and accepts `commandId`, `candidateId` and `action`. Both IDs are UUIDs. Retry a command with its original ID and payload. A changed request with the same actor and command ID returns a conflict.

| Action | Additional fields | Behavior |
| --- | --- | --- |
| `claim` | | Assigns an unowned case to the credential's actor. |
| `pause`, `resume` | | The owner pauses or resumes internal preparation. Pausing cancels active preparation. |
| `suppress` | | Records durable opt-out and blocks pending work and preparation. An explicit `do_not_contact` observation also suppresses the candidate. |
| `acknowledge_exception` | `exceptionId`, `reason` | Records operator acknowledgment. It cannot resolve or merge a contested identity. |
| `prepare_crm`, `prepare_outreach` | `source`, `eventId` | The owner confirms a specific qualifying observation and records internal preparation when evidence, ownership, qualification, pause, suppression and exception guards allow it. |

Apply SQL 021 and reapply the native ACL before running the feature. Recovery includes all seven additional tables, including revocations, jobs' associated observation metadata, exceptions, and preparation audit. The snapshot loader recognizes inventories through 019, 020, and 021. A newer snapshot requires an equally new target schema. Applying a post-restore migration remains a separate change.

## Stage 4. Общий контур коммуникаций

Миграция 022 добавляет координацию обращения внутри текущего Next.js и PostgreSQL. Traffic Hub ведёт атрибуцию, проверенные идентификаторы и ограничения источников. NeuroSeller остаётся источником карточек лидов, профиля эксперта и действующих офферов. Контур хранит ссылку на выбранный оффер и возвращает актуальные условия из каталога. Он ведёт историю решений и передачи ответственности по подтверждённому Telegram ID. Тела разговоров остаются в системах, где были получены.

### Подключение

Используйте `/api/traffic/v1/engagement` с заголовком `Authorization: Bearer th1_…`. Отдельные учётные данные `engagement_secretary`, `engagement_sales`, `engagement_owner` и `engagement_tracker` создает уполномоченный мигратор в реестре `traffic_credentials`. Обычные ключи Traffic Hub для маршрута не подходят. Поля источника и проверки платформ относятся к ключам наблюдений Traffic Hub. Используйте отдельные метки исполнителей, проверяйте отзыв ключа и выдавайте только нужную роль.

| Чтение | Роль и результат |
| --- | --- |
| `GET ?view=catalogue` | Секретарь, продажи и владелец. Действующие офферы и профили экспертов NeuroSeller с позиционированием, условиями и ценами. |
| `GET ?view=queue` | Продажи и владелец. До 25 созревших обращений с допустимой реактивацией и текущей ревизией. |
| `GET ?view=assigned` | Продажи. До 25 текущих назначений исполнителя, в том числе переданных владельцем. |
| `GET ?view=case&telegramId=<decimal>` | Секретарь, владелец или назначенный исполнитель продаж. Ответственность, этап, выбранный оффер, связи с CRM и Traffic Hub, до 50 последних принятых фактов в хронологическом порядке. |
| `GET ?view=digest` | Business Tracker с отдельным ключом. Только сводные счётчики без Telegram ID, истории, цен и деталей обращений. |

`POST` принимает объект с `commandId` (UUID), `telegramId` в виде десятичной строки и `action`. Сохраняйте тот же `commandId` и тело при повторе, в том числе при потере ответа. Другая команда с тем же ID считается конфликтом. Для действий, меняющих текущую ответственность или решение, передавайте полученную из чтения `expectedRevision`.

| Действие | Роль и назначение |
| --- | --- |
| `inbound` | Секретарь передаёт установленный Telegram ID и время реального входящего `occurredAt` в UTC. Рабочий коннектор передаёт также положительный `messageId` в виде строки для порядка сообщений с одинаковым временем. Новое входящее отзывает устаревшую инициативу продаж. |
| `qualify` | Секретарь передаёт направление `education`, `consulting` или `both` и `offerId` из активного каталога. |
| `permission`, `wait` | Секретарь фиксирует отдельное выраженное разрешение контакта и переход к ожиданию. Пилотный порог без ответа — 24 часа после записи ожидания на сервере. |
| `claim`, `propose` | Продажи забирают созревший кейс и сохраняют следующее действие `share_learning`, `schedule_consultation` или `send_offer`. Последнее означает подготовить отправку предложения для рассмотрения владельцем. |
| `takeover`, `release`, `transfer` | Владелец перехватывает, освобождает или передаёт дело конкретному `salesActor`. |
| `opt_out` | Секретарь или владелец регистрируют запрет контакта. Он переживает повторы и последующие входящие. |

Перед выбором и подготовкой реактивации проверьте право контакта, текущую ревизию и состояние кейса. Для подтверждённой связи с Traffic Hub учитывайте ограничения источника. Используйте только стабильный Telegram ID. Ник и совпадение имени не связывают записи. Если подтверждённая привязка появилась после отказа, Traffic Hub возвращает suppressed при приёме и блокирует задание. Исторический ответ на уже принятый ранее запрос остаётся прежним при точном повторе.

### Работа Чувачка, TG Secretary и Business Tracker

Чувачок может использовать готовый [локальный клиент](../scripts/revenue-engagement.mjs) через явно подключённый компьютер Dot, если эта возможность включена для аккаунта. Задайте `REVENUE_ENGAGEMENT_ORIGIN` и `REVENUE_ENGAGEMENT_TOKEN` в одобренном локальном окружении. Клиент принимает ключ только из окружения и отправляет его только заданному HTTPS origin. Для синтетического локального прогона разрешён HTTP на literal loopback. Ни токен, ни Telegram-сессию не передавайте в инструкции или чат.

```text
node scripts/revenue-engagement.mjs catalogue
node scripts/revenue-engagement.mjs queue
node scripts/revenue-engagement.mjs assigned
node scripts/revenue-engagement.mjs case 880000001
node scripts/revenue-engagement.mjs digest
node scripts/revenue-engagement.mjs command
```

Команда `command` читает один JSON из stdin. Dot использует собственные уже одобренные инструменты для просмотра CRM и истории. С разрешённым локальным клиентом он читает очередь, забирает ответственность и сохраняет следующее действие. При наличии поддержки подключаемых приложений этот же контракт может обслужить узкий MCP-адаптер с утверждённой аутентификацией. Доступность и разрешения проверяются в workspace владельца. [Локальные инструменты Dot](https://help.openai.com/ru-ru/articles/20001530-getting-started-with-your-dot) · [Пользовательские подключения MCP](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt)

TG Secretary уже различает клиента, владельца и бизнес-бота в нормализации Telegram. Будущий рабочий коннектор отправляет в этот контракт только записи подтверждённого приватного бизнес-диалога после локальной фиксации в `Store.business_event`. В локальном журнале доставки он сохраняет исходное тело и ID команды до первого запроса. При повторе он использует тот же ID, привязанный к сообщению в пределах проверенной связи. Из черновика ИИ нельзя выводить подтверждённое согласие, завершение сделки, оплату или состоявшуюся отправку. Business Tracker потребляет `digest` под собственным ключом. Поля, правила импорта и учётная запись установленного Tracker требуют сверки перед активацией. Перед подключением рабочих клиентов проверьте действующие правила хранения и свяжите процедуры удаления TG Secretary с журналом Revenue OS и восстановлением из копии.

Для боевого предотвращения параллельной отправки оба действующих транспорта должны получать одноразовый допуск по общей ревизии, блокировать отправку при сбое допуска и сверять неопределённые исходы с Telegram. Текущий этап фиксирует и проверяет смену владельца и подготовку. Он не активирует отправку, синхронизацию рабочих клиентов или внешние записи.

## Stage 5. Секретарь, реактивация и допуск к отправке

Stage 5 расширяет тот же маршрут `/api/traffic/v1/engagement`. `catalogue` возвращает текущие профили и офферы с `catalogueVersion`. Секретарь использует при квалификации активный оффер и подтверждённое направление обращения. Для отправки он передаёт версию каталога, с которой готовился черновик. В PostgreSQL сохраняются структурированные действия и исходы. Переписка и локальные доказательства модели остаются у TG Secretary.

| Действие | Назначение |
| --- | --- |
| `schedule_followup` | Секретарь или владелец с текущей ревизией задаёт `reason`. Для `agreed` передаёт согласованное `notBefore` в UTC. Для `education`, `consulting`, `development` используются серверные пилотные сроки 48 часов, 12 часов и 7 дней. Требуется явное разрешение, записанное после последнего входящего. |
| `invalidate_evidence` | Секретарь передаёт `messageId` изменённого или удалённого клиентского сообщения. Актуальные квалификация и согласие привязаны к исходному сообщению. Если источник отозван, связанное расписание и подготовка сбрасываются. Долговременное назначение регулируется правилами этапа 6. История остаётся доступной. |
| `owner_hold` | Секретарь сообщает о проверенном вмешательстве владельца в Telegram. Владелец сохраняет контроль при следующем входящем. Для возврата секретаря владелец выполняет `release` по текущей общей ревизии и затем `/resume <ID чата>` в TG Secretary. |
| `reserve_reply` | Только секретарь. Текущая ревизия, последнее `messageId` клиента и `catalogueVersion` дают одноразовый результат `reserved`. Повтор команды и конкурирующий запрос не дают повторного допуска. |
| `settle_reply` | Записывает `sent`, `not_sent` или `unknown` по `reservationId`. Для подтверждённой доставки требуется `providerMessageId`. При неизвестном результате дальнейшие автоматические попытки закрыты до отдельной сверки владельцем. |

Историческое `wait` сохраняет 24 часа для совместимости с 022. Общий контракт поддерживает календарную договорённость и контекстный срок. После подтверждения уведомления Runtime TG Secretary фиксирует дату из команды `/followup <UTC>` или применяет срок по подтверждённому интересу к обучению либо консультации для команды `/followup` без даты. Комбинированное и неизвестное направления требуют выбора оператора. Срок на развитие также задаёт оператор после записи явного согласия. Отдельное окно ответа Telegram Business относится к возможности доставки, а не к согласию на коммерческий контакт. [Telegram Bot API](https://core.telegram.org/bots/api#businessbotrights)

Существующий Dot может использовать локальный CLI на явно подключённом компьютере. Поддерживаемый способ подтверждён документацией, а доступ конкретного Чувачка и его учётная запись требуют отдельной проверки. В сквозном тесте оператор использует CLI с синтетическим ключом продаж, забирает созревшее обращение и готовит текст по сохранённому интересу, согласованной дате и актуальной цене. В общем журнале сохраняется действие `propose` с типом следующего шага. Черновик остаётся у оператора. Реальная отправка через пользовательскую Telegram-сессию не активируется. [Подключённый компьютер Dot](https://help.openai.com/ru-ru/articles/20001530-getting-started-with-your-dot)

Для локальной репетиции обеих веток `node scripts/verify-revenue-postgres.mjs` принимает абсолютные `REVENUE_SECRETARY_WORKTREE` и `REVENUE_SECRETARY_PYTHON`. Скрипт создаёт дополнительную временную PostgreSQL для Alembic, одноразовые роли HTTP и loopback-сервер. Python использует действующий Runtime с синтетическими Telegram и Qwen. Для проверки роли продаж запускается существующий CLI. Ранее существовавший прогон Revenue работает без этих двух параметров.

Допуск фиксирует состояние до начала запроса Telegram. Если владелец вмешался более поздним событием, запрос, уже принятый Telegram, может завершиться. До сверки неизвестного исхода общий контур блокирует следующую попытку.

## Stage 6. Владение диалогом

Migration 024 adds dialogue ownership to the existing case response. `dialogueOwner` is `secretary`, `dot`, `owner`, or `unknown`. `dialogueSalesActor` identifies the assigned sales actor for a Dot dialogue. `secretaryAllowed` combines ownership and shared holds. The Secretary pins each draft to the case's ownershipEpoch. A takeover and return invalidate the draft even when the Secretary owns the case again and no new inbound arrived. Qualification and reply settlement alone do not change the ownership epoch. Secretary submissions send this epoch with their revision-checked reserve_reply request. A first accepted inbound establishes the Secretary as the default. Inbound continues to update the timeline and invalidate stale proposals. An assigned Dot keeps the dialogue on inbound. `claim` and `propose` remain preparation without granting provider access or durable ownership. A sales connector can read assigned cases and record `share_learning`, `schedule_consultation` or `send_offer` as the next step. Offer information comes from the active catalogue.

| Command | Scope and behavior |
| --- | --- |
| `dot_receipt` | Separately provisioned `engagement_dot_receipt`, with the same actor label as an active sales credential. The trusted receipt adapter submits `expectedRevision`, `connectionFingerprint` and `providerMessageId`, with revision 0 for a new case. A reactivation needs a current eligible preparation by that actor. An assigned Dot can register receipts for subsequent messages in the same dialogue. The receipt puts the case on hold until corroboration. |
| `account_activity` | `engagement_secretary`. Reports an outbound shared-account message, including an echo carrying delegated foreign-bot metadata, with the same `connectionFingerprint` and `providerMessageId` in the same private `telegramId` case. A live, preceding exact receipt establishes Dot ownership. Other observations apply an unattributed activity hold. |
| `handoff` | `engagement_owner`. Supply the current `expectedRevision` and `to` as `secretary` or `dot`. The latter requires an active `salesActor`. The operation honors a different owner's takeover, traffic suppression, opt-out and unsettled reply reservations. |
| `takeover`, `release`, `transfer` | The existing revision-checked owner controls. Takeover holds automation and clears pending Dot evidence. Release assigns Secretary, subject to the remaining holds. Legacy `transfer` retains its readiness checks and establishes Dot ownership. |

Use the existing CLI's `case`, `assigned` and JSON-on-stdin `command` for case reads, proposals and owner operations. A different credential scope is required for receipt intake. The fingerprint is the lowercase hex SHA-256 of the opaque Telegram Business connection identifier, preserving message and connection scope without storing the raw identifier in Revenue. Only the trusted transport may attest receipt evidence. The ordinary sales credential, sender account, message body, names and timing provide no attribution. A late receipt, revoked receipt credential, mismatched scope or absent echo requires explicit owner resolution. An account hold preserves the preceding assignment while denying automation. Provider operations already in flight may finish after a newer hold. Live attribution requires separate validation and activation of a trusted provider bridge. The local harness uses a synthetic receipt adapter and synthetic Telegram updates.

The 024 table is covered by the 35-table data inventory. Snapshots through 023 retain their column shapes. Currently surviving historical transfers are recognized from the accepted history. An assignment that already disappeared under legacy behavior needs an explicit owner decision.

## Threads Outreach

[Адаптер источника](https://github.com/plykinbaf664-sys/threads-outreach/blob/4082103/scripts/traffic-hub.mjs) принимает файл очереди кандидатов с `--candidates` или журнал с `--qualified`. Отдельный `--evidence` указывает проверенные сигналы с точными фрагментами исходного текста. По умолчанию команда показывает счётчики локального предпросмотра. Для `--upload` используются `TRAFFIC_HUB_ORIGIN` и отдельный `TRAFFIC_HUB_INGEST_TOKEN`. Хеш имени связывает наблюдения только внутри данного источника. Поле `verified` пустое, разрешение на контакт этим источником не заявляется.

## Business Tracker

`node scripts/revenue-tracker.mjs` читает итог из `AI Sales Intelligence — Pipeline` в диапазоне `'Воронка — экспорт'!A2:K18`. Эта вкладка уже служит источником сводки «Воронка — все источники» в «Мои материалы». Операционную сводку возвращает `GET /api/traffic/v1/engagement?view=digest`.

Для чтения нужны `REVENUE_ENGAGEMENT_ORIGIN`, `REVENUE_TRACKER_ENGAGEMENT_TOKEN` с ролью `engagement_tracker`, `REVENUE_TRACKER_SHEETS_SPREADSHEET_ID` и `REVENUE_TRACKER_SHEETS_ACCESS_TOKEN` с областью `https://www.googleapis.com/auth/spreadsheets.readonly`. Передавайте реквизиты через защищённое окружение. JSON содержит результаты каждого источника. При частичном сбое результат второго источника сохраняется, команда завершается с кодом 1.

## Локальный интеграционный пилот

Запускайте из рабочего дерева Revenue OS с установленными зависимостями Node.js. Нужны утилиты PostgreSQL, рабочее дерево Threads Outreach с CLI и синтетическими fixtures, рабочее дерево TG Secretary и Python из его окружения. На Windows укажите абсолютные пути:

```powershell
$env:REVENUE_PG_BIN = '<каталог bin PostgreSQL>'
$env:REVENUE_THREADS_WORKTREE = '<рабочее дерево Threads Outreach>'
$env:REVENUE_SECRETARY_WORKTREE = '<рабочее дерево TG Secretary>'
$env:REVENUE_SECRETARY_PYTHON = '<абсолютный путь к .venv/Scripts/python.exe>'
$env:REVENUE_VERIFY_NATIVE_ONLY = '1'
node scripts/verify-revenue-postgres.mjs --without-postgrest --integration-pilot
```

Проверка применяет Alembic в отдельной синтетической базе и запускает настоящий Runtime TG Secretary с синтетическими Telegram и Qwen. CLI Threads отправляет свои fixtures на локальный маршрут наблюдений. Проверяются два принятых события, точный повтор, одна кандидатура внутри источника, отсутствие подтверждённой идентификации и отклонение ключа с другой ролью. Синтетический пример TenChat проходит тот же маршрут с отдельным ключом источника, дословным сигналом и точным повтором. Запись не содержит подтверждения личности или разрешения на контакт. CLI Business Tracker читает локальную операционную сводку с отдельным ключом и получает синтетический ответ на фиксированный GET Sheets. При отдельном сбое каждого источника сохраняется результат второго, а команда даёт код 1. Реквизиты Google для прогона не требуются.

Для расширенного прогона уберите `REVENUE_VERIFY_NATIVE_ONLY` и `--without-postgrest`. Укажите `REVENUE_AGE_BIN` для age и age-keygen, `REVENUE_POSTGREST_EXE` для PostgREST и `REVENUE_OPENSSL_EXE` для проверки PostgreSQL с TLS. При запуске без флагов пилота действуют существующие настройки проверочного скрипта.

### Подключённый компьютер Dot

Владелец запускает на том же компьютере, который явно подключён к Dot:

```powershell
$env:REVENUE_DOT_PILOT_SECONDS = '180'
node scripts/verify-revenue-postgres.mjs --dot-pilot
```

`REVENUE_DOT_PILOT_SECONDS` принимает от 5 до 300 секунд. Отсчёт начинается после сообщения `DOT_PILOT_READY`. В нём указаны путь к временному файлу внутри игнорируемого `.data` и синтетический ID. Файл доступен текущему пользователю ОС и содержит loopback-адрес и одноразовый ключ продаж. Владелец даёт Dot путь к файлу и команды для запуска в том же рабочем дереве. Значения конфигурации загружает Node.js напрямую.

```powershell
$pilotFile = '<envFile из DOT_PILOT_READY>'
$pilotCase = '<telegramId из DOT_PILOT_READY>'
Remove-Item Env:REVENUE_ENGAGEMENT_ORIGIN, Env:REVENUE_ENGAGEMENT_TOKEN -ErrorAction SilentlyContinue
node --env-file="$pilotFile" scripts/revenue-engagement.mjs catalogue
node --env-file="$pilotFile" scripts/revenue-engagement.mjs case "$pilotCase"
```

После двух успешных чтений подготовьте выдачу учебного материала. Передайте команду на stdin CLI, взяв ревизию из ответа `case`. При повторе используйте тот же JSON и тот же `commandId`.

```powershell
$command = @{
  telegramId = $pilotCase
  commandId = [guid]::NewGuid().ToString()
  expectedRevision = 1
  action = 'propose'
  nextAction = 'share_learning'
} | ConvertTo-Json -Compress
$command | node --env-file="$pilotFile" scripts/revenue-engagement.mjs command
```

Пилотный сервер принимает чтение каталога с единственным синтетическим оффером и чтение единственного дела. После успешных чтений сервер принимает только подготовку `share_learning` для этого дела. Для работы с Telegram нужен отдельно проверенный доверенный транспорт с устойчивым ID сообщения, привязкой к Business-соединению и корреляцией с эхом.

`DOT_PILOT_EVIDENCE` с `externally_exercised_cli` означает, что сервер видел два успешных чтения, а журнал PostgreSQL подтвердил подготовку для пилотного ключа. Владелец отдельно подтверждает, что наблюдал запуск именно в своём подключённом Dot. Сам результат сервера удостоверяет доступ по ключу и подготовку. Команда `--dot-pilot-mock` запускает тот же CLI из скрипта и выдаёт `scripted_cli`. Оба режима используют временную базу, отзывают ключ и удаляют файл при завершении. Превышение срока без подтверждённых действий даёт ненулевой код.
