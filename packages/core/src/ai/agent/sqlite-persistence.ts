/**
 * SQLite-backed Agent SDK run/tool-result cache.
 *
 * The SDK's `AgentRunStore` is synchronous (the run hooks need a handle before
 * an async read can land), so this adapter is write-behind: reads come from an
 * in-memory map, writes go to StorageService in order. The authoritative run
 * state and tool-call ledger live in `LocalAgentState` / `LocalAgentToolCalls`;
 * this store is only the crash-recovery cache that used to sit in localStorage.
 *
 * Legacy `agentcore:run:*` / `agentcore:tool-results:*` entries are migrated
 * once into SQLite and removed only after the corresponding write succeeds.
 *
 * Run with: pnpm --filter @kn/core check:agent-run-store
 */
import type {
    AgentRunStore,
    SavedRun,
    SavedToolResult,
    StorageService,
} from '@kn/common'
import { deleteLargeValue, getLargeValue, setLargeValue } from '../host/large-value'

const NAMESPACE = 'app.agent-run'
const RUN_PREFIX = 'run/'
const TOOLS_PREFIX = 'tools/'
const LEGACY_RUN_PREFIX = 'agentcore:run:'
const LEGACY_TOOLS_PREFIX = 'agentcore:tool-results:'
const DEFAULT_TTL_MS = 7 * 24 * 60 * 60 * 1000

interface StoredToolResults {
    runId: string
    updatedAt: number
    results: Record<string, SavedToolResult>
}

export interface LegacyRunStorage {
    readonly length: number
    key(index: number): string | null
    getItem(key: string): string | null
    removeItem(key: string): void
}

export interface SqliteAgentRunStoreOptions {
    ttlMs?: number
    /** Renderer localStorage to migrate from; omit in tests/non-DOM hosts. */
    legacy?: LegacyRunStorage | null
    now?: () => number
}

const isSavedRun = (value: unknown): value is SavedRun => {
    if (!value || typeof value !== 'object') return false
    const saved = value as Partial<SavedRun>
    return typeof saved.conversationId === 'string'
        && typeof saved.runId === 'string'
        && typeof saved.lastSeq === 'number'
        && typeof saved.updatedAt === 'number'
}

const isStoredToolResults = (value: unknown): value is StoredToolResults => {
    if (!value || typeof value !== 'object') return false
    const stored = value as Partial<StoredToolResults>
    return typeof stored.updatedAt === 'number'
        && Boolean(stored.results)
        && typeof stored.results === 'object'
}

const runKey = (conversationId: string): string => RUN_PREFIX + encodeURIComponent(conversationId)
const toolsKey = (runId: string): string => TOOLS_PREFIX + encodeURIComponent(runId)

export class SqliteAgentRunStore implements AgentRunStore {
    private readonly storage: StorageService
    private readonly ttlMs: number
    private readonly legacy: LegacyRunStorage | null
    private readonly now: () => number
    private readonly runs = new Map<string, SavedRun>()
    private readonly tools = new Map<string, StoredToolResults>()
    private readonly hydration: Promise<void>
    private writeTail: Promise<void> = Promise.resolve()

    constructor(storage: StorageService, options: SqliteAgentRunStoreOptions = {}) {
        this.storage = storage
        this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS
        this.legacy = options.legacy ?? null
        this.now = options.now ?? (() => Date.now())
        this.hydration = this.hydrate()
    }

    /** Wait for the initial SQLite/legacy read and every queued write. */
    async flush(): Promise<void> {
        await this.hydration
        await this.writeTail
    }

    save(entry: SavedRun): void {
        this.runs.set(entry.conversationId, { ...entry, updatedAt: this.now() })
        this.enqueueWrite(() => this.writeRun(entry.conversationId))
    }

    load(conversationId: string): SavedRun | null {
        const entry = this.runs.get(conversationId)
        if (!entry) return null
        if (this.expired(entry.updatedAt)) {
            this.runs.delete(conversationId)
            this.enqueueWrite(() => this.writeRun(conversationId))
            return null
        }
        return { ...entry }
    }

    updateLastSeq(conversationId: string, lastSeq: number, status?: string): void {
        const entry = this.runs.get(conversationId)
        if (!entry) return
        this.runs.set(conversationId, {
            ...entry,
            lastSeq,
            ...(status === undefined ? {} : { status }),
            updatedAt: this.now(),
        })
        this.enqueueWrite(() => this.writeRun(conversationId))
    }

    clear(conversationId: string): void {
        this.runs.delete(conversationId)
        this.enqueueWrite(() => this.writeRun(conversationId))
    }

