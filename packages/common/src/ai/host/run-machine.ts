/**
 * Pure run state machine — the part of the loop's control flow that must be
 * identical on every host (server today, browser/Electron tomorrow).
 *
 * The Java loop mutates status inline while a thread blocks on tool results,
 * plan approval, budget grants and delegated children. That is exactly the
 * behaviour a client host cannot copy: a browser tab can be closed at any
 * suspension point. So the transition rules are extracted here as a pure
 * function of `(status, suspendReason, pendingToolCalls, event)`, and the loop
 * only decides *which* event to emit.
 *
 * Deliberate non-goals: this module does not allocate `seq`, does not persist,
 * and does not model timeouts. Those belong to the event appender and the
 * checkpoint sync. It answers one question: **may this event be applied to this
 * run, and what is the resulting status?**
 */

import type { RunStatus } from '../agent/types'
import type { AgentSuspendReason } from './protocol'

/** The subset of an event the machine needs. Keeps tests free of payload noise. */
export interface RunMachineEvent {
    type: string
    /** Only read for `run.suspended`; ignored otherwise. */
    reason?: AgentSuspendReason
}

/** Everything about the current run the machine needs. */
export interface RunMachineState {
    status: RunStatus
    suspendReason?: AgentSuspendReason
    /** Calls still outstanding when a `tool.completed` arrives. */
    pendingToolCalls?: number
}

/** Raised on an event that is not legal in the current state. */
export class AgentRunTransitionError extends Error {
    readonly code = 'AGENT_RUN_TRANSITION_INVALID'
    readonly status: RunStatus
    readonly eventType: string

    constructor(status: RunStatus, eventType: string) {
        super('Event "' + eventType + '" is not valid while the run is ' + status)
        this.name = 'AgentRunTransitionError'
        this.status = status
        this.eventType = eventType
    }
}

const TERMINAL: ReadonlySet<RunStatus> = new Set<RunStatus>(['COMPLETED', 'FAILED', 'CANCELLED'])

export function isTerminalStatus(status: RunStatus): boolean {
    return TERMINAL.has(status)
}

/** True when a host may still make progress on the run (or park it). */
export function isActiveStatus(status: RunStatus): boolean {
    return !isTerminalStatus(status)
}

/**
 * Lines up with the Java `RunStatus` docblock:
 *
 * ```
 * QUEUED → RUNNING ⇄ WAITING_TOOLS
 *                ⇄ SUSPENDED
 *          → COMPLETED | FAILED | CANCELLED
 * ```
 *
 * `SUSPENDED.children` is a special case: the parent keeps working until it
 * actually needs the children, then parks. A child completing while parked
 * wakes it back up — that event arrives on the parent's stream as
 * `sub.completed` / `sub.failed`.
 */
export function nextRunStatus(state: RunMachineState, event: RunMachineEvent): RunStatus {
    const { status } = state
    const type = event.type

    if (isTerminalStatus(status)) {
        throw new AgentRunTransitionError(status, type)
    }

    switch (type) {
        case 'run.created':
            // Only a fresh run may be created. A replayed `run.created` after
            // recovery is a caller bug: the host must start from the checkpoint
            // and append only new events.
            return requireStatus(status, 'QUEUED', type) ? 'RUNNING' : status

        case 'step.started':
        case 'text.delta':
        case 'reasoning.delta':
        case 'tool.requested':
        case 'sub.spawned':
        case 'plan.proposed':
        case 'todo.updated':
        case 'user.message':
            // Streaming and request events are only meaningful while the model
            // turn is live. `user.message` is adopted at a step boundary, which
            // is still RUNNING.
            return requireStatus(status, 'RUNNING', type) ? 'RUNNING' : status

        case 'tool.completed': {
            // Backend tools complete inline while RUNNING. Frontend tools park
            // the run; it resumes only when *all* outstanding calls are back,
            // otherwise the next iteration would see a half-filled batch.
            if (status === 'RUNNING') return 'RUNNING'
            if (status !== 'WAITING_TOOLS') throw new AgentRunTransitionError(status, type)
            // Unknown remaining count must keep the run parked: resuming on a
            // guess would start the next model turn with results missing from
            // the conversation, which providers reject as an orphan tool call.
            if (state.pendingToolCalls === undefined) return 'WAITING_TOOLS'
            return state.pendingToolCalls > 0 ? 'WAITING_TOOLS' : 'RUNNING'
        }

        case 'sub.completed':
        case 'sub.failed':
            // A parked parent wakes when its children report. While RUNNING the
            // parent simply records the result and keeps going.
            if (status === 'RUNNING') return 'RUNNING'
            if (status === 'SUSPENDED' && state.suspendReason === 'children') return 'RUNNING'
            throw new AgentRunTransitionError(status, type)

        case 'run.suspended': {
            // `WAITING_TOOLS -> SUSPENDED` exists only for the server's
            // `client_detached` path (a client vanished while tools were
            // pending). A client host never emits it, but the server validates
            // its own events with this same table, so keep the edge.
            if (status === 'WAITING_TOOLS') return 'SUSPENDED'
            requireStatus(status, 'RUNNING', type)
            return event.reason === 'waiting_tools' ? 'WAITING_TOOLS' : 'SUSPENDED'
        }

        case 'run.completed':
        case 'run.failed':
        case 'run.cancelled':
            // Cancellation can land in any active state, including while parked.
            return type === 'run.completed' ? 'COMPLETED' : type === 'run.failed' ? 'FAILED' : 'CANCELLED'

        default:
            throw new AgentRunTransitionError(status, type)
    }
}

/**
 * The inverse of `nextRunStatus`: can a user action (tool results / plan
 * decision / budget grant / user turn) be applied right now? The UI uses this
 * to enable the approval buttons instead of optimistically showing them and
 * then failing.
 */
export function canAcceptInput(state: RunMachineState, inputKind: string): boolean {
    const { status, suspendReason } = state
    if (isTerminalStatus(status)) return false
    switch (inputKind) {
        case 'tool_results':
            return status === 'WAITING_TOOLS' || status === 'SUSPENDED'
        case 'plan_decision':
            return status === 'SUSPENDED' && suspendReason === 'plan_approval'
        case 'budget_decision':
            return status === 'SUSPENDED' && suspendReason === 'budget'
        case 'user_message':
            // Mid-run steering is allowed while the model turn is live; parked
            // runs take the turn once they wake.
            return status === 'RUNNING' || status === 'WAITING_TOOLS' || status === 'SUSPENDED'
        default:
            return false
    }
}

/**
 * Validate that a batch continues the durable log exactly. A gap is never
 * "skipped": the client's recovery path is checkpoint + replay, and silently
 * accepting a hole would corrupt every transcript projection downstream.
 */
export function assertContiguousSeq(events: ReadonlyArray<{ seq: number }>, baseSeq: number): void {
    let expected = baseSeq + 1
    for (const event of events) {
        if (event.seq !== expected) {
            throw new Error(
                'Agent event sequence is not contiguous: expected ' + expected + ', received ' + event.seq
            )
        }
        expected++
    }
}

function requireStatus(status: RunStatus, expected: RunStatus, type: string): boolean {
    if (status !== expected) {
        throw new AgentRunTransitionError(status, type)
    }
    return true
}