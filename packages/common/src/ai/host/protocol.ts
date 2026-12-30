/**
 * Agent Host Protocol — the wire contract for **client-hosted compute with
 * server-held state** (存算分离).
 *
 * ## Why this file exists
 *
 * Today the run loop, the LLM gateway, the resident-team clock and the goal
 * dispatcher all run inside `knowledge-agent-skills` (Java). The refactor moves
 * the orchestration to the client (browser tab or Electron window) and leaves
 * the server with three jobs only:
 *
 * 1. **durable state** — sessions, runs, event log, checkpoints, inputs,
 *    tool-call ledger, goals, teams, usage;
 * 2. **a stateless LLM proxy** — provider keys, model allow-list, concurrency
 *    gate and billing stay server-side (`./llm.ts`);
 * 3. **stateless capability endpoints** — things that cannot run in a browser
 *    (external fetch, quota checks), never orchestration.
 *
 * Because the compute can move between hosts (a tab closes, another tab or the
 * desktop window adopts the run), every write to run state is fenced by a
 * **lease** and every state change is an **append-only event**. The server is
 * the arbiter of `lastSeq`; the host owns the loop.
 *
 * ## Invariants (enforced by `./run-machine.ts` + `./lease.ts`, not by prose)
 *
 * - **I1 — single writer.** A run has at most one live lease. `fencingToken`
 *   increases monotonically; a write carrying a stale token is rejected.
 * - **I2 — one event stream.** `seq` is contiguous from 1 for the life of the
 *   run. A host appends with `baseSeq === server.lastSeq`; a mismatch is a
 *   conflict, not a gap to paper over.
 * - **I3 — terminal is absorbing.** No event may be appended after
 *   `run.completed` / `run.failed` / `run.cancelled`.
 * - **I4 — inputs are state, not calls.** User turns, tool results, plan and
 *   budget decisions are persisted first (`AgentRunInputRecord`) and consumed
 *   by whichever host holds the lease. A crash therefore never loses an
 *   approval the user already granted.
 * - **I5 — checkpoints are whole-run snapshots.** `seq` on a checkpoint is the
 *   last event folded into it; replay starts at `seq + 1`.
 *
 * ## Versioning
 *
 * `AGENT_HOST_PROTOCOL_VERSION` is carried in the claim response. A host that
 * does not understand the version must refuse to claim rather than guess: a
 * mis-parsed checkpoint is worse than a parked run.
 */

import type {
    AgentChatMessage,
    AgentEvent,
    AgentSkillInput,
    AgentToolSpec,
    CreateRunInput,
    NativeToolPolicy,
    ResumeToolResult,
    RunStatus,
} from '../agent/types'

/** Protocol revision understood by this module. Bump on breaking changes. */
export const AGENT_HOST_PROTOCOL_VERSION = 1

/**
 * Server-enforced cap on one `POST /runs/{id}/events` batch. The journal splits
 * by this; a long model turn can otherwise emit thousands of deltas between
 * flushes and the whole batch is rejected with a 400.
 */
export const AGENT_HOST_MAX_EVENTS_PER_BATCH = 500

/**
 * Byte ceiling for one event batch. A batch of 500 large tool results can exceed
 * MySQL's `max_allowed_packet`; the count limit alone does not protect the
 * append. Kept below the server's limit so the client chunks first.
 */
/**
 * Keep an append batch below the local StorageService per-value ceiling
 * (2 MiB). The old 2.5 MB host limit let a single event pass the journal guard
 * and then get rejected when the local store wrote it as one value.
 */
export const AGENT_HOST_MAX_BATCH_BYTES = 1_900_000

/** Who is allowed to execute a run. Stored on the run record. */
export type AgentHostKind = 'client' | 'server'

/** Why a run is parked. Mirrors `RunView.suspendReason` plus tool waiting. */
export type AgentSuspendReason = 'waiting_tools' | 'plan_approval' | 'budget' | 'children'

// ============================================================================
// Lease
// ============================================================================

/**
 * A host's exclusive claim on a run. `fencingToken` is issued by the server and
 * strictly increases on every (re)claim, so writes from a dead host that
 * briefly comes back cannot overwrite the new owner's state.
 */
export interface AgentRunLease {
    runId: string
    /** Stable per client installation (desktop: machine id; web: per-origin id). */
    hostId: string
    /** Browser tab / window identity. Two tabs share `hostId`, differ here. */
    deviceId?: string
    /** Monotonic fence. Every state write must carry the current value. */
    fencingToken: number
    ttlMs: number
    acquiredAt: number
    expiresAt: number
}

