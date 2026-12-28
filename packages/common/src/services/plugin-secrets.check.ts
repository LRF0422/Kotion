/**
 * Runtime checks for the plugin-credential redaction layer.
 *
 * Run with: pnpm --filter @kn/common check:plugin-secrets
 */

import {
    SECRET_MASK,
    clearCachedPluginSecrets,
    containsPlaintextSecret,
    detectSecretFields,
    extractSecretValues,
    hasSecretValue,
    isSecretFieldName,
    isSecretMask,
    maskSecretForDisplay,
    redactSecretFields,
    resolveSecretFields,
} from './plugin-secrets'
import {
    LocalPluginConfigStorage,
    PluginConfigData,
    PluginConfigStore,
    PluginConfigStorageAdapter,
} from './plugin-config-service'
import { StorageServicePluginConfigStorage } from './plugin-config-storage'
import { createMemoryStorage } from '../storage'
import type { DesktopSecretMutationResult, SecretBridge } from '../core/desktop/secrets'

let pass = 0
let fail = 0

function check(name: string, condition: boolean, actual?: unknown): void {
    if (condition) {
        pass += 1
        console.log('  ok   ' + name)
    } else {
        fail += 1
        console.log('  FAIL ' + name + (actual === undefined ? '' : '  -> ' + JSON.stringify(actual)))
    }
}

// ─── Field detection ─────────────────────────────────────────

console.log('\nSecret field detection')

const realSecrets = [
    'apiKey',
    'api_key',
    'API-KEY',
    'personalAccessToken',
    'accessSecret',
    'access_secret',
    'clientSecret',
    'password',
    'refreshToken',
    'authorization',
    'cookie',
    'privateKey',
]
for (const name of realSecrets) {
    check(`flags ${name}`, isSecretFieldName(name))
}

const nonSecrets = [
    'maxTokens',
    'cacheTTLMinutes',
    'defaultSearchCount',
    'enableCache',
    'baseUrl',
    'defaultRepo',
    'defaultOwner',
    'releaseTagPrefix',
    'tokenCount',
    'cookiesEnabled',
    'apiEndpoint',
    'maxTokenBudget',
]
for (const name of nonSecrets) {
    check(`leaves ${name} alone`, !isSecretFieldName(name), name)
}

check(
    'detects the real AI settings config',
    JSON.stringify(detectSecretFields({
        apiEndpoint: '',
        apiKey: 'sk-live',
        imageApiEndpoint: '',
        enableAutoComplete: true,
        maxTokens: '2048',
    })) === JSON.stringify(['apiKey']),
    detectSecretFields({ apiKey: 'x', maxTokens: '1' }),
)

check(
    'detects the real GitHub settings config',
    JSON.stringify(detectSecretFields({
        personalAccessToken: 'ghp_x',
        defaultOwner: 'acme',
        cacheTTLMinutes: 5,
        autoRefreshEnabled: true,
    })) === JSON.stringify(['personalAccessToken']),
)

// ─── Redaction ───────────────────────────────────────────────

console.log('\nRedaction')

const { redacted, secrets } = redactSecretFields(
    { apiKey: 'sk-live-123456', apiEndpoint: 'https://x', maxTokens: '2048' },
    ['apiKey'],
)
check('masks the credential', redacted.apiKey === SECRET_MASK, redacted.apiKey)
check('keeps non-secret fields', redacted.apiEndpoint === 'https://x' && redacted.maxTokens === '2048')
check('lifts the plaintext out', secrets.apiKey === 'sk-live-123456')

const alreadyMasked = redactSecretFields({ apiKey: SECRET_MASK }, ['apiKey'])
check('keeps an existing mask', alreadyMasked.redacted.apiKey === SECRET_MASK)
check('does not treat a mask as a value', Object.keys(alreadyMasked.secrets).length === 0)

