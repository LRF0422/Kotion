/**
 * Bundles the plugin Agent runtime host check with esbuild and runs it.
 *
 * The check imports `@kn/common` (source barrel), which uses `import.meta` and
 * browser-aware modules; a plain `tsc --module commonjs` cannot compile it and
 * Node cannot run the TS sources directly. esbuild bundles it for Node while
 * leaving the browser-only paths unexecuted, which is exactly what this check
 * needs (scripted client + fake plugin manager).
 *
 * esbuild is a devDependency of `apps/desktop`; resolving through that
 * package.json keeps this script working without adding a second dependency to
 * `@kn/core` just for a check.
 */

import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const require = createRequire(path.join(root, 'apps/desktop/package.json'))
const esbuild = require('esbuild')

const entry = path.join(root, 'packages/core/src/ai/runtime/agent-runtime-service.check.ts')
const outDir = path.join(root, 'packages/core/.tmp-check/agent-runtime-service')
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
    // `@kn/common` has browser-only guards; the check never enters them.
    define: {
        'import.meta.env': 'undefined',
    },
})

const result = spawnSync(process.execPath, [outfile], { stdio: 'inherit' })
process.exit(result.status ?? 1)