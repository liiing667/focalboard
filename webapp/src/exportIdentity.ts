// Copyright (c) 2021-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

// Shared browser-side identity allocation for board archive exports.
// The Go exportflow package uses the same naming rules for server-side
// packages, manifests and the committed download list.

export const BOARD_ARCHIVE_EXTENSION = '.boardarchive'
export const EXPORT_MANIFEST_SUFFIX = '.manifest.json'
const DOWNLOAD_LEDGER_STORAGE_KEY = 'focalboard.export-download-ledger-v1'

export type ExportAllocationStatus = 'allocated' | 'committed' | 'rolled_back'

export interface ExportDownloadRecord {
    exportId: string
    copyId: string
    sourceBoardId: string
    title: string
    slug: string
    round: number
    fileName: string
    manifestName: string
    createdAt: string
    status: ExportAllocationStatus
}

export interface AllocateExportNameInput {
    title: string
    copyId: string
    sourceBoardId?: string
    round?: number
    preferredFileName?: string
}

function createExportId(): string {
    const random = globalThis.crypto?.getRandomValues
        ? Array.from(globalThis.crypto.getRandomValues(new Uint8Array(8)))
            .map((value) => value.toString(16).padStart(2, '0'))
            .join('')
        : `${Date.now().toString(16)}${Math.random().toString(16).slice(2, 18)}`
    return `exp-${random}`
}

/**
 * Remove every path/query/reserved character. The previous implementation
 * used String.replace(string, '') which removes only the first occurrence,
 * leaving later slashes or question marks in the download name.
 */
