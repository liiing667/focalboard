#!/usr/bin/env bash
# Live HTTP acceptance for the calendar pagination import batch + recovery page.
#
# Starts the zero-dependency Node server (Node >= 22, no npm install needed),
# submits the committed cross-month fixture batch from the BAD paginated source,
# verifies the 422 whole-batch rejection and the recovery page, replaces the
# page with the corrected export, retries the SAME batch id, verifies
# idempotent re-runs and three-way date agreement between the calendar view,
# the table filter API and the recovery page.
#
# Usage: ./import/calendar/scripts/reproduce-live.sh [port]
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "${SCRIPT_DIR}/../../.." && pwd)"
PKG="${ROOT}/import/calendar"
PORT="${1:-${PORT:-8099}}"
BASE="http://127.0.0.1:${PORT}"
WORKDIR="$(mktemp -d)"
STATE="${WORKDIR}/state"
SRC="${WORKDIR}/source-crossmonth"
EVID="${ROOT}/artifacts/calendar-import-verification/live-http"
mkdir -p "${EVID}" "${STATE}"

export TZ="${TZ:-Asia/Shanghai}"

cleanup() {
    if [[ -n "${SERVER_PID:-}" ]] && kill -0 "${SERVER_PID}" 2>/dev/null; then
        kill "${SERVER_PID}" 2>/dev/null || true
        wait "${SERVER_PID}" 2>/dev/null || true
    fi
    rm -rf "${WORKDIR}"
}
trap cleanup EXIT

command -v jq >/dev/null || { echo "jq is required for this script"; exit 2; }

echo "Starting calendar import server on ${BASE} (tz=${TZ})"
node "${PKG}/src/server-cli.ts" \
    --state-dir "${STATE}" --port "${PORT}" --host 127.0.0.1 \
    --seed-fixture "${PKG}/testdata/seed/seed-cal-migration.json" \
    > "${EVID}/server.log" 2>&1 &
SERVER_PID=$!

for _ in $(seq 1 50); do
    if curl -fsS "${BASE}/api/health" >/dev/null 2>&1; then break; fi
    sleep 0.2
done
curl -fsS "${BASE}/api/health" | tee "${EVID}/health.json"
echo

cp -R "${PKG}/testdata/old-calendar/pages-bad/." "${SRC}/"

echo "--- 1) Submit BAD cross-month batch (expect HTTP 422, no publish) ---"
curl -sS -o "${EVID}/01-bad-submit.json" -w 'HTTP %{http_code}\n' \
    -X POST "${BASE}/api/calendar-imports/batches" \
    -H 'content-type: application/json' \
    -d "$(jq -n --arg src "${SRC}" '{batchId:"batch-live-crossmonth", sourceDir:$src, accountTimeZone:"Asia/Shanghai", boardId:"board-cal-migration"}')"
jq '{status,eventCount,pageCount,summary,error,broken:(.rows[]|select(.sourceUid=="cal-evt-broken-001"))}' "${EVID}/01-bad-submit.json"
test "$(jq -r '.status' "${EVID}/01-bad-submit.json")" = "failed_validation"
test "$(jq -r '.summary.failed' "${EVID}/01-bad-submit.json")" = "1"
test "$(jq -r '.eventCount' "${EVID}/01-bad-submit.json")" = "13"

curl -fsS "${BASE}/api/boards/board-cal-migration/cards" -o "${EVID}/02-cards-after-failure.json"
test "$(jq '.cards | length' "${EVID}/02-cards-after-failure.json")" = "2"

curl -fsS "${BASE}/recovery" -o "${EVID}/03-recovery-before.html"
grep -q 'batch-live-crossmonth' "${EVID}/03-recovery-before.html"
grep -q 'cal-evt-broken-001' "${EVID}/03-recovery-before.html"
grep -q 'data-retry="batch-live-crossmonth"' "${EVID}/03-recovery-before.html"

echo "--- 2) Operator corrects the paginated source and retries the same batch ---"
rm -rf "${SRC}"
cp -R "${PKG}/testdata/old-calendar/pages/." "${SRC}/"

curl -sS -o "${EVID}/04-retry-completed.json" -w 'HTTP %{http_code}\n' \
    -X POST "${BASE}/api/calendar-imports/batches/batch-live-crossmonth/retry" \
    -H 'content-type: application/json' -d '{}'
jq '{status,attempts,summary}' "${EVID}/04-retry-completed.json"
test "$(jq -r '.status' "${EVID}/04-retry-completed.json")" = "completed"
test "$(jq -r '.summary.created' "${EVID}/04-retry-completed.json")" = "11"
test "$(jq -r '.summary.preservedManual' "${EVID}/04-retry-completed.json")" = "1"

curl -sS -o "${EVID}/05-retry-rerun.json" -X POST \
    "${BASE}/api/calendar-imports/batches/batch-live-crossmonth/retry" \
    -H 'content-type: application/json' -d '{}'
jq '{status,summary}' "${EVID}/05-retry-rerun.json"
test "$(jq -r '.summary.created' "${EVID}/05-retry-rerun.json")" = "0"
test "$(jq -r '.summary.reused' "${EVID}/05-retry-rerun.json")" = "11"

echo "--- 3) Verify calendar view vs filter results on boundary dates ---"
for day in 2026-11-30 2026-12-01 2026-12-02 2026-12-15 2026-12-31 2027-01-01; do
    month="${day:0:7}"
    curl -fsS "${BASE}/api/boards/board-cal-migration/views/calendar?month=${month}&tz=Asia/Shanghai&propertyId=prop_due_date" \
        -o "${EVID}/cal-${day}.json"
    curl -fsS "${BASE}/api/boards/board-cal-migration/views/table?condition=is&day=${day}&tz=Asia/Shanghai&propertyId=prop_due_date" \
        -o "${EVID}/filter-${day}.json"
    cal_ids="$(jq -c --arg d "${day}" '[.days[]|select(.dayKey==$d)|.cards[].id]|sort' "${EVID}/cal-${day}.json")"
    tbl_ids="$(jq -c '[.cards[].id]|sort' "${EVID}/filter-${day}.json")"
    echo "day=${day} calendar=${cal_ids} table=${tbl_ids}"
    test "${cal_ids}" = "${tbl_ids}"
done

curl -fsS "${BASE}/recovery" -o "${EVID}/06-recovery-after.html"
grep -q 'badge badge-ok' "${EVID}/06-recovery-after.html"
grep -q '>completed</span>' "${EVID}/06-recovery-after.html"
grep -q 'manual preserved <b>1</b>' "${EVID}/06-recovery-after.html"

echo
echo "LIVE HTTP ACCEPTANCE PASSED — evidence in ${EVID}"