    saveToolStarted(runId: string, callId: string): boolean {
        return this.saveToolResult(runId, callId, {
            status: 'started',
            ok: false,
            error: 'Tool execution started but has no durable result yet',
        })
    }

    saveToolResult(runId: string, callId: string, result: SavedToolResult): boolean {
        const stored = this.getToolsForWrite(runId)
        stored.results[callId] = { ...result, status: result.status ?? 'completed' }
        stored.updatedAt = this.now()
        this.tools.set(runId, stored)
        this.enqueueWrite(() => this.writeTools(runId))
        return true
    }

    loadToolResult(runId: string, callId: string): SavedToolResult | null {
        const stored = this.getTools(runId)
        const result = stored?.results[callId]
        return result ? { ...result } : null
    }

    clearToolResult(runId: string, callId: string): void {
        const stored = this.getTools(runId)
        if (!stored) return
        delete stored.results[callId]
        if (Object.keys(stored.results).length === 0) {
            this.tools.delete(runId)
        } else {
            stored.updatedAt = this.now()
            this.tools.set(runId, stored)
        }
        this.enqueueWrite(() => this.writeTools(runId))
    }

    clearToolResults(runId: string): void {
        this.tools.delete(runId)
        this.enqueueWrite(() => this.writeTools(runId))
    }

    // ── queue ───────────────────────────────────────────────────────

    /**
     * Writes are serialized and always persist the CURRENT in-memory value, so
     * a hydration merge or a late legacy import cannot overwrite a newer run
     * hook write. A failed write stays in the log; the legacy key is kept.
     */
    private enqueueWrite(work: () => Promise<void>): Promise<void> {
        const next = this.writeTail.then(work)
        this.writeTail = next.catch(() => undefined)
        return next
    }

    private enqueueWriteQuietly(work: () => Promise<void>): void {
        void this.enqueueWrite(work).catch(error => {
            console.warn('[agent-run-store] write failed:', error)
        })
    }

    private async writeRun(conversationId: string): Promise<void> {
        const entry = this.runs.get(conversationId)
        if (!entry) {
            await this.storage.delete(NAMESPACE, runKey(conversationId))
            return
        }
        await this.storage.set(NAMESPACE, runKey(conversationId), entry)
    }

    private async writeTools(runId: string): Promise<void> {
        const stored = this.tools.get(runId)
        if (!stored) {
            await deleteLargeValue(this.storage, NAMESPACE, toolsKey(runId))
            return
        }
        await setLargeValue(this.storage, NAMESPACE, toolsKey(runId), stored)
    }

    // ── read helpers ────────────────────────────────────────────────

    private expired(updatedAt: number): boolean {
        return this.now() - updatedAt > this.ttlMs
    }

    private getTools(runId: string): StoredToolResults | null {
        const stored = this.tools.get(runId)
        if (!stored) return null
        if (this.expired(stored.updatedAt)) {
            this.tools.delete(runId)
            this.enqueueWriteQuietly(() => this.writeTools(runId))
            return null
        }
        return stored
    }

    private getToolsForWrite(runId: string): StoredToolResults {
        const stored = this.getTools(runId)
        if (stored) return stored
        return { runId, updatedAt: this.now(), results: {} }
    }

    // ── hydration + legacy migration ────────────────────────────────

    private async hydrate(): Promise<void> {
        try {
            await this.hydrateRuns()
        } catch (error) {
            console.warn('[agent-run-store] run cache hydrate failed:', error)
        }
        try {
            await this.hydrateTools()
        } catch (error) {
            console.warn('[agent-run-store] tool cache hydrate failed:', error)
        }
        try {
            await this.migrateLegacy()
        } catch (error) {
            console.warn('[agent-run-store] legacy migration failed:', error)
        }
    }

    private async hydrateRuns(): Promise<void> {
        const keys = await this.storage.keys(NAMESPACE, RUN_PREFIX)
        for (const key of keys) {
            const entry = await this.storage.get<SavedRun>(NAMESPACE, key)
            const saved = entry?.value
            if (!isSavedRun(saved)) {
                const conversationId = this.conversationIdFromKey(key)
                if (conversationId) this.scheduleRunPrune(conversationId)
                continue
            }
            if (this.expired(saved.updatedAt)) {
                this.scheduleRunPrune(saved.conversationId)
                continue
            }
            // A save made while this read was in flight wins.
            if (!this.runs.has(saved.conversationId)) this.runs.set(saved.conversationId, saved)
        }
    }

