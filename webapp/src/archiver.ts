// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {IAppWindow} from './types'
import {Block} from './blocks/block'
import {Board} from './blocks/board'
import mutator from './mutator'
import {Utils} from './utils'
import {browserExportDownloadLedger} from './exportIdentity'

declare let window: IAppWindow

class Archiver {
    static async exportBoardArchive(board: Board): Promise<void> {
        await this.exportArchive(mutator.exportBoardArchive(board.id), board)
    }

    static async exportFullArchive(teamID: string): Promise<void> {
        await this.exportArchive(mutator.exportFullArchive(teamID))
    }

    private static async exportArchive(prom: Promise<Response>, board?: Board): Promise<void> {
        // TODO: don't download whole archive before presenting SaveAs dialog.
        try {
            const response = await prom
            const blob = await response.blob()
            const link = document.createElement('a')
            link.style.display = 'none'

            let fileName: string
            let allocationId: string | undefined
            if (board) {
                // The copied board ID is the rollbackable copy identity. The
                // ledger allocates a stable, collision-free round name so two
                // consecutive exports cannot be truncated onto each other.
                const allocation = browserExportDownloadLedger.allocate({
                    title: board.title || 'Untitled',
                    copyId: board.id,
                    sourceBoardId: board.id,
                })
                fileName = allocation.fileName
                allocationId = allocation.exportId
            } else {
                const date = new Date()
                fileName = `archive-${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}.boardarchive`
            }

            const file = new Blob([blob], {type: 'application/octet-stream'})
            link.href = URL.createObjectURL(file)
            link.download = fileName
            document.body.appendChild(link)		// FireFox support

            link.click()

            if (allocationId) {
                browserExportDownloadLedger.commit(allocationId)
            }

            // TODO: Review if this is needed in the future, this is to fix the problem with linux webview links
            if (window.openInNewBrowser) {
                window.openInNewBrowser(link.href)
            }

            // TODO: Remove or reuse link and revokeObjectURL to avoid memory leak
        } catch (error) {
            Utils.logError(`Archive export ERROR: ${error}`)
        }
    }

    private static async importArchiveFromFile(file: File): Promise<void> {
        const response = await mutator.importFullArchive(file)
        if (response.status !== 200) {
            Utils.log('ERROR importing archive: ' + response.text())
        }
    }

    static isValidBlock(block: Block): boolean {
        if (!block.id || !block.boardId) {
            return false
        }

        return true
    }

    static importFullArchive(onComplete?: () => void): void {
        const input = document.createElement('input')
        input.type = 'file'
        input.accept = '.boardarchive'
        input.onchange = async () => {
            const file = input.files && input.files[0]
            if (file) {
                await Archiver.importArchiveFromFile(file)
            }

            onComplete?.()
        }

        input.style.display = 'none'
        document.body.appendChild(input)
        input.click()

        // TODO: Remove or reuse input
    }
}

export {Archiver}
