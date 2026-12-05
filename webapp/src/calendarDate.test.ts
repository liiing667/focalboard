// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {
    canonicalDateAnchor,
    decodeDatePropertyValue,
    instantDayKey,
    parseDayKey,
    stampToDayKey,
} from './calendarDate'

describe('calendarDate account-timezone normalization', () => {
    test('projects cross-timezone instants onto the account civil day', () => {
        // 2026-11-30 17:30 PST (UTC-8) == 2026-12-01 01:30 UTC == 2026-12-01 09:30 Shanghai.
        const laEvening = Date.parse('2026-11-30T17:30:00-08:00')
        expect(instantDayKey(laEvening, 'Asia/Shanghai')).toBe('2026-12-01')
        // In the source timezone the same instant is still 2026-11-30.
        expect(instantDayKey(laEvening, 'America/Los_Angeles')).toBe('2026-11-30')

        // 2026-12-01 00:30 JST (UTC+9) == 2026-11-30 15:30 UTC == 2026-11-30 23:30 Shanghai.
        const tokyoEarly = Date.parse('2026-12-01T00:30:00+09:00')
        expect(instantDayKey(tokyoEarly, 'Asia/Shanghai')).toBe('2026-11-30')
        expect(instantDayKey(tokyoEarly, 'Asia/Tokyo')).toBe('2026-12-01')

        // New Year boundary traps.
        const laNewYear = Date.parse('2026-12-31T18:00:00-08:00')
        expect(instantDayKey(laNewYear, 'Asia/Shanghai')).toBe('2027-01-01')
        const tokyoNewYear = Date.parse('2027-01-01T00:15:00+09:00')
        expect(instantDayKey(tokyoNewYear, 'Asia/Shanghai')).toBe('2026-12-31')
    })

    test('canonical anchor is UTC noon of the normalized account day', () => {
        const anchor = canonicalDateAnchor('2026-12-01')
        expect(anchor).toBe(Date.UTC(2026, 11, 1, 12, 0, 0))
        // The anchor decodes back to the same civil day in every zone used here.
        for (const tz of ['Asia/Shanghai', 'America/Los_Angeles', 'Europe/Berlin', 'Asia/Tokyo', 'UTC']) {
            expect(stampToDayKey(anchor, tz)).toBe('2026-12-01')
        }
    })

    test('decodes both card noon anchors and filter midnight stamps to the same day', () => {
        const cardAnchor = Date.UTC(2026, 11, 1, 12) // date property convention
        const filterMidnight = Date.UTC(2026, 11, 1, 0) // legacy DateFilter encoding
        for (const tz of ['Asia/Shanghai', 'America/Los_Angeles', 'Europe/Berlin']) {
            expect(stampToDayKey(cardAnchor, tz)).toBe('2026-12-01')
            expect(stampToDayKey(filterMidnight, tz)).toBe('2026-12-01')
        }
    })

    test('decodeDatePropertyValue handles JSON ranges and bare millis', () => {
        const single = decodeDatePropertyValue(JSON.stringify({from: Date.UTC(2026, 10, 30, 12)}), 'Asia/Shanghai')
        expect(single.fromKey).toBe('2026-11-30')

        const range = decodeDatePropertyValue(
            JSON.stringify({from: Date.UTC(2026, 11, 1, 12), to: Date.UTC(2026, 11, 3, 12)}),
            'Asia/Shanghai',
        )
        expect(range.fromKey).toBe('2026-12-01')
        expect(range.toKey).toBe('2026-12-03')

        const bare = decodeDatePropertyValue(String(Date.UTC(2026, 11, 2, 12)), 'Asia/Shanghai')
        expect(bare.fromKey).toBe('2026-12-02')

        expect(decodeDatePropertyValue('')).toEqual({})
        expect(decodeDatePropertyValue(undefined)).toEqual({})
        expect(decodeDatePropertyValue('not-json')).toEqual({})
    })

    test('parseDayKey validates calendar dates', () => {
        expect(parseDayKey('2026-12-01')?.key).toBe('2026-12-01')
        expect(parseDayKey('2026-13-01')).toBeUndefined()
        expect(parseDayKey('2026-02-30')).toBeUndefined()
        expect(parseDayKey('nope')).toBeUndefined()
    })
})
