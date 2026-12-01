/**
 * The state side of the split: every durable write a client host needs, and
 * nothing about how the loop works.
 *
 * Implemented by `@kn/core` over the product transport (JWT-aware fetch,
 * gateway base path, 401 refresh). `@kn/common` only declares the contract, for
 * the same reason the existing `AgentTransport` lives here: the SDK must not
 * hard-code the gateway path or the auth policy.
 *
 * One rule matters more than the method list: **no host write is accepted
 * without a fence.** The deliberate exceptions are *user actions* — appending an
 * input, cancelling, filling a form. Those may come from any device the user is
 * signed in on, so they are authorised by ownership, not by the lease; the
 * owning host picks them up through `heartbeat` / `listPendingInputs`.
 */

import type { AgentEvent, AgentTodoItem, RunStatus, RunView } from '../agent/types'
import type {
    AgentEventAppendRequest,
    AgentEventAppendResult,
    AgentHostErrorCode,
    AgentRunCheckpoint,
    AgentRunClaimRequest,
    AgentRunClaimResult,
    AgentHeartbeatResult,
    AgentRunCreateRequest,
    AgentRunCreateResult,
    AgentRunInput,
    AgentRunInputRecord,
    AgentRunLease,
    AgentFence,
} from './protocol'

/** Server-side rejection, normalised so callers branch on `code`, not prose. */
export class AgentStateError extends Error {
    readonly code: AgentHostErrorCode | string
    readonly status?: number
    /** Present on `AGENT_SEQ_CONFLICT`: the server's current `lastSeq`. */
    readonly lastSeq?: number
    /** Present on `AGENT_LEASE_HELD`: the live lease, minus secrets. */
    readonly lease?: Pick<AgentRunLease, 'hostId' | 'expiresAt' | 'fencingToken'>

    constructor(
        code: string,
        message: string,
        options: {
            status?: number
            lastSeq?: number
            lease?: Pick<AgentRunLease, 'hostId' | 'expiresAt' | 'fencingToken'>
        } = {}
    ) {
        super(message)
        this.name = 'AgentStateError'
        this.code = code
        this.status = options.status
        this.lastSeq = options.lastSeq
        this.lease = options.lease
    }
}

/** A run's full recoverable state, as returned by `GET /runs/:id/state`. */
export interface AgentRunStateSnapshot {
    run: RunView
    status: RunStatus
    checkpoint: AgentRunCheckpoint | null
    /** Inputs persisted while the run was parked or unowned. */
    pendingInputs: AgentRunInputRecord[]
    /** Current lease, if any. The own host is told its own lease here. */
    lease: AgentRunLease | null
}

/** Lightweight row for "what was I doing?" recovery across devices. */
export interface AgentActiveRun {
    runId: string
    conversationId: string
    parentRunId?: string
    status: RunStatus
    host: 'client' | 'server'
    lastSeq: number
    updateTime: number
    /** True when this host currently holds the lease. */
    owned?: boolean
}

/**
 * Transport-agnostic state API. Methods throw {@link AgentStateError}.
 *
 * Notes per method:
 * - `claimRun` is the **only** way to become the writer, and it is atomic on
 *   the server (`active → dispatching` style CAS + token increment).
 * - `heartbeat` returns the renewed lease plus control signals; the client must
 *   adopt the returned `expiresAt` rather than assuming its own clock. Every
 *   successful write (events, checkpoint) also renews the lease, because
 *   background tabs throttle timers and a timer-only heartbeat would expire a
 *   host that is in fact working.
 * - `appendEvents` takes the whole batch: the loop can emit text deltas at
 *   provider speed and let the appender coalesce them.
 * - `putCheckpoint` is idempotent on `(runId, seq)`.
 * - `ackInputs` is the loop's promise that it folded the inputs into state; it
 *   must be called **after** the resulting events are durable, or a crash
 *   between the two would drop the turn.
 */
export interface AgentFinalizeProjection {
    inputMessageCount: number
    messages: import('../agent/types').AgentChatMessage[]
    schemaVersion?: number
}

export interface AgentFinalizeResult {
    finalized?: boolean
    projected?: boolean
    reason?: string
    status?: string
    terminalSeq?: number
}

export interface AgentHostStateApi {
    /** Record-only create: freezes the envelope and projects the history. */
    createRun(request: AgentRunCreateRequest): Promise<AgentRunCreateResult>
    claimRun(runId: string, request: AgentRunClaimRequest): Promise<AgentRunClaimResult>
    heartbeat(runId: string, fence: AgentFence, ttlMs?: number): Promise<AgentHeartbeatResult>
    releaseRun(runId: string, fence: AgentFence): Promise<void>

    appendEvents(runId: string, request: AgentEventAppendRequest): Promise<AgentEventAppendResult>
    putCheckpoint(
        runId: string,
        fence: AgentFence,
        checkpoint: Omit<AgentRunCheckpoint, 'runId' | 'updatedAt'>
    ): Promise<void>
    /**
     * Called once, after the terminal event and its checkpoint are durable.
     * The server projects the transcript from the checkpoint (the client never
     * writes `agent_chat_session`), then summarizes the thread off-thread.
     * Idempotent: a retried finalize must not project twice.
     */
    /**
     * Terminal hand-off. The optional projection is the client's final
     * transcript slice, so the server does not have to re-read/parse the
     * checkpoint to project the turn (and cannot miss it if the checkpoint
     * write was refused).
     */
    finalizeRun(
        runId: string,
        fence: AgentFence,
        projection?: AgentFinalizeProjection
    ): Promise<AgentFinalizeResult>

    getRunState(runId: string): Promise<AgentRunStateSnapshot>
    /** Durable replay: events with `seq > afterSeq`, oldest first. */
    readEvents(runId: string, afterSeq: number, limit?: number): Promise<AgentEvent[]>

    listPendingInputs(runId: string): Promise<AgentRunInputRecord[]>
    ackInputs(runId: string, fence: AgentFence, inputIds: string[]): Promise<void>
    /**
     * Persist a user action (turn, tool results, plan/budget decision) before
     * waking the host. Deliberately unfenced: the user may answer from another
     * device. `idempotencyKey` makes a double click one input.
     */
    appendInput(runId: string, input: AgentRunInput, idempotencyKey: string): Promise<AgentRunInputRecord>
    /** Ask whichever host owns the run to stop; survives a host that is offline. */
    cancelRun(runId: string, reason?: string): Promise<void>
    /**
     * Mirror the model's todo snapshot into `agent_session_task`. Called after
     * `todo.updated` is durable; a failure is retried, never fatal to the run.
     */
    syncTodos(runId: string, fence: AgentFence, items: AgentTodoItem[]): Promise<void>

    /** Runs of this user that are not terminal; used at startup and on focus. */
    listActiveRuns(): Promise<AgentActiveRun[]>
}