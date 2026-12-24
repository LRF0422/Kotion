/**
 * The local model catalog is the only source; the old /api/v1/models server
 * fallback must not return.
 *
 * Run with: pnpm --filter @kn/common check:models
 */
import { strict as assert } from 'node:assert'
import { readFileSync } from 'node:fs'
import { fetchModels, setModelCatalogProvider } from './models'

async function main(): Promise<void> {
    const source = readFileSync('src/ai/models.ts', 'utf8')
    assert(!source.includes('authorizedFetch'), 'models must not call the server')
    assert(!source.includes('/api/knowledge-agent/api/v1/models'), 'models must not fall back to /api/v1/models')

    setModelCatalogProvider(() => [{ id: 'local-model', provider: 'local' }])
    const models = await fetchModels()
    assert.deepEqual(models.map(model => model.id), ['local-model'])

    setModelCatalogProvider(() => {
        throw new Error('local catalog failed')
    })
    assert.deepEqual(await fetchModels(), [], 'a failing local catalog is not replaced by a server call')
    setModelCatalogProvider(null)
    assert.deepEqual(await fetchModels(), [], 'an unconfigured local catalog is empty')

    console.log('model catalog checks passed')
}

void main().catch(error => {
    console.error(error)
    process.exit(1)
})
