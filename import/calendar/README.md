# Calendar pagination → Focalboard kanban importer

Cross-timezone migration tooling for importing a **paginated legacy calendar**
into a Focalboard board. It enforces the migration contract from the
cross-month cutover:

- **Account-timezone normalization** — every source event instant is projected
  onto the account timezone (IANA, e.g. `Asia/Shanghai`) civil day before
  planning. The card date is persisted as the standard Focalboard date
  property anchor (`{"from": <UTC noon of the account day>}`), so the calendar
  view and the table/date-filter view land on the same date.
- **Whole-batch validation before publish** — all pages are read and every row
  is validated (stable UID, title, parseable date, in-batch duplicate UIDs,
  valid day key). Any error rejects the entire batch with HTTP `422` and a
  per-row report; the kanban store is never touched.
- **Atomic publish** — the validated plan is applied to an in-memory board
  state and published through a single temp-file + `rename(2)` state
  replacement. A failure mid-commit (or an injected fault) leaves the previous
  committed state intact: no partial update.
- **Idempotent retry** — batches keep a stable `batchId`; rows carry a stable
  source UID external key and a SHA-256 normalized payload checksum. Retrying
  reconciles: unchanged rows are `reused`, corrected rows are `updated`, and
  nothing is duplicated.
- **Manual date blocks are protected** — a card flagged `dateManual` (a human
  hand-set/edited date) is never date-overwritten by retry; the row is reported
  `preserved_manual`.
- **Failed-task recovery page** — `GET /recovery` renders all batches, their
  row-level errors/counts and a Retry action that calls the same retry API used
  by the verification walkthrough.

The date-day semantics live in `src/tz.ts` (importer) and are mirrored by the
product helper `webapp/src/calendarDate.ts`, which `webapp/src/cardFilter.ts`
now uses so date filters compare calendar days instead of raw timestamp
anchors (the old code compared a UTC-noon card anchor against a UTC-midnight
filter stamp with strict equality, so filtered table results disagreed with
the calendar view).

## Layout

```
src/
  tz.ts            # IANA offset math, instant -> account day, canonical anchor
  types.ts         # page/event/plan/batch/store types
  pagination.ts    # cursor/sorted loading of paginated page JSON files
  validate.ts      # whole-batch validation + checksummed plans
  store.ts         # atomic JSON kanban store + batch ledgers + reconciliation
  importer.ts      # submit / retry / report orchestration
  views.ts         # calendar month buckets + table filter query (day keys)
  recoveryPage.ts  # zero-dependency server-rendered recovery HTML
  httpServer.ts    # router + node:http adapter
  server-cli.ts    # `node src/server-cli.ts` entry point
  archive.ts       # map state to Focalboard board/card block JSONL
  seed.ts          # load seed fixtures (manual date block + undated card)
test/engine.test.ts           # node:test suite (run with `node --test`)
testdata/old-calendar/pages/  # clean cross-month 3-page batch (12 events)
testdata/old-calendar/pages-bad/  # same batch with one malformed page-2 row
testdata/fault-demo-pages/    # 2 events for commit-rollback demo
testdata/seed/seed-cal-migration.json  # manual-locked card + undated note
scripts/bundle-webapp-filter.mjs  # bundle the REAL patched webapp CardFilter
scripts/verify-cross-month.ts     # full executed scenario + evidence writer
scripts/run-verification.sh       # bundle + tests + E2E + logs
scripts/reproduce-live.sh         # real HTTP acceptance against the server
```

## Run the executed cross-month verification

Requires Node.js ≥ 22 (type stripping for the TypeScript sources; the package
has **zero runtime dependencies**). The CardFilter bundle step uses `esbuild`
(resolved from `node_modules` or the shared toolchain fallback used in the
CI sandbox).

```bash
TZ=Asia/Shanghai ./import/calendar/scripts/run-verification.sh
```

Evidence lands in `artifacts/calendar-import-verification/`:

- `verification.log` — full scenario output with PASS/FAIL checks
- `engine-test.log` — node:test results
- `01-batch-first-failed.json` — the 422 whole-batch rejection report
- `02-recovery-before-retry.html` / `04-recovery-after-retry.html`
- `03-batch-retry-completed.json` / `08-idempotent-rerun.json`
- `05-calendar-view.json` — calendar buckets for 2026-11 / 2026-12 / 2027-01
- `06-filter-results.json` — per-day three-way agreement
  (calendar vs table API vs real webapp `CardFilter`, noon + midnight encodings)
- `07-store-state.json`, `focalboard-blocks.jsonl`, `09-commit-fault-rollback.json`
- `checks.json`, `verification-summary.json`

## Run the HTTP server and recovery page

```bash
TZ=Asia/Shanghai node import/calendar/src/server-cli.ts \
  --state-dir ./tmp/calendar-import-state --port 8099 \
  --seed-fixture import/calendar/testdata/seed/seed-cal-migration.json
# open http://127.0.0.1:8099/recovery
```

Or run the full live HTTP acceptance (bad batch → recovery → corrected retry →
view reconciliation):

```bash
./import/calendar/scripts/reproduce-live.sh 8099
```

### API

| Method | Path | Purpose |
| --- | --- | --- |
| `POST` | `/api/calendar-imports/batches` | Submit `{batchId?, sourceDir, accountTimeZone, boardId, datePropertyId?, fault?}` |
| `GET` | `/api/calendar-imports/batches` | List batch reports (recovery data) |
| `GET` | `/api/calendar-imports/batches/:id` | One batch report with per-row status/errors |
| `POST` | `/api/calendar-imports/batches/:id/retry` | Re-read source and reconcile same batch |
| `GET` | `/recovery` | Failed-task recovery page (HTML) |
| `GET` | `/api/boards/:boardId/cards` | Stored cards |
| `GET` | `/api/boards/:boardId/views/calendar?month=YYYY-MM&tz=IANA` | Calendar day buckets |
| `GET` | `/api/boards/:boardId/views/table?condition=is&day=YYYY-MM-DD&tz=IANA` | Table date filter results |

Status mapping: `completed` → 200; `failed_validation` → 422;
`failed_source_read` → 400; `failed_commit` → 500.

## Mapping into a real Focalboard server

The store writes Focalboard-shaped card blocks with the standard `date`
property JSON. `src/archive.ts` emits `board` + `card` block JSONL compatible
with the server archive importer (`server/app/import.go`), and the normalized
cards can also be posted through the Focalboard REST block API after board
creation. The webapp fix in `webapp/src/calendarDate.ts` +
`webapp/src/cardFilter.ts` ensures the shipped calendar and table views share
the account-timezone day semantics for these imported cards.