export function sanitizeFileName(input: unknown): string {
    let value = String(input ?? 'Untitled').normalize('NFC')
    value = value.replace(/[\\/\u0000-\u001f\u007f?*:<>|"]/g, '')
    value = value.replace(/\s+/g, ' ').trim()
    value = value.replace(/^[.\s]+|[.\s]+$/g, '')

    if (!value) {
        return 'Untitled'
    }

    const stem = value.split('.')[0].toUpperCase()
    const reserved = new Set([
        'CON', 'PRN', 'AUX', 'NUL',
        'COM1', 'COM2', 'COM3', 'COM4', 'COM5', 'COM6', 'COM7', 'COM8', 'COM9',
        'LPT1', 'LPT2', 'LPT3', 'LPT4', 'LPT5', 'LPT6', 'LPT7', 'LPT8', 'LPT9',
    ])
    if (reserved.has(stem)) {
        value += '_'
    }

    const codePoints = Array.from(value)
    if (codePoints.length > 120) {
        value = codePoints.slice(0, 120).join('').replace(/[.\s]+$/g, '')
    }
    return value || 'Untitled'
}

/** Convert an operator title into a readable, path-safe filename stem. */
export function slugifyTitle(input: unknown): string {
    const title = String(input ?? '').trim()
    if (!title) {
        return 'activity-board'
    }
    let slug = title.normalize('NFC')
        .replace(/[\\/?*:<>|"]/g, '-')
        .replace(/[\t\n\r]+/g, '-')
        .replace(/\s+/g, '-')
        .replace(/-{2,}/g, '-')
        .replace(/^[-._\s]+|[-._\s]+$/g, '')
    slug = sanitizeFileName(slug)
    return slug || 'activity-board'
}

export function safeIdentityPart(input: unknown): string {
    const value = String(input ?? '').trim()
    const safe = Array.from(value).map((character) => {
        if (/[A-Za-z0-9_-]/.test(character) || character.codePointAt(0)! >= 0x80) {
            return character
        }
        return '_'
    }).join('')
        .replace(/^[_.\-]+|[_.\-]+$/g, '')
        .slice(0, 48)
    return safe || 'copy'
}

export function buildArchiveFileName(input: Pick<AllocateExportNameInput, 'title' | 'copyId' | 'round'>): string {
    const slug = slugifyTitle(input.title)
    const copyId = safeIdentityPart(input.copyId)
    const round = Number.isFinite(input.round as number) && (input.round as number) > 0
        ? String(input.round).padStart(4, '0')
        : ''
    const roundPart = round ? `__round-${round}` : ''
    return `${slug}__copy-${copyId}${roundPart}${BOARD_ARCHIVE_EXTENSION}`
}

export function manifestFileName(packageFileName: string): string {
    return `${packageFileName}${EXPORT_MANIFEST_SUFFIX}`
}

export function pathBaseName(name: string): string {
    const parts = name.split(/[\\/]/)
    return parts[parts.length - 1] || name
}

/** Parse a Content-Disposition filename and always return a basename. */
export function parseContentDispositionFileName(header: string | null | undefined): string | null {
    if (!header) {
        return null
    }
    const extended = /filename\*\s*=\s*[^']*'[^']*'([^;]+)/i.exec(header)
    if (extended) {
        try {
            return pathBaseName(decodeURIComponent(extended[1].trim()))
        } catch {
            // Fall through to the ordinary filename parameter.
        }
    }
    const quoted = /filename\s*=\s*"([^"]*)"/i.exec(header)
    if (quoted) {
        return pathBaseName(quoted[1])
    }
    const plain = /filename\s*=\s*([^;]+)/i.exec(header)
    if (plain) {
        return pathBaseName(plain[1].trim().replace(/^"|"$/g, ''))
    }
    return null
}

function getExtension(fileName: string): string {
    const index = fileName.lastIndexOf('.')
    return index >= 0 ? fileName.slice(index) : ''
}

/**
 * In-memory/browser download ledger. Allocation and commitment are separate
 * so a failed click/download can roll the tentative identity back.
 */
export class ExportDownloadLedger {
    private records: ExportDownloadRecord[]

    constructor(records: ExportDownloadRecord[] = []) {
        this.records = records.map((record) => ({...record}))
    }

    static load(): ExportDownloadLedger {
        try {
            const raw = globalThis.localStorage?.getItem(DOWNLOAD_LEDGER_STORAGE_KEY)
            if (raw) {
                const parsed = JSON.parse(raw) as ExportDownloadRecord[]
                if (Array.isArray(parsed)) {
                    return new ExportDownloadLedger(parsed)
                }
            }
        } catch {
            // Storage can be unavailable in private mode or non-browser tests.
        }
        return new ExportDownloadLedger()
    }

    list(): ExportDownloadRecord[] {
        return this.records.map((record) => ({...record}))
    }

    committed(): ExportDownloadRecord[] {
        return this.records.filter((record) => record.status === 'committed').map((record) => ({...record}))
    }

    allocate(input: AllocateExportNameInput): ExportDownloadRecord {
        const copyId = safeIdentityPart(input.copyId || input.sourceBoardId || 'copy')
        const sameCopyCount = this.records.filter((record) => record.copyId === copyId).length
        const round = input.round && input.round > 0 ? input.round : sameCopyCount + 1
        const preferred = input.preferredFileName ? sanitizeFileName(pathBaseName(input.preferredFileName)) : ''
        const desired = preferred && preferred !== 'Untitled'
            ? preferred.endsWith(BOARD_ARCHIVE_EXTENSION)
                ? preferred
                : `${preferred}${BOARD_ARCHIVE_EXTENSION}`
            : buildArchiveFileName({title: input.title, copyId, round})
        const fileName = this.uniqueFileName(desired)
        const record: ExportDownloadRecord = {
            exportId: createExportId(),
            copyId,
            sourceBoardId: String(input.sourceBoardId || input.copyId || ''),
            title: String(input.title || 'Untitled'),
            slug: slugifyTitle(input.title),
            round,
            fileName,
            manifestName: manifestFileName(fileName),
            createdAt: new Date().toISOString(),
            status: 'allocated',
        }
        this.records.push(record)
        this.save()
        return {...record}
    }

    commit(exportId: string): ExportDownloadRecord | undefined {
        const record = this.records.find((item) => item.exportId === exportId)
        if (record) {
            record.status = 'committed'
            this.save()
            return {...record}
        }
        return undefined
    }

    rollback(exportId: string): boolean {
        const index = this.records.findIndex((item) => item.exportId === exportId)
        if (index < 0) {
            return false
        }
        this.records.splice(index, 1)
        this.save()
        return true
    }

    private uniqueFileName(desired: string): string {
        const occupied = new Set(this.records.map((record) => record.fileName))
        if (!occupied.has(desired)) {
            return desired
        }
        const extension = getExtension(desired)
        const base = extension ? desired.slice(0, desired.length - extension.length) : desired
        let attempt = 1
        while (occupied.has(`${base}-${attempt}${extension}`)) {
            attempt += 1
        }
        return `${base}-${attempt}${extension}`
    }

    private save(): void {
        try {
            globalThis.localStorage?.setItem(DOWNLOAD_LEDGER_STORAGE_KEY, JSON.stringify(this.records))
        } catch {
            // The in-memory ledger still protects the current page session.
        }
    }
}

export const browserExportDownloadLedger: ExportDownloadLedger = ExportDownloadLedger.load()
