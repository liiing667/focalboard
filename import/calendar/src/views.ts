// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import type {KanbanState, StoredCard} from './types.ts'
import {parseDayKey, stampToDayKey} from './tz.ts'

export interface CalendarEventView {
    id: string
    title: string
    dayKey: string
    datePropertyValue: string
    dateManual?: boolean
}

export interface CalendarMonthView {
    boardId: string
    month: string // YYYY-MM
    accountTimeZone: string
    days: Array<{dayKey: string; cards: CalendarEventView[]}>
    totalCards: number
}

/** Decode the effective account-timezone day of a card's date property. */
export function cardDayKey(card: StoredCard, datePropertyId: string, accountTimeZone: string): string | undefined {
    const raw = card.fields.properties[datePropertyId]
    if (typeof raw !== 'string' || raw === '') {
        return undefined
    }
    if (/^-?\d+$/.test(raw.trim())) {
        return stampToDayKey(Number(raw.trim()), accountTimeZone)
    }
    try {
        const parsed = JSON.parse(raw) as {from?: number; to?: number}
        if (typeof parsed.from === 'number') {
            return stampToDayKey(parsed.from, accountTimeZone)
        }
    } catch {
        return undefined
    }
    return undefined
}

/**
 * Build the calendar view model for one month: cards are bucketed by the
 * account-timezone civil day decoded from their stored date anchor — the same
 * day `DateProperty.getDateFrom` makes FullCalendar render.
 */
export function buildCalendarMonth(
    state: KanbanState,
    boardId: string,
    month: string,
    accountTimeZone: string,
    datePropertyId?: string,
): CalendarMonthView {
    const monthMatch = /^(\d{4})-(\d{2})$/.exec(month)
    if (!monthMatch) {
        throw new Error(`Invalid month (expected YYYY-MM): ${month}`)
    }
    const board = state.boards[boardId]
    const propId = datePropertyId || board?.datePropertyId || 'prop_due_date'
    const buckets = new Map<string, CalendarEventView[]>()
    let total = 0

    for (const card of board?.cards ?? []) {
        const dayKey = cardDayKey(card, propId, accountTimeZone)
        if (!dayKey || !dayKey.startsWith(`${month}-`)) {
            continue
        }
        const bucket = buckets.get(dayKey) ?? []
        bucket.push({
            id: card.id,
            title: card.title,
            dayKey,
            datePropertyValue: card.fields.properties[propId] ?? '',
            dateManual: card.dateManual,
        })
        buckets.set(dayKey, bucket)
        total += 1
    }

    const days = [...buckets.keys()].sort().map((dayKey) => ({
        dayKey,
        cards: (buckets.get(dayKey) ?? []).sort((a, b) => a.title.localeCompare(b.title)),
    }))

    return {boardId, month, accountTimeZone, days, totalCards: total}
}

export type TableDateCondition = 'is' | 'isSet' | 'isNotSet' | 'isBefore' | 'isAfter'

export interface TableQuery {
    condition: TableDateCondition
    /** YYYY-MM-DD for is/isBefore/isAfter. */
    day?: string
}

/**
 * Table/filter view query on the date property. Day comparisons use the same
 * normalized civil keys as `CardFilter` after the calendar/filter fix; the
 * verification driver additionally runs the real bundled `CardFilter` against
 * the same cards to prove parity.
 */
export function queryTableView(
    state: KanbanState,
    boardId: string,
    datePropertyId: string,
    accountTimeZone: string,
    query: TableQuery,
): StoredCard[] {
    const board = state.boards[boardId]
    if (!board) {
        return []
    }
    if (query.condition === 'isSet') {
        return board.cards.filter((card) => {
            const raw = card.fields.properties[datePropertyId]
            return typeof raw === 'string' && raw.trim().length > 0
        })
    }
    if (query.condition === 'isNotSet') {
        return board.cards.filter((card) => {
            const raw = card.fields.properties[datePropertyId]
            return raw === undefined || raw === ''
        })
    }
    if (!query.day || !parseDayKey(query.day)) {
        throw new Error(`Condition ${query.condition} requires a valid YYYY-MM-DD day`)
    }
    const target = query.day
    return board.cards.filter((card) => {
        const dayKey = cardDayKey(card, datePropertyId, accountTimeZone)
        if (!dayKey) {
            return false
        }
        if (query.condition === 'is') {
            return dayKey === target
        }
        if (query.condition === 'isBefore') {
            return dayKey < target
        }
        if (query.condition === 'isAfter') {
            return dayKey > target
        }
        return false
    })
}
