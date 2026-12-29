/**
 * Checks for the pure parts of `useRouteCacheResource`: event bursts must
 * coalesce, pending refreshes must be cancellable, and a late response from an
 * older load must never be allowed to win.
 */
import {
    createLatestRequestGate,
    createRefreshCoalescer,
} from "./route-cache-resource-core"

const assert = (condition: unknown, message: string): void => {
    if (!condition) throw new Error(message)
}

// --- Debounced invalidation ------------------------------------------------

interface FakeTimer {
    callback: () => void
    delayMs: number
    cleared: boolean
}

const fakeTimers = () => {
    const created: FakeTimer[] = []
    let nextHandle = 0
    return {
        created,
        api: {
            setTimeout(callback: () => void, delayMs: number): unknown {
                const handle = ++nextHandle
                created.push({ callback, delayMs, cleared: false })
                return handle
            },
            clearTimeout(handle: unknown): void {
                const timer = created[Number(handle) - 1]
                if (timer) timer.cleared = true
            },
        },
        /** Fire every timer that was not cancelled. */
        flush(): void {
            for (const timer of created) {
                if (!timer.cleared) {
                    timer.cleared = true
                    timer.callback()
                }
            }
        },
    }
}

{
    const timers = fakeTimers()
    let runs = 0
    const coalescer = createRefreshCoalescer(() => { runs += 1 }, 150, timers.api)

    coalescer.invalidate()
    coalescer.invalidate()
    coalescer.invalidate()
    assert(runs === 0, "an event burst must not refresh synchronously")
    assert(timers.created.length === 3, "each invalidation schedules a trailing refresh")
    assert(timers.created[0].cleared && timers.created[1].cleared, "earlier timers are cancelled")
    assert(timers.created[2].delayMs === 150, "the configured delay is used")

    timers.flush()
    assert(runs === 1, "a burst of events produces exactly one refresh")

    // A cancelled refresh must never run, and later calls still work.
    const second = fakeTimers()
    let secondRuns = 0
    const cancellable = createRefreshCoalescer(() => { secondRuns += 1 }, 150, second.api)
    cancellable.invalidate()
    cancellable.cancel()
    second.flush()
    assert(secondRuns === 0, "cancel() drops the pending refresh")
    cancellable.invalidate()
    second.flush()
    assert(secondRuns === 1, "the coalescer still works after cancel()")

    // delayMs <= 0 is the immediate form (used by callers that opt out).
    let immediateRuns = 0
    createRefreshCoalescer(() => { immediateRuns += 1 }, 0).invalidate()
    assert(immediateRuns === 1, "a non-positive delay runs immediately")
}

// --- Latest-request-wins ordering -----------------------------------------

{
    const gate = createLatestRequestGate()
    const first = gate.begin()
    assert(first(), "the newest request is current")
    const second = gate.begin()
    assert(!first(), "a newer request supersedes the previous one")
    assert(second(), "the newer request remains current")

    gate.invalidate()
    assert(!second(), "invalidate() makes in-flight requests stale")

    const third = gate.begin()
    assert(third(), "requests started after invalidate() are current again")
    assert(!second(), "the previously invalidated request stays stale")
}

console.log("route cache resource checks passed")
