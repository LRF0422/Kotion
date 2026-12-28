/**
 * Plugin runtime health — per-plugin fault accounting and quarantine.
 *
 * ## Why this exists
 *
 * A plugin runs in the host renderer, so React can only contain the failures it
 * sees: a render/lifecycle throw caught by a boundary. Everything else — an
 * event callback, a tool executor, an async job — either escapes to the window
 * or is caught somewhere deep in the host with no idea which plugin caused it.
 * This registry is the one place that:
 *
 *   - counts failures **per plugin** in a sliding window;
 *   - turns repeated failures into a quarantine decision (instead of letting one
 *     broken contribution take the panel/tool down over and over);
 *   - tells the PluginManager (a subscriber) to drop the plugin from the active
 *     registry. Dropping keeps the persisted bundle, so it can be re-enabled;
 *   - optionally persists *quarantine decisions only*. Fault counters are
 *     deliberately transient: a restart is a fresh chance, while a plugin that
 *     was already quarantined before the restart stays disabled until the user
 *     explicitly re-enables it.
 *
 * This is **fault isolation, not a sandbox**: code still shares the renderer
 * realm, so a synchronous infinite loop or a renderer OOM can still freeze the
 * window. It does stop ordinary thrown errors from becoming app crashes, and
 * the quarantine boundary is the hook the later worker/iframe sandbox uses.
 */

import { logger } from '../utils/logger'

export type PluginFaultKind =
    /** A React render/lifecycle error caught by a plugin boundary. */
    | 'render'
    /** A UI command/action callback (slash menu, block menu, …). */
    | 'command'
    /** An Agent tool executor/factory. */
    | 'tool'
    /** A plugin-owned service method. */
    | 'service'
    /** A sandbox worker crash, timeout or capability-policy violation. */
    | 'worker'
    /** An async failure attributed by a host wrapper. */
    | 'async'
    /** Anything else the host could attribute to a plugin. */
    | 'unknown'

export interface PluginFaultRecord {
    pluginKey: string
    pluginName?: string
    kind: PluginFaultKind
    /** Display-safe one-line message (never a stack). */
    message: string
    /** Where the host caught it (e.g. "dockPanel:outline"). */
    source?: string
    at: number
}

export interface PluginQuarantineRecord {
    pluginKey: string
    pluginName?: string
    kind: PluginFaultKind
    /** Human-readable reason shown in the quarantine notice. */
    reason: string
    at: number
}

export interface PluginRuntimeHealthSnapshot {
    pluginKey: string
    pluginName?: string
    /** Failures currently inside the sliding window. */
    faults: number
    quarantined: boolean
    quarantine?: PluginQuarantineRecord
    lastFaultAt?: number
    lastMessage?: string
}

export interface PluginHealthPersistenceState {
    version: 1
    quarantined: PluginQuarantineRecord[]
}

export interface PluginHealthPersistence {
    load(): Promise<PluginHealthPersistenceState | null | undefined>
    save(state: PluginHealthPersistenceState): Promise<void> | void
}

export type PluginRuntimeHealthEvent =
    | { type: 'fault'; pluginKey: string; fault: PluginFaultRecord }
    | { type: 'quarantined'; pluginKey: string; record: PluginQuarantineRecord }
    | { type: 'reinstated'; pluginKey: string }

export interface PluginRuntimeHealthOptions {
    /**
     * How many failures within `windowMs` quarantine a plugin.
     * @default 5
     */
    maxFaults?: number
    /** Sliding window for fault counting (ms). @default 60000 */
    windowMs?: number
    now?: () => number
    persistence?: PluginHealthPersistence
}

const DEFAULT_MAX_FAULTS = 5
const DEFAULT_WINDOW_MS = 60_000