/** What a host must prove on every mutating request. */
export interface AgentFence {
    runId: string
    hostId: string
    fencingToken: number
}

// ============================================================================
// Run envelope (what the host needs in order to execute)
// ============================================================================

/**
 * The immutable-ish inputs of a run, persisted at creation so any host can
 * adopt it. `toolCatalog` carries **specs only** (name / description / JSON
 * schema / kind) — never implementations. A host that cannot implement a tool
 * reports it via `missingRunCapabilities` and fails that call with an
 * actionable error instead of silently pretending the tool does not exist.
 */
export interface AgentRunEnvelope {
    runId: string
    conversationId: string
    parentRunId?: string
    host: AgentHostKind
    model?: string
    mode: 'execute' | 'plan'
    spaceId?: string
    pageId?: string
    messages: AgentChatMessage[]
    /** Every callable tool; `deferred` tools are routable but schema-withheld. */
    toolCatalog: AgentToolSpec[]
    deferredTools?: AgentToolSpec[]
    skills?: AgentSkillInput[]
    /** Per-turn volatile context; append-only, never part of the cached prefix. */
    contextNote?: string
    /** Pure-text (`noTools`) task instruction; becomes the whole system message. */
    instruction?: string
    /** This run is bound to a resident team (coordinator/member). */
    teamRun?: boolean
    /** Created from external/untrusted context, or by an already-tainted run. */
    untrustedContext?: boolean
    /** Native-tool scope frozen at creation (see CreateRunInput). */
    nativeToolPolicy?: NativeToolPolicy
    temperature?: number
    maxTokens?: number
    /** Legacy step budget; accepted for compatibility but no longer enforced by the client engine. */
    maxSteps?: number
    /**
     * Absolute step ceiling that is independent of the legacy interactive
     * budget. Unlike maxSteps, exceeding it (default 5000) fails the run with
     * `run_step_limit` instead of waiting for a user budget grant, so headless
     * goals/teams/plugin tasks cannot loop forever.
     */
    safetyMaxSteps?: number
    noTools?: boolean
    createdAt: number
}

/** Checkpoint payload. `state` is the loop's own serializable shape. */
export interface AgentRunCheckpoint<State = unknown> {
    runId: string
    /** Last event seq folded into this snapshot; replay resumes at `seq + 1`. */
    seq: number
    /** Bumped when the loop's checkpoint shape changes incompatibly. */
    schemaVersion: number
    state: State
    updatedAt: number
}

// ============================================================================
// Run creation
// ============================================================================

/**
 * `POST /runs` body.
 *
 * Creation no longer starts a loop; it only freezes the envelope and the
 * history the server projects from the session. Both hosts use this same call,
 * which is what makes `host` a runtime switch rather than a fork in the API.
 *
 * `clientRequestId` is required: a create whose response was lost must be
 * retried, and without an idempotency key a retry silently produces a second
 * run. (The Java version had no key and recovered by comparing
 * `thread.activeRunId` before/after — a race that the client had to work
 * around.) The server returns the existing run for a repeated key.
 */
export type AgentRunCreateRequest = CreateRunInput & {
    /** Idempotency key chosen by the caller; one key = one run. */
    clientRequestId: string
    /** Who is expected to execute it. Defaults to `server` during migration. */
    host: AgentHostKind
    /** Delegated/team child run: the parent run it belongs to. */
    parentRunId?: string
    /** Persona override for a delegated child (never client-supplied on roots). */
    systemPrompt?: string
    /** Step budget override for the engine (server validates/clamps). */
    maxSteps?: number
}

export interface AgentRunCreateResult {
    runId: string
    conversationId: string
    status: RunStatus
    host: AgentHostKind
}

// ============================================================================
// Durable events
// ============================================================================

/**
 * One event as produced by the loop, before the server assigns `seq`.
 * `control.error` is deliberately excluded: it is an out-of-band transport
 * signal, never a durable run event.
 */
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never

export type AgentEventDraft = DistributiveOmit<Exclude<AgentEvent, { type: 'control.error' }>, 'seq'>

