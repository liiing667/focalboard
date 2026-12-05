// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

/**
 * Account-timezone calendar math for the legacy calendar pagination importer.
 *
 * This is the standalone mirror of `webapp/src/calendarDate.ts`; the parity
 * test in `test/engine.test.ts` proves both implementations decode the same
 * stamps to the same civil days. The importer owns normalization: every
 * source event instant is projected onto the *account* timezone civil day
 * before a batch is validated or published.
 */

export const MS_PER_DAY = 24 * 60 * 60 * 1000
export const DATE_ANCHOR_HOUR_UTC = 12

export interface CivilDay {
    year: number
    month: number
    day: number
    key: string
}

export function pad2(value: number): string {
    return value < 10 ? `0${value}` : `${value}`
}

export function dayKeyFromParts(year: number, month1: number, day: number): string {
    return `${year}-${pad2(month1)}-${pad2(day)}`
}

export function parseDayKey(key: string): CivilDay | undefined {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(key)
    if (!match) {
        return undefined
    }
    const year = Number(match[1])
    const month = Number(match[2])
    const day = Number(match[3])
    if (month < 1 || month > 12 || day < 1 || day > 31) {
        return undefined
    }
    const probe = new Date(Date.UTC(year, month - 1, day))
    if (probe.getUTCFullYear() !== year || probe.getUTCMonth() !== month - 1 || probe.getUTCDate() !== day) {
        return undefined
    }
    return {year, month, day, key: dayKeyFromParts(year, month, day)}
}

/** Resolve an explicit IANA account timezone, falling back to the runtime zone. */
export function resolveAccountTimeZone(accountTimeZone?: string): string {
    if (accountTimeZone && accountTimeZone.trim().length > 0) {
        const tz = accountTimeZone.trim()
        // Validate the IANA name eagerly so a typo fails validation instead of
        // silently falling back to UTC inside Intl.
        try {
            new Intl.DateTimeFormat('en-US', {timeZone: tz})
            return tz
        } catch {
            throw new Error(`Unknown account timezone: ${tz}`)
        }
    }
    try {
        return new Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
    } catch {
        return 'UTC'
    }
}

/** Offset of `timeZone` east of UTC at `atMs`, in milliseconds (positive east). */
export function eastOffsetMs(timeZone: string, atMs: number): number {
    const formatter = new Intl.DateTimeFormat('en-US', {
        timeZone,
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

/** Civil day key (`YYYY-MM-DD`) of a true instant in `timeZone`. */
export function instantDayKey(ms: number, timeZone: string): string {
    const formatted = new Intl.DateTimeFormat('en-CA', {
        timeZone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
    }).format(new Date(ms))
    return parseDayKey(formatted)?.key ?? formatted
}

/**
 * Parse a legacy calendar event start into a true UTC instant (epoch ms).
 *
 * Accepted forms:
 *  - ISO-8601 with explicit offset / `Z` (preferred, e.g.
 *    `2026-11-30T17:30:00-08:00`);
 *  - ISO date-time without offset plus a `sourceTimeZone` IANA name, where the
 *    wall time is interpreted in that source zone (old paginated calendars
 *    often stored local wall time plus a calendar-level timezone);
 *  - a bare epoch millis number/string.
 *
 * Returns `undefined` for unparseable input so whole-batch validation can
 * report the row instead of publishing a bad date.
 */
export function parseEventStart(
    start: unknown,
    sourceTimeZone?: string,
): {instantMs: number; sourceDayKey?: string} | undefined {
    if (typeof start === 'number' && Number.isFinite(start)) {
        return {instantMs: start}
    }
    if (typeof start !== 'string' || start.trim() === '') {
        return undefined
    }
    const raw = start.trim()
    if (/^-?\d+$/.test(raw)) {
        const ms = Number(raw)
        return Number.isFinite(ms) ? {instantMs: ms} : undefined
    }

    // Explicit offset or Z: Date.parse handles it reliably.
    if (/[zZ]$|[+-]\d{2}:?\d{2}$/.test(raw)) {
        const ms = Date.parse(raw)
        return Number.isNaN(ms) ? undefined : {instantMs: ms}
    }

    // Naive wall time: interpret in the supplied source timezone.
    const naive = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/.exec(raw)
    if (naive && sourceTimeZone) {
        const [, y, mo, d, h, mi, s] = naive
        const wallAsUtcApprox = Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s ?? 0))
        const tz = resolveAccountTimeZone(sourceTimeZone)
        // Iterate once to resolve DST/offset at the wall time.
        const offsetAtWall = eastOffsetMs(tz, wallAsUtcApprox)
        const instantMs = wallAsUtcApprox - offsetAtWall
        return {instantMs, sourceDayKey: dayKeyFromParts(Number(y), Number(mo), Number(d))}
    }

    const ms = Date.parse(raw)
    return Number.isNaN(ms) ? undefined : {instantMs: ms}
}

/** Encode an account-timezone civil day as the Focalboard date-only anchor. */
export function canonicalDateAnchor(dayKey: string): number {
    const day = parseDayKey(dayKey)
    if (!day) {
        throw new Error(`Invalid calendar day key: ${dayKey}`)
    }
    return Date.UTC(day.year, day.month - 1, day.day, DATE_ANCHOR_HOUR_UTC, 0, 0, 0)
}

/** Decode a persisted stamp to its calendar-visible civil day in `timeZone`. */
export function stampToDayKey(stamp: number, timeZone: string): string {
    const east = eastOffsetMs(timeZone, stamp)
    return instantDayKey(stamp - east, timeZone)
}

/** Build the Focalboard date property JSON string for an account day. */
export function focalboardDatePropertyValue(dayKey: string): string {
    return JSON.stringify({from: canonicalDateAnchor(dayKey)})
}

export function compareDayKeys(a: string, b: string): number {
    return a < b ? -1 : a > b ? 1 : 0
}
