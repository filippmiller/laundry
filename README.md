# Laundry — Чисто

Сервис стирки, глажки и химчистки с забором и возвратом вещей из многоквартирных домов. Два тарифа: **Эконом** (мешок, пломба, вес) и **Защищённый** (поштучная опись, состояние, доказательства).

**Статус (на 2026-12-06):** проверенный pre-pilot / демонстрационный вертикальный срез (`2d362ff` + Wave 11 ремедиация по итогам полного аудита `LND-FULL-2026-12-06`). Внешние провайдеры (SMS, эквайринг, 54-ФЗ ККТ/ОФД, геокодинг/маршрутизация, off-host DR) и юридические гейты требуют решений владельца перед реальным запуском.

## Текущие метрики и статус (на 2026-12-06)

| Показатель | Значение |
| --- | --- |
| База данных и миграции | **86 таблиц** в **15 файлах схемы**, **32 SQL-миграции (`0000`–`0031`)** |
| HTTP API | **140 маршрутов** под `/api/v1` + OpenAPI 3.1 (`GET /api/v1/openapi.json`) |
| Трекинг задач (Beads) | Актуальный статус в `bd list --status=open` (включая 3 решения владельца: `lnd-9l7`, `lnd-5me`, `lnd-8ev`) |
| Полный аудит и отчёты | База `2d362ff` ([`docs/audits/full-audit-2026-12-06/09_final-report.md`](docs/audits/full-audit-2026-12-06/09_final-report.md)); исторический отчёт PR #3 — [`docs/reports/PR3_INDEPENDENT_REVIEW.md`](docs/reports/PR3_INDEPENDENT_REVIEW.md) |
| Тестовое покрытие (repo) | **92+ тестовых файла** (`test/`), CI `.github/workflows/ci.yml` (`quality` + `smoke` на PostgreSQL 16) |
| Исторические реестры PR #3 | [`docs/coverage/PR3_SCENARIO_STATUS.json`](docs/coverage/PR3_SCENARIO_STATUS.json) (исторический срез PR #3; не заменяет проверки текущего `main`) |
| Веб-интерфейс и доступность | `apps/web` SPA (React 19, WCAG 2.2 AA, lazy code-splitting рабочих мест), проверки mobile/tablet/print и Wave 7/8/9 |
| Браузерный E2E smoke | `scripts/smoke-e2e.mjs` + `scripts/verify-wave9-mounted.mjs` в CI (`smoke` job) |

## Что уже работает
- PostgreSQL-схема из **15 модулей** (`src/db/schema/01-identity.ts`–`15-escalations.ts` + `enums.ts`) + SQL-триггеры append-only, legal hold sync/tombstone и баланса журналов (**86 таблиц, 32 миграции `0000`–`0031`**).
- Тенантная авторизация из серверной сессии, RBAC/ABAC на уровне маршрутов и сервисов, проекции полей по роли, CSRF/Origin на всех небезопасных методах (`POST`/`PUT`/`PATCH`/`DELETE`), демо-вход только вне production.
- Атомарные брони слотов с `safety_buffer_orders`, expiry-worker, сверка и ремонт ёмкости с аудитом.
- Калькуляция immutable-квот, заказ, бронирование только привязанных слотов, отмена с освобождением ёмкости и перенос брони одной транзакцией, корректная привязка `termsVersion`.
- Идемпотентность всех мутаций с привязкой ключа к актору и `replayGuard`; лимиты частоты (`@fastify/rate-limit`, общий, вход, вебхуки).
- Приёмка курьером (мешок/пломба/вес, офлайн-синк сканов, привязка доказательств к заказу), приёмка прачечной с расхождениями, обработка, полный QC, точная выдача комплекта, частичная доставка с повторным визитом и восстановлением, претензии с `evidence_legal_holds` (включая повторное открытие).
- Двойная запись в журнал, фиктивный платёжный адаптер с блокировкой повторного capture, доплатным счётом при уже оплаченном основном и возвратами, подписанный вебхук-inbox с per-event транзакциями и возвратом зависших `processing`-лизов, chargeback-статус, партнёрские начисления (с сверкой фактического веса и аннулированием при возврате без обработки), двойной контроль выплат и споры.
- Outbox-воркер с экспоненциальным backoff, dead-letter и возвратом зависших `processing`-лизов; `SIMULATION_ONLY`-гейт маршрутизации.
- Курьер: офлайн-очередь сканов в IndexedDB, привязка устройства к курьеру, пересчёт хеша события, проверка контейнера и пломбы по заказу, автозавершение pickup-стопа при передаче прачечной.
- Поддержка: обращения клиента по заказу, ответы поддержки, закрытие; отзывы по завершённым заказам, лайки и модерация с аудитом; приватный экспорт данных.
- Администрирование: участники и роли с аудитом и защитой последнего активного администратора, отзыв сессий, журнал аудита и очередь антифрод-сигналов (только просмотр).
- Fastify API (**140 маршрутов**) с Zod-валидацией и генерируемым OpenAPI 3.1 (проверено на синхронность с фронтендом); `apps/web` React SPA с ленивой загрузкой рабочих мест клиента, курьера, прачечной, диспетчера, поддержки, финансов и администрирования.
- **92+ тестовых файла** (`unit` + PostgreSQL + HTTP API + межролевые, security и web-сценарии), браузерный smoke-тест (`scripts/smoke-e2e.mjs`), визуальная проверка mobile/tablet/print (`scripts/verify-mobile-ui.mjs`) и CI-конвейер (`.github/workflows/ci.yml`).
- Денежные разрезы: дебиторка клиентов, кредиторка прачечных (с учётом только `approved`/`paid` выплат), вклад до затрат курьера и экспозиции — `GET /finance/analytics`, `GET /finance/overview`, `GET /customer/finance`.
- Иконографическая сдача и приёмка (`shared/garment-taxonomy.ts`, `apps/web/src/components/GarmentPicker.tsx`), автопредложение доплаты по весу (`src/services/weight-variance.ts`), хронометраж (`GET /ops/chronometry`), повтор заказа (`GET /orders/:id/repeat`) и сигнал оттока (`GET /ops/churn`).