const empty = redactSecretFields({ apiKey: '' }, ['apiKey'])
check('does not turn "unset" into "configured"', empty.redacted.apiKey === '')

check('hasSecretValue rejects masks', !hasSecretValue(SECRET_MASK) && !hasSecretValue('') && !hasSecretValue(null))
check('hasSecretValue accepts a credential', hasSecretValue('ghp_x'))
check('isSecretMask is exact', isSecretMask(SECRET_MASK) && !isSecretMask('sk-' + SECRET_MASK))

check(
    'extractSecretValues skips masks',
    JSON.stringify(extractSecretValues({ apiKey: SECRET_MASK, token: 't' }, ['apiKey', 'token'])) ===
        JSON.stringify({ token: 't' }),
)
check(
    'containsPlaintextSecret is false for a fully masked config',
    !containsPlaintextSecret({ apiKey: SECRET_MASK, token: '' }),
)
check('containsPlaintextSecret is true for a legacy config', containsPlaintextSecret({ apiKey: 'sk-live' }))

check(
    'a plugin declaration is unioned with the heuristic',
    JSON.stringify(resolveSecretFields({ weirdField: 'x', apiKey: 'y' }, ['weirdField']).sort()) ===
        JSON.stringify(['apiKey', 'weirdField']),
)

console.log('\nDisplay mask')
check('keeps only a short tail', maskSecretForDisplay('ghp_abcdef123456') === '••••••3456', maskSecretForDisplay('ghp_abcdef123456'))
check('never reveals a short secret', maskSecretForDisplay('abc') === '•••')

// ─── localStorage adapter ────────────────────────────────────

console.log('\nlocalStorage adapter never persists a credential')

const STORAGE_KEY = 'kn_plugin_configs_check'
const local = new LocalPluginConfigStorage(STORAGE_KEY)

async function testLocalAdapter(): Promise<void> {
    await local.save('github-settings', {
        personalAccessToken: 'ghp_super_secret',
        defaultOwner: 'acme',
    })
    const raw = localStorage.getItem(STORAGE_KEY) ?? ''
    check('raw localStorage has no credential', !raw.includes('ghp_super_secret'), raw)
    check('raw localStorage holds the mask', raw.includes(SECRET_MASK))

    const loaded = await local.load('github-settings')
    check('loading returns the masked value', loaded?.personalAccessToken === SECRET_MASK)
    check('loading keeps non-secret fields', loaded?.defaultOwner === 'acme')

    // An explicitly redacted projection always wins over the heuristic.
    await local.save('ai-settings', { apiKey: 'sk-x', note: 'keep' }, { apiKey: SECRET_MASK, note: 'keep' })
    const ai = await local.load('ai-settings')
    check('honours the caller-supplied projection', ai?.apiKey === SECRET_MASK && ai?.note === 'keep')

    await local.remove('github-settings')
    check('removing a plugin deletes its local config', (await local.load('github-settings')) === null)
}

// ─── Store: save / reveal / migrate ──────────────────────────

interface FakeAdapter extends PluginConfigStorageAdapter {
    apiSaves: Array<{ pluginKey: string; config: PluginConfigData }>
    localWrites: Array<{ pluginKey: string; config: PluginConfigData }>
    revealed: number
    revealValue: PluginConfigData | null
    failDurableWrite: boolean
}

function createFakeAdapter(seedLocal: Record<string, PluginConfigData> = {}): FakeAdapter {
    const localCopy: Record<string, PluginConfigData> = { ...seedLocal }
    const adapter: FakeAdapter = {
        apiSaves: [],
        localWrites: [],
        revealed: 0,
        revealValue: null,
        failDurableWrite: false,
        async load(pluginKey) {
            return localCopy[pluginKey] ?? null
        },
        async loadAll() {
            return { ...localCopy }
        },
        async save(pluginKey, config, redacted) {
            adapter.apiSaves.push({ pluginKey, config })
            localCopy[pluginKey] = redacted ?? config
        },
        async migratePlaintextSecret(pluginKey, config, redacted) {
            if (adapter.failDurableWrite) throw new Error('offline')
            adapter.apiSaves.push({ pluginKey, config })
            localCopy[pluginKey] = redacted
        },
        async reveal(pluginKey) {
            adapter.revealed += 1
            return adapter.revealValue
        },
    }
    return adapter
}

