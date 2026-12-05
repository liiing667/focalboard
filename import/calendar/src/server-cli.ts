// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import path from 'node:path'

import {CalendarImportService} from './importer.ts'
import {JsonKanbanStore} from './store.ts'
import {startServer} from './httpServer.ts'
import {loadSeedFixture} from './seed.ts'

function parseArgs(argv: string[]): {stateDir: string; port: number; host: string; seedFixture?: string} {
    const args = new Map<string, string>()
    for (let i = 0; i < argv.length; i += 1) {
        const arg = argv[i]
        if (arg.startsWith('--')) {
            const key = arg.slice(2)
            const next = argv[i + 1]
            if (next !== undefined && !next.startsWith('--')) {
                args.set(key, next)
                i += 1
            } else {
                args.set(key, 'true')
            }
        }
    }
    return {
        stateDir: path.resolve(args.get('state-dir') ?? './.calendar-import-state'),
        port: Number(args.get('port') ?? process.env.PORT ?? 8099),
        host: args.get('host') ?? process.env.HOST ?? '127.0.0.1',
        seedFixture: args.get('seed-fixture') ? path.resolve(args.get('seed-fixture') as string) : undefined,
    }
}

async function main(): Promise<void> {
    const {stateDir, port, host, seedFixture} = parseArgs(process.argv.slice(2))
    const store = new JsonKanbanStore(stateDir)
    await store.init()
    if (seedFixture) {
        await loadSeedFixture(store, seedFixture)
    }
    const service = new CalendarImportService(store)
    const server = await startServer(service, port, host)
    const shutdown = (): void => {
        server.close(() => process.exit(0))
    }
    process.on('SIGINT', shutdown)
    process.on('SIGTERM', shutdown)
}

main().catch((err) => {
    // eslint-disable-next-line no-console
    console.error(err)
    process.exit(1)
})
