// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {randomUUID} from 'node:crypto'

import {readPaginatedSource} from './pagination.ts'
import {validateAndPlan} from './validate.ts'
import {CommitRollbackError, JsonKanbanStore} from './store.ts'
import {resolveAccountTimeZone} from './tz.ts'
import type {
    BatchRecord,
    BatchReport,
    CommitFault,
    SubmitBatchInput,
} from './types.ts'

export class BatchNotFoundError extends Error {
    readonly batchId: string
    constructor(batchId: string) {
        super(`Import batch not found: ${batchId}`)
        this.name = 'BatchNotFoundError'
        this.batchId = batchId
    }
}

function toReport(batch: BatchRecord): BatchReport {
    return {
        batchId: batch.batchId,
        status: batch.status,
        accountTimeZone: batch.accountTimeZone,
        boardId: batch.boardId,
        pageCount: batch.pageCount,
        eventCount: batch.eventCount,
        summary: {...batch.summary},
        rows: batch.rows.map((row) => ({...row})),
        error: batch.error,
        attempts: batch.attempts,
        createdAt: batch.createdAt,
        updatedAt: batch.updatedAt,
    }
}

/**
 * Calendar pagination import service.
 *
 * Lifecycle: received -> reading -> validating -> (failed_validation |
 * committing -> completed | failed_commit). A batch only reaches the store
 * commit after every page and every row has validated; the store publishes
 * the whole card set in one atomic state replacement. Retries reuse the
 * stable batch id and reconcile by source UID checksum, so they never create
 * duplicate cards and never touch date-manual cards.
 */
export class CalendarImportService {
    readonly store: JsonKanbanStore
    constructor(store: JsonKanbanStore) {
        this.store = store
    }

    async submitBatch(input: SubmitBatchInput): Promise<BatchReport> {
        const batchId = input.batchId && input.batchId.trim()
            ? input.batchId.trim()
            : `calbatch-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`

        const existing = await this.store.getBatch(batchId)
        if (existing) {
            // Submitting the same stable batch id is a retry/reconcile.
            return this.retryBatch(batchId, {
                fault: input.fault === undefined ? existing.fault : input.fault,
                sourceDir: input.sourceDir ?? existing.sourceDir,
                accountTimeZone: input.accountTimeZone ?? existing.accountTimeZone,
                boardId: input.boardId ?? existing.boardId,
                datePropertyId: input.datePropertyId ?? existing.datePropertyId,
                sourceName: input.sourceName ?? existing.sourceName,
                protectManualDateBlocks: input.protectManualDateBlocks,
            })
        }

        const accountTimeZone = resolveAccountTimeZone(input.accountTimeZone)
        const now = new Date().toISOString()
        const batch: BatchRecord = {
            batchId,
            createdAt: now,
            updatedAt: now,
            sourceDir: input.sourceDir,
            accountTimeZone,
            boardId: input.boardId,
            datePropertyId: input.datePropertyId || 'prop_due_date',
            sourceName: input.sourceName || 'legacy-calendar',
            status: 'received',
            pageCount: 0,
            eventCount: 0,
            plans: [],
            rows: [],
            fault: input.fault,
            summary: {total: 0, created: 0, reused: 0, updated: 0, preservedManual: 0, failed: 0},
            attempts: 0,
        }
        await this.store.saveBatch(batch)
        return this.runBatch(batch, input.protectManualDateBlocks ?? true)
    }

    async retryBatch(
        batchId: string,
        overrides: {
            fault?: CommitFault | null
            sourceDir?: string
            accountTimeZone?: string
            boardId?: string
            datePropertyId?: string
            sourceName?: string
            protectManualDateBlocks?: boolean
        } = {},
    ): Promise<BatchReport> {
        const batch = await this.store.getBatch(batchId)
        if (!batch) {
            throw new BatchNotFoundError(batchId)
        }
        batch.attempts += 1
        if (overrides.fault !== undefined) {
            batch.fault = overrides.fault ?? undefined
        }
        if (overrides.sourceDir) batch.sourceDir = overrides.sourceDir
        if (overrides.accountTimeZone) batch.accountTimeZone = resolveAccountTimeZone(overrides.accountTimeZone)
        if (overrides.boardId) batch.boardId = overrides.boardId
        if (overrides.datePropertyId) batch.datePropertyId = overrides.datePropertyId
        if (overrides.sourceName) batch.sourceName = overrides.sourceName
        return this.runBatch(batch, overrides.protectManualDateBlocks ?? true)
    }

    private async runBatch(batch: BatchRecord, protectManualDateBlocks: boolean): Promise<BatchReport> {
        batch.error = undefined
        try {
            batch.status = 'reading'
            await this.store.saveBatch(batch)
            const pages = await readPaginatedSource(batch.sourceDir)
            batch.pageCount = pages.length

            batch.status = 'validating'
            await this.store.saveBatch(batch)
            const validation = validateAndPlan(pages, batch.accountTimeZone, batch.sourceName)
            batch.eventCount = validation.eventCount
            batch.plans = validation.plans
            batch.rows = validation.rows

            if (validation.errors.length > 0) {
                // Whole-batch validation failed: nothing is published. The
                // kanban state is untouched and the failed rows are persisted
                // for the recovery page.
                batch.status = 'failed_validation'
                batch.summary = {
                    total: validation.eventCount,
                    created: 0,
                    reused: 0,
                    updated: 0,
                    preservedManual: 0,
                    failed: validation.errors.length,
                }
                batch.error = `${validation.errors.length} row(s) failed whole-batch validation; no cards were published`
                await this.store.saveBatch(batch)
                return toReport(batch)
            }

            batch.status = 'committing'
            await this.store.saveBatch(batch)
            await this.store.commitBatch(batch, protectManualDateBlocks)

            batch.status = 'completed'
            await this.store.saveBatch(batch)
            return toReport(batch)
        } catch (err) {
            const message = err instanceof CommitRollbackError
                ? `Atomic publish rolled back: ${err.message}`
                : (err as Error).message
            // A source-read failure or a commit fault must not leave partial
            // updates. The store only replaces its state file atomically, so
            // the committed board is still the previous batch's state.
            batch.status = batch.status === 'committing' ? 'failed_commit' : 'failed_source_read'
            batch.error = message
            batch.summary = {
                ...batch.summary,
                failed: batch.rows.filter((row) => row.status === 'failed').length,
            }
            await this.store.saveBatch(batch).catch(() => undefined)
            return toReport(batch)
        }
    }

    async listReports(): Promise<BatchReport[]> {
        const batches = await this.store.listBatches()
        return batches.map(toReport)
    }

    async getReport(batchId: string): Promise<BatchReport> {
        const batch = await this.store.getBatch(batchId)
        if (!batch) {
            throw new BatchNotFoundError(batchId)
        }
        return toReport(batch)
    }
}