async function testStore(): Promise<void> {
    console.log('\nStore redacts on save and reveals on demand')

    PluginConfigStore.resetInstance()
    clearCachedPluginSecrets()
    const adapter = createFakeAdapter()
    const store = PluginConfigStore.getInstance(adapter)
    store.registerSecretFields('github-settings', ['personalAccessToken'])

    await store.saveConfig('github-settings', {
        personalAccessToken: 'ghp_live',
        defaultOwner: 'acme',
    })

    check('the durable write receives the plaintext', adapter.apiSaves[0].config.personalAccessToken === 'ghp_live')
    check(
        'getConfig only ever exposes the mask',
        (await store.getConfig('github-settings'))?.personalAccessToken === SECRET_MASK,
    )
    check('getSecret returns the in-memory credential', (await store.getSecret('github-settings', 'personalAccessToken')) === 'ghp_live')

    // A fresh store (cold memory) must fetch the credential from the server.
    PluginConfigStore.resetInstance()
    clearCachedPluginSecrets()
    const coldAdapter = createFakeAdapter({ 'github-settings': { personalAccessToken: SECRET_MASK, defaultOwner: 'acme' } })
    coldAdapter.revealValue = { personalAccessToken: 'ghp_server_side' }
    const coldStore = PluginConfigStore.getInstance(coldAdapter)
    coldStore.registerSecretFields('github-settings', ['personalAccessToken'])
    await coldStore.initialize()

    check('a cold read does not call reveal eagerly', coldAdapter.revealed === 0)
    check('getSecret falls back to the server', (await coldStore.getSecret('github-settings', 'personalAccessToken')) === 'ghp_server_side')
    check('reveal is called exactly once', coldAdapter.revealed === 1)
    check('the credential is now cached', (await coldStore.getSecret('github-settings', 'personalAccessToken')) === 'ghp_server_side')
    check('reveal is not repeated', coldAdapter.revealed === 1)

    // ── Legacy plaintext migration ──
    console.log('\nLegacy plaintext is migrated transparently')

    PluginConfigStore.resetInstance()
    clearCachedPluginSecrets()
    const legacyAdapter = createFakeAdapter({
        'github-settings': { personalAccessToken: 'ghp_legacy', defaultOwner: 'acme' },
    })
    const legacyStore = PluginConfigStore.getInstance(legacyAdapter)
    legacyStore.registerSecretFields('github-settings', ['personalAccessToken'])
    await legacyStore.initialize()

    check('the legacy credential is pushed to the server', legacyAdapter.apiSaves[0].config.personalAccessToken === 'ghp_legacy')
    check('the local copy is rewritten masked', legacyAdapter.localWrites.length === 0 && (await legacyAdapter.load('github-settings'))?.personalAccessToken === SECRET_MASK)
    check('the cached config is masked', (await legacyStore.getConfig('github-settings'))?.personalAccessToken === SECRET_MASK)
    check('the credential survives in memory', (await legacyStore.getSecret('github-settings', 'personalAccessToken')) === 'ghp_legacy')

    // A failed durable write must not destroy the credential.
    PluginConfigStore.resetInstance()
    clearCachedPluginSecrets()
    const offlineAdapter = createFakeAdapter({
        'github-settings': { personalAccessToken: 'ghp_offline', defaultOwner: 'acme' },
    })
    offlineAdapter.failDurableWrite = true
    const offlineStore = PluginConfigStore.getInstance(offlineAdapter)
    offlineStore.registerSecretFields('github-settings', ['personalAccessToken'])
    await offlineStore.initialize()

    check(
        'a failed migration leaves the legacy copy untouched',
        (await offlineAdapter.load('github-settings'))?.personalAccessToken === 'ghp_offline',
    )
    check('the credential still works in memory', (await offlineStore.getSecret('github-settings', 'personalAccessToken')) === 'ghp_offline')

    // Clearing for logout.
    clearCachedPluginSecrets()
    check('logout drops the in-memory credential', (await offlineStore.getSecret('github-settings', 'personalAccessToken')) === '')

    // Clearing a credential must not leave the old value in the memory cache.
    console.log('\nClearing a credential drops the cached value')

    PluginConfigStore.resetInstance()
    clearCachedPluginSecrets()
    const clearAdapter = createFakeAdapter({ 'github-settings': { personalAccessToken: SECRET_MASK } })
    clearAdapter.revealValue = { personalAccessToken: 'ghp_to_be_cleared' }
    const clearStore = PluginConfigStore.getInstance(clearAdapter)
    clearStore.registerSecretFields('github-settings', ['personalAccessToken'])
    await clearStore.initialize()

    check(
        'the credential is revealed first',
        (await clearStore.getSecret('github-settings', 'personalAccessToken')) === 'ghp_to_be_cleared',
    )

    await clearStore.saveConfig('github-settings', {
        personalAccessToken: '',
        defaultOwner: 'acme',
    })
    // The server no longer holds the credential, so a fresh reveal returns nothing.
    clearAdapter.revealValue = null
    const revealsBefore = clearAdapter.revealed
    check(
        'the cleared credential is no longer served from memory',
        (await clearStore.getSecret('github-settings', 'personalAccessToken')) === '',
    )
    check(
        'the cleared value had to be re-fetched from the server',
        clearAdapter.revealed === revealsBefore + 1,
    )

    // A masked (untouched) credential must survive a save.
    const keepAdapter = createFakeAdapter({ 'github-settings': { personalAccessToken: SECRET_MASK } })
    keepAdapter.revealValue = { personalAccessToken: 'ghp_kept' }
    PluginConfigStore.resetInstance()
    clearCachedPluginSecrets()
    const keepStore = PluginConfigStore.getInstance(keepAdapter)
    keepStore.registerSecretFields('github-settings', ['personalAccessToken'])
    await keepStore.initialize()
    await keepStore.getSecret('github-settings', 'personalAccessToken')
    await keepStore.saveConfig('github-settings', {
        personalAccessToken: SECRET_MASK,
        defaultOwner: 'acme',
    })
    check(
        'an echoed mask keeps the credential in memory',
        (await keepStore.getSecret('github-settings', 'personalAccessToken')) === 'ghp_kept',
    )
}

