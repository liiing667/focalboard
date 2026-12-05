// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {test, after} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp, rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import path from 'node:path'
import {EventEmitter} from 'node:events'
import {once} from 'node:events'

import * as tz from '../src/tz.ts'
import * as webCalendarDate from '../../../webapp/src/calendarDate.ts'
import {validateAndPlan} from '../src/validate.ts'
import {pagesFromMemory} from '../src/pagination.ts'
import {JsonKanbanStore} from '../src/store.ts'
import {CalendarImportService} from '../src/importer.ts'
import {handleRoute, createNodeHandler} from '../src/httpServer.ts'
import type {LegacyCalendarPage} from '../src/types.ts'

const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../../..')
const goodPagesDir = path.join(repoRoot, 'import', 'calendar', 'testdata', 'old-calendar', 'pages')
const badPagesDir = path.join(repoRoot, 'import', 'calendar', 'testdata', 'old-calendar', 'pages-bad')

const tempDirs: string[] = []
async function freshStateDir(): Promise<string> {
    const dir = await mkdtemp(path.join(tmpdir(), 'focalboard-cal-import-'))
    tempDirs.push(dir)
    return dir
}

after(async () => {
    await Promise.all(tempDirs.map((dir) => rm(dir, {recursive: true, force: true})))
})

test('tz normalization projects cross-zone instants onto the account day', () => {
    assert.equal(tz.instantDayKey(Date.parse('2026-11-30T17:30:00-08:00'), 'Asia/Shanghai'), '2026-12-01')
    assert.equal(tz.instantDayKey(Date.parse('2026-12-01T00:30:00+09:00'), 'Asia/Shanghai'), '2026-11-30')
    assert.equal(tz.instantDayKey(Date.parse('2026-12-31T18:00:00-08:00'), 'Asia/Shanghai'), '2027-01-01')
    assert.equal(tz.canonicalDateAnchor('2026-12-01'), Date.UTC(2026, 11, 1, 12))
    assert.equal(tz.stampToDayKey(Date.UTC(2026, 11, 1, 12), 'Asia/Shanghai'), '2026-12-01')
    assert.equal(tz.stampToDayKey(Date.UTC(2026, 11, 1, 0), 'America/Los_Angeles'), '2026-12-01')
})

test('importer tz rules stay in parity with the shipped webapp calendarDate helper', () => {
    const days = ['2026-11-28', '2026-11-30', '2026-12-01', '2026-12-15', '2026-12-31', '2027-01-01']
    const zones = ['Asia/Shanghai', 'America/Los_Angeles', 'Europe/Berlin', 'Asia/Tokyo']
    for (const day of days) {
        const anchor = tz.canonicalDateAnchor(day)
        assert.equal(anchor, webCalendarDate.canonicalDateAnchor(day), `anchor parity ${day}`)
        for (const zone of zones) {
            assert.equal(
                tz.stampToDayKey(anchor, zone),
                webCalendarDate.stampToDayKey(anchor, zone),
                `decode parity ${day} ${zone}`,
            )
            const midnight = Date.UTC(Number(day.slice(0, 4)), Number(day.slice(5, 7)) - 1, Number(day.slice(8, 10)), 0)
            assert.equal(
                tz.stampToDayKey(midnight, zone),
                webCalendarDate.stampToDayKey(midnight, zone),
                `midnight decode parity ${day} ${zone}`,
            )
        }
    }
    const instant = Date.parse('2026-11-30T17:30:00-08:00')
    assert.equal(tz.instantDayKey(instant, 'Asia/Shanghai'), webCalendarDate.instantDayKey(instant, 'Asia/Shanghai'))
})

test('validateAndPlan rejects bad rows and in-batch duplicate uids as a whole', () => {
    const pages: LegacyCalendarPage[] = [{
        page: 1,
        events: [
            {uid: 'a', title: 'A', start: '2026-12-01T10:00:00+08:00'},
            {uid: 'b', title: 'B', start: 'bad-date'},
            {uid: 'a', title: 'Dup', start: '2026-12-02T10:00:00+08:00'},
            {title: 'No uid', start: '2026-12-03T10:00:00+08:00'},
        ],
    }]
    const result = validateAndPlan(pagesFromMemory(pages), 'Asia/Shanghai')
    assert.equal(result.eventCount, 4)
    assert.equal(result.plans.length, 1, 'only the single valid row produces a plan')
    assert.equal(result.plans[0].sourceUid, 'a')
    assert.equal(result.plans[0].dayKey, '2026-12-01')
    assert.ok(result.errors.length >= 3, `expected multiple errors, got ${result.errors.length}`)
    const messages = result.errors.map((e) => e.message).join('; ')
    assert.match(messages, /unparseable/)
    assert.match(messages, /duplicate uid/)
    assert.match(messages, /missing stable event uid/)
})

test('full batch: bad source fails validation and publishes nothing; retry with corrected source succeeds', async () => {
    const stateDir = await freshStateDir()
    const store = new JsonKanbanStore(stateDir)
    await store.init()
    const service = new CalendarImportService(store)

    const first = await service.submitBatch({
        batchId: 'batch-parity-1',
        sourceDir: badPagesDir,
        accountTimeZone: 'Asia/Shanghai',
        boardId: 'board-parity',
    })
    assert.equal(first.status, 'failed_validation')
    assert.equal(first.summary.failed, 1)
    assert.equal((store.getBoard('board-parity')?.cards.length ?? 0), 0, 'no board/cards created on validation failure')

    const retried = await service.retryBatch('batch-parity-1', {sourceDir: goodPagesDir})
    assert.equal(retried.status, 'completed', retried.error)
    assert.equal(retried.summary.total, 12)
    // This board has no seeded manual card, so all 12 normalized events create cards.
    assert.equal(retried.summary.created, 12)
    assert.equal(retried.summary.preservedManual, 0)
    assert.equal(store.getBoard('board-parity')?.cards.length, 12)

    const again = await service.retryBatch('batch-parity-1', {})
    assert.equal(again.status, 'completed')
    assert.equal(again.summary.created, 0)
    assert.equal(again.summary.reused, 12)
    assert.equal(again.summary.preservedManual, 0)
    assert.equal(store.getBoard('board-parity')?.cards.length, 12, 'retry must not duplicate cards')
})

