// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

/**
 * End-to-end cross-month import verification for the calendar pagination
 * migration. Runs the real service + router + store code (in-process HTTP
 * handler, because this sandbox blocks socket listen()) and the REAL patched
 * webapp CardFilter bundled by bundle-webapp-filter.mjs.
 *
 * Scenario:
 *  1. Seed the target board with a human-locked manual date block + an
 *     undated note.
 *  2. Commit-fault batch: injected temp-write failure rolls back to zero
 *     published cards; retry without fault publishes both cards; a second
 *     retry is fully reused.
 *  3. The cross-month batch is first submitted from the BAD paginated source
 *     (one malformed row) -> whole-batch validation fails, HTTP 422, zero
 *     cards published; the recovery page lists the failed task/row.
 *  4. The operator replaces the bad page with the corrected export and retries
 *     the SAME batch id through the recovery API -> atomic publish of 12
 *     normalized rows (11 created, 1 manual block preserved).
 *  5. Another retry proves idempotency (11 reused, 1 preserved, no duplicates).
 *  6. Calendar view buckets, the table/filter API and the real CardFilter
 *     agree on every cross-month boundary date (both noon-anchor and legacy
 *     midnight filter encodings).
 *  7. Recovery HTML before/after retry and all JSON evidence are written to
 *     artifacts/calendar-import-verification/.
 *
 * Run with TZ=Asia/Shanghai node import/calendar/scripts/verify-cross-month.ts
 */

import {rm, cp, mkdir, writeFile, readFile} from 'node:fs/promises'
import {existsSync} from 'node:fs'
import path from 'node:path'
import {pathToFileURL} from 'node:url'

import {CalendarImportService} from '../src/importer.ts'
import {JsonKanbanStore} from '../src/store.ts'
import {loadSeedFixture} from '../src/seed.ts'
import {handleRoute} from '../src/httpServer.ts'
import {canonicalDateAnchor} from '../src/tz.ts'
import {buildFocalboardBlocks, blocksToJsonl} from '../src/archive.ts'

type Check = {name: string; ok: boolean; detail: unknown}
const checks: Check[] = []
function check(name: string, condition: unknown, detail?: unknown): void {
    const ok = Boolean(condition)
    checks.push({name, ok, detail: detail ?? null})
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail !== undefined ? `  ::  ${typeof detail === 'string' ? detail : JSON.stringify(detail)}` : ''}`)
}

const repoRoot = process.env.CAL_REPO_ROOT || path.resolve(path.dirname(new URL(import.meta.url).pathname), '../../..')
const calendarPkg = path.join(repoRoot, 'import', 'calendar')
const evidenceDir = path.join(repoRoot, 'artifacts', 'calendar-import-verification')
const stateDir = path.join(evidenceDir, 'state')
const runSourceDir = path.join(stateDir, 'source-crossmonth')
const goodPages = path.join(calendarPkg, 'testdata', 'old-calendar', 'pages')
const badPages = path.join(calendarPkg, 'testdata', 'old-calendar', 'pages-bad')
const faultPages = path.join(calendarPkg, 'testdata', 'fault-demo-pages')
const seedFixturePath = path.join(calendarPkg, 'testdata', 'seed', 'seed-cal-migration.json')
const filterBundle = path.join(evidenceDir, 'bundle', 'webapp-cardfilter.mjs')
const ACCOUNT_TZ = 'Asia/Shanghai'
const BOARD = 'board-cal-migration'
const PROP = 'prop_due_date'
const BATCH = 'batch-crossmonth-202612'

async function writeJson(name: string, value: unknown): Promise<void> {
    await writeFile(path.join(evidenceDir, name), `${JSON.stringify(value, null, 2)}\n`, 'utf8')
}

async function writeText(name: string, value: string): Promise<void> {
    await writeFile(path.join(evidenceDir, name), value, 'utf8')
}

async function callRoute(method: string, pathname: string, opts: {query?: Record<string, string>; body?: unknown} = {}) {
    const url = new URL(`http://127.0.0.1${pathname}`)
    if (opts.query) {
        for (const [key, value] of Object.entries(opts.query)) {
            url.searchParams.set(key, value)
        }
    }
    const response = await handleRoute(service, {
        method,
        pathname: url.pathname,
        searchParams: url.searchParams,
        body: opts.body,
    })
    let json: any
    if (response.contentType.includes('application/json')) {
        json = JSON.parse(response.body)
    }
    return {status: response.status, contentType: response.contentType, body: response.body, json}
}

