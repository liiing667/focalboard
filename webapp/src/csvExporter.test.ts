// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.
import {createIntl} from 'react-intl'

import {TestBlockFactory} from './test/testBlockFactory'
import {CsvExporter, sanitizeFormulaInjection, formulaNeutralizingPrefix} from './csvExporter'

describe('components/csvExporter', () => {
    const intl = createIntl({locale: 'en-us'})

    describe('sanitizeFormulaInjection', () => {
        test('does not prefix card titles starting with an equals sign', () => {
            expect(sanitizeFormulaInjection('=1+2')).toBe('=1+2')
            expect(sanitizeFormulaInjection('=HYPERLINK("http://evil.example")')).toBe('=HYPERLINK("http://evil.example")')
        })

        test('does not prefix card titles starting with a plus sign', () => {
            expect(sanitizeFormulaInjection('+1 活动预算')).toBe('+1 活动预算')
            expect(sanitizeFormulaInjection('+cmd|x')).toBe('+cmd|x')
        })

        test('keeps ordinary Chinese titles unchanged', () => {
            expect(sanitizeFormulaInjection('普通中文标题')).toBe('普通中文标题')
            expect(sanitizeFormulaInjection('活动看板 - 第一批')).toBe('活动看板 - 第一批')
        })

        test('neutralizes other formula trigger characters with a text prefix', () => {
            expect(sanitizeFormulaInjection('-1+2')).toBe(`${formulaNeutralizingPrefix}-1+2`)
            expect(sanitizeFormulaInjection('@SUM(A1)')).toBe(`${formulaNeutralizingPrefix}@SUM(A1)`)
        })

        test('leaves empty strings untouched', () => {
            expect(sanitizeFormulaInjection('')).toBe('')
        })
    })

    describe('generateTableArray', () => {
        const board = TestBlockFactory.createBoard()
        board.id = 'board-1'
        board.cardProperties = []

        const view = TestBlockFactory.createTableView(board)
        view.fields.visiblePropertyIds = []

        test('exports equals/plus prefixed titles verbatim for the spreadsheet to interpret', () => {
            const equalCard = TestBlockFactory.createCard(board)
            equalCard.title = '=1+2'
            const plusCard = TestBlockFactory.createCard(board)
            plusCard.title = '+1 活动预算'

            const rows = CsvExporter.generateTableArray(board, [equalCard, plusCard], view, intl)

            expect(rows[1][0]).toBe('"=1+2"')
            expect(rows[2][0]).toBe('"+1 活动预算"')
        })

        test('keeps ordinary Chinese titles unchanged', () => {
            const card = TestBlockFactory.createCard(board)
            card.title = '普通中文标题'

            const rows = CsvExporter.generateTableArray(board, [card], view, intl)

            expect(rows[1][0]).toBe('"普通中文标题"')
        })

        test('prefixes titles starting with other formula trigger characters', () => {
            const minusCard = TestBlockFactory.createCard(board)
            minusCard.title = '-2+3'

            const rows = CsvExporter.generateTableArray(board, [minusCard], view, intl)

            expect(rows[1][0]).toBe(`"${formulaNeutralizingPrefix}-2+3"`)
        })

        test('still escapes embedded double quotes', () => {
            const card = TestBlockFactory.createCard(board)
            card.title = '标题含"引号"'

            const rows = CsvExporter.generateTableArray(board, [card], view, intl)

            expect(rows[1][0]).toBe('"标题含""引号"""')
        })
    })
})
