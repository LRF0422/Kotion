/**
 * Fan-out channel for a run's local events.
 *
 * The engine emits synchronously; the UI subscribes a moment later, and a
 * second surface (side pane, a delegated child viewer) may subscribe too. This
 * keeps a bounded replay buffer and gives each consumer its own cursor, so
 * `afterSeq` means the same thing locally as it did over SSE.
 *
 * Deliberately not an Rx/async-iterator library: one buffer, one waiter set, a
 * cap that matches the old server hot log (2000 events) so a forgotten
 * subscriber cannot grow without bound.
 */

import type { AgentEvent } from '../../agent/types'

export class AgentEventChannel {
    private buffer: AgentEvent[] = []
    private closed = false
    private waiters = new Set<() => void>()

    constructor(private readonly maxBuffered = 4000) {}

    get isClosed(): boolean {
        return this.closed
    }

    push(event: AgentEvent): void {
        this.buffer.push(event)
        if (this.buffer.length > this.maxBuffered) {
            this.buffer.splice(0, this.buffer.length - this.maxBuffered)
        }
        this.wake()
    }

    close(): void {
        if (this.closed) return
        this.closed = true
        this.wake()
    }

    /** Events after `afterSeq`, then live ones, until closed or aborted. */
    async *iterate(afterSeq: number, signal?: AbortSignal): AsyncGenerator<AgentEvent> {
        let cursor = afterSeq
        for (;;) {
            if (signal?.aborted) return
            const next = this.buffer.find(event => event.seq > cursor)
            if (next) {
                cursor = next.seq
                yield next
                continue
            }
            if (this.closed) return
            await new Promise<void>(resolve => {
                const wake = () => {
                    this.waiters.delete(wake)
                    signal?.removeEventListener('abort', wake)
                    resolve()
                }
                this.waiters.add(wake)
                signal?.addEventListener('abort', wake, { once: true })
            })
        }
    }

    private wake(): void {
        for (const waiter of this.waiters) waiter()
        this.waiters.clear()
    }
}
