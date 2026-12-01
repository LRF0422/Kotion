/**
 * Serializable run state — what a checkpoint has to carry for a client host to
 * resume exactly where the previous one stopped.
 *
 * Deliberately a **subset of the Java `Checkpoint`** for now: the fields the
 * new engine actually reads. Missing today and tracked for the parity phase:
 * `delegations` / `pendingChildWaits` / `scratchpad` / `systemPrompt` /
 * `memoryLines` / `skillFragments` / `deferredTools` / `token`. Adding a field
 * here without a `schemaVersion` bump is a bug: an old client must refuse a
 * checkpoint it cannot interpret rather than silently drop half a run.
 */

import type { AgentChatMessage, AgentTodoItem, PendingToolCall, RunUsage } from '../../agent/types'
import type { AgentRunCheckpoint, AgentRunEnvelope, AgentSuspendReason } from '../protocol'

export const AGENT_RUN_STATE_VERSION = 1

export interface AgentRunState {
    schemaVersion: number
    /** Full conversation the next model call will see (history + run output). */
    messages: AgentChatMessage[]
    /**
     * The canonical-log boundary this run's output starts at. Counted the same
     * way the Java checkpoint counted it: history **plus the system prompt**.
     *
     * The system prompt is not stored in `messages` (the prompt builder prepends
     * it), but the server projector computes `inputMessageCount - 1` as an index
     * into the canonical log, which has no system message. Off by one here
     * inserts every answer *before* the question that produced it — the model
     * then sees `<answer><question>` and re-answers old turns.
     */
    inputMessageCount: number
    /** 1-based step counter; compared against `maxSteps` before each turn. */
    nextStep: number
    maxSteps: number
    /** Assistant text accumulated for the current step. */
    assistantText: string
    /** Long-task working notes (the old backend `scratchpad` tool). */
    scratchpad: string
    pendingToolCalls: PendingToolCall[]
    todos: AgentTodoItem[]
    usage: RunUsage
    /** Plan mode gate: false until the user approves the proposed plan. */
    planGateOpen: boolean
    /** Delegated child runs spawned by this run (survives a checkpoint). */
    delegations: Array<{ callId: string; subRunId: string; task: string; delivered?: boolean }>
    /** The `present_plan` call waiting for a decision. */
    pendingPlanCallId?: string
    /** Raw plan text shown to the user. */
    pendingPlan?: string
    /** Why the run parked; needed to interpret a SUSPENDED checkpoint. */
    suspendReason?: AgentSuspendReason
    /** How many times a token-capped answer was continued (Java: max 3). */
    truncationContinues: number
    /** How many times the unfinished-todo nudge was sent (Java: max 2). */
    todoNudges: number
    /** Last nudged todo signature; a repeated identical list is not re-nudged. */
    lastTodoKey?: string
    /**
     * Input ids already folded into the conversation. Inputs are replayed when
     * an ack was lost, and a replayed user message must not be duplicated.
     */
    appliedInputIds: string[]
}

export function emptyUsage(): RunUsage {
    return { promptTokens: 0, completionTokens: 0, cachedPromptTokens: 0 }
}

export function mergeUsage(total: RunUsage, delta: RunUsage): RunUsage {
    return {
        promptTokens: total.promptTokens + (delta.promptTokens || 0),
        completionTokens: total.completionTokens + (delta.completionTokens || 0),
        cachedPromptTokens: total.cachedPromptTokens + (delta.cachedPromptTokens || 0),
    }
}

export function createRunState(envelope: AgentRunEnvelope, maxSteps: number): AgentRunState {
    return {
        schemaVersion: AGENT_RUN_STATE_VERSION,
        messages: envelope.messages.map(message => ({ ...message })),
        inputMessageCount: envelope.messages.length + 1,
        nextStep: 1,
        maxSteps,
        assistantText: '',
        scratchpad: '',
        pendingToolCalls: [],
        todos: [],
        usage: emptyUsage(),
        // Plan mode starts closed; execute mode is always open.
        planGateOpen: envelope.mode !== 'plan',
        delegations: [],
        truncationContinues: 0,
        todoNudges: 0,
        appliedInputIds: [],
    }
}

/**
 * Restore a checkpoint or start fresh. A version mismatch is fatal on purpose:
 * guessing at an unknown snapshot would silently lose pending tool calls, and
 * the host would then execute a half batch.
 */
export function restoreRunState(
    checkpoint: AgentRunCheckpoint | null,
    envelope: AgentRunEnvelope,
    maxSteps: number
): AgentRunState {
    if (!checkpoint) return createRunState(envelope, maxSteps)
    const snapshot = checkpoint.state as Partial<AgentRunState> | null | undefined
    if (!snapshot || typeof snapshot !== 'object') {
        throw new Error('Agent checkpoint has no usable state')
    }
    if (snapshot.schemaVersion !== AGENT_RUN_STATE_VERSION) {
        throw new Error(
            'Agent checkpoint schema ' + String(snapshot.schemaVersion) + ' is not supported (expected ' +
            AGENT_RUN_STATE_VERSION + ')'
        )
    }
    return {
        ...createRunState(envelope, maxSteps),
        ...snapshot,
        schemaVersion: AGENT_RUN_STATE_VERSION,
        messages: Array.isArray(snapshot.messages) ? snapshot.messages : envelope.messages,
        scratchpad: typeof snapshot.scratchpad === 'string' ? snapshot.scratchpad : '',
        inputMessageCount:
            typeof snapshot.inputMessageCount === 'number'
                ? snapshot.inputMessageCount
                : envelope.messages.length + 1,
        pendingToolCalls: Array.isArray(snapshot.pendingToolCalls) ? snapshot.pendingToolCalls : [],
        todos: Array.isArray(snapshot.todos) ? snapshot.todos : [],
        delegations: Array.isArray(snapshot.delegations) ? snapshot.delegations : [],
        usage: snapshot.usage ?? emptyUsage(),
        appliedInputIds: Array.isArray(snapshot.appliedInputIds) ? snapshot.appliedInputIds : [],
    }
}

/** Keep the dedupe list bounded; inputs older than this can never reappear. */
export function rememberAppliedInput(state: AgentRunState, inputId: string): void {
    state.appliedInputIds.push(inputId)
    if (state.appliedInputIds.length > 200) {
        state.appliedInputIds.splice(0, state.appliedInputIds.length - 200)
    }
}