// Expectation table: source uid -> account-timezone civil day AFTER import
// (the manual-overlap card keeps its human-set 2026-12-15 block).
const expectedDayByUid: Record<string, string> = {
    'cal-evt-010': '2026-11-28',
    'cal-evt-011': '2026-11-29',
    'cal-evt-002': '2026-11-30',
    'cal-evt-001': '2026-12-01',
    'cal-evt-004': '2026-12-01',
    'cal-evt-005': '2026-12-01',
    'cal-evt-003': '2026-12-02',
    'cal-evt-manual-overlap': '2026-12-15',
    'cal-evt-007': '2026-12-03',
    'cal-evt-012': '2026-12-04',
    'cal-evt-009': '2026-12-31',
    'cal-evt-008': '2027-01-01',
}
const probeDays = [...new Set(Object.values(expectedDayByUid))].sort()

let service: CalendarImportService

async function main(): Promise<void> {
    await mkdir(evidenceDir, {recursive: true})
    await rm(path.join(evidenceDir, 'driver-fatal.log'), {force: true})
    await rm(stateDir, {recursive: true, force: true})
    await mkdir(stateDir, {recursive: true})

    const runtimeTz = Intl.DateTimeFormat().resolvedOptions().timeZone
    console.log('=== calendar cross-month import verification ===')
    console.log(`node=${process.version} runtimeTZ=${runtimeTz} offsetMin=${new Date().getTimezoneOffset()} accountTZ=${ACCOUNT_TZ}`)
    check('runtime timezone is Asia/Shanghai (filter default zone)', runtimeTz === ACCOUNT_TZ, runtimeTz)
    check('real webapp CardFilter bundle exists', existsSync(filterBundle), filterBundle)

    const store = new JsonKanbanStore(stateDir)
    await store.init()
    service = new CalendarImportService(store)
    const seed = await loadSeedFixture(store, seedFixturePath)
    check('seed board has the manual-locked card + undated note', seed.cards.length === 2, seed.cards.map((c) => c.id))
    const manualCard = store.getBoard(BOARD)?.cards.find((c) => c.externalKey === 'legacy-calendar:cal-evt-manual-overlap')
    check('manual seed card is flagged dateManual', Boolean(manualCard?.dateManual))
    const manualDateRaw = manualCard?.fields.properties[PROP] ?? ''
    check('manual seed date is anchored at 2026-12-15 UTC noon', manualDateRaw.includes(String(Date.UTC(2026, 11, 15, 12))), manualDateRaw)

    // ---- Step 2: commit fault -> atomic rollback -> retry succeeds --------
    console.log('\n--- Step 2: injected commit failure must publish nothing ---')
    const faultFirst = await service.submitBatch({
        batchId: 'batch-commit-fault-demo',
        sourceDir: faultPages,
        accountTimeZone: ACCOUNT_TZ,
        boardId: 'board-fault-demo',
        fault: {kind: 'fail_temp_write'},
    })
    const faultBoardCardsAfterFail = store.getBoard('board-fault-demo')?.cards.length ?? 0
    check('fault batch reports failed_commit', faultFirst.status === 'failed_commit', faultFirst.status)
    check('rollback error mentions atomic rollback', /rolled back/i.test(faultFirst.error ?? ''), faultFirst.error)
    check('no cards published to fault board after commit failure', faultBoardCardsAfterFail === 0, faultBoardCardsAfterFail)
    check('main board untouched by fault batch', (store.getBoard(BOARD)?.cards.length ?? 0) === 2)

    const faultRetry = await service.retryBatch('batch-commit-fault-demo', {fault: null})
    check('fault batch retry completes', faultRetry.status === 'completed', faultRetry.status)
    check('fault retry created exactly 2 cards', faultRetry.summary.created === 2, faultRetry.summary)
    check('fault board now has 2 cards', (store.getBoard('board-fault-demo')?.cards.length ?? 0) === 2)
    const faultRerun = await service.retryBatch('batch-commit-fault-demo', {})
    check('fault batch second retry reuses both (no duplicates)', faultRerun.summary.reused === 2 && faultRerun.summary.created === 0, faultRerun.summary)
    await writeJson('09-commit-fault-rollback.json', {
        firstFailure: faultFirst,
        boardCardsAfterFailure: faultBoardCardsAfterFail,
        retryAfterFix: faultRetry,
        secondRetry: faultRerun,
    })

    // ---- Step 3: bad cross-month batch -> whole-batch validation reject ----
    console.log('\n--- Step 3: bad paginated cross-month source is rejected as a whole ---')
    await cp(badPages, runSourceDir, {recursive: true})
    const badSubmit = await callRoute('POST', '/api/calendar-imports/batches', {
        body: {batchId: BATCH, sourceDir: runSourceDir, accountTimeZone: ACCOUNT_TZ, boardId: BOARD},
    })
    check('bad batch HTTP status is 422', badSubmit.status === 422, badSubmit.status)
    check('bad batch status failed_validation', badSubmit.json.status === 'failed_validation', badSubmit.json.status)
    check('bad batch saw 13 events across 3 pages', badSubmit.json.eventCount === 13 && badSubmit.json.pageCount === 3, {
        eventCount: badSubmit.json.eventCount, pageCount: badSubmit.json.pageCount,
    })
    const brokenRow = badSubmit.json.rows?.find((r: any) => r.sourceUid === 'cal-evt-broken-001')
    check('malformed row is reported with parse error', Boolean(brokenRow && /unparseable/.test(brokenRow.error ?? '')), brokenRow)
    check('validation failure published zero cards (board still has 2 seeds)', (store.getBoard(BOARD)?.cards.length ?? 0) === 2, store.getBoard(BOARD)?.cards.length)
    await writeJson('01-batch-first-failed.json', badSubmit.json)

    const recoveryBefore = await callRoute('GET', '/recovery')
    check('recovery page renders HTTP 200 HTML', recoveryBefore.status === 200 && recoveryBefore.contentType.includes('text/html'))
    check('recovery page lists the failed cross-month batch id', recoveryBefore.body.includes(BATCH))
    check('recovery page shows the broken source uid and error', recoveryBefore.body.includes('cal-evt-broken-001') && recoveryBefore.body.includes('failed_validation'))
    check('recovery page offers a retry control for the batch', recoveryBefore.body.includes(`data-retry="${BATCH}"`))
    await writeText('02-recovery-before-retry.html', recoveryBefore.body)
    const batchesBefore = await callRoute('GET', '/api/calendar-imports/batches')
    await writeJson('recovery-batches-before.json', batchesBefore.json)

    // ---- Step 4: corrected pages + retry through recovery API -------------
    console.log('\n--- Step 4: operator fixes page and retries the same batch id ---')
    await rm(runSourceDir, {recursive: true, force: true})
    await cp(goodPages, runSourceDir, {recursive: true})
    const retryAfterFix = await callRoute('POST', `/api/calendar-imports/batches/${BATCH}/retry`, {body: {}})
    check('retry HTTP status is 200', retryAfterFix.status === 200, retryAfterFix.status)
    check('retried batch completed', retryAfterFix.json.status === 'completed', retryAfterFix.json.status)
    check('12 plans: 11 created + 1 manual preserved', retryAfterFix.json.summary.created === 11 &&
        retryAfterFix.json.summary.preservedManual === 1 && retryAfterFix.json.summary.total === 12, retryAfterFix.json.summary)
    check('retry attempt counter is 1', retryAfterFix.json.attempts === 1, retryAfterFix.json.attempts)
    check('board now holds 13 cards (2 seeds + 11 new)', (store.getBoard(BOARD)?.cards.length ?? 0) === 13, store.getBoard(BOARD)?.cards.length)

    const manualAfter = store.getBoard(BOARD)?.cards.find((c) => c.externalKey === 'legacy-calendar:cal-evt-manual-overlap')
    check('manual date block was NOT overwritten (still 2026-12-15 anchor)',
        manualAfter?.fields.properties[PROP] === manualDateRaw && manualAfter?.dateManual === true,
        {before: manualDateRaw, after: manualAfter?.fields.properties[PROP]})
    const preservedRow = retryAfterFix.json.rows?.find((r: any) => r.externalKey === 'legacy-calendar:cal-evt-manual-overlap')
    check('overlap row outcome is preserved_manual', preservedRow?.status === 'preserved_manual', preservedRow)
    await writeJson('03-batch-retry-completed.json', retryAfterFix.json)

    // ---- Step 5: repeat retry -> idempotent --------------------------------
    console.log('\n--- Step 5: repeated retry must not duplicate cards ---')
    const rerun = await callRoute('POST', `/api/calendar-imports/batches/${BATCH}/retry`, {body: {}})
    check('second retry completed', rerun.json.status === 'completed', rerun.json.status)
    check('second retry: 0 created, 11 reused, 1 preserved', rerun.json.summary.created === 0 &&
        rerun.json.summary.reused === 11 && rerun.json.summary.preservedManual === 1, rerun.json.summary)
    const finalBoard = store.getBoard(BOARD) as NonNullable<ReturnType<JsonKanbanStore['getBoard']>>
    const externalKeys = finalBoard.cards.map((c) => c.externalKey).filter(Boolean) as string[]
    check('exactly 12 distinct migration external keys (no duplicates)', new Set(externalKeys).size === 12 && externalKeys.length === 12, {
        count: externalKeys.length, unique: new Set(externalKeys).size,
    })
    check('total board cards remains 13 after repeated retries', finalBoard.cards.length === 13, finalBoard.cards.length)
    const manualAfterRerun = finalBoard.cards.find((c) => c.externalKey === 'legacy-calendar:cal-evt-manual-overlap')
    check('manual date block still intact after second retry', manualAfterRerun?.fields.properties[PROP] === manualDateRaw)
    await writeJson('08-idempotent-rerun.json', rerun.json)

    const recoveryAfter = await callRoute('GET', '/recovery')
    check('recovery page after retry shows completed batch', recoveryAfter.body.includes(BATCH) &&
        recoveryAfter.body.includes('badge badge-ok') && recoveryAfter.body.includes('>completed</span>'))
    check('recovery page records manual preserved count', recoveryAfter.body.includes('manual preserved <b>1</b>'))
    check('recovery page renders preserved_manual row', recoveryAfter.body.includes('preserved_manual'))
    await writeText('04-recovery-after-retry.html', recoveryAfter.body)
    const batchesAfter = await callRoute('GET', '/api/calendar-imports/batches')
    await writeJson('recovery-batches-after.json', batchesAfter.json)

    // ---- Step 6: calendar view buckets -------------------------------------
    console.log('\n--- Step 6: calendar view lands every event on the account day ---')
    const calendarByMonth: Record<string, any> = {}
    const calendarIdsByDay = new Map<string, Set<string>>()
    for (const month of ['2026-11', '2026-12', '2027-01']) {
        const view = await callRoute('GET', `/api/boards/${BOARD}/views/calendar`, {query: {month, tz: ACCOUNT_TZ, propertyId: PROP}})
        check(`calendar ${month} HTTP 200`, view.status === 200, view.status)
        calendarByMonth[month] = view.json
        for (const day of view.json.days ?? []) {
            calendarIdsByDay.set(day.dayKey, new Set(day.cards.map((c: any) => c.id)))
        }
    }
    await writeJson('05-calendar-view.json', calendarByMonth)

    const cardIdByUid = new Map<string, string>()
    for (const card of finalBoard.cards) {
        if (card.sourceUid) {
            cardIdByUid.set(card.sourceUid, card.id)
        }
    }
    for (const [uid, day] of Object.entries(expectedDayByUid)) {
        const cardId = cardIdByUid.get(uid)
        const bucket = calendarIdsByDay.get(day)
        check(`calendar placement ${uid} -> ${day}`, Boolean(cardId && bucket?.has(cardId)), {
            uid, expectedDay: day, cardId, bucket: bucket ? [...bucket] : undefined,
        })
    }
    check('calendar Nov total = 3 cards', calendarByMonth['2026-11'].totalCards === 3, calendarByMonth['2026-11'].totalCards)
    check('calendar Dec total = 8 cards (incl. locked manual 12-15)', calendarByMonth['2026-12'].totalCards === 8, calendarByMonth['2026-12'].totalCards)
    check('calendar Jan 2027 total = 1 card', calendarByMonth['2027-01'].totalCards === 1, calendarByMonth['2027-01'].totalCards)
    check('boundary: 2026-12-01 bucket has the 3 cross-zone events',
        ['cal-evt-001', 'cal-evt-004', 'cal-evt-005'].every((u) => calendarIdsByDay.get('2026-12-01')?.has(cardIdByUid.get(u) as string)))
    check('boundary: 2026-11-30 bucket has only the Tokyo reverse-trap event',
        calendarIdsByDay.get('2026-11-30')?.size === 1 && calendarIdsByDay.get('2026-11-30')?.has(cardIdByUid.get('cal-evt-002') as string))
    check('manual card is on 2026-12-15, not on imported 2026-12-02',
        calendarIdsByDay.get('2026-12-15')?.has(cardIdByUid.get('cal-evt-manual-overlap') as string) &&
        !calendarIdsByDay.get('2026-12-02')?.has(cardIdByUid.get('cal-evt-manual-overlap') as string))

    // ---- Step 7: table/filter API + REAL bundled CardFilter ---------------
    console.log('\n--- Step 7: date filter results must equal calendar buckets ---')
    if (!existsSync(filterBundle)) {
        throw new Error(`CardFilter bundle missing at ${filterBundle}; run bundle-webapp-filter.mjs first`)
    }
    const filterModule = await import(pathToFileURL(filterBundle).href) as {CardFilter: any}
    const {CardFilter} = filterModule
    const templates = [{id: PROP, name: '日期', type: 'date', options: []}]
    const focalCards = finalBoard.cards.map((c) => ({
        id: c.id,
        title: c.title,
        createAt: c.createAt,
        updateAt: c.updateAt,
        fields: {properties: {[PROP]: c.fields.properties[PROP] ?? ''}},
    }))

    const legacyMidnightStamp = (day: string): number => {
        // Reproduce the pre-fix DateFilter encoding in the runtime zone.
        const [y, m, d] = day.split('-').map(Number)
        const localDay = new Date(y, m - 1, d)
        const westOffsetMs = new Date(localDay.getTime()).getTimezoneOffset() * 60 * 1000
        return localDay.getTime() - westOffsetMs
    }

    const filterResults: any[] = []
    let allThreeWayAgree = true
    for (const day of probeDays) {
        const tableResp = await callRoute('GET', `/api/boards/${BOARD}/views/table`, {
            query: {condition: 'is', day, tz: ACCOUNT_TZ, propertyId: PROP},
        })
        const tableIds = (tableResp.json.cards ?? []).map((c: any) => c.id).sort()

        const canonicalStamp = String(canonicalDateAnchor(day))
        const legacyStamp = String(legacyMidnightStamp(day))
        const clauseFor = (values: string[]) => ({
            id: `clause-${day}`, propertyId: PROP, condition: 'is', values,
        })
        const group = (clause: any) => ({operation: 'and', filters: [clause]})
        const canonicalIds = CardFilter.applyFilterGroup(group(clauseFor([canonicalStamp])), templates, focalCards)
            .map((c: any) => c.id).sort()
        const legacyIds = CardFilter.applyFilterGroup(group(clauseFor([legacyStamp])), templates, focalCards)
            .map((c: any) => c.id).sort()
        const calendarIds = [...(calendarIdsByDay.get(day) ?? [])].sort()

        const agreeCanonical = JSON.stringify(canonicalIds) === JSON.stringify(calendarIds) && JSON.stringify(canonicalIds) === JSON.stringify(tableIds)
        const agreeLegacy = JSON.stringify(legacyIds) === JSON.stringify(calendarIds) && JSON.stringify(legacyIds) === JSON.stringify(tableIds)
        if (!agreeCanonical || !agreeLegacy) {
            allThreeWayAgree = false
        }
        filterResults.push({day, calendarIds, tableIds, cardFilterCanonicalAnchorIds: canonicalIds, cardFilterLegacyMidnightIds: legacyIds, agreeCanonical, agreeLegacy})
        check(`three-way agreement on ${day} (calendar=table=CardFilter, both encodings)`, agreeCanonical && agreeLegacy, {
            calendar: calendarIds, table: tableIds, canonical: canonicalIds, legacy: legacyIds,
        })
    }
    check('ALL probed days show identical calendar/table/filter card sets', allThreeWayAgree)
    await writeJson('06-filter-results.json', {accountTimeZone: ACCOUNT_TZ, runtimeTimeZone: runtimeTz, results: filterResults})

    // isSet / isNotSet semantics via the real filter.
    const isSetGroup = {operation: 'and', filters: [{id: 'set', propertyId: PROP, condition: 'isSet', values: []}]}
    const isSetIds = CardFilter.applyFilterGroup(isSetGroup, templates, focalCards).map((c: any) => c.id).sort()
    const isNotSetGroup = {operation: 'and', filters: [{id: 'unset', propertyId: PROP, condition: 'isNotSet', values: []}]}
    const isNotSetIds = CardFilter.applyFilterGroup(isNotSetGroup, templates, focalCards).map((c: any) => c.id).sort()
    const tableSet = await callRoute('GET', `/api/boards/${BOARD}/views/table`, {query: {condition: 'isSet', tz: ACCOUNT_TZ, propertyId: PROP}})
    const tableUnset = await callRoute('GET', `/api/boards/${BOARD}/views/table`, {query: {condition: 'isNotSet', tz: ACCOUNT_TZ, propertyId: PROP}})
    check('isSet returns exactly the 12 dated cards via real CardFilter', isSetIds.length === 12, {count: isSetIds.length})
    check('isNotSet returns exactly the seeded undated note via real CardFilter',
        isNotSetIds.length === 1 && isNotSetIds[0] === 'card_undated_note_0001', isNotSetIds)
    check('isSet table API matches CardFilter', JSON.stringify(isSetIds) === JSON.stringify((tableSet.json.cards ?? []).map((c: any) => c.id).sort()))
    check('isNotSet table API matches CardFilter', JSON.stringify(isNotSetIds) === JSON.stringify((tableUnset.json.cards ?? []).map((c: any) => c.id).sort()))
    await writeJson('filter-set-unset.json', {isSetIds, isNotSetIds, tableSetCount: tableSet.json.cards?.length, tableUnsetCards: tableUnset.json.cards})

    // isBefore / isAfter spot checks through the real filter.
    const beforeClause = {id: 'b', propertyId: PROP, condition: 'isBefore', values: [String(canonicalDateAnchor('2026-12-01'))]}
    const beforeIds = CardFilter.applyFilterGroup({operation: 'and', filters: [beforeClause]}, templates, focalCards).map((c: any) => c.id).sort()
    const beforeTable = await callRoute('GET', `/api/boards/${BOARD}/views/table`, {query: {condition: 'isBefore', day: '2026-12-01', tz: ACCOUNT_TZ, propertyId: PROP}})
    check('isBefore 2026-12-01 matches table API and covers the 3 November boundary cards',
        JSON.stringify(beforeIds) === JSON.stringify((beforeTable.json.cards ?? []).map((c: any) => c.id).sort()) && beforeIds.length === 3, beforeIds)
    const afterClause = {id: 'a', propertyId: PROP, condition: 'isAfter', values: [String(canonicalDateAnchor('2026-12-15'))]}
    const afterIds = CardFilter.applyFilterGroup({operation: 'and', filters: [afterClause]}, templates, focalCards).map((c: any) => c.id).sort()
    const afterTable = await callRoute('GET', `/api/boards/${BOARD}/views/table`, {query: {condition: 'isAfter', day: '2026-12-15', tz: ACCOUNT_TZ, propertyId: PROP}})
    check('isAfter 2026-12-15 matches table API and covers 12-31 + 2027-01-01 (manual 12-15 excluded)',
        JSON.stringify(afterIds) === JSON.stringify((afterTable.json.cards ?? []).map((c: any) => c.id).sort()) && afterIds.length === 2, afterIds)

    // ---- Step 8: persist final state + Focalboard block stream -----------
    await writeJson('07-store-state.json', store.getState())
    const blocks = buildFocalboardBlocks(store.getState(), BOARD)
    await writeText('focalboard-blocks.jsonl', blocksToJsonl(blocks))
    await writeJson('verification-summary.json', {
        accountTimeZone: ACCOUNT_TZ,
        runtimeTimeZone: runtimeTz,
        checksTotal: checks.length,
        checksPassed: checks.filter((c) => c.ok).length,
        checksFailed: checks.filter((c) => !c.ok).length,
        batches: (await callRoute('GET', '/api/calendar-imports/batches')).json.batches.map((b: any) => ({
            batchId: b.batchId, status: b.status, summary: b.summary, attempts: b.attempts,
        })),
    })
    await writeJson('checks.json', checks)

    const failed = checks.filter((c) => !c.ok)
    console.log(`\n=== verification finished: ${checks.length - failed.length}/${checks.length} checks passed ===`)
    if (failed.length > 0) {
        console.error('FAILED CHECKS:')
        for (const c of failed) {
            console.error(` - ${c.name} :: ${JSON.stringify(c.detail)}`)
        }
        process.exitCode = 1
    }
}

main().catch(async (err) => {
    console.error('VERIFICATION DRIVER FATAL:', err)
    try {
        await writeText('driver-fatal.log', `${err?.stack ?? err}\n`)
    } catch {
        // evidence dir may be unavailable
    }
    process.exitCode = 1
})