## Быстрый старт (Windows/local)
```bash
npm ci
npm run dev:db          # в отдельном терминале: PostgreSQL на :55432
$env:DATABASE_URL='postgres://postgres:postgres_test_only@127.0.0.1:55432/laundry'
npm run db:migrate
npm run db:seed
npm run web:build
npm run start:api       # http://localhost:3000 (SPA + /api/v1)
```
Демо-пользователи выводятся `npm run db:seed`. Вход: телефон + роль; организация берётся из сессии.

## Проверки
```bash
npm run guard:hygiene
npm run lint
npm run typecheck
npm test                # поднимает disposable PostgreSQL через embedded-postgres
npm run web:build
npm run smoke           # нужен запущенный API (11/11 SMOKE_OK)
node scripts/verify-mobile-ui.mjs   # 25/25 mobile/tablet/print views
npm audit --omit=dev
```

## Документы
- [Независимый отчёт ревью PR #3](docs/reports/PR3_INDEPENDENT_REVIEW.md)
- [Прогресс ремедиации PR #3](REMEDIATION_PROGRESS.md)
- [Реестр покрытия сценариев](docs/coverage/PR3_SCENARIO_STATUS.json)
- [UI-система и примитивы](docs/UI_SYSTEM.md)
- [Архитектура и инварианты](docs/ARCHITECTURE.md)
- [Полная основа продукта](docs/FOUNDATION.md)
- [Операционные контракты](docs/OPERATING_CONTRACTS.md)
- [API v3](docs/API_CONTRACT_V3.md) · [Схема v3](docs/SCHEMA_CONTRACT_V3.md)
- [Правовой анализ РФ](docs/RU_LEGAL_RESEARCH.md)
- [Денежные и объёмные разрезы](docs/MONEY_AND_VOLUME_READS.md)
- [Развёртывание на Hetzner](docs/DEPLOYMENT.md)

## Открытые гейты владельца (до прода)
1. **`lnd-9l7`**: решение владельца по очистке недоступных git-объектов прежней тестовой утечки `.pgdata-drill` на стороне GitHub, ручному удалению локальной копии `%LOCALAPPDATA%/Temp/pgdrill` и подключению реального SMS-провайдера.
2. **`lnd-5me`**: срок жизни публичного демо-стенда (`https://laundry.filippmiller.com`) и переход к реальным провайдерам для пилота (аутентификация/SMS, эквайринг, 54-ФЗ ККТ/ОФД, геокодинг/маршрутизация, off-host DR).
3. **`lnd-8ev`**: юридические гейты РФ (роль агента/исполнителя, 54-ФЗ/ОФД, 152-ФЗ и хранение видео, условия прачечной, акты/УПД, политика возвратов, реальная экономика тарифа).
