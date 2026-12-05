// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {readFile, readdir} from 'node:fs/promises'
import path from 'node:path'

import type {LegacyCalendarPage} from './types.ts'

export interface LoadedPage {
    /** Source file name (or synthetic label for in-memory pages). */
    source: string
    /** 1-based order in the pagination sequence. */
    sequence: number
    page: LegacyCalendarPage
}

/**
 * Load every page of a paginated legacy-calendar export from a directory.
 *
 * The export is a set of `page-*.json` files. Each page may carry
 * `nextCursor`; when it does, the cursor is resolved as a file name inside
 * `sourceDir` (path traversal is rejected). Pages are read in cursor order
 * when cursors are present, otherwise in sorted file-name order. Reading all
 * pages up front is what lets the importer validate the *whole* batch before
 * publishing anything.
 */
export async function readPaginatedSource(sourceDir: string): Promise<LoadedPage[]> {
    const resolvedDir = path.resolve(sourceDir)
    const entries = (await readdir(resolvedDir, {withFileTypes: true}))
        .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
        .map((entry) => entry.name)
        .sort()

    const pageFiles = entries.filter((name) => /^page[-_]?\d+.*\.json$/i.test(name))
    const candidates = pageFiles.length > 0 ? pageFiles : entries
    if (candidates.length === 0) {
        throw new Error(`No calendar page JSON files found in ${resolvedDir}`)
    }

    const byName = new Map<string, string>(candidates.map((name) => [name, name]))
    const loaded = new Map<string, LegacyCalendarPage>()

    const loadFile = async (fileName: string): Promise<LegacyCalendarPage> => {
        const existing = loaded.get(fileName)
        if (existing) {
            return existing
        }
        const full = path.join(resolvedDir, fileName)
        const resolved = path.resolve(full)
        if (!resolved.startsWith(`${resolvedDir}${path.sep}`)) {
            throw new Error(`Cursor escapes source directory: ${fileName}`)
        }
        const text = await readFile(resolved, 'utf8')
        let page: LegacyCalendarPage
        try {
            page = JSON.parse(text) as LegacyCalendarPage
        } catch (err) {
            throw new Error(`Invalid JSON in calendar page ${fileName}: ${(err as Error).message}`)
        }
        if (!page || !Array.isArray(page.events)) {
            throw new Error(`Calendar page ${fileName} is missing an "events" array`)
        }
        loaded.set(fileName, page)
        return page
    }

    // Follow cursors from the first page when the first file declares one.
    const ordered: string[] = []
    const visited = new Set<string>()
    let current: string | undefined = candidates[0]
    let cursorGuard = 0
    while (current) {
        if (visited.has(current)) {
            throw new Error(`Pagination cursor cycle detected at ${current}`)
        }
        visited.add(current)
        ordered.push(current)
        const page = await loadFile(current)
        const cursor = page.nextCursor
        if (!cursor) {
            break
        }
        const cursorName = String(cursor)
        const nextFile = byName.get(cursorName) ??
            candidates.find((name) => name === path.basename(cursorName)) ??
            (candidates.includes(cursorName) ? cursorName : undefined)
        if (!nextFile) {
            throw new Error(`Page ${current} points at unknown nextCursor "${cursor}"`)
        }
        current = nextFile
        cursorGuard += 1
        if (cursorGuard > candidates.length + 1) {
            throw new Error('Pagination chain longer than the number of page files')
        }
    }

    // Include any page files not reachable via cursors (e.g. no cursor chain).
    for (const name of candidates) {
        if (!visited.has(name)) {
            ordered.push(name)
            await loadFile(name)
        }
    }

    return ordered.map((name, index) => ({
        source: name,
        sequence: index + 1,
        page: loaded.get(name) as LegacyCalendarPage,
    }))
}

/** Convenience loader for in-memory page arrays (tests / embedded sources). */
export function pagesFromMemory(pages: LegacyCalendarPage[]): LoadedPage[] {
    return pages.map((page, index) => ({
        source: `memory-page-${index + 1}.json`,
        sequence: index + 1,
        page,
    }))
}