test('retry preserves a human-locked manual date block for the overlapping uid', async () => {
    const stateDir = await freshStateDir()
    const store = new JsonKanbanStore(stateDir)
    await store.init()
    const manualAnchor = tz.canonicalDateAnchor('2026-12-15')
    await store.seedCard({
        id: 'card-manual-1',
        type: 'card',
        boardId: 'board-manual',
        title: '人工改期卡片',
        fields: {properties: {prop_due_date: JSON.stringify({from: manualAnchor})}},
        externalKey: 'legacy-calendar:cal-evt-manual-overlap',
        sourceUid: 'cal-evt-manual-overlap',
        dateManual: true,
        dateManualAt: new Date().toISOString(),
        createAt: Date.now(),
        updateAt: Date.now(),
    })
    const service = new CalendarImportService(store)
    const report = await service.submitBatch({
        batchId: 'batch-manual-guard',
        sourceDir: goodPagesDir,
        accountTimeZone: 'Asia/Shanghai',
        boardId: 'board-manual',
    })
    assert.equal(report.status, 'completed', report.error)
    assert.equal(report.summary.preservedManual, 1)
    const card = store.getBoard('board-manual')?.cards.find((c) => c.id === 'card-manual-1')
    assert.ok(card)
    assert.equal(card?.fields.properties.prop_due_date, JSON.stringify({from: manualAnchor}), 'manual date block must be untouched')
    assert.equal(card?.title, '人工改期卡片', 'manual card fields untouched')
    // The other 11 events were created as new cards.
    assert.equal(store.getBoard('board-manual')?.cards.length, 12)
})

test('commit fault rolls back atomically; retry without fault commits exactly once', async () => {
    const stateDir = await freshStateDir()
    const store = new JsonKanbanStore(stateDir)
    await store.init()
    const service = new CalendarImportService(store)
    const faulted = await service.submitBatch({
        batchId: 'batch-commit-fault-unit',
        sourceDir: path.join(repoRoot, 'import', 'calendar', 'testdata', 'fault-demo-pages'),
        accountTimeZone: 'Asia/Shanghai',
        boardId: 'board-fault-unit',
        fault: {kind: 'fail_rename'},
    })
    assert.equal(faulted.status, 'failed_commit')
    assert.match(faulted.error ?? '', /rolled back/)
    assert.equal(store.getBoard('board-fault-unit')?.cards.length ?? 0, 0)

    const recovered = await service.retryBatch('batch-commit-fault-unit', {fault: null})
    assert.equal(recovered.status, 'completed', recovered.error)
    assert.equal(recovered.summary.created, 2)
    assert.equal(store.getBoard('board-fault-unit')?.cards.length, 2)
    const rerun = await service.retryBatch('batch-commit-fault-unit', {})
    assert.equal(rerun.summary.reused, 2)
    assert.equal(store.getBoard('board-fault-unit')?.cards.length, 2)
})

test('HTTP router and node adapter expose recovery page, API and view routes', async () => {
    const stateDir = await freshStateDir()
    const store = new JsonKanbanStore(stateDir)
    await store.init()
    const service = new CalendarImportService(store)

    const health = await handleRoute(service, {method: 'GET', pathname: '/api/health', searchParams: new URLSearchParams()})
    assert.equal(health.status, 200)
    assert.equal(JSON.parse(health.body).ok, true)

    const submit = await handleRoute(service, {
        method: 'POST',
        pathname: '/api/calendar-imports/batches',
        searchParams: new URLSearchParams(),
        body: {batchId: 'batch-http-1', sourceDir: badPagesDir, accountTimeZone: 'Asia/Shanghai', boardId: 'board-http'},
    })
    assert.equal(submit.status, 422)

    const recovery = await handleRoute(service, {method: 'GET', pathname: '/recovery', searchParams: new URLSearchParams()})
    assert.equal(recovery.status, 200)
    assert.match(recovery.contentType, /text\/html/)
    assert.ok(recovery.body.includes('batch-http-1'))
    assert.ok(recovery.body.includes('cal-evt-broken-001'))
    assert.ok(recovery.body.includes('data-retry="batch-http-1"'))

    // Exercise the real node:http adapter with EventEmitter request/response mocks.
    const handler = createNodeHandler(service)
    const req = new EventEmitter() as any
    req.method = 'GET'
    req.url = '/api/calendar-imports/batches/batch-http-1'
    const res = new EventEmitter() as any
    res.statusCode = 0
    res.headers = {}
    res.writeHead = (code: number, headers?: Record<string, string>) => {
        res.statusCode = code
        Object.assign(res.headers, headers ?? {})
    }
    res.end = (chunk?: unknown) => {
        res.body = chunk == null ? '' : String(chunk)
        res.emit('finish')
    }
    const finished = once(res, 'finish')
    handler(req, res)
    req.emit('end')
    await finished
    assert.equal(res.statusCode, 200)
    assert.equal(JSON.parse(res.body).batchId, 'batch-http-1')
})
