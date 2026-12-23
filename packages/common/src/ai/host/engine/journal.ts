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
    AGENT_HOST_MAX_BATCH_BYTES,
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
    /** Called after a batch is durably committed; `seq` is the server cursor. */
    onCommit?: (seq: number) => void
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

    /**
     * Assign a seq and optionally notify the UI. Terminal events pass
     * `notify=false` and are published by the engine only after their flush and
     * projections complete; the event is never durable until `flush` either way.
     */
    append(draft: AgentEventDraft, notify = true): AgentEvent {
        const event = { ...draft, seq: ++this.seq } as AgentEvent
        this.queue.push(draft)
        if (notify) this.options.onEvent?.(event)
        return event
    }

    /** Publish an event whose append was intentionally quiet. */
    publish(event: AgentEvent): void {
        this.options.onEvent?.(event)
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

    /** Count- and byte-bounded prefix; always at least one event. */
    private nextBatch(): AgentEventDraft[] {
        let bytes = 0
        let count = 0
        while (count < this.queue.length && count < AGENT_HOST_MAX_EVENTS_PER_BATCH) {
            let size = utf8Length(JSON.stringify(this.queue[count]))
            if (count === 0 && size > AGENT_HOST_MAX_BATCH_BYTES) {
                // A single tool result (screenshot/PDF/base64) can exceed the
                // batch cap. Sending it would 400 the whole append and strand
                // the run; degrade the durable copy instead (the model already
                // saw the full result in memory).
                const fitted = fitOversizedEvent(this.queue[0], AGENT_HOST_MAX_BATCH_BYTES)
                if (fitted) {
                    this.queue[0] = fitted
                    size = utf8Length(JSON.stringify(fitted))
                }
            }
            if (count > 0 && bytes + size > AGENT_HOST_MAX_BATCH_BYTES) break
            bytes += size
            count += 1
        }
        return this.queue.slice(0, Math.max(1, count))
    }

    private async flushOnce(): Promise<void> {
        // One model turn can emit thousands of deltas between flushes. Send
        // them in server-sized chunks instead of failing the whole batch (and
        // stranding the run with no terminal event).
        while (this.queue.length > 0) {
            const events = this.nextBatch()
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
                    this.options.onCommit?.(this.committed)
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
                    if (error instanceof AgentStateError
                        && error.code === AGENT_HOST_ERRORS.SEQ_CONFLICT
                        && error.lastSeq === baseSeq + events.length) {
                        // The batch landed but the response was lost: the server
                        // tells us the new lastSeq, which equals this batch's end.
                        // Accept it instead of renumbering (which would duplicate).
                        this.queue.splice(0, events.length)
                        this.committed = error.lastSeq
                        this.options.onCommit?.(this.committed)
                        break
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

function utf8Length(text: string): number {
    // TextEncoder is available in browsers and Node 18+; the fallback is a
    // conservative upper bound for older runtimes.
    if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(text).length
    return text.length * 3
}


/**
 * Shrink one event until it fits the batch cap. Tool results/excerpts are the
 * usual culprit, but a huge user message, plan or tool argument must not 400
 * the whole run either; those are bounded too, with a final generic compaction
 * as a safety net. The engine state still holds the full value — this copy is
 * only the durable event log.
 */
function fitOversizedEvent(event: AgentEventDraft, maxBytes: number): AgentEventDraft | null {
    const candidate: any = { ...event }
    const fieldLimit = 100_000
    const truncation = '…[truncated]'
    if (typeof candidate.content === 'string' && candidate.content.length > fieldLimit) {
        candidate.content = candidate.content.slice(0, fieldLimit - truncation.length) + truncation
    }
    if (typeof candidate.plan === 'string' && candidate.plan.length > fieldLimit) {
        candidate.plan = candidate.plan.slice(0, fieldLimit - truncation.length) + truncation
    }
    if (typeof candidate.args === 'string' && candidate.args.length > fieldLimit) {
        // Keep args parseable for the UI; the original call arguments remain in
        // the model/tool result state.
        candidate.args = JSON.stringify({
            truncated: true,
            reason: 'event payload exceeded the host batch limit',
            originalLength: candidate.args.length,
        })
    }
    if ('result' in candidate) candidate.result = compactValue(candidate.result, 0)
    if (typeof candidate.error === 'string' && candidate.error.length > 4_000) {
        candidate.error = candidate.error.slice(0, 4_000) + '…[truncated]'
    }
    if (typeof candidate.excerpt === 'string' && candidate.excerpt.length > 4_000) {
        candidate.excerpt = candidate.excerpt.slice(0, 4_000) + '…[truncated]'
    }
    if (utf8Length(JSON.stringify(candidate)) <= maxBytes) {
        return candidate as AgentEventDraft
    }
    // Last resort: replace the payload with an explicit marker rather than
    // failing the run. The event type/status survives for transcript shape.
    if ('result' in candidate) {
        candidate.result = {
            truncated: true,
            reason: 'event payload exceeded the host batch limit',
        }
        if (utf8Length(JSON.stringify(candidate)) <= maxBytes) {
            return candidate as AgentEventDraft
        }
    }
    // Other events can carry large arrays/objects (e.g. a huge todo list).
    // Preserve the envelope fields (type/seq/ids) but cap the rest. This is
    // only the durable UI log; the in-memory state used by the next step is
    // untouched.
    const compacted = compactValue(candidate, 0) as AgentEventDraft
    if (utf8Length(JSON.stringify(compacted)) <= maxBytes) {
        return compacted
    }
    return null
}

const COMPACT_STRING_LIMIT = 20_000
const COMPACT_ARRAY_LIMIT = 50
const COMPACT_OBJECT_KEYS = 80

/** Depth/width-bounded copy that keeps JSON shape but caps long strings. */
function compactValue(value: unknown, depth: number): unknown {
    if (depth > 8) return null
    if (typeof value === 'string') {
        return value.length > COMPACT_STRING_LIMIT
            ? value.slice(0, COMPACT_STRING_LIMIT) + '…[truncated]'
            : value
    }
    if (Array.isArray(value)) {
        return value.slice(0, COMPACT_ARRAY_LIMIT).map(item => compactValue(item, depth + 1))
    }
    if (value && typeof value === 'object') {
        const out: Record<string, unknown> = {}
        const entries = Object.entries(value as Record<string, unknown>)
        for (const [key, item] of entries.slice(0, COMPACT_OBJECT_KEYS)) {
            out[key] = compactValue(item, depth + 1)
        }
        if (entries.length > COMPACT_OBJECT_KEYS) out.__truncatedKeys = entries.length - COMPACT_OBJECT_KEYS
        return out
    }
    return value
}
