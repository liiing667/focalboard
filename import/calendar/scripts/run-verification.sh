#!/usr/bin/env bash
# Executed verification for the cross-timezone calendar pagination import.
# Runs the real bundled webapp CardFilter, the node:test engine suite and the
# end-to-end cross-month scenario, saving all logs/evidence under
# artifacts/calendar-import-verification/.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "${SCRIPT_DIR}/../../.." && pwd)"
cd "${ROOT}"

export TZ="${TZ:-Asia/Shanghai}"
export CAL_REPO_ROOT="${ROOT}"
EVID="${ROOT}/artifacts/calendar-import-verification"
mkdir -p "${EVID}"
NODE_BIN="${NODE:-node}"

echo "== [1/3] Bundle the REAL patched webapp CardFilter with esbuild =="
"${NODE_BIN}" import/calendar/scripts/bundle-webapp-filter.mjs 2>&1 | tee "${EVID}/bundle.log"

echo "== [2/3] Run the calendar import node:test suite =="
"${NODE_BIN}" import/calendar/test/engine.test.ts 2>&1 | tee "${EVID}/engine-test.log"

echo "== [2b] Re-run the legacy cardFilter date assertions under Shanghai and UTC =="
TZ=Asia/Shanghai "${NODE_BIN}" import/calendar/scripts/check-legacy-filter-semantics.mjs 2>&1 | tee "${EVID}/legacy-filter-semantics-shanghai.log"
TZ=UTC "${NODE_BIN}" import/calendar/scripts/check-legacy-filter-semantics.mjs 2>&1 | tee "${EVID}/legacy-filter-semantics-utc.log"

echo "== [3/3] Run the cross-month end-to-end verification driver =="
"${NODE_BIN}" import/calendar/scripts/verify-cross-month.ts 2>&1 | tee "${EVID}/verification.log"

echo "== git whitespace check =="
git diff --check > "${EVID}/git-diff-check.log" 2>&1 || true
echo "git diff --check exit: $? (0 = clean)"

echo
echo "All verification stages completed. Evidence: ${EVID}"
ls -la "${EVID}"
