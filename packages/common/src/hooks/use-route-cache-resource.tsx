import React, { useCallback, useEffect, useRef, useState } from "react"
import {
    createLatestRequestGate,
    createRefreshCoalescer,
    type LatestRequestGate,
} from "./route-cache-resource-core"
import { useRouteCacheActive } from "./use-route-cache"

const NO_DEPS: React.DependencyList = []

const depsEqual = (left: React.DependencyList, right: React.DependencyList): boolean => {
    if (left.length !== right.length) return false
    for (let i = 0; i < left.length; i += 1) {
        if (!Object.is(left[i], right[i])) return false
    }
    return true
}

export interface RouteCacheResourceOptions<T> {
    /**
     * Identity of the resource (space/page id, service, …). When it changes while
     * the route is visible, the hook clears the previous value and reloads; if it
     * changes while hidden, the reload happens on the next activation.
     */
    deps?: React.DependencyList
    /** Skip automatic loading/subscription. Manual `reload()` still works. */
    enabled?: boolean
    /**
     * Subscribe to invalidation sources (a change stream, an event bus, …) while
     * the route is visible. Call the supplied `refresh` to queue a debounced
     * reload; return an unsubscribe function. It is unsubscribed while hidden,
     * and the next activation always refreshes once, so events that arrived
     * while hidden are not lost.
     */
    subscribe?: (refresh: () => void) => (() => void) | void
    /** Debounce for `refresh()` calls from `subscribe` (default 150ms). */
    debounceMs?: number
    /**
     * Keep the previous value when a reload returns an equal result. Useful for
     * data whose identity drives expensive derived state (e.g. a force graph):
     * without it every activation hands consumers a new object.
     */
    isEqual?: (previous: T, next: T) => boolean
}

export interface RouteCacheResource<T> {
    /** Last successful result (kept while a background refresh is in flight). */
    data: T | undefined
    /** True until the first result for the current `deps` arrives. */
    loading: boolean
    /** True while any request is in flight, including event/activation refreshes. */
    refreshing: boolean
    error: unknown
    /** Force an immediate reload (keeps existing data on screen). */
    reload: () => void
}

/**
 * A resource that survives route-cache keep-alive.
 *
 * Kept-alive pages do not remount, so a one-shot `useEffect` fetch goes stale on
 * return. This hook owns the whole freshness contract instead:
 *
 * - load on mount / when `deps` change, but only while the route is visible;
 * - refresh when the route becomes visible again (`useOnRouteCacheActivated`);
 * - subscribe to invalidation sources only while visible, with debouncing;
 * - ignore responses from superseded requests and from after unmount.
 *
 * The loader is read through a ref, so it always sees the latest closure; put
 * every value it (or `subscribe`) captures into `deps`. The hook keeps the
 * previous value while refreshing, so consumers do not flash a skeleton on
 * every event.
 */
export function useRouteCacheResource<T>(
    loader: () => Promise<T>,
    options: RouteCacheResourceOptions<T> = {},
): RouteCacheResource<T> {
    const active = useRouteCacheActive()
    const deps = options.deps ?? NO_DEPS
    const enabled = options.enabled ?? true
    const debounceMs = options.debounceMs ?? 150

    const loaderRef = useRef(loader)
    loaderRef.current = loader
    const subscribeRef = useRef(options.subscribe)
    subscribeRef.current = options.subscribe
    const isEqualRef = useRef(options.isEqual)
    isEqualRef.current = options.isEqual

    const gateRef = useRef<LatestRequestGate | null>(null)
    if (!gateRef.current) gateRef.current = createLatestRequestGate()
    const gate = gateRef.current

    const mountedRef = useRef(true)
    const dataRef = useRef<T | undefined>(undefined)
    const [data, setData] = useState<T | undefined>(undefined)
    const [loading, setLoading] = useState(enabled)
    const [refreshing, setRefreshing] = useState(false)
    const [error, setError] = useState<unknown>(null)

    const run = useCallback(() => {
        if (!mountedRef.current) return
        const isCurrent = gate.begin()
        setError(null)
        setRefreshing(true)
        if (dataRef.current === undefined) setLoading(true)

        let pending: Promise<T>
        try {
            pending = Promise.resolve(loaderRef.current())
        } catch (thrown) {
            pending = Promise.reject(thrown)
        }
        pending.then(
            (next) => {
                if (!mountedRef.current || !isCurrent()) return
                const previous = dataRef.current
                const equal =
                    previous !== undefined && isEqualRef.current
                        ? isEqualRef.current(previous, next)
                        : false
                if (!equal) {
                    dataRef.current = next
                    setData(next)
                }
                setError(null)
                setLoading(false)
                setRefreshing(false)
            },
            (reason) => {
                if (!mountedRef.current || !isCurrent()) return
                setError(reason)
                setLoading(false)
                setRefreshing(false)
            },
        )
    }, [gate])

    // Unmounting invalidates in-flight requests; re-mounting (StrictMode)
    // re-arms the mounted flag before its effects run again.
    useEffect(() => {
        mountedRef.current = true
        return () => {
            mountedRef.current = false
            gate.invalidate()
        }
    }, [gate])

    // Disabling cancels in-flight automatic loads so a late response cannot
    // populate a resource the consumer has turned off.
    useEffect(() => {
        if (enabled) return
        gate.invalidate()
        setRefreshing(false)
        setLoading(false)
    }, [enabled, gate])

    // Mount / deps change / activation. Hidden pages only record nothing here:
    // on the next activation the latest loader runs with the latest deps.
    const previousDepsRef = useRef<React.DependencyList | null>(null)
    useEffect(() => {
        if (!active || !enabled) return
        const previousDeps = previousDepsRef.current
        const changed = previousDeps === null || !depsEqual(previousDeps, deps)
        previousDepsRef.current = deps
        if (changed) {
            dataRef.current = undefined
            setData(undefined)
        }
        run()
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [active, enabled, run, ...deps])

    // Visible-only invalidation subscriptions. `deps` are part of the effect so a
    // new space/page unsubscribes the old closure and subscribes the new one.
    useEffect(() => {
        if (!active || !enabled) return
        const subscribe = subscribeRef.current
        if (!subscribe) return
        const coalescer = createRefreshCoalescer(run, debounceMs)
        const unsubscribe = subscribe(coalescer.invalidate)
        return () => {
            coalescer.cancel()
            if (typeof unsubscribe === "function") unsubscribe()
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [active, enabled, debounceMs, run, ...deps])

    return { data, loading, refreshing, error, reload: run }
}
