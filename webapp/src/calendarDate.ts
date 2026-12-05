// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

/**
 * Calendar-day normalization shared by the calendar view and the date filter.
 *
 * Date-only properties in Focalboard are persisted as a timestamp anchor: the
 * civil day picked in the local timezone is encoded as 12:00 UTC
 * (`Date.UTC(year, month, day, 12)`). The date filter picker historically
 * persisted its selected day as a 00:00 UTC stamp of the same civil day.
 * Those two stamps identify the same calendar day but are not equal as raw
 * milliseconds, which made the table/filter view drop cards that the calendar
 * view rendered on the matching day (the filter effectively treated the date
 * as unset).
 *
 * Cross-timezone calendar imports must first project every source event onto
 * the *account* timezone civil day (`instantDayKey`), then persist the
 * canonical noon anchor (`canonicalDateAnchor`). Both the calendar and the
 * filter decode stored stamps back to a civil day (`stampToDayKey`) using the
 * same shift/snap rule as `DateProperty.getDateFrom`.
 *
 * This module is dependency-free on purpose: the importer package mirrors the
 * same rules and the behavior is exercised directly by unit tests.
 */

export const MS_PER_DAY = 24 * 60 * 60 * 1000
export const DATE_ANCHOR_HOUR_UTC = 12

export interface CivilDay {
    year: number
    month: number // 1-12
    day: number // 1-31
    key: string // YYYY-MM-DD
}

export function pad2(value: number): string {
    return value < 10 ? `0${value}` : `${value}`
}

export function dayKeyFromParts(year: number, month1: number, day: number): string {
    return `${year}-${pad2(month1)}-${pad2(day)}`
}

export function parseDayKey(key: string): CivilDay | undefined {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(key as string)
    if (!match) {
        return undefined
    }
    const year = Number(match[1])
    const month = Number(match[2])
    const day = Number(match[3])
    if (month < 1 || month > 12 || day < 1 || day > 31) {
        return undefined
    }
    // Reject impossible dates such as 2026-02-30 via a UTC round-trip.
    const probe = new Date(Date.UTC(year, month - 1, day))
    if (probe.getUTCFullYear() !== year || probe.getUTCMonth() !== month - 1 || probe.getUTCDate() !== day) {
        return undefined
    }
    return {year, month, day, key: dayKeyFromParts(year, month, day)}
}

let runtimeTimeZone: string | undefined

/**
 * Resolve the timezone used for day boundaries. An explicit account timezone
 * (IANA name, e.g. `Asia/Shanghai`) always wins; otherwise the runtime/browser
 * timezone is used, matching the rest of the web app.
 */
export function resolveTimeZone(timeZone?: string): string {
    if (timeZone && timeZone.trim().length > 0) {
        return timeZone.trim()
    }
    if (runtimeTimeZone) {
        return runtimeTimeZone
    }
    try {
        runtimeTimeZone = new Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
    } catch {
        runtimeTimeZone = 'UTC'
    }
    return runtimeTimeZone
}

/** Offset of `timeZone` east of UTC at `atMs`, in milliseconds (positive east). */
export function timeZoneEastOffsetMs(timeZone: string, atMs: number): number {
    const tz = resolveTimeZone(timeZone)
    const formatter = new Intl.DateTimeFormat('en-US', {
        timeZone: tz,
        hour12: false,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
    })
    const parts = formatter.formatToParts(new Date(atMs))
    const partValue = (type: string): number => {
        const part = parts.find((p) => p.type === type)
        return part ? Number(part.value) : 0
    }
    let hour = partValue('hour')
    if (hour === 24) {
        // ICU may render midnight as "24" with hour12:false.
        hour = 0
    }
    const asUtc = Date.UTC(
        partValue('year'),
        partValue('month') - 1,
        partValue('day'),
        hour,
        partValue('minute'),
        partValue('second'),
    )
    return asUtc - Math.floor(atMs / 1000) * 1000
}

/** Civil calendar day (`YYYY-MM-DD`) of a true instant projected into `timeZone`. */
export function instantDayKey(ms: number, timeZone?: string): string {
    const tz = resolveTimeZone(timeZone)
    const formatted = new Intl.DateTimeFormat('en-CA', {
        timeZone: tz,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
    }).format(new Date(ms))
    return parseDayKey(formatted)?.key ?? formatted
}

/**
 * Encode an account-timezone civil day as the Focalboard date-only property
 * stamp: 12:00 UTC of that day. This is the same anchor the date picker
 * persists after its local-time -> UTC adjustment, so existing calendar and
 * property rendering treat imported cards identically to hand-picked ones.
 */
export function canonicalDateAnchor(dayKey: string): number {
    const day = parseDayKey(dayKey)
    if (!day) {
        throw new Error(`Invalid calendar day key: ${dayKey}`)
    }
    return Date.UTC(day.year, day.month - 1, day.day, DATE_ANCHOR_HOUR_UTC, 0, 0, 0)
}

/**
 * Decode a persisted date stamp (a card `from`/`to` anchor or a filter value)
 * back to the calendar-visible civil day in `timeZone`.
 *
 * Mirrors `DatePropertyType.getDateFrom`: shift the stamp by the zone offset
 * (`stamp + getTimezoneOffset()*60000` in the browser) and read the resulting
 * local calendar day. The timezone-parameterized form uses the Intl offset so
 * the same rule runs in the importer and in tests.
 */
export function stampToDayKey(stamp: number, timeZone?: string): string {
    const tz = resolveTimeZone(timeZone)
    const eastOffset = timeZoneEastOffsetMs(tz, stamp)
    const shiftedInstant = stamp - eastOffset
    return instantDayKey(shiftedInstant, tz)
}

export function compareDayKeys(a: string, b: string): number {
    if (a < b) {
        return -1
    }
    if (a > b) {
        return 1
    }
    return 0
}

export interface DateStampRange {
    fromKey?: string
    toKey?: string
}

/** Parse a date property/filter value (JSON `DateProperty` or bare millis). */
export function decodeDatePropertyValue(
    value: string | number | undefined | null,
    timeZone?: string,
): DateStampRange {
    if (value === undefined || value === null || value === '') {
        return {}
    }
    const tz = resolveTimeZone(timeZone)
    const raw = typeof value === 'number' ? String(value) : value
    if (/^-?\d+$/.test(raw.trim())) {
        const stamp = Number(raw.trim())
        if (Number.isFinite(stamp)) {
            return {fromKey: stampToDayKey(stamp, tz)}
        }
        return {}
    }
    try {
        const parsed = JSON.parse(raw) as {from?: number; to?: number; timeZone?: string}
        const zone = parsed.timeZone || tz
        return {
            fromKey: typeof parsed.from === 'number' ? stampToDayKey(parsed.from, zone) : undefined,
            toKey: typeof parsed.to === 'number' ? stampToDayKey(parsed.to, zone) : undefined,
        }
    } catch {
        return {}
    }
}

/** Encode a filter-selected civil day as the canonical date anchor. */
export function encodeFilterDayKey(dayKey: string, timeZone?: string): string {
    return String(canonicalDateAnchor(dayKey))
}