export interface AgentEventAppendRequest extends AgentFence {
    /**
     * Idempotency key for the whole batch. A lost response forces a retry; the
     * server must then answer with the stored result instead of treating
     * `baseSeq` as stale. Without this, a retry is indistinguishable from a
     * second write and either duplicates events or forces a renumber that
     * skips seqs.
     */
    batchId: string
    /**
     * The `lastSeq` this batch builds on. The server accepts the batch only
     * when it equals its own `lastSeq`, which makes append idempotent-safe and
     * turns a lost response into a detectable conflict instead of a silent
     * duplicate or a hole.
     */
    baseSeq: number
    events: AgentEventDraft[]
    /** Optional per-event dedupe key (diagnostics; `batchId` is the contract). */
    clientEventIds?: string[]
}

export interface AgentEventAppendResult {
    firstSeq: number
    lastSeq: number
    accepted: number
    /** True when this batch was already durable and the result is a replay. */
    replayed?: boolean
}

// ============================================================================
// Inputs (durable intent)
// ============================================================================

/**
 * A user turn adopted mid-run. The loop folds it in at a safe boundary only
 * (no assistant `tool_calls` may be left without its tool result), and frames
 * it with the steering note so the model can judge urgency instead of being
 * forced to abandon the work in flight (see `engine/steering.ts`).
 */
export interface AgentUserMessageInput {
    kind: 'user_message'
    content: string
    contentParts?: unknown
}

export interface AgentToolResultsInput {
    kind: 'tool_results'
    results: ResumeToolResult[]
}

export interface AgentPlanDecisionInput {
    kind: 'plan_decision'
    approved: boolean
    feedback?: string
}

export interface AgentBudgetDecisionInput {
    kind: 'budget_decision'
    granted: boolean
}

/** Every externally-supplied action on a run is one of these. */
export type AgentRunInput =
    | AgentUserMessageInput
    | AgentToolResultsInput
    | AgentPlanDecisionInput
    | AgentBudgetDecisionInput

/**
 * Persisted input row. Written **before** the host is asked to act, then
 * consumed. Two concurrent writers therefore cannot both win: the second
 * insert of the same `idempotencyKey` is a no-op.
 */
export interface AgentRunInputRecord {
    id: string
    runId: string
    input: AgentRunInput
    idempotencyKey?: string
    status: 'pending' | 'consumed'
    createdAt: number
    consumedAt?: number
}

// ============================================================================
// Control
// ============================================================================

/**
 * `cancel` is a control, not an input: it must take effect even when the loop
 * is parked, and it is terminal. It is still persisted so a run cancelled while
 * no host was online ends as CANCELLED rather than being resurrected.
 */
export interface AgentCancelRequest extends AgentFence {
    reason?: string
}

/** Lease renewal plus the control signals the loop needs to react to. */
export interface AgentHeartbeatResult {
    lease: AgentRunLease
    /** A cancel arrived (another device, an admin, the user's other tab). */
    cancelRequested: boolean
    /** Inputs waiting to be consumed; lets the loop wake without polling. */
    pendingInputCount: number
    /** The run reached a terminal state in the durable store. */
    terminal: boolean
}

/** Everything a host needs to adopt a run in one round trip. */
export interface AgentRunClaimRequest {
    hostId: string
    deviceId?: string
    ttlMs?: number
    /** Tool names this host can actually execute (see `missingRunCapabilities`). */
    availableTools?: string[]
    protocolVersion?: number
    /**
     * Same tab reloading: replace the old page's still-live lease (the server
     * bumps the token, fencing the old page). A different tab must not use this.
     */
    takeover?: boolean
}

export interface AgentRunClaimResult {
    protocolVersion: number
    lease: AgentRunLease
    envelope: AgentRunEnvelope
    status: RunStatus
    suspendReason?: AgentSuspendReason
    lastSeq: number
    checkpoint: AgentRunCheckpoint | null
    /** Inputs persisted while no host held the lease, oldest first. */
    pendingInputs: AgentRunInputRecord[]
}

// ============================================================================
// Errors
// ============================================================================

/**
 * Stable error codes. The client branches on `code`, never on message text, so
 * a localised server cannot break the recovery path.
 */
export const AGENT_HOST_ERRORS = {
    /** Presented fence does not match the run's current lease. Re-claim. */
    LEASE_LOST: 'AGENT_LEASE_LOST',
    /** Another host holds a live lease. Do not retry in a tight loop. */
    LEASE_HELD: 'AGENT_LEASE_HELD',
    /** `baseSeq` did not match `lastSeq`; response carries `lastSeq`. */
    SEQ_CONFLICT: 'AGENT_SEQ_CONFLICT',
    /** Event/checkpoint write after a terminal event. Do not retry. */
    RUN_TERMINAL: 'AGENT_RUN_TERMINAL',
    /** Same `idempotencyKey` was already applied; treat as success. */
    INPUT_DUPLICATE: 'AGENT_INPUT_DUPLICATE',
    /** Host does not understand `protocolVersion`. Refuse to run. */
    PROTOCOL_UNSUPPORTED: 'AGENT_PROTOCOL_UNSUPPORTED',
} as const

