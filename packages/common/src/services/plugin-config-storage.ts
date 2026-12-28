/**
 * Plugin configuration backed by the app's durable StorageService.
 *
 * On the desktop the StorageService is SQLite, so plugin configuration is
 * local-first by default instead of being fetched from / written to the cloud.
 * Sensitive fields are never stored in the configuration row: the store hands us
 * both the full value and its redacted projection, and the credential values
 * go to the desktop `storage.secret*` keychain under a per-plugin namespace.
 *
 * The redacted projection is the only client-side copy. If the keychain cannot
 * encrypt (for example a Linux host without a secret backend), a save carrying
 * a credential fails instead of silently writing that credential in the clear.
 */

import type { SecretBridge } from '../core/desktop/secrets'
import type { StorageListResult, StorageService } from '../storage/types'
import { logger } from '../utils/logger'
import type {
    PluginConfigData,
    PluginConfigStorageAdapter,
} from './plugin-config-service'
import {
    hasSecretValue,
    isSecretMask,
    redactSecretFields,
    resolveSecretFields,
} from './plugin-secrets'

const NAMESPACE = 'app.plugin-config'
const STORAGE_VERSION = 1
const SECRET_KEY = 'secrets'
const SECRET_NAMESPACE_PREFIX = 'app.plugin-config.'

interface StoredPluginConfig {
    version: number
    pluginKey: string
    config: PluginConfigData
    updatedAt: string
}

/** A short, stable key for plugin keys that are too long for a storage key. */
function stableHash(value: string): string {
    let left = 0x811c9dc5
    let right = 0x9e3779b9
    for (let index = 0; index < value.length; index += 1) {
        const code = value.charCodeAt(index)
        left = Math.imul(left ^ code, 0x01000193)
        right = Math.imul(right + code, 0x85ebca6b)
    }
    return `${(left >>> 0).toString(36).padStart(7, '0')}${(right >>> 0).toString(36).padStart(7, '0')}`
}

function redactForStorage(config: PluginConfigData): PluginConfigData {
    return redactSecretFields(config, resolveSecretFields(config)).redacted
}

