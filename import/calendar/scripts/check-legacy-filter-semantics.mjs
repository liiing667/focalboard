// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

/**
 * Re-runs the date assertions from `webapp/src/cardFilter.test.ts` against the
 * REAL patched CardFilter bundle produced by bundle-webapp-filter.mjs, and
 * additionally proves the legacy DateFilter midnight encoding now matches the
 * noon card anchor. Run with TZ=Asia/Shanghai and TZ=UTC for coverage.
 */
import path from 'node:path'
import {pathToFileURL} from 'node:url'
import fs from 'node:fs'

const repoRoot = process.env.CAL_REPO_ROOT || path.resolve(import.meta.dirname, '../../..')
const bundlePath = path.join(repoRoot, 'artifacts', 'calendar-import-verification', 'bundle', 'webapp-cardfilter.mjs')
if (!fs.existsSync(bundlePath)) {
    console.error(`Missing bundle: ${bundlePath}; run bundle-webapp-filter.mjs first`)
    process.exit(2)
}
const {CardFilter} = await import(pathToFileURL(bundlePath).href)

const dayMillis = 24 * 60 * 60 * 1000
let failures = 0
function assert(name, cond, detail) {
    console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? ` :: ${JSON.stringify(detail)}` : ''}`)
    if (!cond) failures += 1
}

const now = new Date(Date.now())
const propertyDate = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate(), 12)
const dateCard = {
    id: '1', title: 'card1', createAt: now.getTime(), updateAt: now.getTime(),
    fields: {properties: {datePropertyID: JSON.stringify({from: propertyDate})}},
}
const template = [{id: 'datePropertyID', name: 'myDate', type: 'date', options: []}]
const clause = (condition, values = []) => ({id: 'c', propertyId: 'datePropertyID', condition, values})
const met = (c, card = dateCard) => CardFilter.isClauseMet(c, template, card)

assert('isSet true', met(clause('isSet')) === true)
assert('isNotSet false', met(clause('isNotSet')) === false)
const before = propertyDate - dayMillis
const after = propertyDate + dayMillis
assert('single isBefore dayAfter true', met(clause('isBefore', [String(after)])) === true)
assert('single isBefore dayBefore false', met(clause('isBefore', [String(before)])) === false)
assert('single isAfter dayBefore true', met(clause('isAfter', [String(before)])) === true)
assert('single isAfter dayAfter false', met(clause('isAfter', [String(after)])) === false)
assert('single is exact noon anchor true', met(clause('is', [String(propertyDate)])) === true)
assert('single is previous day false', met(clause('is', [String(before)])) === false)

const toDate = propertyDate + 2 * dayMillis
const rangeCard = {...dateCard, fields: {properties: {datePropertyID: JSON.stringify({from: propertyDate, to: toDate})}}}
const beforeRange = propertyDate - dayMillis
const afterRange = toDate + dayMillis
const inRange = propertyDate + dayMillis
assert('range is in-range true', met(clause('is', [String(inRange)]), rangeCard) === true)
assert('range is before-range false', met(clause('is', [String(beforeRange)]), rangeCard) === false)
assert('range is after-range false', met(clause('is', [String(afterRange)]), rangeCard) === false)
assert('range isBefore inRange true', met(clause('isBefore', [String(inRange)]), rangeCard) === true)
assert('range isBefore beforeRange false', met(clause('isBefore', [String(beforeRange)]), rangeCard) === false)
assert('range isAfter inRange true', met(clause('isAfter', [String(inRange)]), rangeCard) === true)
assert('range isAfter afterRange false', met(clause('isAfter', [String(afterRange)]), rangeCard) === false)

const localMidnight = new Date(now.getFullYear(), now.getMonth(), now.getDate())
const legacyStamp = localMidnight.getTime() - new Date(localMidnight.getTime()).getTimezoneOffset() * 60 * 1000
assert('legacy UI midnight filter matches noon card same civil day',
    met(clause('is', [String(legacyStamp)])) === true,
    {tz: Intl.DateTimeFormat().resolvedOptions().timeZone, legacyStamp, propertyDate})

console.log(failures === 0 ? 'LEGACY SEMANTICS ALL PASS' : `LEGACY SEMANTICS FAILURES=${failures}`)
process.exit(failures ? 1 : 0)