export type AgentHostErrorCode = (typeof AGENT_HOST_ERRORS)[keyof typeof AGENT_HOST_ERRORS]

// ============================================================================
// Routes (singular definition; the concrete transport is owned by @kn/core)
// ============================================================================

/**
 * Paths are relative to the agent API base (today
 * `/api/knowledge-agent/api/agent/v1`, registered by
 * `@kn/core/src/ai/agent/runtime.ts`). They are declared here so the server
 * implementation and every client share one spelling — the same reason
 * `FILE_CENTER_APIS` lives in `@kn/common`.
 */
export const AGENT_HOST_APIS = {
    CREATE_RUN: { method: 'POST', url: '/runs', name: 'Create Run' },
    CLAIM_RUN: { method: 'POST', url: '/runs/:runId/claim', name: 'Claim Run' },
    HEARTBEAT_RUN: { method: 'POST', url: '/runs/:runId/heartbeat', name: 'Renew Run Lease' },
    APPEND_INPUT: { method: 'POST', url: '/runs/:runId/inputs', name: 'Append Run Input' },
    /** Keep the cross-session task index in step with `update_todos`. */
    SYNC_TODOS: { method: 'POST', url: '/runs/:runId/todos', name: 'Sync Session Tasks' },
    RELEASE_RUN: { method: 'POST', url: '/runs/:runId/release', name: 'Release Run Lease' },
    CANCEL_RUN: { method: 'POST', url: '/runs/:runId/cancel', name: 'Cancel Run' },
    /**
     * Terminal hand-off: the host has appended the terminal event AND written
     * the final checkpoint. Only then may the server project the transcript,
     * summarize the thread and extract the profile. Without this explicit step
     * the projection would race the checkpoint and persist a half turn.
     */
    FINALIZE_RUN: { method: 'POST', url: '/runs/:runId/finalize', name: 'Finalize Run' },
    APPEND_EVENTS: { method: 'POST', url: '/runs/:runId/events', name: 'Append Run Events' },
    READ_EVENTS: { method: 'GET', url: '/runs/:runId/events', name: 'Read Run Events' },
    PUT_CHECKPOINT: { method: 'PUT', url: '/runs/:runId/checkpoint', name: 'Put Run Checkpoint' },
    GET_RUN_STATE: { method: 'GET', url: '/runs/:runId/state', name: 'Get Run State' },
    PENDING_INPUTS: { method: 'GET', url: '/runs/:runId/inputs', name: 'List Pending Run Inputs' },
    ACK_INPUTS: { method: 'POST', url: '/runs/:runId/inputs/ack', name: 'Acknowledge Run Inputs' },
    ACTIVE_RUNS: { method: 'GET', url: '/runs', name: 'List Active Runs' },
    /** One client-triggered goal round: dispatch due goals, settle finished runs. */
    GOAL_TICK: { method: 'POST', url: '/goals/tick', name: 'Goal Tick' },
    /** One client-triggered team round: settle member runs, wake idle agents. */
    TEAM_TICK: { method: 'POST', url: '/teams/tick', name: 'Team Tick' },
} as const

/**
 * Fill `:param` placeholders. Throws on a missing parameter instead of
 * producing a path with the literal `:id` in it (which the gateway would route
 * to a confusing 404).
 */
/**
 * Stateless capability endpoints (web egress). Separate from the host state
 * API on purpose: these hold no run, no lease and no conversation, and the
 * client must not need `fence` to call them.
 */
export const AGENT_TOOL_APIS = {
    WEB_SEARCH: { method: 'POST', url: '/tools/web_search', name: 'Web Search' },
    WEB_FETCH: { method: 'POST', url: '/tools/web_fetch', name: 'Web Fetch' },
} as const

export function fillAgentHostPath(url: string, params: Record<string, string | number>): string {
    return url.replace(/:([A-Za-z0-9_]+)/g, (match, key: string) => {
        const value = params[key]
        if (value === undefined || value === null || value === '') {
            throw new Error('Agent host path is missing parameter "' + key + '" for ' + url)
        }
        return encodeURIComponent(String(value))
    })
}