function isObject(value: unknown): value is Record<string, unknown> {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

export class StorageServicePluginConfigStorage implements PluginConfigStorageAdapter {
    constructor(
        private readonly storage: StorageService,
        private readonly secrets?: SecretBridge,
    ) {}

    /** Per-plugin write chain; a quick uninstall + reinstall must not let the
     *  old removal land after the new save. */
    private readonly writeQueues = new Map<string, Promise<void>>()

    private enqueueWrite(pluginKey: string, work: () => Promise<void>): Promise<void> {
        const previous = this.writeQueues.get(pluginKey) ?? Promise.resolve()
        const next = previous.then(work)
        this.writeQueues.set(pluginKey, next.catch(() => undefined))
        return next
    }

    private async awaitPending(pluginKey: string): Promise<void> {
        const pending = this.writeQueues.get(pluginKey)
        if (pending) await pending
    }

    private async awaitAllPending(): Promise<void> {
        const pending = [...this.writeQueues.values()]
        if (pending.length) await Promise.all(pending)
    }

    private configKey(pluginKey: string): string {
        const key = `cfg.${encodeURIComponent(pluginKey)}`
        // Storage keys are capped; an unusually long plugin key still works.
        return key.length <= 420 ? key : `cfg.h.${stableHash(pluginKey)}`
    }

    private secretNamespace(pluginKey: string): string {
        return `${SECRET_NAMESPACE_PREFIX}${stableHash(pluginKey)}`
    }

    private async readSecrets(pluginKey: string): Promise<Record<string, string> | null> {
        if (!this.secrets) return null
        if (!(await this.secrets.available())) return null
        const entry = await this.secrets.get({
            namespace: this.secretNamespace(pluginKey),
            key: SECRET_KEY,
        })
        if (!entry?.value || entry.decrypted === false) return null
        const parsed: unknown = JSON.parse(entry.value)
        if (!isObject(parsed)) return null
        const out: Record<string, string> = {}
        for (const [field, value] of Object.entries(parsed)) {
            if (hasSecretValue(value)) out[field] = value
        }
        return Object.keys(out).length ? out : null
    }

    private async writeSecrets(
        pluginKey: string,
        next: Record<string, string>,
        hadSecrets: boolean,
    ): Promise<void> {
        const hasNext = Object.keys(next).length > 0
        // Nothing to write and no known credential to clear: a keychain outage
        // must not block an ordinary config save or a removal.
        if (!hasNext && !hadSecrets) return
        if (!this.secrets) {
            if (hasNext) {
                throw new Error(
                    `PLUGIN_CONFIG_SECRET_UNAVAILABLE: "${pluginKey}" has sensitive fields but this build has no encrypted secret store`,
                )
            }
            return
        }
        let available = false
        try {
            available = await this.secrets.available()
        } catch (error) {
            logger.warn(`Failed to check local secret storage for "${pluginKey}":`, error)
            if (hasNext) {
                // A failed probe is not the same as "the keychain cannot encrypt".
                // Keep the underlying reason (for example a missing IPC handler)
                // so a wiring bug is not reported as an OS keychain problem.
                throw new Error(
                    `PLUGIN_CONFIG_SECRET_UNAVAILABLE: failed to reach the OS keychain for "${pluginKey}" credentials`
                        + ` (${error instanceof Error ? error.message : String(error)})`,
                )
            }
            // There is no new credential to encrypt, but a stale one can still
            // be cleared without the keychain; do so best-effort.
            await this.removeSecretsBestEffort(pluginKey)
            return
        }
        if (!available) {
            if (hasNext) {
                throw new Error(
                    `PLUGIN_CONFIG_SECRET_UNAVAILABLE: the OS keychain cannot encrypt "${pluginKey}" credentials`,
                )
            }
            await this.removeSecretsBestEffort(pluginKey)
            return
        }
        if (!hasNext) {
            await this.removeSecretsBestEffort(pluginKey)
            return
        }
        const result = await this.secrets.set({
            namespace: this.secretNamespace(pluginKey),
            key: SECRET_KEY,
            value: JSON.stringify(next),
        })
        if (!result.ok) {
            throw new Error(
                `PLUGIN_CONFIG_SECRET_UNAVAILABLE: failed to store "${pluginKey}" credentials`
                    + ` (${result.code ?? result.error ?? 'unknown'})`,
            )
        }
    }

    /** Remove this plugin's encrypted blob without ever failing the caller. */
    private async removeSecretsBestEffort(pluginKey: string): Promise<void> {
        if (!this.secrets) return
        try {
            const removed = await this.secrets.remove({
                namespace: this.secretNamespace(pluginKey),
                key: SECRET_KEY,
            })
            if (!removed.ok && removed.code !== 'SECRET_INVALID_KEY') {
                logger.warn(
                    `Failed to clear local plugin secrets for "${pluginKey}": ${removed.error ?? removed.code ?? 'unknown'}`,
                )
            }
        } catch (error) {
            logger.warn(`Failed to clear local plugin secrets for "${pluginKey}":`, error)
        }
    }

    private async collectSecrets(
        pluginKey: string,
        config: PluginConfigData,
        redacted: PluginConfigData,
    ): Promise<{ next: Record<string, string>; hadSecrets: boolean }> {
        const masked = new Set<string>()
        for (const [field, value] of Object.entries(redacted)) {
            if (isSecretMask(value)) masked.add(field)
        }
        const hasPlaintext = resolveSecretFields(config).some((field) => hasSecretValue(config[field]))
        const needsSecretState = masked.size > 0 || hasPlaintext
        let existing: Record<string, string> | null = null
        try {
            existing = await this.readSecrets(pluginKey)
        } catch (error) {
            if (needsSecretState) {
                // Without the current credentials we cannot merge a new value or
                // preserve an echoed mask; writing now would silently drop one.
                throw error
            }
            // No credential is carried by this save, so a broken keychain must
            // not block it. There is also nothing we could safely clear here.
            logger.warn(
                `Failed to read local plugin secrets for "${pluginKey}"; continuing because this save carries no credentials:`,
                error,
            )
        }
        const existingValues = existing ?? {}
        const fields = new Set<string>([
            ...Object.keys(existingValues),
            ...masked,
        ])
        const next: Record<string, string> = {}
        for (const field of fields) {
            const value = config[field]
            if (hasSecretValue(value)) {
                next[field] = value
            } else if (isSecretMask(value) && existingValues[field]) {
                // The UI echoed the mask for an untouched field. Keep the stored
                // credential rather than re-saving the literal mask.
                next[field] = existingValues[field]
            }
        }
        return { next, hadSecrets: Object.keys(existingValues).length > 0 }
    }

    async load(pluginKey: string): Promise<PluginConfigData | null> {
        await this.awaitPending(pluginKey)
        const entry = await this.storage.get<StoredPluginConfig>(
            NAMESPACE,
            this.configKey(pluginKey),
        )
        const value = entry?.value
        if (!value || value.pluginKey !== pluginKey || !isObject(value.config)) return null
        return value.config
    }

    async loadAll(): Promise<Record<string, PluginConfigData>> {
        await this.awaitAllPending()
        const out: Record<string, PluginConfigData> = {}
        let cursor: string | null = null
        do {
            const page: StorageListResult<StoredPluginConfig> =
                await this.storage.list<StoredPluginConfig>({
                    namespace: NAMESPACE,
                    limit: 500,
                    cursor,
                })
            for (const entry of page.entries) {
                const value = entry.value
                if (
                    !value
                    || value.version !== STORAGE_VERSION
                    || typeof value.pluginKey !== 'string'
                    || !isObject(value.config)
                ) {
                    continue
                }
                out[value.pluginKey] = value.config
            }
            cursor = page.cursor
        } while (cursor)
        return out
    }

    async save(
        pluginKey: string,
        config: PluginConfigData,
        redacted?: PluginConfigData,
    ): Promise<void> {
        return this.enqueueWrite(pluginKey, () => this.saveNow(pluginKey, config, redacted))
    }

    private async saveNow(
        pluginKey: string,
        config: PluginConfigData,
        redacted?: PluginConfigData,
    ): Promise<void> {
        const safe = redacted ?? redactForStorage(config)
        const { next, hadSecrets } = await this.collectSecrets(pluginKey, config, safe)
        // Secrets first: a failed keychain write must not leave a config row that
        // advertises a credential which was never persisted.
        await this.writeSecrets(pluginKey, next, hadSecrets)
        const value: StoredPluginConfig = {
            version: STORAGE_VERSION,
            pluginKey,
            config: safe,
            updatedAt: new Date().toISOString(),
        }
        await this.storage.set(NAMESPACE, this.configKey(pluginKey), value)
    }

    async remove(pluginKey: string): Promise<void> {
        return this.enqueueWrite(pluginKey, () => this.removeNow(pluginKey))
    }

    private async removeNow(pluginKey: string): Promise<void> {
        // Clear the encrypted copy first; if it cannot be reached, still drop
        // the config row so the plugin cannot be reconfigured from stale data.
        await this.removeSecretsBestEffort(pluginKey)
        await this.storage.delete(NAMESPACE, this.configKey(pluginKey))
    }

    async migratePlaintextSecret(
        pluginKey: string,
        config: PluginConfigData,
        redacted: PluginConfigData,
    ): Promise<void> {
        // Same ordering as save: the legacy copy is only replaced once the
        // credential has made it into the encrypted store.
        return this.enqueueWrite(pluginKey, () => this.saveNow(pluginKey, config, redacted))
    }

    async reveal(pluginKey: string): Promise<PluginConfigData | null> {
        await this.awaitPending(pluginKey)
        return await this.readSecrets(pluginKey)
    }
}