function createMemorySecretBridge(options: {
    available?: boolean
    probeError?: Error
    setResult?: DesktopSecretMutationResult
    removeResult?: DesktopSecretMutationResult
    removeError?: Error
} = {}): SecretBridge & {
    values: Map<string, string>
    calls: { available: number; set: number; remove: number }
} {
    const available = options.available !== false
    const values = new Map<string, string>()
    const calls = { available: 0, set: 0, remove: 0 }
    const id = (namespace: string, key: string) => `${namespace}\u0000${key}`
    const metadata = (key: string, value: string) => ({
        key,
        size: value.length,
        createdAt: 0,
        updatedAt: 0,
    })
    return {
        values,
        calls,
        async available() {
            calls.available += 1
            if (options.probeError) throw options.probeError
            return available
        },
        async set({ namespace, key, value }) {
            calls.set += 1
            if (options.setResult) return options.setResult
            if (!available) {
                return { ok: false, code: 'SECRET_NO_KEYCHAIN', error: 'no keychain' }
            }
            values.set(id(namespace, key), value)
            return { ok: true, metadata: metadata(key, value) }
        },
        async get({ namespace, key }) {
            const value = values.get(id(namespace, key))
            return value === undefined
                ? null
                : { ...metadata(key, value), value }
        },
        async has({ namespace, key }) {
            return values.has(id(namespace, key))
        },
        async list({ namespace }) {
            const prefix = `${namespace}\u0000`
            return [...values.entries()]
                .filter(([key]) => key.startsWith(prefix))
                .map(([key, value]) => metadata(key.slice(prefix.length), value))
        },
        async remove({ namespace, key }) {
            calls.remove += 1
            if (options.removeError) throw options.removeError
            if (options.removeResult) return options.removeResult
            values.delete(id(namespace, key))
            return { ok: true }
        },
        async clear({ namespace }) {
            const prefix = `${namespace}\u0000`
            let removed = 0
            for (const key of [...values.keys()]) {
                if (key.startsWith(prefix)) {
                    values.delete(key)
                    removed += 1
                }
            }
            return removed
        },
        async namespaces() {
            const counts = new Map<string, number>()
            for (const key of values.keys()) {
                const namespace = key.split('\u0000')[0]
                counts.set(namespace, (counts.get(namespace) ?? 0) + 1)
            }
            return [...counts.entries()].map(([namespace, count]) => ({ namespace, count }))
        },
    }
}

