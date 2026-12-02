/**
 * The only writer of a run's event stream.
 *
 * Responsibilities are intentionally narrow:
 * 1. hand out local, contiguous `seq` numbers immediately (the UI needs them
 *    before the network does — `step-${seq}` is a step identity);
 * 2. coalesce events into batches;
 * 3. make a **lost response** harmless: the batch id is the idempotency key, so
 *    a retry either appends once or is recognised as already durable.
 *
 * What it does NOT do: validate run transitions (the engine does), persist
 * checkpoints (they must only reference committed seqs, so the engine flushes
 * first), or retry indefinitely. A stale fence is fatal for this host: the
 * journal stops instead of fighting the new owner.
 */

import type { AgentEvent } from '../../agent/types'
import {
    AGENT_HOST_ERRORS,
    AGENT_HOST_MAX_EVENTS_PER_BATCH,
    type AgentEventDraft,
    type AgentFence,
} from '../protocol'
import { AgentStateError, type AgentHostStateApi } from '../state-client'

export interface AgentEventJournalOptions {
    runId: string
    fence: AgentFence
    state: AgentHostStateApi
    /** Server's `lastSeq` when this host took over. */
    startSeq: number
    newId: () => string
    /** Called synchronously with every local event, before it is durable. */
    onEvent?: (event: AgentEvent) => void
}

export class AgentEventJournal {
    private seq: number
    private committed: number
    private queue: AgentEventDraft[] = []
    private flushing: Promise<void> | null = null

    constructor(private readonly options: AgentEventJournalOptions) {
        this.seq = options.startSeq
        this.committed = options.startSeq
    }

    /** Highest seq handed out locally (may be ahead of `committedSeq`). */
    get localSeq(): number {
        return this.seq
    }

    /** Highest seq the server has acknowledged. Safe for checkpoints. */
    get committedSeq(): number {
        return this.committed
    }

    get pendingCount(): number {
        return this.queue.length
    }

    /** Assign a seq and notify the UI. The event is not durable until `flush`. */
    append(draft: AgentEventDraft): AgentEvent {
        const event = { ...draft, seq: ++this.seq } as AgentEvent
        this.queue.push(draft)
        this.options.onEvent?.(event)
        return event
    }

    /**
     * Send everything queued. Serialised: two callers share one in-flight
     * flush, so batches cannot overtake each other (which would look like a
     * sequence conflict to the server).
     */
    flush(): Promise<void> {
        if (this.flushing) {
            return this.flushing.then(() => (this.queue.length > 0 ? this.flush() : undefined))
        }
        if (this.queue.length === 0) return Promise.resolve()
        this.flushing = this.flushOnce().finally(() => {
            this.flushing = null
        })
        return this.flushing
    }

    private async flushOnce(): Promise<void> {
        // One model turn can emit thousands of deltas between flushes. Send
        // them in server-sized chunks instead of failing the whole batch (and
        // stranding the run with no terminal event).
        while (this.queue.length > 0) {
            const events = this.queue.slice(0, AGENT_HOST_MAX_EVENTS_PER_BATCH)
            const baseSeq = this.committed
            const batchId = this.options.newId()
            let attempt = 0
            while (true) {
                try {
                    const result = await this.options.state.appendEvents(this.options.runId, {
                        ...this.options.fence,
                        batchId,
                        baseSeq,
                        events,
                    })
                    // Drop exactly the prefix that was sent; anything appended while
                    // the request was in flight stays queued for the next chunk.
                    this.queue.splice(0, events.length)
                    this.committed = result.lastSeq
                    break
                } catch (error) {
                    // A lost connection is not a lost batch: `batchId` is the
                    // idempotency key, so retrying the SAME batch either appends
                    // once or is recognised as already durable. Without this a
                    // transient 502 failed the whole run.
                    if (attempt < 2 && isRetryableAppendError(error)) {
                        attempt += 1
                        await new Promise(resolve => setTimeout(resolve, 200 * attempt))
                        continue
                    }
                    if (error instanceof AgentStateError && error.code === AGENT_HOST_ERRORS.SEQ_CONFLICT) {
                    // The batch landed but the response was lost: the server tells
                    // us the new lastSeq, which equals this batch's end. Accept it
                    // instead of renumbering (renumbering would duplicate events).
                        if (error.lastSeq === baseSeq + events.length) {
                            this.queue.splice(0, events.length)
                            this.committed = error.lastSeq
                            break
                        }
                    }
                    // Lease lost / terminal / real conflict: keep the queue so a
                    // caller can inspect it, but never retry blindly into a fence
                    // we no longer hold. The engine turns this into a parked or
                    // lease_lost outcome.
                    throw error
                }
            }
        }
    }
}
/**
 * Transient transport/5xx failures are safe to retry because the batch id is
 * stable. Fence and sequence errors are not: retrying them fights the server.
 */
function isRetryableAppendError(error: unknown): boolean {
    if (!(error instanceof AgentStateError)) return true
    if (error.code === 'AGENT_STATE_TIMEOUT') return true
    if (error.code.startsWith('AGENT_STATE_5')) return true
    return error.code === 'AGENT_STATE_429'
}
