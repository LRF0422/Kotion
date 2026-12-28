/**
 * Bundles and runs the image-attachments safety check.
 *
 * `image-attachments` imports the auth/session chain (`import.meta.env`), so a
 * plain tsc CJS compile cannot run it. esbuild (a devDependency of
 * apps/desktop, same as check-agent-runtime-service.mjs) bundles it for Node
 * while the check stubs fetch/FileReader.
 */

import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const require = createRequire(path.join(root, 'apps/desktop/package.json'))
const esbuild = require('esbuild')

const entry = path.join(root, 'packages/common/src/ai/image/image-attachments.check.ts')
const outDir = path.join(root, 'packages/common/.tmp-check/image-attachments')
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
    define: {
        'import.meta.env': 'undefined',
    },
})

const result = spawnSync(process.execPath, [outfile], { stdio: 'inherit' })
process.exit(result.status ?? 1)
