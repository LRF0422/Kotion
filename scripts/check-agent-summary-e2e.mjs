/**
 * Bundles and runs the end-to-end local summary check via esbuild.
 */
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const require = createRequire(path.join(root, 'apps/desktop/package.json'))
const esbuild = require('esbuild')

const entry = path.join(root, 'packages/core/src/ai/host/hosted-agent-summary.check.ts')
const outDir = path.join(root, 'packages/core/.tmp-check/agent-summary-e2e')
const outfile = path.join(outDir, 'check.cjs')

mkdirSync(outDir, { recursive: true })
await esbuild.build({
    entryPoints: [entry],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node18',
    outfile,
    logLevel: 'error',
    define: { 'import.meta.env': 'undefined' },
})
const result = spawnSync(process.execPath, [outfile], { stdio: 'inherit' })
process.exit(result.status ?? 1)
