// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {randomBytes, randomUUID} from 'node:crypto'
import {mkdir, readFile, readdir, rename, rm, writeFile} from 'node:fs/promises'
import path from 'node:path'

import type {
    BatchRecord,
    CardPlan,
    CommitFault,
    KanbanState,
    RowReport,
    StoredBoard,
    StoredCard,
} from './types.ts'

const STATE_FILE = 'kanban-state.json'
const BATCH_DIR = 'batches'

export class CommitRollbackError extends Error {
    readonly fault: CommitFault
    constructor(message: string, fault: CommitFault) {
        super(message)
        this.name = 'CommitRollbackError'
        this.fault = fault
    }
}

function newCardId(): string {
    return `card_${randomBytes(12).toString('hex')}`
}

function emptyState(): KanbanState {
    return {version: 1, updatedAt: new Date().toISOString(), boards: {}}
}

/**
 * File-backed kanban store used by the calendar importer.
 *
 * Publish is atomic: the full next state is serialized to a temp file in the
 * same directory and renamed over `kanban-state.json` in a single rename(2).
 * Readers (the calendar/filter view APIs and the recovery page) therefore see
 * either the previous committed batch or the complete new batch — never a
 * partial set of cards. Batch ledgers are stored per batch under
 * `batches/<batchId>.json` so retries can reconcile by stable external key.
 */
export class JsonKanbanStore {
    readonly stateDir: string
    private stateFile: string
    private batchDir: string
    private state: KanbanState

    constructor(stateDir: string) {
        this.stateDir = stateDir
        this.stateFile = path.join(stateDir, STATE_FILE)
        this.batchDir = path.join(stateDir, BATCH_DIR)
        this.state = emptyState()
    }

