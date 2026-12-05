// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

/**
 * Bundle the REAL patched webapp `CardFilter` (and its zero-dependency
 * `calendarDate` helper) into a standalone ESM file so the cross-month
 * verification driver can run the actual product filter code in this offline
 * sandbox (the webapp's full npm dependency tree is not installed).
 *
 * `react-day-picker` (only `DateUtils.isDate`) and the heavy `src/utils.ts`
 * (only `Utils.assert`/`assertFailure` used by the filter closure) are
 * replaced with minimal faithful stubs via an esbuild plugin.
 *
 * Usage: node bundle-webapp-filter.mjs
 *   CAL_REPO_ROOT=/path/to/repo CAL_BUNDLE_DIR=/out/dir node ...
 */
import {pathToFileURL} from 'node:url'
import path from 'node:path'
import fs from 'node:fs'

const repoRoot = process.env.CAL_REPO_ROOT || path.resolve(import.meta.dirname, '../../..')
const outDir = process.env.CAL_BUNDLE_DIR || path.join(repoRoot, 'artifacts', 'calendar-import-verification', 'bundle')
fs.mkdirSync(outDir, {recursive: true})

async function loadEsbuild() {
    try {
        return await import('esbuild')
    } catch {
        // Fall back to a toolchain install present in the shared feedback home.
        const candidates = [
            '/home/liiing/feedback/uidreczz28hSgU1LQ21/node_modules/esbuild/lib/main.js',
            '/home/liiing/feedback/uid37525/node_modules/esbuild/lib/main.js',
        ]
        for (const candidate of candidates) {
            if (fs.existsSync(candidate)) {
                return await import(pathToFileURL(candidate).href)
            }
        }
        return undefined
    }
}

const stubsPlugin = {
    name: 'focalboard-filter-stubs',
    setup(buildCtx) {
        buildCtx.onResolve({filter: /^react-day-picker$/}, () => ({
            path: 'react-day-picker-stub',
            namespace: 'calendar-stub',
        }))
        buildCtx.onResolve({filter: /^(?:\.\.?\/)+utils$/}, (args) => {
            if (args.importer.includes(`${path.sep}webapp${path.sep}src${path.sep}`)) {
                return {path: 'utils-stub', namespace: 'calendar-stub'}
            }
            return undefined
        })
        buildCtx.onLoad({filter: /.*/, namespace: 'calendar-stub'}, (loadArgs) => {
            if (loadArgs.path === 'react-day-picker-stub') {
                return {
                    loader: 'js',
                    contents: `export const DateUtils = {
  isDate: (value) => value instanceof Date && !Number.isNaN(value.getTime()),
};`,
                }
            }
            if (loadArgs.path === 'utils-stub') {
                return {
                    loader: 'js',
                    contents: `export class Utils {
  static assert(condition, message) { if (!condition) { throw new Error('Assert failed: ' + message); } }
  static assertFailure(message) { throw new Error('Assert failure: ' + message); }
}
export default Utils;`,
                }
            }
            return undefined
        })
    },
}

const esbuild = await loadEsbuild()
const outfile = path.join(outDir, 'webapp-cardfilter.mjs')
if (!esbuild) {
    if (fs.existsSync(outfile)) {
        console.log(`esbuild unavailable; reusing existing bundle ${outfile}`)
        process.exit(0)
    }
    throw new Error('esbuild could not be resolved and no existing bundle is present. Install dev dependencies or set NODE_PATH to a node_modules containing esbuild.')
}
await esbuild.build({
    entryPoints: [path.join(repoRoot, 'webapp', 'src', 'cardFilter.ts')],
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node22',
    outfile,
    plugins: [stubsPlugin],
    logLevel: 'info',
    legalComments: 'none',
})

const stats = fs.statSync(outfile)
console.log(`bundled real webapp CardFilter -> ${outfile} (${stats.size} bytes)`)
