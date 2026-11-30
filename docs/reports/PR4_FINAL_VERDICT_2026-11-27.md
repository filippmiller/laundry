# Финальное независимое ревью PR #4 — итоговый вердикт (2026-11-27 / обновлено 2026-11-30, Волна 9 / R3 — финальная повторная сдача без остаточного техдолга)

## Актуальный канонический статус (Волна 9 / R3 — закрытие `LND-W9-R3-01…06`, `EV-01`/`EV-02` и замечаний глубокого Neon-аудита)

> **Статус:** Этот блок заменяет (`SUPERSEDES`) промежуточную сдачу `6037cc2` / `55aecfd` (CI `46265767777`, `46267736524`), предыдущий вердикт `bf848ab` / `5d7179f` (CI `46134686555`, `46135526673`) и более ранние вердикты `2447cc0` / `8118b7e` и `4c5c201`. Исторические разделы ниже сохранены для трассируемости и помечены как `SUPERSEDED`.

| Поле | Значение |
|---|---|
| **Репозиторий / PR / ветка** | `filippmiller/laundry` · [PR #4](https://github.com/filippmiller/laundry/pull/4) · `feat/audit-remediation-wave6` |
| **База (`origin/main`)** | `668b201afbe623ace0aea71325aa3f09ef31da52` |
| **База R3-коррекции (аудит 2026-11-29)** | `bf848abc9eb3ea19c2da87ea7a34cdc6b10c8247` (tree `04ad6c7c8b9cfdb518676f13a8a0014c26b3717d`) |
| **Цепочка кодовых коммитов R3** | `1f98a41` (точный 8-файловый патч, tree `9e01d80c92665d66694cd0746e0775c21e18a4ae`) → `55aecfd` (правка `readingPoint` под Linux CI) → `ec3879a` (`App.tsx` cleanup `restoring` при unmount/switch + `support-draft-autosave.ts` safe read-only `retry()` при перекрывающемся `openThread` + регрессионные тесты) → `1a56e02`/`c67e816`/`d7f4f66` (усиление дискриминирующего теста `W9-R3-03-RESTORING-CLEANUP`) |
| **Финальный протестированный код-кандидат R3** | `d7f4f664267d5d4522537b869d3ad2e4c9978b4c` (tree `02b7064f6dcaaf565c23e9596f370638a037550d`) |
| **CI run / attempt (код-кандидат `d7f4f66`)** | [`46368284833`](https://github.com/filippmiller/laundry/actions/runs/46368284833), attempt `1` (`quality`: `success`, `smoke`: `success`, `CodeRabbit`: `skipped` — не засчитывается как ревью) |
| **CI checkout / tree-equivalence** | `810e07271781156aae6bc2e92222ef5fbb391ec6` (`refs/pull/4/merge`), `checkoutTree = 02b7064f6dcaaf565c23e9596f370638a037550d` **=== `d7f4f66^{tree}`** |
| **CI artifact (`46368284833`)** | `ci-verification-receipts-46368284833-1` (id `15353004314`, `56 116` байт, `sha256:890b7d9275e67ca7c681f8b8358fed769854dbb8268e3a3164ffcb3ac66b0db9`) |
| **Фактические прогоны CI (`46368284833`)** | Vitest PostgreSQL **90 файлов / 648 тестов PASS** · Smoke **11/11** · Wave 7 **12/12** (`skipped=0`) · Wave 8 API **7/7** (`skipped=0`) · Wave 8 UI **8/8** (`skipped=0`) · Mobile **16/16** (`0` `pageErrors`, `minRefOpenFrames=98`, `maxTailGap=0`, `maxMissedStreak=1`) · Wave 9 mounted **43/43** (`0` failed) |
| **Локальные прогоны (Windows, точный `d7f4f66`)** | `npm run lint` PASS · `npm run typecheck` PASS · `npm run web:build` PASS (29 файлов) · web-only Vitest **13 файлов / 149 тестов PASS** · `verify-wave9-mounted.mjs` **43/43 PASS** (`codeSha=d7f4f664267d5d4522537b869d3ad2e4c9978b4c`, `codeTree=02b7064f6dcaaf565c23e9596f370638a037550d`) · все 3 review-харнесса (`10/10 + 2/2 + 4/4`) · `commands-and-exits.json` зафиксирован |
| **Независимое ревью (честная атрибуция)** | (1) Независимый OpenAI-ревьюер из пакета аудита (`INDEPENDENT_LOCAL_PATCH_REVIEW_FINAL.md`, scope: 6 продуктовых исходников `1f98a41` + 16/16 controller cases): **APPROVE**. (2) Свежий stateless Goldfish (`egm-codebase-details`, Gemini 4 Flash, conv `8d52baf1-9b2f-4a23-aceb-d9cb7bbd3a37`): `REQUEST_CHANGES` (1 P2 гипотеза + 2 P3; R3-03 PASS; scrollbar-остаток = неблокирующий edge case). (3) Свежий stateless Gate B ревьюер (**Gemini 4 Neon**, conv `d645ac7a-5e56-4085-9534-c04e20cee844`): **APPROVE_WITH_NOTES** (подтвердил намеренность прямого `GET 200` после `markSent` и оформил диспозицию остатка `gate-b-codex-final-v3.md` по `App.tsx:342-401` как неблокирующий однокадровый fail-safe компромисс). (4) Глубокий независимый Principal Neon-аудит по исходному наряду (conv `7240365e-8107-4e9c-8bbe-03de6c565f0f`): выявил 1 P1 (`EV-01`), 2 P2 (`App.tsx` restoring cleanup, запрещённые fixture bundles в ZIP), 2 P3 (`support-draft-autosave.ts` overlap retry, tip CI & commands/exits) — **все 5 закрыты**. (5) Независимый Gate B ре-аудит ремедиации (**Gemini 4 Neon**, conv `f23bac6a-6eb0-46d5-a375-f910c28b00d3`): **APPROVE** (0 оставшихся замечаний). (6) Новый cross-family `codex exec` (`gpt-6.2-sol`) на новой дельте: **CANCELLED_BY_OWNER_QUOTA / NOT_RUN** (остановлен по явному указанию владельца из-за лимитов и заменён независимыми Neon-субагентами). Исторический `gate-b-codex-final-v3.md` (`REQUEST_CHANGES`, source-only) сохранён без изменений. |

### Пять контуров готовности

| Контур | Статус | Основание |
|---|---|---|
| **CODE** | **READY_FOR_RECHECK / PASS** | Все шесть замечаний `LND-W9-R3-01…06`, включая остатки `R3-02A/B`, `R3-03` и все кодовые находки глубокого Neon-аудита (`App.tsx` restoring cleanup, `support-draft-autosave.ts` overlap retry), закрыты на `d7f4f66` с дискриминирующими регрессионными тестами |
| **CI** | **VERIFIED_PASS_TREE_EQUIVALENT** | Run `46368284833` attempt `1`: `quality=success` (90 файлов / 648 тестов PostgreSQL), `smoke=success` (Wave 9 mounted **43/43**, Mobile **16/16**), `CodeRabbit=skipped` (не ревью), `checkoutTree === d7f4f66^{tree}` |
| **REVIEW** | **APPROVE (NEON RE-AUDIT) / NEW CROSS-FAMILY NOT_RUN (OWNER QUOTA)** | OpenAI source review (`APPROVE`, 6 product sources + 16/16 cases) + независимый Gemini 4 Neon Gate B (`APPROVE_WITH_NOTES`, диспозиция scrollbar-остатка) + независимый Neon ре-аудит ремедиации (`APPROVE`, 0 замечаний). Новый `codex exec` отменён владельцем из-за лимитов (`CANCELLED_BY_OWNER_QUOTA`). |
| **DEPLOY** | **NOT_VERIFIED** | DEPLOY-01/02 (образы API/worker, миграции/backup/restore/rollback в staging/prod, staging smoke) вне текущего мандата |
| **LIVE** | **NOT_VERIFIED** | LIVE-01/02 (реальные SMS, платёжные и фискальные провайдеры, production rollout, owner tasks `lnd-9l7`, `lnd-5me`, `lnd-8ev`) вне текущего мандата |

### Матрица закрытия `LND-W9-R3-01…06` (актуальная на `d7f4f66`)

| ID | Приоритет | Статус | Изменение, тест, доказательство и ревью-диспозиция |
|---|---|---|---|
| **LND-W9-R3-01** | P2 | **CLOSED (в проверенном объёме)** | Сохранено исправление `5d7179f` в `support-draft-autosave.ts`: чистый пустой `GET` снимает `dropDraftEpoch` и `failedCleanupEpoch`. Перепроверено на `d7f4f66`: unit-тесты (149 web / 648 full CI), CI `W9-R3-01-MOUNTED`, `controller-recheck` (9/9). |
| **LND-W9-R3-02** | P2 | **CLOSED (в проверенном объёме)** | `apps/web/src/workspaces/support-draft-autosave.ts` (`1f98a41` + `ec3879a`): ограниченный `failedManualDelete`, `acknowledgeUnchangedEdit` для подтверждённого no-op `A -> AB -> A`, и безопасная read-only синхронизация в `retry()` при перекрывающемся `openThread` во время падающего ручного `DELETE`. Тесты: `test/web/wave9-return-regressions.test.ts` (включая `LND-W9-R3-02-OVERLAP-RETRY`; 149 web / 648 full CI), CI `W9-R3-02-MOUNTED` и `W9-R3-02-RETRY-LOAD`, 3 review-харнесса (`10/10 + 2/2 + 4/4`). Ревью: OpenAI APPROVE + Neon APPROVE. |
| **LND-W9-R3-03** | P2 | **CLOSED (в проверенном объёме)** | `apps/web/src/App.tsx`, `Card.tsx`, `styles/components.css`, `ops-panels.tsx`, `partner-money-panels.tsx` (`1f98a41` + `ec3879a`) + `scripts/verify-wave9-mounted.mjs` (`55aecfd`..`d7f4f66`): `.content-auto` переводится в `content-visibility: visible` строго во время `#workspace[data-scroll-restore-status="restoring"]` и очищается как по завершении, так и в cleanup при уходе/выходе до завершения (`App.tsx:721-729`); типизированный `Card.layoutPending` выводит `data-layout-pending="true"` для `FiscalReceiptsPanel`, `FinanceDisputesPanel`, `StuckOrdersPanel`. Тесты: CI `W9-R3-03-READING-POINT`, `W9-R3-03-RESTORING-CLEANUP`, `W9-R3-03-LATE-PANELS` (150/1100ms), `W9-R3-03-FINANCE-DELAY`, `W9-R3-03-TIMEOUT-FALLBACK`. Остаток `gate-b-codex-final-v3.md` (`App.tsx:342-401`) получил согласованную диспозицию Goldfish Flash и Neon Gate B: неблокирующий однокадровый fail-safe компромисс, правка кода не требуется. |
| **LND-W9-R3-04** | P2 | **CLOSED (в проверенном объёме)** | Сохранены pre-mount wheel, Space/Escape, Back/Forward, reload, NOOP, reduced motion. Перепроверено в CI `46368284833` (43/43 mounted). |
| **LND-W9-R3-05** | P3 | **CLOSED (в проверенном объёме)** | Сохранены независимый `refTick`, пофазные счётчики, `tailGapRefFrames`, `maxMissedStreak`. Перепроверено в CI `46368284833`: `W9-R3-05-STALLED-METER` PASS, Mobile 16/16 (`minRefOpenFrames=98`, `maxTailGap=0`, `maxMissedStreak=1`). |
| **LND-W9-R3-06** | P3 | **CLOSED (UTF-8 + обновлённое содержание + EV-01/EV-02)** | Исправлена атрибуция `EV-01` (локальный `verify-wave9-mounted-local.json` переснят строго на чистом `d7f4f66` — `43/43 PASS`, `codeSha=d7f4f66...`, `codeTree=02b7064...`) и `EV-02` (дайджесты исторических review исправлены по реальным байтам без переписывания raw-файлов), добавлен `commands-and-exits.json`, исключены запрещённые fixture bundles из ZIP, описание PR #4 обновлено через `--body-file` (UTF-8) с обратным чтением (`readback`) и обоими терминальными CI run ID. |

### Исправление атрибуции доказательств (`EV-01`, `EV-02`)

- **EV-01 (локальный mounted receipt):** исторический файл `verify-wave9-mounted-local.json` (`2447cc0`, `10/10`) и промежуточный файл (`1f98a41`) заменены свежим локальным receipt `43/43 PASS`, снятым строго на чистом финальном коммите `d7f4f664267d5d4522537b869d3ad2e4c9978b4c` (`codeTree=02b7064f6dcaaf565c23e9596f370638a037550d`), и подтверждены официальным CI receipt `43/43 PASS` из run `46368284833`.
- **EV-02 (дайджесты исторических review):** исторические raw-файлы сохранены без переписывания; таблица атрибуции исправлена по реальным байтам:
  - `gate-b-codex-review.md` (файл `5 828` байт, SHA-256 `09488c4b6f24df3b6c474fe5bdb04a18bbacd2f84dcc1f5e7df8f7d1a36f3b67`): в теле файла указан diff SHA-256 `51df3b6910fe41732cac8dd6be9aad8d1326f7b876717eaf91f6d2ee856bf06f` (прежняя сводка ошибочно указывала `6d4a4937...`).
  - `gate-b-codex-round2.md` (файл `2 701` байт, SHA-256 `2d3bc4eeae5ea170bf44833dc247ce93253a9077370b81c1a2d9d20a5d8e2cf6`): raw-текст ссылается на diff против `2447cc0a98dac42ec8de480c9c2b94c8c53dc461` без встроенного дайджеста `2ca0487f...`.
  - `gate-b-codex-final-v3.md` (файл `904` байта, SHA-256 `ff22485fd41c4f1a1e75235ada45a29d365a5760862a4c00aa67cfad9b80c7d2`): сохранён как исторический source-only `REQUEST_CHANGES`.

---

## Исторический архив — SUPERSEDED (Волна 9 / R3 — первая сдача `bf848ab` / `5d7179f` / CI `46134686555` и `46135526673`)

> **Статус:** Заменён (`SUPERSEDED`) актуальным статусом выше после возвратного аудита от 2026-11-29, выявившего остатки `LND-W9-R3-02` (retry-load DELETE и no-op revert PUT), `LND-W9-R3-03` (`content-visibility:auto` reading-point и readiness 3 панелей) и замечания атрибуции `EV-01`/`EV-02`.

| Поле | Значение |
|---|---|
| **Репозиторий / PR / ветка** | `filippmiller/laundry` · [PR #4](https://github.com/filippmiller/laundry/pull/4) · `feat/audit-remediation-wave6` |
| **Исходный baseline R3-аудита** | `2447cc0a98dac42ec8de480c9c2b94c8c53dc461` (tree `a98aaf69d07ce5e9de64423f0ddde088fdefc8e1`) |
| **Протестированный код-кандидат R3** | `5d7179fb2e5fa67888b15a0792d6d24e0a85a004` (tree `a3568c642326f10789ce2b5e07580b56aa959477`) |
| **CI run / attempt (код-кандидат)** | [`46134686555`](https://github.com/filippmiller/laundry/actions/runs/46134686555), attempt `1` (`quality`: `success`, `smoke`: `success`, `CodeRabbit`: `skipped` — не засчитывается как ревью) |
| **CI checkout / tree-equivalence** | `ccd41ccfc06c37b10a676b623fd1e5dc1c5d9207` (`refs/pull/4/merge`), `checkoutTree = a3568c642326f10789ce2b5e07580b56aa959477` **=== `CODE_CANDIDATE^{tree}`** |
| **CI artifact** | `ci-verification-receipts-46134686555-1` (id `15259023712`, `55 184` байт, `sha256:521dfb8349598a813d05f382ee0d712858d352d91dfe6561bc68cb64321b1b85`) |
| **Фактические прогоны CI (`46134686555`)** | Vitest PostgreSQL **90 файлов / 638 тестов PASS** · Smoke **11/11** · Wave 7 **12/12** (`skipped=0`) · Wave 8 API **7/7** (`skipped=0`) · Wave 8 UI **8/8** (`skipped=0`) · Mobile **16/16** (`0` `pageErrors`, `minRefOpenFrames=98`, `maxTailGap=0`, `maxMissedStreak=1`) · Wave 9 mounted **39/39** (`0` failed) |
| **Локальные прогоны (Windows)** | `npm run lint` PASS · `npm run typecheck` PASS · `npm run web:build` PASS (29 файлов) · web-only Vitest **13 файлов / 139 тестов PASS** · все 6 независимых репродукторов R3 (`controller-recheck` 9/9, `mounted-empty-cleanup` 4/4, `mounted-failed-delete-reopen` PASS, `workspace-restore` 6/6, `original-restore-control` PASS, `meter-stall` PASS) · `verify-wave9-mounted.mjs` **39/39 PASS** |
| **Независимое ревью (EGM + cross-family)** | Автор: Google Gemini 4 Neon (TL). Gate A: OpenAI Codex `gpt-6.2-sol` (6 замечаний учтены до кода). Gate B: свежий stateless Goldfish (`egm-codebase-details`, Gemini 4 Flash — `APPROVE_WITH_NOTES`, 5 замечаний закрыты) + cross-family OpenAI Codex `gpt-6.2-sol` (Round 1: 2 P1 + 7 P2 + 2 P3 закрыты; Round 2: 1 P1 + 5 P2 закрыты; Round 3/Final: #1–#4, #6 подтверждены; остаточная теоретическая заметка по #5 — compositor scrollbar drag в один 16-мс кадр с пост-таймаутным `ResizeObserver` — зафиксирована честно). Raw receipts приложены в возвратном ZIP. |

### Четыре контура готовности

| Контур | Статус | Основание |
|---|---|---|
| **CODE** | **READY_FOR_RECHECK / PASS** | Все шесть замечаний `LND-W9-R3-01…06` закрыты на `5d7179f`; все 6 независимых репродукторов R3 перешли из RED в GREEN (exit 0); сохранённые `RET-01…07` и `RR-01…06` перепроверены |
| **CI** | **VERIFIED_PASS_TREE_EQUIVALENT** | Run `46134686555` attempt `1`: `quality=success` (90 файлов / 638 тестов PostgreSQL), `smoke=success` (Wave 9 mounted 39/39, Mobile 16/16), `CodeRabbit=skipped` (не ревью), `checkoutTree === CODE_CANDIDATE^{tree}` |
| **DEPLOY** | **NOT_VERIFIED** | Образы API/worker, миграции/rollback в staging/prod и контейнерный запуск не входят в данный мандат |
| **LIVE** | **NOT_VERIFIED** | Реальные SMS, платёжные и фискальные провайдеры и production rollout не входят в данный мандат |

### Матрица закрытия `LND-W9-R3-01…06`

| ID | Приоритет | Статус | Изменение, тест и доказательство |
|---|---|---|---|
| **LND-W9-R3-01** | P2 | **CLOSED** | `apps/web/src/workspaces/support-draft-autosave.ts`: при чистом пустом `GET` (`!staleAgainstWrite && savedBody === "" && !ambiguousPut`) снимается `dropDraftEpoch` и `failedCleanupEpoch`, независимо от порядка `send`/`discard` во время pending `GET`; `ambiguousPut` отслеживается отдельно от UI ошибки; `RET-05` сохранён. Тесты: `test/web/wave9-return-regressions.test.ts`, CI `W9-R3-01-MOUNTED`, репродукторы `controller-recheck.mjs` (9/9) и `mounted-empty-cleanup.mjs` (4/4). |
| **LND-W9-R3-02** | P2 | **CLOSED** | `apps/web/src/workspaces/support-draft-autosave.ts`: `openThread` всегда сбрасывает `serverKnown = false`; разделены `failedCleanupEpoch` и `explicitRetry`; введён `ackedRevision` (Gate B P1 — подтверждённый `PUT` больше не перезаписывает новый черновик другой вкладки после 502, а retry загрузки остаётся read-only). Тесты: `test/web/wave9-return-regressions.test.ts`, CI `W9-R3-02-MOUNTED`, репродуктор `mounted-failed-delete-reopen.mjs` (exit 0, `aDeletes=1`). |
| **LND-W9-R3-03** | P2 | **CLOSED** | `apps/web/src/workspaces/analytics-panels.tsx`, `apps/web/src/workspaces/FinanceWorkspace.tsx`, `apps/web/src/App.tsx`: начальные загрузочные состояния маркируются `data-layout-pending="true"`; `App.tsx` ждёт готовности через `MutationObserver`/`ResizeObserver` в пределах монотонного бюджета `3000ms` и реализует терминальный `timeout-fallback` без перезаписи сохранённого offset в `history.state`. Тесты: CI `W9-R3-03-FINANCE-DELAY` (150/1100/1800ms), `W9-R3-03-TIMEOUT-FALLBACK` (3600ms), репродуктор `workspace-restore.mjs` (6/6, «Начислено» на y=900). |
| **LND-W9-R3-04** | P2 | **CLOSED** | `apps/web/src/App.tsx`, `apps/web/src/scroll-restoration.ts`: постоянный window-слушатель `wheel`/`touchmove`/`keydown` с поддержкой `bootingRef` перехватывает ввод до монтирования (`WorkspaceMountGate`/`Suspense`); чистый предикат `shouldKeyCancelScrollRestore` не отменяет восстановление при `Space` на кнопках (`.rail-toggle`), сохраняя `Space`/`Shift+Space` на обычных ссылках и `Ctrl+Home`/`Ctrl+End`. Тесты: `test/web/scroll-restoration.test.ts`, CI `W9-R3-04-PREMOUNT-WHEEL`, `W9-R3-04-MENU-SPACE`, репродукторы `workspace-restore.mjs` и `original-restore-control.mjs`. |
| **LND-W9-R3-05** | P3 | **CLOSED** | `scripts/verify-mobile-layout.mjs`, `scripts/mobile-layout-verdict.mjs`: добавлен независимый эталонный rAF-счётчик на привязанном при установке `nativeRaf` (`refTick`), пофазные счётчики (`phaseFrames`, `phaseRefFrames`, `phaseWitnessChecks`), `tailGapRefFrames` и `maxMissedStreak`, атомарное закрытие окна и сохранение ошибок метра через witness-ретраи. Тесты: `test/web/wave9-return-regressions.test.ts`, CI `W9-R3-05-STALLED-METER`, CI Mobile 16/16 (`minRefOpenFrames=98`, `maxTailGap=0`), репродуктор `meter-stall.mjs` (exit 0). |
| **LND-W9-R3-06** | P3 | **CLOSED** | Описание PR #4 полностью перезаписано из чистого UTF-8 файла через `gh pr edit 4 --body-file` и перепроверено обратным чтением (`gh pr view 4 --json body`) на точное совпадение и отсутствие mojibake (`Ð`/`Ñ`). Канонический отчёт обновлён, новый переносимый возвратный ZIP собран с POSIX `/` путями и `MANIFEST_SHA256.txt` (UTF-8 без BOM, LF). |

---

## Исторический архив — SUPERSEDED (Волна 9 — ранняя сдача возврата RR-01…RR-08, `2447cc0` / `8118b7e` / CI `46086432899` и `46087373389`)

> **Статус:** Заменён (`SUPERSEDED`) актуальным статусом R3 выше после повторного независимого аудита от 2026-11-28, выявившего `LND-W9-R3-01…06`.

| Поле | Значение |
|---|---|
| **Репозиторий / PR / ветка** | `filippmiller/laundry` · [PR #4](https://github.com/filippmiller/laundry/pull/4) · `feat/audit-remediation-wave6` |
| **Исходный кандидат возврата** | `0a76b7edac8969524045164293189602dc3daa29` (tree `0855447dddcce411a349ef0de903dc11ec61946c`, CI `45996781919`) |
| **Протестированный код-кандидат** | `8118b7eb9fc763ea456f1027ab173da2a66b3179` (tree `6667e27447811660733980920d154e00fd58de9f`) |
| **CI run / attempt** | [`46086432899`](https://github.com/filippmiller/laundry/actions/runs/46086432899), attempt `1` (`quality`: `success`, `smoke`: `success`, `CodeRabbit`: `skipped` — не засчитывается как ревью) |
| **CI checkout / tree-equivalence** | `0e7ed9b2fb9b7b7c8f79e203d45ad19de47c75de` (`refs/pull/4/merge`), `checkoutTree = 6667e27447811660733980920d154e00fd58de9f` **=== `HEAD^{tree}`** |
| **CI artifact** | `ci-verification-receipts-46086432899-1` (id `15239666831`, `54 130` байт, `sha256:56d6f964079dea5553fbe32893a7d52a5b84501f236f26dc03cf7058627932b9`) |
| **Фактические прогоны CI** | Vitest PostgreSQL **90 файлов / 626 тестов PASS** · Smoke **11/11** · Wave 7 **12/12** (`skipped=0`) · Wave 8 API **7/7** (`skipped=0`) · Wave 8 UI **8/8** (`skipped=0`, `servedMatchesDist=true`) · Mobile **16/16** (`0` `pageErrors`, активный rAF-метр) · Wave 9 mounted **32/32** (`0` failed) |
| **Независимое ревью (EGM)** | Gate A (`egm-implementation-readiness`, Gemini 4 Hydrogen), Gate B (`egm-codebase-details`, Gemini 4 Hydrogen — APPROVE + cross-family Codex `gpt-6.2-sol` — 2 P1 + 6 P2 найдены и закрыты в `8118b7e`), финальный независимый аудит на Gemini 4 Neon |

### Четыре контура готовности

| Контур | Статус | Основание |
|---|---|---|
| **CODE** | **READY_FOR_RECHECK / PASS** | Все 8 замечаний `LND-W9-RR-01…RR-08` закрыты на `8118b7e`; принятые `RET-01/02/03/04/07` и `C-01` сохранены и перепроверены репродукторами и mounted-набором |
| **CI** | **VERIFIED_PASS_TREE_EQUIVALENT** | Run `46086432899` attempt `1`: `quality=success`, `smoke=success`, `CodeRabbit=skipped` (не ревью), `checkoutTree === HEAD^{tree}` |
| **DEPLOY** | **NOT_VERIFIED** | Образы API/worker, миграции/rollback и контейнерный запуск не входили в данный мандат |
| **LIVE** | **NOT_VERIFIED** | Реальные SMS, платежи, фискальные провайдеры и production rollout не входили в данный мандат |

### Диспозиция замечаний возврата (`LND-W9-RR-01…RR-08`)

| ID | Приоритет | Статус | Исправление и доказательство |
|---|---|---|---|
| **RR-01** | P2 | **CLOSED** | `apps/web/src/workspaces/support-draft-autosave.ts` (`loadEpoch`, `writeCompletedEpoch`, `dropDraftEpoch`): поздний GET после DELETE не воскрешает отправленный ответ. Подтверждено `repro-stale-draft-get.mjs` (exit `0`) и CI `W9-R2-01-MOUNTED`. |
| **RR-02** | P2 | **CLOSED** | `apps/web/src/workspaces/support-draft-autosave.ts`: no-op cleanup при пустом сервере завершает `dropDraftEpoch` и не удаляет новый черновик другой вкладки при последующем failed GET; незавершённый cleanup после initial failed GET сохранён. Подтверждено `repro-completed-empty-cleanup.mjs` (exit `0`) и CI `W9-R2-02-MOUNTED`. |
| **RR-03** | P2 | **CLOSED** | `apps/web/src/components/Router.tsx` (`WorkspaceMountGate`) + `apps/web/src/App.tsx`: восстановление привязано к реально смонтированному целевому кабинету и переживает loading clamp. Подтверждено `actual-workspace-repro.mjs` (exit `0`, `y=800`, `errors=[]`) и CI `W9-R2-03-RAIL/BACK-FORWARD/RELOAD/NOOP/USER-INTERRUPT/REDUCED-MOTION`. |
| **RR-04** | P2 | **CLOSED** | `scripts/verify-mobile-layout.mjs` + `scripts/mobile-layout-verdict.mjs`: `installActivityMeter` безопасно переносит `addInitScript` до появления `documentElement`/`body`, ведёт `ready`, `frames`, `openFrames`, `witnessChecks`, `witnessMissingFrames`, `observingDocumentElement`, `observingBody`, unrounded drift и `pageErrors`; `evaluateMobileResults` fail-closed. Подтверждено CI Mobile `16/16` (`0` `pageErrors`) и CI `W9-R2-04-HEALTHY/TRANSIENT-DRIFT/BROKEN-METER/PAGEERROR`. |
| **RR-05** | P2 | **CLOSED** | `scripts/verify-mobile-layout.mjs` + `scripts/mobile-layout-verdict.mjs`: проверка `railRect` (`Number.isFinite`), `railVisibility`, 2-осевого `railViewportIntersection` и `railNavHitOk`. Подтверждено CI `W9-R2-04-MISSING-RAIL/HIDDEN/ZERO-HEIGHT/VERT-OFFSCREEN/COVERED-NAV`. |
| **RR-06** | P3 | **CLOSED** | `scripts/verify-wave8-ui.mjs`: `servedHtmlSha256`, `servedAssetsSha256` (все 28 чанков), `bundleManifestSha256` (все 29 файлов `dist/web`) и `servedMatchesDist: true` сериализуются в JSON receipt (проверено в `verify-wave8-ui-2026-11-28T00-14-11-602Z.json` артефакта `46086432899`). |
| **RR-07** | P3 | **CLOSED** | Обновлены канонический вердикт (`docs/reports/PR4_FINAL_VERDICT_2026-11-27.md`) и описание PR #4; исторические записи помечены как заменённые. |
| **RR-08** | P3 | **CLOSED** | Возвратный ZIP собран с POSIX-разделителями `/` и `MANIFEST_SHA256.txt` (UTF-8 без BOM, LF), перепроверен штатной распаковкой в чистый каталог и сверкой SHA-256 без нормализации путей. |

---

## Исторический архив — SUPERSEDED (Волна 8 / ранняя Волна 9, `4c5c201` / CI `45868444118`)

> **Примечание:** Разделы ниже относятся к более раннему прогону (`4c5c201` / `66dea1a`) и заменены актуальным статусом выше.

**Репозиторий:** `filippmiller/laundry` · **Ветка:** `feat/audit-remediation-wave6` · **PR:** [#4](https://github.com/filippmiller/laundry/pull/4) ·
**Кандидат повторной приёмки:** `646a72fd46566e2561e0b0217082c4ee3153b2a1` (tree `1a76fd9c48a0cbf772f4d424c67d69c6c2543195`) ·
**Тестируемая ревизия волны 8:** `87cefd2c69b3cd92fc1d7cf692f502ddade67659` (tree `408d5849fa67ba83377071c986b0d77b3f18e0cc`) ·
**Вердикт повторной приёмки, который проверялся:** HOLD / REQUEST_CHANGES — 7 находок, 2 наблюдения, 2 пробела доказательств.

**Итоговый вердикт: PASS по CODE и CI.** Все девять находок и наблюдений повторной приёмки и
оба пробела доказательств закрыты в волне 8 и подтверждены тремя независимыми ревьюерами.
Финальное ревью нашло ещё **три продуктовых дефекта** и **два пробела доказательств** — все
закрыты волной 9 в этом же PR. **DEPLOY и LIVE не подтверждены** (Docker в среде недоступен,
реальные провайдеры не подключались) и по правилу приёмки в PASS не переводятся.

Документ отвечает на поручение «провести финальное независимое ревью PR #4 и зафиксировать
итоговый вердикт по волне 8» и опирается на архив повторной приёмки
(`Laundry_PR4_Wave7_Independent_Recheck_646a72f_2026-11-26.zip`: `04_ACCEPTANCE_RU.md`,
`02_FINDINGS.json`, `05_CLOSURE_MATRIX.json`, `probes/`).

**Что в этом ревью НЕ делалось:** слияние PR #4, деплой в production, переписывание истории
Git, подключение реальных SMS/платёжных/фискальных провайдеров, реальные клиентские данные и
расширение серверных прав. Три решения владельца (`lnd-9l7`, `lnd-5me`, `lnd-8ev`) ведутся
отдельно и остаются открытыми.

---

## 1. Предмет и границы ревью

**Что проверялось.** Код волны 8 в ветке PR #4 — девять находок и наблюдений повторной
приёмки, два пробела доказательств и одна находка, найденная гейтами самой волны 8, — плюс
пункт «Сохранить принятые исправления» (баланс, уведомления, ценность, worker) из
`04_ACCEPTANCE_RU.md`: ранее принятые исправления не должны быть сломаны волной 8.

**Правило смены вердикта** взято из приёмки дословно: запись в отчёте должна называть code
SHA/tree, ревизию, фактический результат и evidence path; невыполненная запись — `NOT_RUN`,
заблокированная — `BLOCKED`, а не `PASS`.

**Границы.** Ревью ограничено кодом, прогонами и доказательствами. Уровни **DEPLOY** и **LIVE**
не проверялись: Docker в этой среде недоступен, образы не собирались, контейнеры не
поднимались; настоящий worker, реальные SMS/платёжный/фискальный провайдеры и публичный
preview не запускались. CodeRabbit в каждом прогоне CI был **skipped** — внешнего ревью этих
прогонов не существует, и его результатом считать нечего.

---

## 2. Метод: четыре независимых канала

Ревью не полагалось на один способ проверки — четыре канала давали один и тот же вывод.

1. **Собственное ревью кода и живой приёмки.** Разбор волны 8 по файлам и по истории коммитов;
   пробы приёмки из архива, запущенные против кода этого PR; собственные сценарии на границах
   (гонка загрузки и отправки, связность поколений, полнота выгрузки, полномочия).
2. **Три независимых верификатора** со свежим контекстом и прямым требованием искать обходные
   пути, а не подтверждать отчёт: (а) черновик и список споров, (б) деньги, выгрузка, эскалации,
   (в) доказательства, регрессии и новые правки. Все три вернулись с вердиктом по каждому
   пункту и со ссылками на строки кода.
3. **Пробы приёмки из архива** — как есть (неадаптированная проба контроллера черновика прошла
   без изменений, exit 0) и адаптированные под изменившуюся форму вызова продукта
   (`markSent(threadId, revision)`, новая форма выгрузки, вынесенная логика финансовой панели).
   Адаптации меняли только форму вызова, не сценарий и не данные; они лежат в `temp/` и в
   репозиторий не попадают.
4. **Гейты** — полный набор на тестируемой ревизии: lint, typecheck, тесты, сборка фронтенда,
   клиентский smoke, приёмки волн 6, 7 и 8 (API и браузер), скан маршрутов, мобильная регрессия.

---

## 3. Вердикт по критериям приёмки

| Критерий | Что требовалось | Вердикт волны 8 | Подтверждение финального ревью |
|---|---|---|---|
| **LND-R5-01** | новый текст, набранный во время отправки, не теряется | закрыто | ревьюер (а): ревизия +1 на каждое нажатие, `markSent` сверяет ревизию; чужая ревизия не может стереть новый текст |
| **LND-R5-02** | очистка и отправка согласованы с незавершённым autosave PUT | закрыто | ревьюер (а): одна запись на тред, сверка после каждой записи; единственный `DELETE` в `apps/web/src` — внутри контроллера |
| **LND-R5-03** | поздний ответ старого фильтра не заменяет список, count и курсор | закрыто | ревьюер (а): поколение запроса, кнопка «Назад» и смена фильтра закрывают поколение; проба в браузере 8/8 |
| **LND-R5-04** | решение спора обновляет суммы и очереди без ручного Refresh | закрыто | ревьюер (б): в браузере `rejected/partial/upheld` — по одному запросу на `/finance/overview`, `/finance/analytics`, `/finance/partner-disputes`; показанные значения совпали с сервером |
| **LND-R5-05** | выгрузка `complete=true` не режет собственные сессии | закрыто | ревьюер (б): 1501 сессия с одинаковым `created_at` → 1501/1501, дублей нет, `total = active+expired+revoked`, внутреннего хеша нет |
| **LND-R5-06** | открытая эскалация остаётся достижимой и закрываемой | закрыто | ревьюер (б): эскалация пережила назначение фабрики и отмену заказа, закрылась кнопкой без ожидания; 0 открытых эскалаций и в UI, и в БД |
| **LND-R5-07** | чистому `platform_finance` не предлагают запрещённые действия | закрыто | ревьюер (б): у чистого финансиста 0 кнопок эскалации, сервер отвечает 403; права сервера не менялись |
| **LND-R5-EV-01** | receipt доказывает идентичность кода и процесса | закрыто для волны 7, **докрыто для волны 8 в волне 9** | см. §5, находка M-2 |
| **LND-R5-DOC-01** | отчёт волны 7 читается и соответствует фактам | закрыто | ревьюер (в): восстановленный файл — 7744 кириллицы, 0 `U+FFFD`, без BOM, только LF; правка шапки и строки CI — в волне 9 |
| **LND-R5-O01** | фото прошлого заказа не показывается под следующим | закрыто | ревьюер (а): снимки хранятся по владельцу, таймер каждого владельца свой |
| **LND-R5-O02** | ответственный за эскалацию назначается | закрыто | ревьюер (б): автор эскалации — ответственный; DTO называет и ответственного, и автора |
| **находка волны 8** | браузер не перебивает выбор читателя | закрыто, **докрыто в волне 9** | см. §5, находки M-3 и L-3 |
| **«Сохранить принятые исправления»** | баланс, уведомления, ценность, worker — не сломаны | выполнено | см. §4 |

---

## 4. «Сохранить принятые исправления»

Проверено по коду и по тестам — не только «ничего не падает», а с ожидаемыми числами.

| Пункт | Что проверено | Где доказано |
|---|---|---|
| **Баланс** | 1000 ₽ начислено → 600 ₽ выплачено → доступно 400 ₽; резерв уменьшает доступное; история свыше 50 не обрезает итоги | `test/api/wave7-partner-money.test.ts`: начислено 100 000 → scheduled 60 000 → `available=40 000`; после approve → `paid=60 000`, `reserved=0`, `available=40 000`; 51 начисление → `estimatedTotalKopeks=51_000`. Авторизация выплаты читает тот же расчёт: лишние 50 000 отклонены с `PAYOUT_EXCEEDS_PAYABLE` |
| **Уведомления** | два закрытия и два переоткрытия дают по уведомлению на каждый переход; доставка того же `eventId` не дублируется | `test/api/wave7-support-notifications.test.ts`: `closes=2`, `reopens=2`, ключи `support:<threadId>:closed:<eventId>`; повторная доставка того же события — по-прежнему одно уведомление с тем же `dedupeKey` |
| **Ценность** | изменение значения меняет hash и требует новой котировки; снимок заказа сохраняется; исходная и принятая суммы видны, расхождение фиксируется | `test/api/wave7-declared-value.test.ts`: значение в неизменяемом снимке, hash котировки с value и без различаются, курьер видит 300 000 и фиксирует 250 000 с `declaredValueSettlement="discrepancy"`. **Пробел покрытия закрыт в волне 9:** добавлен сценарий отказа по устаревшему хешу (`409 QUOTE_HASH_MISMATCH`) |
| **Worker** | отсутствующий/устаревший heartbeat не даёт зависнуть; успешный цикл обновляет timestamp; ошибка не выдаёт успех | `test/ops/worker-health.test.ts`: нет файла → «no heartbeat», устарел → «stale heartbeat», `exit 1`; `markCycleFailure` не трогает `lastSuccessAt` |

---

## 5. Находки финального ревью и волна 9

Финальное ревью не подтвердило отчёт волны 8 «всё закрыто» дословно: оно нашло дефекты, о
которых в отчёте не было. Ниже — все находки ревью и их закрытие в волне 9.

| ID | Находка | Серьёзность | Закрыто | Чем доказано |
|---|---|---|---|---|
| **M-1** | Панель аналитики и очереди принимали **поздний ответ** и затирали свежие суммы: показано 5770,00 ₽ при серверных 4770,00 ₽ | средняя | **да** | Поколение запроса применено к `FinanceMoneyPanel`, `FiscalReceiptsPanel`, `StuckOrdersPanel`, `CustomerMoneyPanel`, `ItemMixPanel`, `ChronometryPanel`, `ChurnPanel`, `PickupQueuePanel`, `ExpectedReceiptsPanel`, `PartnerMoneyPanel` и к самой перезагрузке `FinanceWorkspace`. Тест `test/web/latest-answer-guard.test.ts` (7 сценариев) |
| **M-2** | Receipt'ы волны 8 **не связывали ответивший процесс** с проверенным деревом: в скриптах не было `VERIFY_SPAWN_API`, а стенд мог быть старым | средняя | **да** | `scripts/verify-wave8.mjs` и `scripts/verify-wave8-ui.mjs` поднимают свой стенд (`VERIFY_SPAWN_API` / `VERIFY_SPAWN_APP`) и пишут в receipt `pid`, порт, момент готовности, argv, cwd и дерево; без флага receipt прямо говорит, что идентичность внешнего стенда не доказывается. CI переведён на собственный стенд. Receipt называет и **незакоммиченные файлы** с дайджестом их содержимого |
| **M-3** | **Блокировка прокрутки ломала страницу за drawer'ом**: `overflow:hidden` на `<html>`/`<body>` превращал `body` в scroll-контейнер — липкие шапка и таб-бар отлипали и уезжали вместе с контентом (topbar 0 → −600 px), а диапазон прокрутки схлопывался, и браузер клампил смещение (600 → 192 px) | средняя | **да** | `apps/web/src/scroll-lock.ts` (чистый модуль) + `apps/web/src/components/Shell.tsx`: страница замораживается **вводом**, а не раскладкой — `overflow:hidden` убран, диапазон прокрутки не схлопывается, колесо/касание/клавиши прокрутки не двигают страницу, а любой сторонний сдвиг (перетаскивание полосы, фокус, программный jump) возвращается guard'ом на прежнее место; guard не воюет с компенсацией браузера, когда панель приходит выше позиции чтения. Липкая шапка и таб-бар остаются закреплёнными (topbar `top: 0` при `scrollY: 600`). Тест `test/web/scroll-lock.test.ts` (12 сценариев); мобильная проба — ALL CHECKS PASSED на собранной версии и на dev-сервере (до правки dev-сервер давал 6 провалов) |
| **M-4** | **Мобильная проба негерметична**: молча проходила без якоря, не видела прыжок в момент открытия drawer'а, не говорила, что именно мерит (собранная версия или dev-сервер) — и открывала меню через `locator.click()`, который **сам прокручивает страницу**: пока документ был заморожен `overflow:hidden`, этот сдвиг драйвера был невозможен, а после правки он измерялся как «прыжок страницы» | средняя | **да** | `scripts/verify-mobile-layout.mjs`: отсутствие якоря — провал с причиной; окно измерения включает момент открытия; проба определяет и печатает, что мерит; меню открывается **координатным кликом мышью**, как у человека; добавлена проверка, что липкие шапка и таб-бар остаются закреплёнными при открытом drawer'е |
| **L-1** | **Двойная перезагрузка** рабочего пространства при выплате, одобрении выплаты и кредит-ноте: `await loadFinance()` + `notifyPartnerMoneyChanged()` → два запроса `/finance/overview` на одно действие | низкая | **да** | `apps/web/src/workspaces/FinanceWorkspace.tsx`: осталась только шина |
| **L-2** | Восстановление позиции ждало **высоты документа**, а не достижимого диапазона (`documentHeight − viewportHeight`): смещение у края документа клампилось без повтора. Переключение рабочего пространства уезжало плавным `scrollTo(auto)` при `scroll-behavior: smooth` | низкая | **да** | `apps/web/src/scroll-restoration.ts` (`decideScrollRestore` с `viewportHeight`), `apps/web/src/App.tsx` (`behavior: "instant"`), тест `test/web/scroll-restoration.test.ts` (9 сценариев) |
| **L-3** | После **упавшей загрузки** черновика отправленный ответ оставлял старый черновик на сервере: `serverKnown` оставался `false`, и удаление не уходило | низкая | **да** | `apps/web/src/workspaces/support-draft-autosave.ts`: удаление отправленного ответа уходит и когда состояние сервера неизвестно — намерение явное, удаление идемпотентно, а загрузка уже завершилась. Новый сценарий в `test/web/support-draft-autosave.test.ts` |
| **L-4** | Отчёт волны 7 **не называл tree и прогон CI** | низкая | **да** | `docs/reports/PR4_REMEDIATION_WAVE7_2026-11-26.md`: tree `404d9441…` и `1a76fd9c…`, прогоны `45664011482` и `45782559421` (attempt 1, success), CodeRabbit — skipped |
| **L-5** | `.github/workflows/ci.yml` содержал **UTF-8 BOM** — тот же артефакт PowerShell 5.1, что портил отчёт волны 7 | информация | **да** | BOM убран, переводы строк LF сохранены |
| **L-6** | Критерий «требуется новая котировка» был реализован в коде, но **не покрыт тестом** | низкая | **да** | `test/api/wave7-declared-value.test.ts`: заказ со старым хешем → `409 QUOTE_HASH_MISMATCH`, с правильным хешем → `200` |
| **O-1** | Очереди `listStuckOrders` (заказы и открытые эскалации) **не ограничены по размеру** — нет `limit` и курсора | низкая | **нет** | Простая обрезка не годится: недостижимая эскалация вернула бы дефект LND-R5-06. Нужна курсорная пагинация в API и в панели — задача `lnd-evpz` открыта |
| **O-2** | Тот же класс гонки «позднего ответа» остаётся в **клиентских, курьерских и административных** рабочих пространствах | низкая | **нет** | Волна 9 закрыла финансовый и операционный контур, где гонку подтвердили в браузере. Остальные пространства живут по событиям, а не по токену обновления; правка вынесена в отдельную задачу, чтобы не менять поведение без своего воспроизведения |

---

## 6. Независимые вердикты ревьюеров

Три ревьюера со свежим контекстом дали независимые вердикты; расхождений в оценке волны 8 нет.

- **Черновик и список споров:** LND-R5-01, R5-02, R5-03 — закрыты, каждая находка разобрана по
  строкам кода, обходные пути (прямой `DELETE` из интерфейса, чужой тред в `markSent`, кнопка
  «Назад») проверены. Найдено: гонка «позднего ответа» вне списка споров (→ M-1) и остаточный
  черновик после упавшей загрузки (→ L-3).
- **Деньги, выгрузка, эскалации:** LND-R5-04, R5-05, R5-06, R5-07 — закрыты; собственные стресс-
  и браузерные проверки подтвердили полноту выгрузки (1501 сессия), достижимость эскалаций и
  режим просмотра у финансиста. Найдено: гонка в панели аналитики (→ M-1), двойная перезагрузка
  (→ L-1), неограниченные очереди (→ O-1).
- **Доказательства, регрессии, новые правки:** «Сохранить принятые исправления» — выполнено по
  всем четырём пунктам. LND-R5-EV-01 — закрыт для волны 7, **но не для волны 8** (→ M-2);
  LND-R5-DOC-01 — закрыт по кодировке, но отчёт волны 7 не называл tree и CI-прогон (→ L-4).
  Найдено: мобильная проба негерметична (→ M-4), блокировка прокрутки теряет позицию (→ M-3),
  достижимый диапазон восстановления (→ L-2), BOM в CI (→ L-5).

---

## 7. Четыре уровня готовности

| Уровень | Состояние | Доказательство |
|---|---|---|
| **CODE** | **PASS** | Все девять находок и наблюдений повторной приёмки, оба пробела доказательств и находка волны 8 закрыты; финальное ревью не оставило открытых продуктовых дефектов (см. §5) |
| **CI** | **PASS** | Прогон волны 9 на финальном коммите волны 9 (`4c5c201`): `45868444118` (attempt 1) — **success**, джобы `quality` и `smoke`. Прогоны волны 8: `45823866660` (`889a6d2`), `45822608512` (`d92f428`), `45821563945` (`f54d6f9`) — тоже success. CodeRabbit во всех прогонах — **skipped**: внешнего ревью этих прогонов не существует |
| **DEPLOY** | **НЕ ПОДТВЕРЖДЁН** | Docker в этой среде недоступен: образы не собирались, контейнеры не поднимались. Миграции применены на локальном стенде, compose и healthcheck проверены чтением и разбором YAML |
| **LIVE** | **НЕ ПОДТВЕРЖДЁН** | Настоящий worker, реальные провайдеры (SMS, платёж, фискальный адаптер), публичный preview не поднимались. Готовность к реальному пилоту принимается отдельно |

---

## 8. Что осталось открытым

**Решения владельца — вне кода:**

- `lnd-9l7` — история публикации `.pgdata-drill` и SMS-провайдер.
- `lnd-5me` — жизненный цикл публичного демо (публичность, срок жизни, правила сброса
  синтетических данных) и предпосылки пилота.
- `lnd-8ev` — юридические гейты (54-ФЗ/ОФД, потребительский закон, 152-ФЗ, договор с партнёром,
  политика возвратов, объём и сроки хранения выгрузки).
- Остальные вопросы брифа: продаётся ли стоп за +500 ₽, нужен ли публичный preview-ключ, кому
  раскрывать полный телефон.

**Технические долги, заведённые как задачи:** `lnd-evpz` — курсорная пагинация очередей ops;
плюс гонка «позднего ответа» в клиентских, курьерских и административных пространствах (§5, O-2).

**Что по-прежнему не выполнялось и не заявляется:** настоящий контейнерный запуск worker'а
(Docker недоступен); браузерная приёмка настоящих компонентов выполнена для сценариев волны 8,
остальные критерии закрыты unit-тестами и живыми проверками API — в репозитории нет DOM-харнесса.

---

## 9. Как проверить

```bash
npm run lint            # 0 ошибок
npm run typecheck       # tsc для src и apps/web
npm test                # полный набор: unit + интеграция против PostgreSQL
npm run web:build       # сборка фронтенда
npm run smoke           # scripts/smoke-e2e.mjs
npm run verify:wave6    # живая проверка волны 6
npm run verify:wave7    # живая проверка волны 7 (скрипт сам поднимает сервер)
npm run verify:wave8    # живая проверка волны 8 (API)
npm run verify:wave8:ui # браузерная приёмка настоящих компонентов
npm run verify:routes   # статический скан маршрутов против вызовов из UI
npm run verify:mobile   # мобильная регрессия: 16 комбинаций вьюпорта, зума и роли
```

Приёмки волн 7 и 8 умеют поднимать свой стенд (`VERIFY_SPAWN_API=1`, `VERIFY_SPAWN_APP=1`) —
тогда receipt доказывает идентичность именно того процесса, который отвечал. Без этих флагов
receipt прямо говорит, что идентичность внешне запущенного стенда не доказывается.

Артефакты: receipt'ы — в `docs/evidence/wave7/` и `docs/evidence/wave8/`; отчёт волны 8 —
[`PR4_REMEDIATION_WAVE8_2026-11-27.md`](PR4_REMEDIATION_WAVE8_2026-11-27.md). Старые receipt'ы
не переписаны и остаются артефактами истории.

---

## 10. Оговорка о вердикте

Вердикт **PASS по CODE и CI** означает: девять находок, два наблюдения, два пробела
доказательств и находка волны 8 закрыты, «Сохранить принятые исправления» выполнено, а
финальное независимое ревью не оставило открытых продуктовых дефектов. Он **не** означает, что
продукт развёрнут, проверен с реальными провайдерами или одобрен владельцем: DEPLOY и LIVE
остаются неподтверждёнными, три решения владельца — открыты, а два технических долга из §8
заведены отдельными задачами.