    async init(): Promise<void> {
        await mkdir(this.stateDir, {recursive: true})
        await mkdir(this.batchDir, {recursive: true})
        try {
            const text = await readFile(this.stateFile, 'utf8')
            const parsed = JSON.parse(text) as KanbanState
            if (parsed && parsed.version === 1 && parsed.boards) {
                this.state = parsed
            }
        } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
                throw err
            }
            await this.persistState(this.state)
        }
    }

    getState(): KanbanState {
        return this.state
    }

    getBoard(boardId: string): StoredBoard | undefined {
        return this.state.boards[boardId]
    }

    ensureBoard(boardId: string, name: string, datePropertyId: string, datePropertyName = 'Date'): StoredBoard {
        let board = this.state.boards[boardId]
        if (!board) {
            board = {id: boardId, name, datePropertyId, datePropertyName, cards: []}
            this.state.boards[boardId] = board
        }
        return board
    }

    /** Insert/replace a seed card (used for pre-existing manual date blocks). */
    async seedCard(card: StoredCard): Promise<void> {
        const board = this.ensureBoard(card.boardId, 'Migration Board', 'prop_due_date')
        const idx = board.cards.findIndex((c) => c.id === card.id)
        if (idx >= 0) {
            board.cards[idx] = card
        } else {
            board.cards.push(card)
        }
        this.state.updatedAt = new Date().toISOString()
        await this.persistState(this.state)
    }

    async listBatches(): Promise<BatchRecord[]> {
        let files: string[]
        try {
            files = await readdir(this.batchDir)
        } catch {
            return []
        }
        const batches: BatchRecord[] = []
        for (const file of files.filter((f) => f.endsWith('.json')).sort()) {
            try {
                const record = JSON.parse(await readFile(path.join(this.batchDir, file), 'utf8')) as BatchRecord
                batches.push(record)
            } catch {
                // Ignore an unreadable ledger entry; the recovery page shows
                // the entries that can be parsed.
            }
        }
        return batches.sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))
    }

    async getBatch(batchId: string): Promise<BatchRecord | undefined> {
        try {
            const text = await readFile(this.batchPath(batchId), 'utf8')
            return JSON.parse(text) as BatchRecord
        } catch (err) {
            if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
                return undefined
            }
            throw err
        }
    }

    async saveBatch(batch: BatchRecord): Promise<void> {
        batch.updatedAt = new Date().toISOString()
        await this.atomicWriteJson(this.batchPath(batch.batchId), batch)
    }

    private batchPath(batchId: string): string {
        // Batch ids are generated/controlled; still guard against path traversal.
        const safe = batchId.replace(/[^A-Za-z0-9._-]/g, '_')
        return path.join(this.batchDir, `${safe}.json`)
    }

    private async atomicWriteJson(file: string, value: unknown): Promise<void> {
        const tmp = `${file}.tmp.${process.pid}.${randomUUID().slice(0, 8)}`
        await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
        await rename(tmp, file)
    }

    private async persistState(next: KanbanState, fault?: CommitFault): Promise<void> {
        const tmp = `${this.stateFile}.tmp.${process.pid}.${randomUUID().slice(0, 8)}`
        const payload = `${JSON.stringify(next, null, 2)}\n`
        await writeFile(tmp, payload, 'utf8')
        if (fault?.kind === 'fail_temp_write') {
            await rm(tmp, {force: true}).catch(() => undefined)
            throw new CommitRollbackError('Injected failure while staging batch state (temp write)', fault)
        }
        if (fault?.kind === 'fail_rename') {
            // Simulate a rename failure: leave the temp file behind and keep
            // the previous state file as the committed one.
            throw new CommitRollbackError('Injected failure while publishing batch state (rename)', fault)
        }
        await rename(tmp, this.stateFile)
    }

    /**
     * Apply a validated plan to the board and publish the resulting state
     * atomically. Reconciliation rules:
     *  - existing card with `dateManual === true`: its date block is never
     *    touched (outcome `preserved_manual`);
     *  - existing card with the same normalized checksum: `reused`, no write;
     *  - existing card with a changed checksum: update it (`updated`);
     *  - otherwise create a new card (`created`).
     *
     * The passed `batch.rows` are updated in place with per-row outcomes.
     */
    async commitBatch(batch: BatchRecord, protectManualDateBlocks = true): Promise<{rows: RowReport[]}> {
        const board = this.ensureBoard(batch.boardId, batch.boardId, batch.datePropertyId)
        const rowByKey = new Map<string, RowReport>(batch.rows.map((row) => [row.externalKey, row]))
        const now = Date.now()
        let created = 0
        let reused = 0
        let updated = 0
        let preservedManual = 0

        interface Outcome {
            status: RowReport['status']
            cardId: string
            dayKey: string
            checksum?: string
        }
        const outcomes = new Map<string, Outcome>()

        // Work on a cloned state; only publish after every plan applied cleanly.
        const nextState: KanbanState = structuredClone(this.state)
        const nextBoard = nextState.boards[batch.boardId] as StoredBoard
        const nextCardsByKey = new Map<string, StoredCard>()
        for (const card of nextBoard.cards) {
            if (card.externalKey) {
                nextCardsByKey.set(card.externalKey, card)
            }
        }

        for (const plan of batch.plans as CardPlan[]) {
            const row = rowByKey.get(plan.externalKey)
            const existing = nextCardsByKey.get(plan.externalKey)

            if (existing && protectManualDateBlocks && existing.dateManual) {
                preservedManual += 1
                outcomes.set(plan.externalKey, {
                    status: 'preserved_manual',
                    cardId: existing.id,
                    dayKey: plan.dayKey,
                    checksum: plan.checksum,
                })
                continue
            }

            if (existing && existing.payloadChecksum === plan.checksum) {
                reused += 1
                outcomes.set(plan.externalKey, {
                    status: 'reused',
                    cardId: existing.id,
                    dayKey: plan.dayKey,
                    checksum: plan.checksum,
                })
                continue
            }

            if (existing) {
                existing.title = plan.title
                existing.fields.properties[batch.datePropertyId] = plan.datePropertyValue
                existing.payloadChecksum = plan.checksum
                existing.sourceUid = plan.sourceUid
                existing.importBatchId = batch.batchId
                existing.updateAt = now
                updated += 1
                outcomes.set(plan.externalKey, {
                    status: 'updated',
                    cardId: existing.id,
                    dayKey: plan.dayKey,
                    checksum: plan.checksum,
                })
                continue
            }

            const card: StoredCard = {
                id: newCardId(),
                type: 'card',
                boardId: batch.boardId,
                title: plan.title,
                fields: {
                    properties: {[batch.datePropertyId]: plan.datePropertyValue},
                    icon: '',
                    contentOrder: [],
                },
                externalKey: plan.externalKey,
                importBatchId: batch.batchId,
                payloadChecksum: plan.checksum,
                sourceUid: plan.sourceUid,
                createAt: now,
                updateAt: now,
            }
            nextBoard.cards.push(card)
            nextCardsByKey.set(plan.externalKey, card)
            created += 1
            outcomes.set(plan.externalKey, {
                status: 'created',
                cardId: card.id,
                dayKey: plan.dayKey,
                checksum: plan.checksum,
            })
        }

        nextState.updatedAt = new Date().toISOString()
        await this.persistState(nextState, batch.fault)

        // Commit succeeded: adopt the new state in memory.
        this.state = nextState

        if (batch.fault?.kind === 'fail_after_state_before_ledger') {
            throw new CommitRollbackError(
                'Injected failure after state publish but before batch ledger update',
                batch.fault,
            )
        }

        // Publish outcomes to the row ledger only after the state file is
        // durably renamed, so a failed commit never reports rows as created.
        for (const [externalKey, outcome] of outcomes) {
            const row = rowByKey.get(externalKey)
            if (row) {
                row.status = outcome.status
                row.cardId = outcome.cardId
                row.dayKey = outcome.dayKey
                row.checksum = outcome.checksum
                row.error = undefined
            }
        }

        batch.summary = {
            total: batch.plans.length,
            created,
            reused,
            updated,
            preservedManual,
            failed: batch.rows.filter((r) => r.status === 'failed').length,
        }
        return {rows: batch.rows}
    }
}
