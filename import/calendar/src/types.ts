// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

/**
 * Domain types for the legacy-calendar pagination -> Focalboard batch import.
 */

/** One page of the old calendar's paginated export (the migration source). */
export interface LegacyCalendarPage {
    source?: string
    page?: number
    pageSize?: number
    totalPages?: number
    /** Cursor for the next page; when absent the page is the last one. */
    nextCursor?: string | null
    /** Calendar-level timezone used for naive wall-time events (IANA). */
    sourceTimeZone?: string
    events: LegacyCalendarEvent[]
}

/** A single old-calendar event row. */
export interface LegacyCalendarEvent {
    /** Stable identifier from the old calendar; used for idempotent dedupe. */
    uid?: string
    title?: string
    /** ISO-8601 with offset/Z, naive wall time (with sourceTimeZone), or epoch ms. */
    start?: unknown
    end?: unknown
    location?: string
    description?: string
    sourceTimeZone?: string
    /** Optional explicit target day override (YYYY-MM-DD); validation still checks it. */
    targetDay?: string
}

/** A normalized, validated row ready to become a card. */
export interface CardPlan {
    /** Global dedupe key: `<source>:<uid>`. */
    externalKey: string
    sourceUid: string
    title: string
    /** Account-timezone civil day the card must land on. */
    dayKey: string
    /** Focalboard date property value (`{"from": <utc-noon-anchor>}`). */
    datePropertyValue: string
    /** True instant of the source start (for traceability). */
    sourceInstantMs: number
    sourceTimeZone?: string
    location?: string
    description?: string
    /** SHA-256 of the normalized payload; retry reconciles unchanged rows. */
    checksum: string
    /** Page/row provenance for the recovery report. */
    page: number
    rowIndex: number
    /** Raw source row checksum (detects corrected source pages). */
    sourceChecksum: string
}

export type RowStatus =
    | 'pending'
    | 'validated'
    | 'created'
    | 'reused'
    | 'updated'
    | 'preserved_manual'
    | 'failed'

export interface RowReport {
    externalKey: string
    sourceUid?: string
    title?: string
    page: number
    rowIndex: number
    dayKey?: string
    status: RowStatus
    checksum?: string
    error?: string
    cardId?: string
}

export type BatchStatus =
    | 'received'
    | 'reading'
    | 'validating'
    | 'failed_source_read'
    | 'failed_validation'
    | 'committing'
    | 'failed_commit'
    | 'completed'

export interface BatchRecord {
    batchId: string
    createdAt: string
    updatedAt: string
    sourceDir: string
    accountTimeZone: string
    boardId: string
    datePropertyId: string
    sourceName: string
    status: BatchStatus
    pageCount: number
    eventCount: number
    plans: CardPlan[]
    rows: RowReport[]
    /** Per-batch fault injection used by tests/verification (never set by UI). */
    fault?: CommitFault
    summary: BatchSummary
    error?: string
    /** Number of retry attempts (the initial submission is attempt 0). */
    attempts: number
}

export interface BatchSummary {
    total: number
    created: number
    reused: number
    updated: number
    preservedManual: number
    failed: number
}

export type CommitFault =
    | {kind: 'fail_temp_write'}
    | {kind: 'fail_rename'}
    | {kind: 'fail_after_state_before_ledger'}

/** A card as stored in the migration kanban state (Focalboard-like block). */
export interface StoredCard {
    id: string
    type: 'card'
    boardId: string
    title: string
    /** Focalboard card block fields. */
    fields: {
        properties: Record<string, string>
        icon?: string
        contentOrder?: string[]
    }
    /** Migration/dedupe metadata. */
    externalKey?: string
    importBatchId?: string
    payloadChecksum?: string
    sourceUid?: string
    /**
     * Set when a human manually set/edited the date block. Retries must never
     * overwrite the date property of such a card.
     */
    dateManual?: boolean
    dateManualAt?: string
    createAt: number
    updateAt: number
}

export interface StoredBoard {
    id: string
    name: string
    datePropertyId: string
    datePropertyName: string
    cards: StoredCard[]
}

export interface KanbanState {
    version: 1
    updatedAt: string
    boards: Record<string, StoredBoard>
}

export interface SubmitBatchInput {
    batchId?: string
    sourceDir: string
    accountTimeZone?: string
    boardId: string
    datePropertyId?: string
    sourceName?: string
    fault?: CommitFault
    /** When true (default), cards flagged dateManual keep their date block. */
    protectManualDateBlocks?: boolean
}

export interface BatchReport {
    batchId: string
    status: BatchStatus
    accountTimeZone: string
    boardId: string
    pageCount: number
    eventCount: number
    summary: BatchSummary
    rows: RowReport[]
    error?: string
    attempts: number
    createdAt: string
    updatedAt: string
}