    private async hydrateTools(): Promise<void> {
        const keys = await this.storage.keys(NAMESPACE, TOOLS_PREFIX)
        for (const key of keys) {
            const runId = this.runIdFromKey(key)
            if (!runId) continue
            const stored = await getLargeValue<StoredToolResults>(this.storage, NAMESPACE, key)
            if (!isStoredToolResults(stored)) {
                this.scheduleToolsPrune(runId)
                continue
            }
            if (this.expired(stored.updatedAt)) {
                this.scheduleToolsPrune(runId)
                continue
            }
            const loaded: StoredToolResults = {
                runId,
                updatedAt: stored.updatedAt,
                results: { ...stored.results },
            }
            const existing = this.tools.get(runId)
            if (!existing) {
                // A save made while this read was in flight wins for its callIds.
                this.tools.set(runId, loaded)
            } else {
                this.tools.set(runId, {
                    runId,
                    updatedAt: Math.max(existing.updatedAt, loaded.updatedAt),
                    results: { ...loaded.results, ...existing.results },
                })
            }
        }
    }

    private scheduleRunPrune(conversationId: string): void {
        this.enqueueWriteQuietly(async () => {
            if (this.runs.has(conversationId)) return
            await this.storage.delete(NAMESPACE, runKey(conversationId))
        })
    }

    private scheduleToolsPrune(runId: string): void {
        this.enqueueWriteQuietly(async () => {
            if (this.tools.has(runId)) return
            await deleteLargeValue(this.storage, NAMESPACE, toolsKey(runId))
        })
    }

    private async migrateLegacy(): Promise<void> {
        const legacy = this.legacy
        if (!legacy) return
        const keys: string[] = []
        try {
            for (let index = 0; index < legacy.length; index += 1) {
                const key = legacy.key(index)
                if (key && (key.startsWith(LEGACY_RUN_PREFIX) || key.startsWith(LEGACY_TOOLS_PREFIX))) {
                    keys.push(key)
                }
            }
        } catch {
            return
        }

        for (const key of keys) {
            let raw: string | null = null
            try {
                raw = legacy.getItem(key)
            } catch {
                continue
            }
            if (!raw) {
                this.removeLegacyKey(key)
                continue
            }
            try {
                if (key.startsWith(LEGACY_RUN_PREFIX)) {
                    const saved = JSON.parse(raw) as unknown
                    if (!isSavedRun(saved) || this.expired(saved.updatedAt)) {
                        this.removeLegacyKey(key)
                        continue
                    }
                    if (!this.runs.has(saved.conversationId)) this.runs.set(saved.conversationId, saved)
                    // Persist the merged/current value before dropping the old key.
                    await this.enqueueWrite(() => this.writeRun(saved.conversationId))
                    this.removeLegacyKey(key)
                } else {
                    const runId = this.runIdFromLegacyKey(key)
                    if (!runId) {
                        this.removeLegacyKey(key)
                        continue
                    }
                    const parsed = JSON.parse(raw) as unknown
                    if (!isStoredToolResults(parsed) || this.expired(parsed.updatedAt)) {
                        this.removeLegacyKey(key)
                        continue
                    }
                    const loaded: StoredToolResults = {
                        runId,
                        updatedAt: parsed.updatedAt,
                        results: { ...parsed.results },
                    }
                    const existing = this.tools.get(runId)
                    if (!existing) {
                        this.tools.set(runId, loaded)
                    } else {
                        this.tools.set(runId, {
                            runId,
                            updatedAt: Math.max(existing.updatedAt, loaded.updatedAt),
                            results: { ...loaded.results, ...existing.results },
                        })
                    }
                    await this.enqueueWrite(() => this.writeTools(runId))
                    this.removeLegacyKey(key)
                }
            } catch (error) {
                // Keep the legacy key so the next start can retry.
                console.warn('[agent-run-store] legacy entry kept:', error)
            }
        }
    }

    private removeLegacyKey(key: string): void {
        try {
            this.legacy?.removeItem(key)
        } catch {
            // A later start will try again.
        }
    }

    private conversationIdFromKey(key: string): string | null {
        if (!key.startsWith(RUN_PREFIX)) return null
        try {
            return decodeURIComponent(key.slice(RUN_PREFIX.length)) || null
        } catch {
            return null
        }
    }

    private runIdFromKey(key: string): string | null {
        if (!key.startsWith(TOOLS_PREFIX)) return null
        try {
            return decodeURIComponent(key.slice(TOOLS_PREFIX.length)) || null
        } catch {
            return null
        }
    }

    private runIdFromLegacyKey(key: string): string | null {
        return key.slice(LEGACY_TOOLS_PREFIX.length) || null
    }
}
