// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {createHash} from 'node:crypto'

import type {CardPlan, LegacyCalendarEvent, RowReport} from './types.ts'
import type {LoadedPage} from './pagination.ts'
import {
    canonicalDateAnchor,
    focalboardDatePropertyValue,
    instantDayKey,
    parseDayKey,
    parseEventStart,
    resolveAccountTimeZone,
} from './tz.ts'

export interface ValidationResult {
    plans: CardPlan[]
    rows: RowReport[]
    errors: Array<{page: number; rowIndex: number; sourceUid?: string; message: string}>
    eventCount: number
}

function sha256(value: string): string {
    return createHash('sha256').update(value, 'utf8').digest('hex')
}

function stableStringify(value: unknown): string {
    if (value === null || typeof value !== 'object') {
        return JSON.stringify(value)
    }
    if (Array.isArray(value)) {
        return `[${value.map((item) => stableStringify(item)).join(',')}]`
    }
    const record = value as Record<string, unknown>
    const keys = Object.keys(record).sort()
    return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`).join(',')}}`
}

/**
 * Validate every event across every page and build the publish plan.
 *
 * Validation is all-or-nothing at the batch level: the returned `errors`
 * list must be empty before the store is allowed to commit. Every row is
 * projected onto the account timezone civil day here, so the plan already
 * carries the exact Focalboard date anchor that both views will render.
 * Duplicate source UIDs inside the batch are rejected because retrying must
 * never produce duplicate cards.
 */
export function validateAndPlan(
    pages: LoadedPage[],
    accountTimeZoneInput?: string,
    sourceName = 'legacy-calendar',
): ValidationResult {
    const accountTimeZone = resolveAccountTimeZone(accountTimeZoneInput)
    const plans: CardPlan[] = []
    const rows: RowReport[] = []
    const errors: ValidationResult['errors'] = []
    const seenExternalKeys = new Map<string, {page: number; rowIndex: number}>()
    let eventCount = 0

    pages.forEach((loadedPage) => {
        const page = loadedPage.page
        const pageSourceTz = page.sourceTimeZone
        page.events.forEach((event: LegacyCalendarEvent, rowIndexZeroBased) => {
            const rowIndex = rowIndexZeroBased + 1
            eventCount += 1
            const row: RowReport = {
                externalKey: '',
                sourceUid: typeof event.uid === 'string' ? event.uid : undefined,
                title: typeof event.title === 'string' ? event.title : undefined,
                page: loadedPage.sequence,
                rowIndex,
                status: 'pending',
            }

            const rowErrors: string[] = []
            const uid = typeof event.uid === 'string' && event.uid.trim() ? event.uid.trim() : ''
            if (!uid) {
                rowErrors.push('missing stable event uid')
            }
            const title = typeof event.title === 'string' && event.title.trim() ? event.title.trim() : ''
            if (!title) {
                rowErrors.push('missing title')
            }

            const sourceTz = (typeof event.sourceTimeZone === 'string' && event.sourceTimeZone) || pageSourceTz
            const parsedStart = parseEventStart(event.start, sourceTz)
            if (!parsedStart) {
                rowErrors.push(`unparseable event start: ${String(event.start)}`)
            }

            let dayKey: string | undefined
            if (parsedStart) {
                if (event.targetDay !== undefined && String(event.targetDay).trim() !== '') {
                    const target = parseDayKey(String(event.targetDay).trim())
                    if (!target) {
                        rowErrors.push(`invalid targetDay: ${String(event.targetDay)}`)
                    } else {
                        dayKey = target.key
                    }
                } else {
                    dayKey = instantDayKey(parsedStart.instantMs, accountTimeZone)
                }
            }

            const externalKey = uid ? `${sourceName}:${uid}` : `invalid:page${loadedPage.sequence}-row${rowIndex}`
            row.externalKey = externalKey
            if (uid) {
                const prior = seenExternalKeys.get(externalKey)
                if (prior) {
                    rowErrors.push(`duplicate uid ${uid} (also at page ${prior.page} row ${prior.rowIndex})`)
                } else {
                    seenExternalKeys.set(externalKey, {page: loadedPage.sequence, rowIndex})
                }
            }

            if (rowErrors.length > 0) {
                row.status = 'failed'
                row.error = rowErrors.join('; ')
                rows.push(row)
                errors.push({
                    page: loadedPage.sequence,
                    rowIndex,
                    sourceUid: uid || undefined,
                    message: row.error,
                })
                return
            }

            // All checks passed for this row: build the normalized plan.
            const datePropertyValue = focalboardDatePropertyValue(dayKey as string)
            const normalizedPayload = {
                externalKey,
                sourceUid: uid,
                title,
                dayKey,
                dateAnchor: canonicalDateAnchor(dayKey as string),
                sourceInstantMs: (parsedStart as {instantMs: number}).instantMs,
                accountTimeZone,
                sourceTimeZone: sourceTz || null,
                location: event.location ?? null,
                description: event.description ?? null,
            }
            const checksum = sha256(stableStringify(normalizedPayload))
            const sourceChecksum = sha256(stableStringify(event))
            const plan: CardPlan = {
                externalKey,
                sourceUid: uid,
                title,
                dayKey: dayKey as string,
                datePropertyValue,
                sourceInstantMs: parsedStart!.instantMs,
                sourceTimeZone: sourceTz,
                location: event.location,
                description: event.description,
                checksum,
                page: loadedPage.sequence,
                rowIndex,
                sourceChecksum,
            }
            plans.push(plan)
            row.dayKey = plan.dayKey
            row.checksum = checksum
            row.status = 'validated'
            rows.push(row)
        })
    })

    return {plans, rows, errors, eventCount}
}