async function testStorageServiceAdapter(): Promise<void> {
    console.log('\nPlugin configs persist in StorageService with encrypted secrets')

    const storage = createMemoryStorage()
    const secrets = createMemorySecretBridge()
    const adapter = new StorageServicePluginConfigStorage(storage, secrets)
    PluginConfigStore.resetInstance()
    clearCachedPluginSecrets()
    const store = PluginConfigStore.getInstance(adapter)
    store.registerSecretFields('github-settings', ['personalAccessToken'])
    await store.saveConfig('github-settings', {
        personalAccessToken: 'ghp_sqlite',
        defaultOwner: 'acme',
    })

    const rows = await storage.list({ namespace: 'app.plugin-config', limit: 100 })
    check('the plugin config row is written to StorageService', rows.entries.length === 1)
    const stored = rows.entries[0]?.value as { config?: Record<string, unknown> } | undefined
    check(
        'the config row stores only the mask',
        stored?.config?.personalAccessToken === SECRET_MASK
            && !JSON.stringify(stored).includes('ghp_sqlite'),
    )
    check(
        'the credential is held by the encrypted secret bridge',
        secrets.values.size === 1
            && [...secrets.values.values()].some((value) => value.includes('ghp_sqlite')),
    )

    PluginConfigStore.resetInstance()
    clearCachedPluginSecrets()
    const coldStore = PluginConfigStore.getInstance(adapter)
    coldStore.registerSecretFields('github-settings', ['personalAccessToken'])
    await coldStore.initialize()
    check(
        'a cold store loads the redacted config from StorageService',
        (await coldStore.getConfig('github-settings'))?.personalAccessToken === SECRET_MASK,
    )
    check(
        'a cold store reveals the credential from the secret bridge',
        (await coldStore.getSecret('github-settings', 'personalAccessToken')) === 'ghp_sqlite',
    )

    await coldStore.saveConfig('github-settings', {
        personalAccessToken: SECRET_MASK,
        defaultOwner: 'acme',
    })
    check(
        'an echoed mask keeps the stored credential',
        (await adapter.reveal('github-settings'))?.personalAccessToken === 'ghp_sqlite',
    )

    await coldStore.saveConfig('github-settings', {
        personalAccessToken: '',
        defaultOwner: 'acme',
    })
    check(
        'clearing a field removes its encrypted credential',
        (await adapter.reveal('github-settings')) === null,
    )
    check(
        'the cleared config row remains readable',
        (await adapter.load('github-settings'))?.personalAccessToken === '',
    )

    await coldStore.saveConfig('github-settings', {
        personalAccessToken: 'ghp_remove',
        defaultOwner: 'acme',
    })
    await coldStore.removeConfig('github-settings')
    check('removeConfig deletes the config row', (await adapter.load('github-settings')) === null)
    check('removeConfig clears the encrypted credential', (await adapter.reveal('github-settings')) === null)
    check('removeConfig clears the config cache', (await coldStore.getConfig('github-settings')) === null)
    check(
        'removeConfig clears the in-memory secret cache',
        (await coldStore.getSecret('github-settings', 'personalAccessToken')) === '',
    )
    check(
        'removeConfig leaves no config row in StorageService',
        (await storage.list({ namespace: 'app.plugin-config', limit: 100 })).entries.length === 0,
    )

    const unavailableStorage = createMemoryStorage()
    const unavailable = new StorageServicePluginConfigStorage(
        unavailableStorage,
        createMemorySecretBridge({ available: false }),
    )
    PluginConfigStore.resetInstance()
    clearCachedPluginSecrets()
    const unavailableStore = PluginConfigStore.getInstance(unavailable)
    unavailableStore.registerSecretFields('github-settings', ['personalAccessToken'])
    let refused = false
    try {
        await unavailableStore.saveConfig('github-settings', {
            personalAccessToken: 'ghp_no_keychain',
        })
    } catch {
        refused = true
    }
    check('a credential is refused when the keychain cannot encrypt', refused)
    check(
        'a refused credential leaves no config row behind',
        (await unavailableStorage.list({ namespace: 'app.plugin-config', limit: 10 })).entries.length === 0,
    )

    const migrationStorage = createMemoryStorage()
    const migrationSecrets = createMemorySecretBridge()
    const migrationAdapter = new StorageServicePluginConfigStorage(migrationStorage, migrationSecrets)
    await migrationStorage.set(
        'app.plugin-config',
        `cfg.${encodeURIComponent('github-settings')}`,
        {
            version: 1,
            pluginKey: 'github-settings',
            config: { personalAccessToken: 'ghp_legacy', defaultOwner: 'acme' },
            updatedAt: new Date().toISOString(),
        },
    )
    PluginConfigStore.resetInstance()
    clearCachedPluginSecrets()
    const migrationStore = PluginConfigStore.getInstance(migrationAdapter)
    migrationStore.registerSecretFields('github-settings', ['personalAccessToken'])
    await migrationStore.initialize()
    const migratedConfig = await migrationAdapter.load('github-settings')
    const migratedSecrets = await migrationAdapter.reveal('github-settings')
    check(
        'a legacy plaintext row is migrated to an encrypted credential',
        migratedConfig?.personalAccessToken === SECRET_MASK
            && !JSON.stringify(migratedConfig).includes('ghp_legacy')
            && migratedSecrets?.personalAccessToken === 'ghp_legacy',
    )

    const probeFailure = new Error('No handler registered for desktop:storage.secretAvailable')

    // A broken keychain probe must not keep an uninstalled plugin's config row.
    const probeRemoveStorage = createMemoryStorage()
    const probeRemoveSecrets = createMemorySecretBridge({ probeError: probeFailure })
    const probeRemove = new StorageServicePluginConfigStorage(probeRemoveStorage, probeRemoveSecrets)
    await probeRemoveStorage.set(
        'app.plugin-config',
        `cfg.${encodeURIComponent('probe-remove')}`,
        {
            version: 1,
            pluginKey: 'probe-remove',
            config: { defaultOwner: 'acme' },
            updatedAt: new Date().toISOString(),
        },
    )
    let removeFailed = false
    try {
        await probeRemove.remove('probe-remove')
    } catch {
        removeFailed = true
    }
    check('a probe failure does not block config removal', !removeFailed)
    check('the config row is deleted when the keychain probe fails', (await probeRemove.load('probe-remove')) === null)
    check(
        'encrypted removal is still attempted best-effort',
        probeRemoveSecrets.calls.remove === 1,
        probeRemoveSecrets.calls.remove,
    )

    const failingRemoveStorage = createMemoryStorage()
    const failingRemoveSecrets = createMemorySecretBridge({
        removeError: new Error('secret store unreachable'),
    })
    const failingRemove = new StorageServicePluginConfigStorage(failingRemoveStorage, failingRemoveSecrets)
    await failingRemoveStorage.set(
        'app.plugin-config',
        `cfg.${encodeURIComponent('probe-remove-error')}`,
        {
            version: 1,
            pluginKey: 'probe-remove-error',
            config: { defaultOwner: 'acme' },
            updatedAt: new Date().toISOString(),
        },
    )
    let failingRemoveFailed = false
    try {
        await failingRemove.remove('probe-remove-error')
    } catch {
        failingRemoveFailed = true
    }
    check('an unreachable secret store does not block config removal', !failingRemoveFailed)
    check(
        'the config row is deleted even when secret removal throws',
        (await failingRemove.load('probe-remove-error')) === null,
    )

    // A save that carries no credentials must not depend on the keychain at all.
    const probeSaveStorage = createMemoryStorage()
    const probeSaveSecrets = createMemorySecretBridge({ probeError: probeFailure })
    const probeSave = new StorageServicePluginConfigStorage(probeSaveStorage, probeSaveSecrets)
    let noSecretSaveFailed = false
    try {
        await probeSave.save('probe-save', { defaultOwner: 'acme' })
        await probeSave.save('probe-empty-secret', { apiKey: '', defaultOwner: 'acme' })
    } catch {
        noSecretSaveFailed = true
    }
    check('a probe failure does not block a save without secrets', !noSecretSaveFailed)
    check('an empty credential field is a no-secret save too', (await probeSave.load('probe-empty-secret'))?.defaultOwner === 'acme')
    check(
        'a no-secret save writes the config row without calling secret set',
        (await probeSave.load('probe-save'))?.defaultOwner === 'acme' && probeSaveSecrets.calls.set === 0,
        JSON.stringify({ config: await probeSave.load('probe-save'), calls: probeSaveSecrets.calls }),
    )

    // A credential-bearing save must still fail loudly when the probe fails.
    const probeCredentialStorage = createMemoryStorage()
    const probeCredentialSecrets = createMemorySecretBridge({ probeError: probeFailure })
    const probeCredential = new StorageServicePluginConfigStorage(
        probeCredentialStorage,
        probeCredentialSecrets,
    )
    let credentialSaveFailed = false
    try {
        await probeCredential.save('probe-credential', { personalAccessToken: 'ghp_new' })
    } catch {
        credentialSaveFailed = true
    }
    check('a new credential still surfaces a keychain probe failure', credentialSaveFailed)
    check(
        'a refused credential leaves no config row behind',
        (await probeCredential.load('probe-credential')) === null,
    )

    // A failed encrypted write must not be mistaken for success.
    const setFailureStorage = createMemoryStorage()
    const setFailureSecrets = createMemorySecretBridge({
        setResult: { ok: false, code: 'SECRET_NO_KEYCHAIN', error: 'no keychain' },
    })
    const setFailure = new StorageServicePluginConfigStorage(setFailureStorage, setFailureSecrets)
    let setFailureRaised = false
    try {
        await setFailure.save('probe-set-failure', { personalAccessToken: 'ghp_new' })
    } catch {
        setFailureRaised = true
    }
    check('a refused secret write is surfaced', setFailureRaised)
    check(
        'a refused secret write leaves no config row behind',
        (await setFailure.load('probe-set-failure')) === null,
    )
}

async function main(): Promise<void> {
    await testLocalAdapter()
    await testStore()
    await testStorageServiceAdapter()
    console.log(`\n${pass} passed, ${fail} failed`)
    process.exit(fail === 0 ? 0 : 1)
}

void main()
