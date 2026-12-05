// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {readFile} from 'node:fs/promises'

import type {JsonKanbanStore} from './store.ts'
import type {StoredCard} from './types.ts'

export interface SeedFixture {
    boardId: string
    boardName: string
    datePropertyId: string
    datePropertyName?: string
    cards: StoredCard[]
}

/**
 * Load a seed fixture into the store. Used by the verification driver and by
 * `server-cli --seed-fixture` to reproduce a target board that already contains
 * a human-maintained date block (which retries must preserve).
 */
export async function loadSeedFixture(store: JsonKanbanStore, fixturePath: string): Promise<SeedFixture> {
    const fixture = JSON.parse(await readFile(fixturePath, 'utf8')) as SeedFixture
    store.ensureBoard(fixture.boardId, fixture.boardName, fixture.datePropertyId, fixture.datePropertyName ?? 'Date')
    for (const card of fixture.cards) {
        // Ensure the card belongs to the seeded board.
        card.boardId = fixture.boardId
        await store.seedCard(card)
    }
    return fixture
}
