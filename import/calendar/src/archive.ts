// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import type {KanbanState, StoredCard} from './types.ts'

/**
 * Map the migrated kanban state to Focalboard block JSON objects
 * (`board` + `card` blocks with a `date` card property). The resulting JSONL
 * is the same block stream consumed by the server archive importer
 * (`ImportBoardJSONL`); `scripts/reproduce-live.sh` can additionally POST the
 * normalized cards through a running Focalboard API.
 */
export interface FocalboardBlock {
    id: string
    parentId: string
    rootId: string
    type: string
    schema: number
    title: string
    fields: Record<string, unknown>
    createAt: number
    updateAt: number
    deleteAt: number
}

export function buildFocalboardBlocks(state: KanbanState, boardId: string): FocalboardBlock[] {
    const board = state.boards[boardId]
    if (!board) {
        throw new Error(`board not found: ${boardId}`)
    }
    const now = Date.now()
    const boardBlock: FocalboardBlock = {
        id: boardId,
        parentId: '',
        rootId: '',
        type: 'board',
        schema: 1,
        title: board.name,
        fields: {
            icon: '📅',
            description: 'Imported from the legacy calendar with account-timezone normalization',
            cardProperties: [
                {
                    id: board.datePropertyId,
                    name: board.datePropertyName || 'Date',
                    type: 'date',
                    options: [],
                },
            ],
            columnSortOptions: [],
        },
        createAt: now,
        updateAt: now,
        deleteAt: 0,
    }

    const cardBlocks = board.cards.map((card: StoredCard): FocalboardBlock => ({
        id: card.id,
        parentId: boardId,
        rootId: boardId,
        type: 'card',
        schema: 1,
        title: card.title,
        fields: {
            icon: card.fields.icon || '',
            properties: {...card.fields.properties},
            contentOrder: card.fields.contentOrder ?? [],
            isTemplate: false,
            // Migration provenance is carried as block metadata for audit; the
            // date property itself is the normalized canonical anchor.
            importMeta: {
                externalKey: card.externalKey ?? null,
                sourceUid: card.sourceUid ?? null,
                batchId: card.importBatchId ?? null,
                payloadChecksum: card.payloadChecksum ?? null,
                dateManual: card.dateManual ?? false,
            },
        },
        createAt: card.createAt,
        updateAt: card.updateAt,
        deleteAt: 0,
    }))

    return [boardBlock, ...cardBlocks]
}

export function blocksToJsonl(blocks: FocalboardBlock[]): string {
    return blocks.map((block) => JSON.stringify(block)).join('\n') + '\n'
}
