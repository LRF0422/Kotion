/**
 * Installed-skill persistence: SQLite StorageService is authoritative, the old
 * kn_installed_skills localStorage is migrated once and removed.
 *
 * Run with: pnpm --filter @kn/common check:skill-registry
 */
import { strict as assert } from 'node:assert'
import { createMemoryStorage } from '../../storage'
import {
    StorageServiceSkillStorage,
    type InstalledSkill,
    type LegacySkillStorage,
    type SkillStorageAdapter,
} from './skill-registry'

class FakeLegacy implements LegacySkillStorage {
    readonly values = new Map<string, string>()
    getItem(key: string): string | null {
        return this.values.get(key) ?? null
    }
    removeItem(key: string): void {
        this.values.delete(key)
    }
}

const skill = (id: string): InstalledSkill => ({
    id,
    name: id,
    displayName: id,
    description: 'test skill',
    version: '1.0.0',
    requiredTools: [],
    installedAt: '2026-01-01T00:00:00.000Z',
    enabled: true,
    source: 'custom',
})

const legacyKey = 'kn_installed_skills'
const namespace = 'app.skills'
const key = 'installed'

async function main(): Promise<void> {
    // 1. Legacy localStorage migrates into StorageService once, then disappears.
    {
        const storage = createMemoryStorage()
        const legacy = new FakeLegacy()
        legacy.values.set(legacyKey, JSON.stringify([skill('skill-a')]))
        const adapter = new StorageServiceSkillStorage({ storage, legacy })
        const loaded = await adapter.load()
        assert.equal(loaded.length, 1)
        assert.equal(loaded[0].id, 'skill-a')
        const row = await storage.get<InstalledSkill[]>(namespace, key)
        assert.deepEqual(row?.value, loaded)
        assert.equal(legacy.values.has(legacyKey), false)
    }

    // 2. Save/reload and search read the host StorageService, not localStorage.
    {
        const storage = createMemoryStorage()
        const legacy = new FakeLegacy()
        const adapter = new StorageServiceSkillStorage({ storage, legacy })
        await adapter.save([skill('skill-b')])
        const reloaded = new StorageServiceSkillStorage({ storage, legacy })
        assert.deepEqual((await reloaded.load()).map(item => item.id), ['skill-b'])
        assert.equal(legacy.values.has(legacyKey), false)
    }

    // 3. A host value wins over a stale legacy copy, and the stale copy is dropped.
    {
        const storage = createMemoryStorage()
        await storage.set(namespace, key, [skill('skill-sqlite')])
        const legacy = new FakeLegacy()
        legacy.values.set(legacyKey, JSON.stringify([skill('skill-old')]))
        const adapter = new StorageServiceSkillStorage({ storage, legacy })
        const loaded = await adapter.load()
        assert.deepEqual(loaded.map(item => item.id), ['skill-sqlite'])
        assert.equal(legacy.values.has(legacyKey), false)
    }

    // 4. Empty/corrupt legacy data is cleaned up too.
    {
        const storage = createMemoryStorage()
        const empty = new FakeLegacy()
        empty.values.set(legacyKey, '[]')
        assert.deepEqual(await new StorageServiceSkillStorage({ storage, legacy: empty }).load(), [])
        assert.equal(empty.values.has(legacyKey), false)

        const corrupt = new FakeLegacy()
        corrupt.values.set(legacyKey, '{not-json')
        assert.deepEqual(await new StorageServiceSkillStorage({ storage, legacy: corrupt }).load(), [])
        assert.equal(corrupt.values.has(legacyKey), false)
    }

    // 5. clear() deletes the host row and any old key.
    {
        const storage = createMemoryStorage()
        const legacy = new FakeLegacy()
        const adapter = new StorageServiceSkillStorage({ storage, legacy })
        await adapter.save([skill('skill-c')])
        await adapter.clear()
        assert.equal(await storage.get(namespace, key), null)
        assert.equal(legacy.values.has(legacyKey), false)
    }

    // 6. Without a host StorageService the old local adapter remains the fallback.
    {
        let loaded = 0
        let saved = 0
        let cleared = 0
        const fallback: SkillStorageAdapter = {
            async load() {
                loaded += 1
                return [skill('skill-fallback')]
            },
            async save() {
                saved += 1
            },
            async clear() {
                cleared += 1
            },
        }
        const adapter = new StorageServiceSkillStorage({ storage: null, legacy: null, fallback })
        assert.deepEqual((await adapter.load()).map(item => item.id), ['skill-fallback'])
        await adapter.save([skill('skill-fallback')])
        await adapter.clear()
        assert.equal(loaded, 1)
        assert.equal(saved, 1)
        assert.equal(cleared, 1)
    }

    console.log('skill registry checks passed')
}

void main().catch(error => {
    console.error(error)
    process.exit(1)
})
