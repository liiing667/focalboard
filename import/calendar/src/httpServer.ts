// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import http from 'node:http'
import type {AddressInfo} from 'node:net'

import {CalendarImportService, BatchNotFoundError} from './importer.ts'
import {renderRecoveryPage} from './recoveryPage.ts'
import {buildCalendarMonth, queryTableView} from './views.ts'
import type {SubmitBatchInput} from './types.ts'

export interface RouteRequest {
    method: string
    pathname: string
    searchParams: URLSearchParams
    body?: unknown
}

export interface RouteResponse {
    status: number
    contentType: string
    body: string
}

function jsonResponse(status: number, payload: unknown): RouteResponse {
    return {status, contentType: 'application/json; charset=utf-8', body: JSON.stringify(payload, null, 2)}
}

function reportStatus(reportStatus: string): number {
    if (reportStatus === 'completed') {
        return 200
    }
    if (reportStatus === 'failed_validation') {
        return 422
    }
    if (reportStatus === 'failed_source_read') {
        return 400
    }
    if (reportStatus === 'failed_commit') {
        return 500
    }
    return 202
}

/**
 * Framework-free router. Calling this directly with a synthetic request lets
 * the full HTTP surface (including the recovery page) be verified in
 * sandboxes where socket listen() is blocked; `createNodeHandler` adapts it
 * to a real node:http server for `scripts/reproduce-live.sh`.
 */
export async function handleRoute(service: CalendarImportService, req: RouteRequest): Promise<RouteResponse> {
    const {method, pathname, searchParams} = req

    if (method === 'GET' && pathname === '/api/health') {
        return jsonResponse(200, {ok: true, service: 'focalboard-calendar-import'})
    }

    if (method === 'GET' && pathname === '/recovery') {
        const batches = await service.listReports()
        return {status: 200, contentType: 'text/html; charset=utf-8', body: renderRecoveryPage(batches)}
    }

    if (method === 'GET' && pathname === '/') {
        return {
            status: 302,
            contentType: 'text/plain; charset=utf-8',
            body: 'Redirecting to /recovery',
        }
    }

    if (method === 'POST' && pathname === '/api/calendar-imports/batches') {
        const input = (req.body ?? {}) as SubmitBatchInput
        if (!input.sourceDir || !input.boardId) {
            return jsonResponse(400, {error: 'sourceDir and boardId are required'})
        }
        const report = await service.submitBatch(input)
        return jsonResponse(reportStatus(report.status), report)
    }

    if (method === 'GET' && pathname === '/api/calendar-imports/batches') {
        const batches = await service.listReports()
        return jsonResponse(200, {batches})
    }

    const batchMatch = /^\/api\/calendar-imports\/batches\/([^/]+)$/.exec(pathname)
    if (batchMatch && method === 'GET') {
        const batchId = decodeURIComponent(batchMatch[1])
        try {
            return jsonResponse(200, await service.getReport(batchId))
        } catch (err) {
            if (err instanceof BatchNotFoundError) {
                return jsonResponse(404, {error: err.message})
            }
            throw err
        }
    }

    const retryMatch = /^\/api\/calendar-imports\/batches\/([^/]+)\/retry$/.exec(pathname)
    if (retryMatch && method === 'POST') {
        const batchId = decodeURIComponent(retryMatch[1])
        const body = (req.body ?? {}) as {fault?: SubmitBatchInput['fault'] | null}
        try {
            const report = await service.retryBatch(batchId, {fault: body.fault ?? null})
            return jsonResponse(reportStatus(report.status), report)
        } catch (err) {
            if (err instanceof BatchNotFoundError) {
                return jsonResponse(404, {error: err.message})
            }
            throw err
        }
    }

    const cardsMatch = /^\/api\/boards\/([^/]+)\/cards$/.exec(pathname)
    if (cardsMatch && method === 'GET') {
        const boardId = decodeURIComponent(cardsMatch[1])
        const board = service.store.getBoard(boardId)
        if (!board) {
            return jsonResponse(404, {error: `board not found: ${boardId}`})
        }
        return jsonResponse(200, {boardId, cards: board.cards})
    }

    const calendarMatch = /^\/api\/boards\/([^/]+)\/views\/calendar$/.exec(pathname)
    if (calendarMatch && method === 'GET') {
        const boardId = decodeURIComponent(calendarMatch[1])
        const month = searchParams.get('month') ?? new Date().toISOString().slice(0, 7)
        const tz = searchParams.get('tz') ?? undefined
        const propertyId = searchParams.get('propertyId') ?? undefined
        const resolvedTz = tz || new Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
        const view = buildCalendarMonth(service.store.getState(), boardId, month, resolvedTz, propertyId)
        return jsonResponse(200, view)
    }

    const tableMatch = /^\/api\/boards\/([^/]+)\/views\/table$/.exec(pathname)
    if (tableMatch && method === 'GET') {
        const boardId = decodeURIComponent(tableMatch[1])
        const propertyId = searchParams.get('propertyId') || 'prop_due_date'
        const tz = searchParams.get('tz') ?? undefined
        const condition = (searchParams.get('condition') ?? 'is') as 'is' | 'isSet' | 'isNotSet' | 'isBefore' | 'isAfter'
        const day = searchParams.get('day') ?? undefined
        // Resolve runtime timezone when the caller did not pass one.
        const resolvedTz = tz || new Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
        const cards = queryTableView(service.store.getState(), boardId, propertyId, resolvedTz, {condition, day})
        return jsonResponse(200, {boardId, propertyId, accountTimeZone: resolvedTz, condition, day, cards})
    }

    return jsonResponse(404, {error: `Unknown route: ${method} ${pathname}`})
}

/** Adapt `handleRoute` to a real Node HTTP server. */
export function createNodeHandler(service: CalendarImportService) {
    return (req: http.IncomingMessage, res: http.ServerResponse): void => {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1')
        const chunks: Buffer[] = []
        req.on('data', (chunk: Buffer) => chunks.push(chunk))
        req.on('end', async () => {
            let body: unknown
            const raw = Buffer.concat(chunks).toString('utf8')
            if (raw) {
                try {
                    body = JSON.parse(raw)
                } catch {
                    body = raw
                }
            }
            try {
                const response = await handleRoute(service, {
                    method: req.method ?? 'GET',
                    pathname: url.pathname,
                    searchParams: url.searchParams,
                    body,
                })
                res.writeHead(response.status, {'content-type': response.contentType})
                res.end(response.body)
            } catch (err) {
                res.writeHead(500, {'content-type': 'application/json; charset=utf-8'})
                res.end(JSON.stringify({error: (err as Error).message}))
            }
        })
        req.on('error', () => {
            res.writeHead(400, {'content-type': 'application/json; charset=utf-8'})
            res.end(JSON.stringify({error: 'bad request'}))
        })
    }
}

export function startServer(service: CalendarImportService, port = 8099, host = '127.0.0.1'): Promise<http.Server> {
    const server = http.createServer(createNodeHandler(service))
    return new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen(port, host, () => {
            const address = server.address() as AddressInfo
            // eslint-disable-next-line no-console
            console.log(`calendar import recovery server listening on http://${host}:${address.port}/recovery`)
            resolve(server)
        })
    })
}