/** One-line, display-safe error text. */
const describeError = (error: unknown): string => {
    const raw = error instanceof Error
        ? (error.message || error.name)
        : typeof error === 'string'
            ? error
            : (() => {
                try {
                    return JSON.stringify(error)
                } catch {
                    return String(error)
                }
            })()
    const message = String(raw ?? '').replace(/\s+/g, ' ').trim()
    return message.length > 500 ? `${message.slice(0, 497)}…` : (message || 'unknown plugin error')
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
    Boolean(value) && typeof value === 'object'

const FALLBACK_KINDS: readonly PluginFaultKind[] = [
    'render', 'command', 'tool', 'service', 'worker', 'async', 'unknown',
]

const asFaultKind = (value: unknown): PluginFaultKind =>
    typeof value === 'string' && (FALLBACK_KINDS as readonly string[]).includes(value)
        ? value as PluginFaultKind
        : 'unknown'

export class PluginRuntimeHealth {
    private _maxFaults: number
    private _windowMs: number
    private _now: () => number
    private _persistence?: PluginHealthPersistence
    private _faults = new Map<string, PluginFaultRecord[]>()
    private _quarantined = new Map<string, PluginQuarantineRecord>()
    /** Last display name seen for a plugin key (fault reports may omit it). */
    private _names = new Map<string, string>()
    private _listeners = new Set<(event: PluginRuntimeHealthEvent) => void>()
    private _hydrated = false
    private _hydrating: Promise<void> | null = null

    constructor(options: PluginRuntimeHealthOptions = {}) {
        this._maxFaults = Math.max(1, Math.floor(options.maxFaults ?? DEFAULT_MAX_FAULTS))
        this._windowMs = Math.max(1, options.windowMs ?? DEFAULT_WINDOW_MS)
        this._now = options.now ?? (() => Date.now())
        this._persistence = options.persistence
    }

    /**
     * Install/replace the durable quarantine store.
     *
     * Called by the app shell once storage exists. The next `hydrate()` reads it;
     * callers that never configure persistence get a per-session registry.
     */
    setPersistence(persistence: PluginHealthPersistence | undefined): void {
        this._persistence = persistence
        this._hydrated = false
        this._hydrating = null
    }

    /** Load persisted quarantine decisions once. Safe to call repeatedly/concurrently. */
    async hydrate(): Promise<void> {
        if (this._hydrated) return
        if (this._hydrating) return this._hydrating
        const persistence = this._persistence
        if (!persistence) {
            this._hydrated = true
            return
        }
        this._hydrating = (async () => {
            try {
                const state = await persistence.load()
                if (
                    isRecord(state)
                    && state.version === 1
                    && Array.isArray(state.quarantined)
                ) {
                    for (const raw of state.quarantined) {
                        if (!isRecord(raw) || typeof raw.pluginKey !== 'string' || !raw.pluginKey) continue
                        if (this._quarantined.has(raw.pluginKey)) continue
                        if (typeof raw.pluginName === 'string' && raw.pluginName) {
                            this._names.set(raw.pluginKey, raw.pluginName)
                        }
                        this._quarantined.set(raw.pluginKey, {
                            pluginKey: raw.pluginKey,
                            ...(typeof raw.pluginName === 'string' && raw.pluginName
                                ? { pluginName: raw.pluginName }
                                : {}),
                            kind: asFaultKind(raw.kind),
                            reason: typeof raw.reason === 'string' && raw.reason
                                ? raw.reason
                                : 'the plugin failed repeatedly in an earlier session',
                            at: typeof raw.at === 'number' && Number.isFinite(raw.at)
                                ? raw.at
                                : this._now(),
                        })
                    }
                }
            } catch (error) {
                logger.warn('Plugin health: could not restore quarantined plugins; continuing with a clean state', error)
            } finally {
                this._hydrated = true
                this._hydrating = null
            }
        })()
        return this._hydrating
    }

    /** Subscribe to fault/quarantine/reinstate events. Returns an unsubscribe function. */
    subscribe(listener: (event: PluginRuntimeHealthEvent) => void): () => void {
        this._listeners.add(listener)
        return () => {
            this._listeners.delete(listener)
        }
    }

    private _emit(event: PluginRuntimeHealthEvent): void {
        for (const listener of [...this._listeners]) {
            try {
                listener(event)
            } catch (error) {
                logger.warn('Plugin health: a listener threw while handling a plugin health event', error)
            }
        }
    }

    /**
     * Record one attributed failure.
     *
     * Once the plugin is quarantined, later failures are ignored (the plugin is
     * already disabled); this keeps a retry loop from flooding the registry.
     */
    reportFault(
        pluginKey: string,
        kind: PluginFaultKind,
        error: unknown,
        details: { pluginName?: string; source?: string } = {},
    ): PluginFaultRecord | undefined {
        const key = String(pluginKey || '').trim()
        if (!key) return undefined
        if (this._quarantined.has(key)) return undefined
        if (details.pluginName) this._names.set(key, details.pluginName)
        const pluginName = details.pluginName ?? this._names.get(key)

        const at = this._now()
        const message = describeError(error)
        const record: PluginFaultRecord = {
            pluginKey: key,
            ...(pluginName ? { pluginName } : {}),
            kind,
            message,
            ...(details.source ? { source: details.source } : {}),
            at,
        }
        const cutoff = at - this._windowMs
        const recent = (this._faults.get(key) ?? []).filter(entry => entry.at >= cutoff)
        recent.push(record)
        this._faults.set(key, recent)

        logger.warn(
            `Plugin "${record.pluginName ?? key}" failed (${kind}${details.source ? ` · ${details.source}` : ''}): ${message}`,
            { count: recent.length, windowMs: this._windowMs },
        )
        this._emit({ type: 'fault', pluginKey: key, fault: record })

        if (recent.length >= this._maxFaults) {
            const quarantine: PluginQuarantineRecord = {
                pluginKey: key,
                ...(pluginName ? { pluginName } : {}),
                kind,
                reason: `repeated runtime failures (${recent.length} in ${Math.max(1, Math.round(this._windowMs / 1000))}s): ${message}`,
                at,
            }
            this._quarantined.set(key, quarantine)
            this._faults.delete(key)
            logger.error(
                `Plugin "${quarantine.pluginName ?? key}" was quarantined after repeated failures: ${quarantine.reason}`,
            )
            this._emit({ type: 'quarantined', pluginKey: key, record: quarantine })
            void this._persist()
        }
        return record
    }

    /** Clear the current fault window (a manual retry is a fresh start). */
    clearFaults(pluginKey: string): void {
        this._faults.delete(pluginKey)
    }

    isQuarantined(pluginKey: string): boolean {
        return this._quarantined.has(pluginKey)
    }

    quarantineOf(pluginKey: string): PluginQuarantineRecord | undefined {
        return this._quarantined.get(pluginKey)
    }

    listQuarantined(): PluginQuarantineRecord[] {
        return [...this._quarantined.values()].sort((a, b) => b.at - a.at)
    }

    snapshot(): PluginRuntimeHealthSnapshot[] {
        const keys = new Set<string>([...this._faults.keys(), ...this._quarantined.keys()])
        return [...keys].map(pluginKey => {
            const faults = this._faults.get(pluginKey) ?? []
            const quarantine = this._quarantined.get(pluginKey)
            const last = faults[faults.length - 1]
            return {
                pluginKey,
                ...(quarantine?.pluginName ? { pluginName: quarantine.pluginName } : {}),
                faults: faults.length,
                quarantined: Boolean(quarantine),
                ...(quarantine ? { quarantine } : {}),
                ...(last ? { lastFaultAt: last.at, lastMessage: last.message } : {}),
            }
        })
    }

    /**
     * Lift one quarantine (the user's "re-enable" action or a fresh install).
     * Returns true when a record actually changed.
     */
    reinstate(pluginKey: string): boolean {
        const had = this._quarantined.delete(pluginKey)
        const hadFaults = this._faults.delete(pluginKey)
        if (!had && !hadFaults) return false
        if (had) {
            logger.info(`Plugin "${pluginKey}" was reinstated`)
            this._emit({ type: 'reinstated', pluginKey })
            void this._persist()
        }
        return true
    }

    /** Forget all health state for a plugin that was explicitly uninstalled. */
    forget(pluginKey: string): void {
        const had = this._quarantined.delete(pluginKey)
        this._faults.delete(pluginKey)
        this._names.delete(pluginKey)
        if (had) void this._persist()
    }

    private async _persist(): Promise<void> {
        const persistence = this._persistence
        if (!persistence) return
        const state: PluginHealthPersistenceState = {
            version: 1,
            quarantined: this.listQuarantined(),
        }
        try {
            await persistence.save(state)
        } catch (error) {
            logger.warn('Plugin health: could not persist quarantine state', error)
        }
    }

    /** Tests only: drop all in-memory state and subscriptions. */
    reset(): void {
        this._faults.clear()
        this._quarantined.clear()
        this._names.clear()
        this._listeners.clear()
        this._hydrated = false
        this._hydrating = null
    }
}

/**
 * Process-wide registry shared by the manager and the React boundaries.
 *
 * The app shell configures persistence on this instance once storage is ready;
 * tests construct their own `PluginRuntimeHealth` for isolation.
 */
export const pluginRuntimeHealth = new PluginRuntimeHealth()
