// Copyright (c) 2021-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {
    ExportDownloadLedger,
    buildArchiveFileName,
    manifestFileName,
    parseContentDispositionFileName,
    sanitizeFileName,
    slugifyTitle,
} from './exportIdentity'

describe('exportIdentity', () => {
    test('sanitizes every occurrence of browser path and query characters', () => {
        const dangerous = '运营/同名活动?看板/a?b\\c:d*e<f>g|h"i'
        const sanitized = sanitizeFileName(dangerous)
        expect(sanitized).not.toMatch(/[\\/?*:<>|"]/)
        expect(sanitized).toContain('运营')
        expect(sanitized).toContain('同名活动')
    })

    test('slugifies CJK titles without removing ordinary Chinese characters', () => {
        expect(slugifyTitle('运营/同名活动?看板')).toBe('运营-同名活动-看板')
        expect(slugifyTitle('  春季 活动 导出  ')).toBe('春季-活动-导出')
    })

    test('builds stable unique names from duplicate title and copy identity', () => {
        const title = '运营/同名活动?看板'
        const first = buildArchiveFileName({title, copyId: 'b-copy-a', round: 1})
        const secondCopy = buildArchiveFileName({title, copyId: 'b-copy-b', round: 1})
        const secondRound = buildArchiveFileName({title, copyId: 'b-copy-a', round: 2})

        expect(first).toBe('运营-同名活动-看板__copy-b-copy-a__round-0001.boardarchive')
        expect(secondCopy).not.toBe(first)
        expect(secondRound).not.toBe(first)
        expect(first).toMatch(/^[^\\/?*:<>|"]+$/)
        expect(manifestFileName(first)).toBe(`${first}.manifest.json`)
    })

    test('parses RFC 5987 and ordinary content disposition file names as basenames', () => {
        expect(parseContentDispositionFileName("attachment; filename=\"archive.doc\"")).toBe('archive.doc')
        expect(parseContentDispositionFileName("attachment; filename*=UTF-8''%E8%BF%90%E8%90%A5%3F.boardarchive"))
            .toBe('运营?.boardarchive')
        // The parser decodes percent-encoding and then returns only the base
        // component, so encoded path separators cannot create directories.
        expect(parseContentDispositionFileName("attachment; filename*=UTF-8''a%2F..%2Fb.boardarchive"))
            .toBe('b.boardarchive')
    })

    test('ledger allocates two consecutive rounds without collision and can roll back', () => {
        const ledger = new ExportDownloadLedger()
        const first = ledger.allocate({title: '同名活动', copyId: 'b-copy-ledger'})
        const second = ledger.allocate({title: '同名活动', copyId: 'b-copy-ledger'})

        expect(first.round).toBe(1)
        expect(second.round).toBe(2)
        expect(first.fileName).not.toBe(second.fileName)
        expect(first.status).toBe('allocated')
        expect(ledger.committed()).toHaveLength(0)

        expect(ledger.commit(first.exportId)?.status).toBe('committed')
        expect(ledger.committed()).toHaveLength(1)
        expect(ledger.rollback(second.exportId)).toBe(true)
        expect(ledger.list()).toHaveLength(1)
    })
})
