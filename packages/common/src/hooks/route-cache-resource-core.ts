/**
 * Pure timing/ordering helpers behind `useRouteCacheResource`.
 *
 * The hook itself needs React; these two pieces carry the behaviour that is
 * easiest to get subtly wrong (coalescing a burst of change events and making
 * sure a slow response cannot overwrite a newer one), so they are kept separate
 * and pinned by `route-cache-resource.check.ts`.
 */

export interface CoalesceTimerApi {
    setTimeout(callback: () => void, delayMs: number): unknown
    clearTimeout(handle: unknown): void
}

const defaultTimers: CoalesceTimerApi = {
    setTimeout: (callback, delayMs) => setTimeout(callback, delayMs),
    clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
}

export interface RefreshCoalescer {
    /** Queue one trailing refresh; a burst of calls results in a single run. */
    invalidate(): void
    /** Drop a pending refresh without running it. */
    cancel(): void
}

/**
 * Trailing debounce for event-driven refreshes. `delayMs <= 0` runs
 * synchronously on every invalidation (no coalescing).
 */
export const createRefreshCoalescer = (
    run: () => void,
    delayMs: number,
    timers: CoalesceTimerApi = defaultTimers,
): RefreshCoalescer => {
    let handle: unknown
    let pending = false

    return {
        invalidate() {
            if (delayMs <= 0) {
                run()
                return
            }
            if (pending) timers.clearTimeout(handle)
            pending = true
            handle = timers.setTimeout(() => {
                pending = false
                run()
            }, delayMs)
        },
        cancel() {
            if (!pending) return
            timers.clearTimeout(handle)
            pending = false
        },
    }
}

export interface LatestRequestGate {
    /**
     * Start a request. The returned predicate stays true only while this is the
     * newest request — an older response must check it before writing state.
     */
    begin(): () => boolean
    /** Invalidate every in-flight request (unmount / disabled / deps reset). */
    invalidate(): void
}

export const createLatestRequestGate = (): LatestRequestGate => {
    let generation = 0
    return {
        begin() {
            const current = ++generation
            return () => current === generation
        },
        invalidate() {
            generation += 1
        },
    }
}
