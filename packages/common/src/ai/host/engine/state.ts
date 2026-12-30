/**
 * Serializable run state — what a checkpoint has to carry for a client host to
 * resume exactly where the previous one stopped.
 *
 * Deliberately a **subset of the Java `Checkpoint`** for now: the fields the
 * new engine actually reads. Missing today and tracked for the parity phase:
 * `delegations` / `pendingChildWaits` / `scratchpad` / `systemPrompt` /
 * `memoryLines` / `skillFragments` / `token`. Adding a field
 * here without a `schemaVersion` bump is a bug: an old client must refuse a
 * checkpoint it cannot interpret rather than silently drop half a run.
 */

import type {
    AgentChatMessage,
    AgentTodoItem,
    AgentToolSpec,
    PendingToolCall,
    RunUsage,
} from '../../agent/types'
import type { AgentRunCheckpoint, AgentRunEnvelope, AgentSuspendReason } from '../protocol'
import type { AgentGroundingReport, AgentObservation } from './grounding'
import { containsUntrustedData } from '../../security/untrusted-content'

export const AGENT_RUN_STATE_VERSION = 1

export interface AgentRunState {
    schemaVersion: number
    /** Full conversation the next model call will see (history + run output). */
    messages: AgentChatMessage[]
    /**
     * How many leading messages in `messages` are projected history (injected
     * context + the current user turn); the rest is this run's output.
     *
     * A client checkpoint has **no system message** (the prompt builder prepends
     * it). The server detects this shape via `schemaVersion` and uses a
     * different insertion index than for a Java checkpoint.
     */
    inputMessageCount: number
    /** 1-based step counter. */
    nextStep: number
    /** Retained for checkpoint/API compatibility; the engine no longer enforces it. */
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
     * How many times the duplicate-read guard has prompted the model. It is
     * bounded like the todo nudge: a model that ignores the same reminder
     * twice needs a different intervention, not a third copy.
     */
    loopNudges: number
    /**
     * Signatures (tool + arguments + result) already covered by a loop nudge.
     * Kept per run so an unchanged duplicate is not nudged again on the next
     * turn; a re-read after an edit returns a different result and gets its
     * own signature.
     */
    loopNudgedKeys: string[]
    /**
     * Input ids already folded into the conversation. Inputs are replayed when
     * an ack was lost, and a replayed user message must not be duplicated.
     */
    appliedInputIds: string[]
    /**
     * What this run actually observed (tool results), newest last. The model
     * sees a compact index of it every turn, and the grounding guard reasons
     * over it before the answer is allowed to complete.
     */
    observations: AgentObservation[]
    /** How many times the grounding guard asked for one bounded repair (max 1). */
    groundingRepairs: number
    /**
     * True once this run has observed untrusted content (a fenced tool result,
     * an external task/event context, or an inherited taint from the parent
     * run). While true, mutating client-tool calls carry `approvalRequired` so
     * the surface must obtain explicit human approval before executing them.
     * Checkpointed so a reload cannot silently drop the gate.
     */
    untrustedContent?: boolean
    /** Latest grounding verdict; only carried to the UI when unverified. */
    grounding?: AgentGroundingReport
    /**
     * One-shot repair instruction injected into the next request's volatile
     * tail. Never written to `messages` / the checkpoint history.
     */
    groundingNudge?: string
    /**
     * Tools a client result handed over mid-run (`load_skill` delivers a
     * skill's specs under `activateTools`). Routable for the rest of the run
     * but never sent in the request's `tools`: the schema already reached the
     * model inside that tool result, and growing `tools` would invalidate the
     * provider's cached prefix. Checkpointed, or a resumed run would reject the
     * very tools it was just told it may call.
     */
    activatedTools: AgentToolSpec[]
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
        inputMessageCount: envelope.messages.length,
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
        loopNudges: 0,
        loopNudgedKeys: [],
        appliedInputIds: [],
        observations: [],
        groundingRepairs: 0,
        untrustedContent: envelopeStartsWithUntrustedContent(envelope),
        activatedTools: [],
    }
}

/**
 * A run starts tainted when it was created from external context, when the
 * injected context is itself a fenced external block (task-data/event-data/
 * plugin-context), or when the persisted history already contains a fenced
 * tool result. All of these are host-emitted wrappers, so content can add taint
 * but can never remove it.
 */
function envelopeStartsWithUntrustedContent(envelope: AgentRunEnvelope): boolean {
    if (envelope.untrustedContext === true) return true
    if (containsUntrustedData(envelope.contextNote)) return true
    return envelope.messages.some(message =>
        containsUntrustedData(message.content)
        || (Array.isArray(message.contentParts) && message.contentParts.some(part =>
            part && part.type === 'text' && containsUntrustedData(part.text ?? '')
        )),
    )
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
                : envelope.messages.length,
        pendingToolCalls: Array.isArray(snapshot.pendingToolCalls) ? snapshot.pendingToolCalls : [],
        todos: Array.isArray(snapshot.todos) ? snapshot.todos : [],
        delegations: Array.isArray(snapshot.delegations) ? snapshot.delegations : [],
        loopNudges: typeof snapshot.loopNudges === 'number' ? snapshot.loopNudges : 0,
        loopNudgedKeys: Array.isArray(snapshot.loopNudgedKeys)
            ? snapshot.loopNudgedKeys.filter((key): key is string => typeof key === 'string')
            : [],
        usage: snapshot.usage ?? emptyUsage(),
        appliedInputIds: Array.isArray(snapshot.appliedInputIds) ? snapshot.appliedInputIds : [],
        // Added after v1 shipped: an old checkpoint simply has none of these.
        observations: Array.isArray(snapshot.observations) ? snapshot.observations : [],
        groundingRepairs: typeof snapshot.groundingRepairs === 'number' ? snapshot.groundingRepairs : 0,
        grounding: snapshot.grounding && typeof snapshot.grounding === 'object'
            ? snapshot.grounding
            : undefined,
        activatedTools: Array.isArray(snapshot.activatedTools) ? snapshot.activatedTools : [],
    }
}

/** Keep the dedupe list bounded; inputs older than this can never reappear. */
export function rememberAppliedInput(state: AgentRunState, inputId: string): void {
    state.appliedInputIds.push(inputId)
    if (state.appliedInputIds.length > 200) {
        state.appliedInputIds.splice(0, state.appliedInputIds.length - 200)
    }
}
