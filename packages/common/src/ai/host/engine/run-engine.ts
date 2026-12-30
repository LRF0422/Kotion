/**
 * Client-hosted run engine — the TypeScript replacement for the Java
 * `AgentLoop`.
 *
 * The shape is deliberately different from the Java original: there is no
 * thread and no blocking wait. One call to `run()` drives the run until it is
 * terminal or **parked** (waiting for tool results, a plan decision or a budget
 * grant). Parking returns control to the host, which keeps the lease alive; a
 * later `resume()` continues from exactly that point.
 *
 * That inversion is what makes the move to a browser possible:
 *
 * - a tab can be closed at any suspension point without losing the run;
 * - an input that arrives while the run is parked is durable (`agent_run_input`)
 *   before it is consumed, so a crash cannot swallow an approval;
 * - a second host can take over after the lease expires, because the checkpoint
 *   carries pending calls and the event log carries the rest.
 *
 * Scope: text turns, client tools + suspend/resume, truncation continuation,
 * cancel, checkpoint and terminal finalize. Context compaction is applied to
 * every request by `context-compaction.ts` (the port of the server-side
 * `ContextManager` budget gate).
 */

import { resolveToolName, unknownToolError } from '../../agent/tool-name-recovery'
import type { ToolsRecord } from '../../types'
import { parseToolArgs } from '../../agent/types'
import type {
    AgentChatMessage,
    AgentEvent,
    AgentToolSpec,
    PendingToolCall,
    ResumeToolResult,
    RunStatus,
} from '../../agent/types'
import { isTruncatedFinish, LlmProxyError, type AgentLlmClient } from '../llm'
import {
    AGENT_HOST_ERRORS,
    type AgentFence,
    type AgentEventDraft,
    type AgentRunClaimResult,
    type AgentRunEnvelope,
    type AgentRunInputRecord,
} from '../protocol'
import { isTerminalStatus, nextRunStatus } from '../run-machine'
import { AgentStateError, type AgentHostStateApi } from '../state-client'
import { AgentEventJournal } from './journal'
import {
    AGENT_RUN_STATE_VERSION,
    createRunState,
    mergeUsage,
    rememberAppliedInput,
    restoreRunState,
    type AgentRunState,
} from './state'
import { ToolCallAccumulator } from '../tool-call-accumulator'
import {
    appendObservation,
    buildObservationIndex,
    checkGrounding,
    observationFromResult,
    type ObservationFromResultOptions,
} from './grounding'
import {
    executeNativeTool,
    isNativeTool,
    type AgentMemoryPort,
    type AgentSubAgentPort,
    type AgentTeamPort,
    type AgentWebPort,
} from './native-tools'
import { USER_STEER_NOTE } from './steering'
import { compactAgentPromptMessages } from '../context-compaction'
import {
    TAINT_BLOCKED_NATIVE_TOOLS,
    buildUntrustedToolApproval,
    isUntrustedToolResult,
    wrapUntrustedToolResult,
} from '../../security/untrusted-content'

/** Context handed to the prompt builder; it owns system/skills/context blocks. */
export interface AgentPromptContext {
    envelope: AgentRunEnvelope
    state: AgentRunState
}

export type AgentPromptBuilder = (context: AgentPromptContext) => AgentChatMessage[]

export interface AgentRunEngineOptions {
    state: AgentHostStateApi
    llm: AgentLlmClient
    prompts: AgentPromptBuilder
    newId?: () => string
    now?: () => number
    /** Local live events for the UI (arrive before durability). */
    onEvent?: (event: AgentEvent) => void
    /** Durable server cursor after a batch commits. */
    onCommit?: (seq: number) => void
    onWarning?: (message: string, meta?: unknown) => void
    /** Server-backed long-term memory, injected by the host. */
    memory?: AgentMemoryPort
    /** Stateless web egress, injected by the host. */
    web?: AgentWebPort
    /** Child run orchestration, injected by the host. */
    subAgents?: AgentSubAgentPort
    /** Resident-team tools, injected for a team-bound run. */
    team?: AgentTeamPort
    /**
     * Automatic prompt compaction (history folding + oversized tool-result
     * pruning). On by default; set false to send the full transcript and let
     * the provider's context window be the only limit.
     */
    compactContext?: boolean
}

export type AgentRunStopReason = 'terminal' | 'parked' | 'cancelled' | 'lease_lost'

export interface AgentRunOutcome {
    runId: string
    status: RunStatus
    reason: AgentRunStopReason
}

/** Continuation prompt for a token-capped answer (parity: Java `AgentLoop`). */
const TRUNCATION_NUDGE =
    '你的上一条回复因输出长度上限被截断。请从中断处继续，直接调用必要的工具，' +
    '不要重复已完成的步骤，也不要只描述计划。'

const MAX_TRUNCATION_CONTINUES = 3
const DEFAULT_MAX_STEPS = 100
const DEFAULT_SAFETY_MAX_STEPS = 5000
const DEFAULT_WAIT_FOR_CHILDREN_SEC = 120

class AgentStepLimitError extends Error {
    readonly code = 'run_step_limit'

    constructor(limit: number) {
        super('运行步数超过安全上限（' + limit + ' 步），已停止以避免无限循环。')
        this.name = 'AgentStepLimitError'
    }
}

/**
 * One-shot grounding repair. The answer stays in the transcript (the user has
 * already seen it); the model is asked to retract or qualify what it cannot
 * support. At most once per run — this must never loop.
 */
const GROUNDING_NUDGE =
    '你的回答包含未能映射到本轮工具观测的行动/引用（例如声称已完成但没有任何成功的工具结果，或引用了未出现过的链接）。' +
    '请修正这些陈述，或明确说明它们未经工具验证；只陈述【已观测事实】索引能够支持的内容。'

/**
 * Unfinished task list = the turn is not done. Java `AgentLoop` nudge (max 2,
 * once per distinct open list); without it the ending condition only looked at
 * "this turn has no tool calls" and the model could summarize and stop while
 * most of its own plan was still pending.
 */
const MAX_TODO_CONTINUES = 2

/** How many open titles the nudge spells out (a long list is not a reminder). */
const TODO_NUDGE_MAX_TITLES = 10

/**
 * The run's working notes are injected into every request from state, so a
 * compaction that folds the original tool results cannot delete them. The
 * message is never written to `state.messages`.
 */
const WORKING_MEMORY_MESSAGE_NAME = '__context_scratchpad__'

/**
 * A model that repeats a read-only call with identical arguments and gets the
 * identical result is re-deriving something compaction already folded away.
 * One soft reminder per signature (bounded per run) points it at its working
 * memory. A legitimate re-read after an edit returns a different result and
 * therefore a different signature, so it is not flagged.
 */
const MAX_LOOP_NUDGES = 2

/**
 * Tools whose repeated identical result is how they work (waiting for a task
 * or reading messages). Reminding the model that it "already read" them would
 * push it to stop waiting.
 */
const LOOP_GUARD_SKIP_TOOLS = new Set([
    'wait_for_children',
    'team_inbox',
    'getBackgroundTask',
    'getLongTask',
    'getLongTaskLogs',
])

export class AgentRunEngine {
    private readonly options: AgentRunEngineOptions
    private journal: AgentEventJournal | null = null
    private envelope: AgentRunEnvelope | null = null
    private fence: AgentFence | null = null
    private runState: AgentRunState | null = null
    private status: RunStatus = 'QUEUED'
    private inbox: AgentRunInputRecord[] = []
    /**
     * Input ids that have been applied to the in-memory state but whose ack is
     * waiting for a checkpoint that contains them. Acking before that write
     * meant a takeover/refresh after a lost checkpoint saw the input consumed
     * and dropped it. Flushed after every successful checkpoint write.
     */
    private pendingAcks: string[] = []
    /**
     * Once a run's checkpoint has exceeded the host cap, stop retrying the
     * oversized payload first: large state only grows during a run, and each
     * failed attempt made the host parse and reject the whole thing twice.
     */
    private checkpointCompacted = false
    private abort: AbortController | null = null
    private cancelled = false
    /**
     * Reasoning streamed during the CURRENT model step. It is attached to the
     * assistant message that step produces: providers that support thinking
     * with tools (DeepSeek, for example) require `reasoning_content` of every
     * previous assistant turn to be passed back. Without it the model loses
     * its own conclusions between tool calls and re-derives the same plan on
     * every step. Reset together with `assistantText` at each new step.
     */
    private assistantReasoning = ''
    /** Waiters parked on a cancellable tool call (see `raceCancel`). */
    private readonly cancelWaiters = new Set<() => void>()
    private leaseLost = false
    private driving = false
    /** Terminal failure this engine wrote, for `RunView.errorCode/errorMessage`. */
    private failureState: { code: string; message: string } | null = null

    constructor(options: AgentRunEngineOptions) {
        this.options = options
    }

    /** State after `run`/`resume`; exposed for the host's local run view. */
    get state(): AgentRunState | null {
        return this.runState
    }

    /**
     * Why the run failed, when it did. The local view used to drop this, so a
     * surface that only had the view (re-attach, terminal re-sync) showed
     * "unknown error" for a failure whose message existed all along.
     */
    get failure(): { code: string; message: string } | null {
        return this.failureState
    }

    get runStatus(): RunStatus {
        return this.status
    }

    get runId(): string | null {
        return this.envelope?.runId ?? null
    }

    /**
     * Take over a claimed run and drive it. `claim.pendingInputs` are applied at
     * the first safe boundary, which is what makes crash recovery transparent.
     */
    /**
     * Initialise from a claim without driving. The manager calls this before
     * returning a restored run to the UI, so a history pane immediately sees
     * `pendingTools` instead of waiting for the first engine tick.
     */
    prepare(claim: AgentRunClaimResult): void {
        if (this.journal) return // idempotent: run() calls prepare too
        const envelope = claim.envelope
        this.envelope = envelope
        this.fence = {
            runId: envelope.runId,
            hostId: claim.lease.hostId,
            fencingToken: claim.lease.fencingToken,
        }
        this.status = claim.status
        this.runState = restoreRunState(
            claim.checkpoint,
            envelope,
            envelope.maxSteps && envelope.maxSteps > 0 ? envelope.maxSteps : DEFAULT_MAX_STEPS
        )
        this.journal = new AgentEventJournal({
            runId: envelope.runId,
            fence: this.fence,
            state: this.options.state,
            startSeq: claim.lastSeq,
            newId: this.options.newId ?? defaultId,
            onEvent: this.options.onEvent,
            onCommit: this.options.onCommit,
        })
        this.inbox = claim.pendingInputs.slice()
        if (claim.checkpoint) {
            // The server row's status is not authoritative for a parked run:
            // the host writes suspend state into the checkpoint, while the row
            // may still say RUNNING (or QUEUED for a recovered run). Derive
            // from the checkpoint so a recovered view shows the truth.
            if (this.runState.pendingToolCalls.length > 0) {
                this.status = 'WAITING_TOOLS'
            } else if (this.runState.suspendReason) {
                this.status = this.runState.suspendReason === 'waiting_tools' ? 'WAITING_TOOLS' : 'SUSPENDED'
            } else if (this.runState.pendingPlanCallId) {
                this.status = 'SUSPENDED'
            } else if (this.status === 'QUEUED' || this.status === 'SUSPENDED' || this.status === 'WAITING_TOOLS') {
                // The row's status lags behind the checkpoint (e.g. a plan
                // decision was applied and checkpointed, then the process
                // died before the next event). An empty park state means the
                // run was resumed, not parked; leave it stuck and even a
                // user_message could never wake it.
                this.status = 'RUNNING'
            }
        } else if (this.status === 'QUEUED') {
            this.transition({ type: 'run.created' })
            this.journal.append({
                type: 'run.created',
                runId: envelope.runId,
                conversationId: envelope.conversationId,
                model: envelope.model,
                mode: envelope.mode,
            })
        }
    }

    /** Take over a claimed run and drive it to the next park/terminal. */
    async run(claim: AgentRunClaimResult): Promise<AgentRunOutcome> {
        this.prepare(claim)
        return this.drive()
    }

    /** Apply newly arrived inputs (tool results, plan/budget decision, turn). */
    async resume(inputs: AgentRunInputRecord[]): Promise<AgentRunOutcome> {
        if (!this.journal) throw new Error('AgentRunEngine.resume() before run()')
        this.offerInputs(inputs)
        return this.drive()
    }

    /**
     * Put already-durable inputs in the engine's inbox without starting a
     * drive. The manager uses this for a mid-run steer: the current drive can
     * adopt the user turn at its next safe boundary instead of waiting behind
     * the drive (where a terminal outcome would drop it). A later queued
     * resume([]) only wakes a parked engine; duplicate ids are ignored here and
     * again per-record when the inbox is consumed.
     */
    offerInputs(inputs: readonly AgentRunInputRecord[]): void {
        const known = new Set(this.inbox.map(record => record.id))
        for (const input of inputs) {
            if (input.status === 'consumed' || known.has(input.id)) continue
            known.add(input.id)
            this.inbox.push(input)
        }
    }

    /** Cooperative cancel: stops the model stream and writes a terminal event. */
    async cancel(): Promise<void> {
        if (this.cancelled) return
        this.cancelled = true
        this.abort?.abort()
        // Children are part of the work the user stopped. Cancelling only the
        // parent left delegated agents editing the page under their own run id —
        // visually exactly "the old task is still running".
        const children = (this.runState?.delegations ?? []).map(item => item.subRunId)
        if (children.length > 0) {
            void this.options.subAgents?.cancel?.(children)
        }
        for (const wake of Array.from(this.cancelWaiters)) wake()
        this.cancelWaiters.clear()
    }

    /**
     * Resolve with the promise's value, or as soon as the run is cancelled.
     * Long-awaited tool calls (`wait_for_children`) park the drive loop where the
     * loop's own `cancelled` check cannot run; without this the run sat
     * "cancelling" until the call's own timeout (up to an hour).
     */
    private raceCancel<T>(promise: Promise<T>): Promise<{ value: T } | { cancelled: true }> {
        if (this.cancelled) return Promise.resolve({ cancelled: true })
        return new Promise((resolve, reject) => {
            const wake = () => {
                this.cancelWaiters.delete(wake)
                resolve({ cancelled: true })
            }
            this.cancelWaiters.add(wake)
            promise.then(
                value => {
                    this.cancelWaiters.delete(wake)
                    resolve({ value })
                },
                error => {
                    this.cancelWaiters.delete(wake)
                    reject(error)
                },
            )
        })
    }

    // ------------------------------------------------------------------
    // drive loop
    // ------------------------------------------------------------------

    private async drive(): Promise<AgentRunOutcome> {
        if (this.driving) throw new Error('AgentRunEngine is already driving')
        this.driving = true
        try {
            for (;;) {
                if (isTerminalStatus(this.status)) return this.outcome('terminal')
                if (this.cancelled) {
                    await this.finishCancelled()
                    return this.outcome('cancelled')
                }

                const heartbeat = await this.renewLease()
                // Terminal wins over cancel: a run cancelled from another device
                // may already be terminal in the store, and appending a second
                // terminal event would be rejected (and, worse, retried).
                if (heartbeat.terminal) {
                    return this.outcome('parked')
                }
                if (heartbeat.cancelRequested) {
                    this.cancelled = true
                    continue
                }

                await this.consumeInbox()
                if (this.cancelled) continue

                if (this.status === 'WAITING_TOOLS') {
                    if (this.pendingCalls().length > 0) {
                        await this.checkpointBeforePark()
                        return this.outcome('parked')
                    }
                    this.status = 'RUNNING'
                    this.runState!.suspendReason = undefined
                }
                if (this.status === 'SUSPENDED') {
                    // Budget/plan/children parks stay parked until an input
                    // changes the status; consumeInbox() already applied any.
                    await this.checkpointBeforePark()
                    return this.outcome('parked')
                }

                // Safety ceiling, not an interactive budget: legacy maxSteps is
                // intentionally left advisory, but a model that keeps calling
                // tools forever must still have an absolute stop. Headless
                // plugin/goal/team runs fail here rather than park forever.
                const safetyMax = this.envelope?.safetyMaxSteps
                const absoluteMaxSteps = safetyMax && safetyMax > 0
                    ? safetyMax : DEFAULT_SAFETY_MAX_STEPS
                if (this.runState!.nextStep > absoluteMaxSteps) {
                    throw new AgentStepLimitError(absoluteMaxSteps)
                }

                // No step-budget suspension: a run keeps stepping until it
                // reaches a terminal state or is cancelled. `maxSteps` and the
                // legacy `budget_decision` input are kept so old checkpoints
                // and already-parked runs still restore/resume.
                await this.saveCheckpoint()
                this.journal!.append({ type: 'step.started', step: this.runState!.nextStep })

                const turn = await this.runModelTurn()
                if (this.cancelled) {
                    await this.finishCancelled()
                    return this.outcome('cancelled')
                }
                if (turn === 'terminal') return this.outcome('terminal')
                // The step happened even when it ended parked: the next one is
                // nextStep+1 (Java increments before handling tool waits too).
                this.runState!.nextStep += 1
                if (turn === 'parked') return this.outcome('parked')
            }
        } catch (error) {
            if (this.leaseLost || isLeaseLost(error)) {
                // A newer host owns the run now. Writing anything (even a
                // failure) would corrupt its stream.
                return this.outcome('lease_lost')
            }
            if (this.cancelled) {
                await this.finishCancelled()
                return this.outcome('cancelled')
            }
            await this.fail(error)
            return this.outcome('terminal')
        } finally {
            this.driving = false
        }
    }

    private async renewLease() {
        try {
            return await this.options.state.heartbeat(this.envelope!.runId, this.fence!)
        } catch (error) {
            if (isLeaseLost(error)) this.leaseLost = true
            throw error
        }
    }

    // ------------------------------------------------------------------
    // inbox
    // ------------------------------------------------------------------

    private async consumeInbox(): Promise<void> {
        if (this.inbox.length === 0) return
        const records = this.inbox
        this.inbox = []
        const deferred: AgentRunInputRecord[] = []
        for (const record of records) {
            if (record.status === 'consumed') continue
            if (this.runState!.appliedInputIds.includes(record.id)) continue
            // A user turn may only land where the conversation is whole: after
            // the tool batch it interrupted. Applying it now would split an
            // assistant `tool_calls` message from the tool result it is owed
            // (pending frontend calls, or a plan decision that becomes the
            // `present_plan` result), which providers reject, and the model
            // would lose the pairing it reads the result through. It stays
            // pending and rides the next boundary.
            if (record.input.kind === 'user_message' && this.owesToolResult()) {
                deferred.push(record)
                continue
            }
            this.applyInput(record)
        }
        // Tool results in this same batch may have made the boundary safe: fold
        // the steer in now instead of one more model step later.
        if (deferred.length > 0 && !this.owesToolResult()) {
            for (const record of deferred) this.applyInput(record)
            deferred.length = 0
        }
        if (deferred.length > 0) this.inbox.unshift(...deferred)
        const ackable = records
            .filter(record => !deferred.some(item => item.id === record.id))
            .map(record => record.id)
        if (ackable.length === 0) return
        // Keep the ids unacked until a checkpoint carries the resulting state.
        // A crash before that write then replays the input (appliedInputIds
        // makes an already-applied replay a no-op) instead of losing it.
        await this.journal!.flush()
        const pending = new Set(this.pendingAcks)
        for (const id of ackable) pending.add(id)
        this.pendingAcks = Array.from(pending)
    }

    /**
     * Is the conversation still owed a `tool` message for an assistant
     * `tool_calls` turn? While it is, a `user` turn must wait: providers reject
     * (and models misread) a user message wedged between the call and its result.
     */
    private owesToolResult(): boolean {
        return this.runState!.pendingToolCalls.length > 0 || this.runState!.pendingPlanCallId !== undefined
    }

    private applyInput(record: AgentRunInputRecord): void {
        switch (record.input.kind) {
            case 'tool_results':
                this.applyToolResults(record.input.results)
                break
            case 'user_message':
                this.applyUserMessage(record.input.content, record.input.contentParts)
                break
            case 'plan_decision': {
                const callId = this.runState!.pendingPlanCallId
                if (callId) {
                    this.runState!.messages.push({
                        role: 'tool',
                        tool_call_id: callId,
                        name: 'present_plan',
                        content: stringifyToolResult(
                            record.input.approved
                                ? { approved: true }
                                : { approved: false, feedback: record.input.feedback ?? '' }
                        ),
                    })
                    this.journal!.append({
                        type: 'tool.completed',
                        callId,
                        tool: 'present_plan',
                        ok: record.input.approved,
                        result: { approved: record.input.approved },
                        durationMs: 0,
                    })
                    this.recordObservation(
                        'present_plan',
                        callId,
                        record.input.approved,
                        stringifyToolResult({ approved: record.input.approved }),
                        this.now(),
                        { status: record.input.approved ? 'ok' : 'blocked', trust: 'user' }
                    )
                }
                this.runState!.planGateOpen = record.input.approved
                this.runState!.pendingPlanCallId = undefined
                this.runState!.pendingPlan = undefined
                this.status = 'RUNNING'
                this.runState!.suspendReason = undefined
                break
            }
            case 'budget_decision':
                if (record.input.granted) {
                    this.runState!.maxSteps += this.envelope!.maxSteps ?? DEFAULT_MAX_STEPS
                    this.status = 'RUNNING'
                    this.runState!.suspendReason = undefined
                }
                break
        }
        rememberAppliedInput(this.runState!, record.id)
    }

    private applyToolResults(results: ResumeToolResult[]): void {
        const pending = this.runState!.pendingToolCalls
        const specs = this.routableSpecs()
        for (const result of results) {
            const index = pending.findIndex(call => call.callId === result.callId)
            if (index < 0) continue // idempotent: duplicate/unknown call
            const [call] = pending.splice(index, 1)
            const rawContent = result.ok
                ? stringifyToolResult(result.result)
                : stringifyToolResult({ error: result.error ?? '工具执行失败' })
            const untrusted = isUntrustedToolResult(call.tool, specs.get(call.tool)?.readOnly)
            if (untrusted) {
                // A read observed data the model did not author. From here on a
                // mutating call needs explicit human approval (host gate).
                this.runState!.untrustedContent = true
            }
            const content = untrusted ? wrapUntrustedToolResult(rawContent) : rawContent
            this.runState!.messages.push({
                role: 'tool',
                tool_call_id: result.callId,
                name: call.tool,
                content,
            })
            this.journal!.append({
                type: 'tool.completed',
                callId: result.callId,
                tool: call.tool,
                ok: !!result.ok,
                result: result.ok ? result.result : undefined,
                error: result.ok ? undefined : result.error,
                durationMs: Math.max(0, this.now() - call.requestedAt),
            })
            // Frontend tool results are observations like any other: without
            // them the model's "已完成" claims could never be verified.
            this.recordObservation(
                call.tool,
                result.callId,
                !!result.ok,
                rawContent,
                call.requestedAt
            )
            if (result.ok) this.activateTools(result.result)
        }
        if (pending.length === 0 && this.status === 'WAITING_TOOLS') {
            this.status = 'RUNNING'
            this.runState!.suspendReason = undefined
        }
    }

    /**
     * Make the tools a client result handed over routable for the rest of the
     * run. Keyed on the result FIELD rather than a tool name (parity: Java
     * `ClientToolActivation`): any client tool may deliver specs, and the
     * engine stays ignorant of which one discovered what.
     */
    private activateTools(result: unknown): void {
        const routable = this.routableSpecs()
        for (const spec of extractActivatedTools(result)) {
            // A handed-over spec never redefines a tool the run already has,
            // and never shadows one the engine executes itself.
            if (routable.has(spec.name) || isNativeTool(spec.name)) continue
            routable.set(spec.name, spec)
            this.runState!.activatedTools.push(spec)
        }
    }

    /**
     * Turn a tool result into the text the model sees. Untrusted read results
     * are fenced and taint the run; trusted receipts stay as they were. The
     * raw content is what the UI/ledger/grounding guard keep — only the
     * model-visible copy carries the trust boundary.
     */
    private modelToolResult(tool: string, spec: AgentToolSpec | undefined, rawContent: string): string {
        if (!isUntrustedToolResult(tool, spec?.readOnly)) return rawContent
        this.runState!.untrustedContent = true
        return wrapUntrustedToolResult(rawContent)
    }

    private applyUserMessage(content: string, contentParts?: unknown): void {
        // A turn that arrives mid-run is an interjection, not a new task. Say so
        // before the words themselves and let the model judge urgency: forcing
        // the pivot lost in-flight work, while ignoring it would swallow the
        // user's correction. Engine-authored (`__nudge__`), so the transcript
        // projector drops this block and keeps the user's own message verbatim.
        this.runState!.messages.push({ role: 'user', name: '__nudge__', content: USER_STEER_NOTE })
        const attachment = Array.isArray(contentParts)
            ? { contentParts: contentParts as AgentChatMessage['contentParts'] }
            : {}
        this.runState!.messages.push({ role: 'user', content, ...attachment })
        this.journal!.append({ type: 'user.message', content, pending: 0 })
    }

    // ------------------------------------------------------------------
    // one model turn
    // ------------------------------------------------------------------

    private async runModelTurn(): Promise<'continue' | 'terminal' | 'parked'> {
        // The observed-facts index (and a pending grounding repair) belongs in
        // the VOLATILE TAIL of the request: it changes every turn, so putting it
        // before the conversation would invalidate the provider's prefix cache
        // and it must never be written back into `state.messages`/checkpoints.
        const promptMessages = [...this.options.prompts({ envelope: this.envelope!, state: this.runState! })]
        this.injectWorkingMemoryContext(promptMessages)
        this.injectGroundingContext(promptMessages)
        // Preserve the current run's input turn and any later user steering
        // turns as anchors; older run output may still be folded so a long
        // multi-step turn cannot grow the prompt without bound. The prompt
        // builder shares message objects with `state.messages`, so the identity
        // lookup survives system/instruction prefixes.
        const inputBoundary = this.runState!.inputMessageCount
        const currentInput = inputBoundary > 0
            ? this.runState!.messages[inputBoundary - 1]
            : undefined
        const promptInputIndex = currentInput ? promptMessages.indexOf(currentInput) : -1
        const messages = this.options.compactContext === false
            ? promptMessages
            : compactAgentPromptMessages(promptMessages, {
                tools: this.envelope!.noTools ? undefined : this.envelope!.toolCatalog,
                anchorFromIndex: promptInputIndex >= 0 ? promptInputIndex : undefined,
            })
        const request = {
            model: this.envelope!.model,
            messages,
            tools: this.envelope!.noTools ? undefined : this.envelope!.toolCatalog,
            temperature: this.envelope!.temperature,
            maxTokens: this.envelope!.maxTokens,
            meta: {
                runId: this.envelope!.runId,
                conversationId: this.envelope!.conversationId,
                purpose: 'run' as const,
            },
        }

        // Synthetic ids (for providers that omit tool_call.id) must not repeat
        // across turns/runs: the ledger, journal and approval cache treat a
        // callId as globally identifying one execution. A short deterministic
        // run+step prefix keeps them stable across a retry of the same step.
        const accumulator = new ToolCallAccumulator(
            'tc' + textFingerprint(this.envelope!.runId + ':' + this.runState!.nextStep) + '-'
        )
        this.abort = new AbortController()
        let finishReason: string | undefined
        this.runState!.assistantText = ''
        this.assistantReasoning = ''

        for await (const chunk of this.options.llm.stream(request, this.abort.signal)) {
            if (this.cancelled) {
                this.abort.abort()
                break
            }
            switch (chunk.type) {
                case 'start':
                    break
                case 'text.delta':
                    this.runState!.assistantText += chunk.content
                    this.journal!.append({ type: 'text.delta', content: chunk.content })
                    break
                case 'reasoning.delta':
                    this.assistantReasoning += chunk.content
                    this.journal!.append({ type: 'reasoning.delta', content: chunk.content })
                    break
                case 'tool_call.delta':
                    accumulator.onFragment({
                        id: chunk.id,
                        name: chunk.name,
                        index: chunk.index,
                        argumentsDelta: chunk.argumentsDelta,
                    })
                    break
                case 'usage':
                    this.runState!.usage = mergeUsage(this.runState!.usage, chunk.usage)
                    break
                case 'finish':
                    finishReason = chunk.reason
                    break
                case 'error':
                    throw new LlmProxyError(chunk.code, chunk.message, chunk.retryable)
            }
        }
        this.abort = null
        if (this.cancelled) return 'continue' // drive() finishes the cancellation
        await this.journal!.flush()

        const calls = accumulator.results().filter(call => !!call.name)
        if (calls.length === 0) return this.finishTextTurn(finishReason)
        return this.routeToolCalls(calls)
    }

    private async finishTextTurn(finishReason: string | undefined): Promise<'continue' | 'terminal'> {
        const text = this.runState!.assistantText
        const reasoning = this.assistantReasoning
        this.assistantReasoning = ''
        if (text.trim().length > 0) {
            this.runState!.messages.push({
                role: 'assistant',
                content: text,
                ...(reasoning ? { reasoning_content: reasoning } : {}),
            })
        }
        this.runState!.assistantText = ''

        if (isTruncatedFinish(finishReason) && this.runState!.truncationContinues < MAX_TRUNCATION_CONTINUES) {
            this.runState!.truncationContinues++
            this.runState!.messages.push({ role: 'user', name: '__nudge__', content: TRUNCATION_NUDGE })
            return 'continue'
        }

        // The user typed while the answer was streaming. Do not close the run
        // out from under an input the manager already delivered: loop once more
        // so consumeInbox folds the turn in and the model can answer it.
        if (this.hasUnappliedUserInput()) return 'continue'

        // A turn that ends with rows still open on the task list is not a
        // finished turn: either the model has work left, or it hit a blocker
        // and never told the user. Before the completion guard so an unverified
        // "completed" claim cannot slip through on exhausted repair budget.
        if (this.continueForUnfinishedTodos()) return 'continue'

        // Completion guard: only the deterministic check decides whether the
        // answer may finish. One bounded repair, then complete WITH the report
        // attached — the text is never silently rewritten.
        const report = checkGrounding(text, this.runState!.observations, { userText: this.groundingUserText() })
        this.runState!.grounding = report
        if (report.status === 'unverified' && this.runState!.groundingRepairs < 1) {
            this.runState!.groundingRepairs++
            this.runState!.groundingNudge = GROUNDING_NUDGE
            return 'continue'
        }
        if (!(await this.complete(finishReason ?? 'stop'))) return 'continue'
        return 'terminal'
    }

    /**
     * Is there a durable user message in the inbox that has not been applied
     * yet? Such a turn must not be dropped just because the model happened to
     * finish its last text response at the same moment.
     */
    private hasUnappliedUserInput(): boolean {
        return this.inbox.some(record => record.status !== 'consumed'
            && record.input.kind === 'user_message'
            && !this.runState!.appliedInputIds.includes(record.id))
    }

    /**
     * Nudge one bounded time per distinct open list, naming the unfinished
     * rows, so the model either keeps working or explains the blocker. Skipped
     * for plan mode (it ends through present_plan) and pure-text runs (they
     * have no todo tool, so they cannot act on the nudge).
     */
    private continueForUnfinishedTodos(): boolean {
        if (this.envelope!.noTools || this.envelope!.mode === 'plan') return false
        const open = this.runState!.todos.filter(todo => todo && todo.status !== 'completed')
        if (open.length === 0) {
            this.runState!.lastTodoKey = undefined
            return false
        }
        // A model that stops again without touching its list is blocked, not
        // forgetful: a second identical nudge would only burn a step.
        const key = open.map(todo => `${todo.id}:${todo.status}|`).join('')
        if (this.runState!.todoNudges >= MAX_TODO_CONTINUES) return false
        if (key === this.runState!.lastTodoKey) return false
        this.runState!.todoNudges++
        this.runState!.lastTodoKey = key
        const titles = open
            .slice(0, TODO_NUDGE_MAX_TITLES)
            .map(todo => `- ${todo.title}（${todo.status}）`)
            .join('\n')
        const more = open.length > TODO_NUDGE_MAX_TITLES
            ? `\n- …另有 ${open.length - TODO_NUDGE_MAX_TITLES} 项`
            : ''
        // user role (not system) so providers that only accept a leading system
        // message do not reject the follow-up; `__nudge__` keeps it out of every
        // persistence/UI projection.
        this.runState!.messages.push({
            role: 'user',
            name: '__nudge__',
            content: `[系统] 任务清单里还有 ${open.length} 项没有完成：\n${titles}${more}\n` +
                '不要在这里结束本轮。能继续就继续做：每完成一项立刻用 update_todos 重发整份清单，' +
                '把那一项标成 completed。确实做不下去（缺工具、缺权限、必须等用户操作）就保持 pending，' +
                '并在回答里说明卡在哪、需要用户做什么。',
        })
        return true
    }

    private async routeToolCalls(
        calls: Array<{ callId: string; name: string | null; arguments: string }>
    ): Promise<'continue' | 'parked'> {
        const specs = this.routableSpecs()
        const toolMap = toolRecordOf(specs)
        // A provider may reuse a tool_call id across turns (and some omit it
        // entirely). The ledger, journal and approval cache treat a callId as
        // globally identifying one execution, so a reused id would skip the
        // new tool and return the old result. Rename collisions as they appear
        // in this run's conversation; the assistant/tool pair stays consistent.
        const usedCallIds = new Set<string>()
        for (const message of this.runState!.messages) {
            for (const toolCall of message.tool_calls ?? []) {
                if (typeof toolCall.id === 'string' && toolCall.id) usedCallIds.add(toolCall.id)
            }
        }
        let duplicateCallIdSeq = 0
        const assistant: AgentChatMessage = {
            role: 'assistant',
            content: this.runState!.assistantText.trim().length > 0 ? this.runState!.assistantText : undefined,
            tool_calls: [],
            ...(this.assistantReasoning ? { reasoning_content: this.assistantReasoning } : {}),
        }
        this.assistantReasoning = ''
        this.runState!.assistantText = ''
        // Everything inline in this step shares one start time; observations use
        // it so "how long did the tool take" stays honest.
        const stepStartedAt = this.now()
        // The assistant message carrying tool_calls must precede every tool
        // result message, or providers reject the conversation as malformed.
        this.runState!.messages.push(assistant)

        for (const call of calls) {
            // A cancel takes effect at the NEXT tool boundary, not after the
            // whole batch: stopping used to still run every remaining call of a
            // multi-call step (several page reads / fetches), which the user
            // reads as "it kept working after I stopped it". Calls not started
            // are not journaled, so the transcript has no half-turn for them.
            if (this.cancelled) break
            if (usedCallIds.has(call.callId)) {
                let candidate: string
                do {
                    duplicateCallIdSeq += 1
                    candidate = call.callId + '#r' + duplicateCallIdSeq
                } while (usedCallIds.has(candidate))
                call.callId = candidate
            }
            usedCallIds.add(call.callId)
            const wanted = call.name!
            const resolved = resolveToolName(wanted, toolMap) ?? wanted
            assistant.tool_calls!.push({
                id: call.callId,
                type: 'function',
                function: { name: resolved, arguments: call.arguments },
            })
            // The UI must know whether this call is its to execute: native
            // (backend) tools run inline here, and a stale spinner must never
            // be adopted as a frontend pending call.
            const spec = specs.get(resolved)
            // Capability gate: after untrusted content has entered this run, a
            // mutating tool may not be executed autonomously. The flag rides on
            // the durable pending call so the surface must ask the user before
            // (and survives a reload). Native tools execute inline and carry
            // their own policy; only surface-executed tools are marked here.
            const approvalRequired = spec && !isNativeTool(resolved)
                && this.runState!.untrustedContent === true && !spec.readOnly
                ? buildUntrustedToolApproval(resolved, call.arguments)
                : undefined
            this.journal!.append({
                type: 'tool.requested', callId: call.callId, tool: resolved, args: call.arguments,
                kind: spec?.kind,
                ...(approvalRequired ? { approvalRequired } : {}),
            })

            // Native tools execute inline without the client catalog. A run
            // whose policy withheld one (Ask mode, a restricted custom agent,
            // a plugin run) must still refuse a hallucinated call: the
            // advertised catalog is the contract, not a hint.
            if (isNativeTool(resolved) && !spec) {
                const error = 'TOOL_NOT_OFFERED: ' + resolved + ' 没有在本次运行中提供，请只使用本次运行实际提供的工具。'
                this.journal!.append({
                    type: 'tool.completed', callId: call.callId, tool: resolved, ok: false, error, durationMs: 0,
                })
                this.runState!.messages.push({
                    role: 'tool', tool_call_id: call.callId, name: resolved,
                    content: stringifyToolResult({ error }),
                })
                this.recordObservation(resolved, call.callId, false, error, stepStartedAt, {
                    status: 'blocked',
                })
                continue
            }

            // Plan gate: before approval only read-only tools may run.
            if (this.envelope!.mode === 'plan' && !this.runState!.planGateOpen
                && (!spec || !spec.readOnly)) {
                const error = 'PLAN_MODE_BLOCKED: 计划尚未批准，只能调用只读工具；先用 present_plan 提交计划。'
                this.journal!.append({
                    type: 'tool.completed', callId: call.callId, tool: resolved, ok: false, error, durationMs: 0,
                })
                this.runState!.messages.push({
                    role: 'tool', tool_call_id: call.callId, name: resolved,
                    content: stringifyToolResult({ error }),
                })
                this.recordObservation(resolved, call.callId, false, error, stepStartedAt, {
                    status: 'blocked',
                })
                continue
            }

            if (resolved === 'present_plan') {
                if (this.envelope!.mode !== 'plan') {
                    this.journal!.append({
                        type: 'tool.completed', callId: call.callId, tool: resolved, ok: false,
                        error: 'present_plan 只在 plan 模式可用', durationMs: 0,
                    })
                    this.runState!.messages.push({
                        role: 'tool', tool_call_id: call.callId, name: resolved,
                        content: stringifyToolResult({ error: 'present_plan 只在 plan 模式可用' }),
                    })
                    this.recordObservation(
                        resolved, call.callId, false, 'present_plan 只在 plan 模式可用', stepStartedAt
                    )
                    continue
                }
                const plan = parsePlan(call.arguments)
                this.journal!.append({ type: 'plan.proposed', callId: call.callId, plan })
                this.runState!.pendingPlanCallId = call.callId
                this.runState!.pendingPlan = plan
                await this.parkForPlan()
                return 'parked'
            }

            if (resolved === 'delegate') {
                const native = await this.delegate(call.callId, call.arguments)
                const rawContent = stringifyToolResult(native.ok ? native.result : { error: native.error })
                this.journal!.append({
                    type: 'tool.completed', callId: call.callId, tool: resolved,
                    ok: native.ok, result: native.result, error: native.error, durationMs: 0,
                })
                this.runState!.messages.push({
                    role: 'tool', tool_call_id: call.callId, name: resolved,
                    content: this.modelToolResult(resolved, spec, rawContent),
                })
                this.recordObservation(
                    resolved,
                    call.callId,
                    native.ok,
                    rawContent,
                    stepStartedAt
                )
                continue
            }

            if (resolved === 'wait_for_children') {
                const native = await this.waitForChildren(call.callId, call.arguments)
                const rawContent = stringifyToolResult(native.ok ? native.result : { error: native.error })
                this.journal!.append({
                    type: 'tool.completed', callId: call.callId, tool: resolved,
                    ok: native.ok, result: native.result, error: native.error, durationMs: 0,
                })
                this.runState!.messages.push({
                    role: 'tool', tool_call_id: call.callId, name: resolved,
                    content: this.modelToolResult(resolved, spec, rawContent),
                })
                this.recordObservation(
                    resolved,
                    call.callId,
                    native.ok,
                    rawContent,
                    stepStartedAt
                )
                continue
            }

            if (isNativeTool(resolved)) {
                // Long-term memory has no interactive approval channel in the
                // engine. Refuse a tainted write rather than let injected
                // content poison every future session (or delete a memory).
                if (this.runState!.untrustedContent === true && TAINT_BLOCKED_NATIVE_TOOLS.has(resolved)) {
                    const error =
                        'UNTRUSTED_CONTENT_BLOCKED: 当前运行已读取不可信内容，不能自动写入或删除长期记忆。'
                        + '请用户自行在设置中操作，或在一个未读取不可信内容的新会话中明确提出。'
                    this.journal!.append({
                        type: 'tool.completed', callId: call.callId, tool: resolved,
                        ok: false, error, durationMs: 0,
                    })
                    this.runState!.messages.push({
                        role: 'tool', tool_call_id: call.callId, name: resolved,
                        content: stringifyToolResult({ error }),
                    })
                    this.recordObservation(resolved, call.callId, false, error, stepStartedAt, {
                        status: 'blocked',
                    })
                    continue
                }
                // Run-state tools execute inline: parking for them would add a
                // UI round trip and leave the run waiting on itself.
                const native = await executeNativeTool(resolved, call.arguments, {
                    runId: this.envelope!.runId,
                    step: this.runState!.nextStep,
                    mode: this.envelope!.mode,
                    state: this.runState!,
                    memory: this.options.memory,
                    web: this.options.web,
                    subAgents: this.options.subAgents,
                    team: this.options.team,
                })
                const rawContent = stringifyToolResult(native.ok ? native.result : { error: native.error })
                if (resolved === 'update_todos' && native.ok && (native.result as any)?.changed) {
                    this.journal!.append({ type: 'todo.updated', items: this.runState!.todos })
                    // Cross-session task index; a failure must not fail the run.
                    this.options.state
                        .syncTodos(this.envelope!.runId, this.fence!, this.runState!.todos)
                        .catch(error => this.options.onWarning?.('Agent todo sync failed', error))
                }
                this.journal!.append({
                    type: 'tool.completed',
                    callId: call.callId,
                    tool: resolved,
                    ok: native.ok,
                    result: native.result,
                    error: native.error,
                    durationMs: 0,
                })
                this.runState!.messages.push({
                    role: 'tool',
                    tool_call_id: call.callId,
                    name: resolved,
                    content: this.modelToolResult(resolved, spec, rawContent),
                })
                this.recordObservation(
                    resolved,
                    call.callId,
                    native.ok,
                    rawContent,
                    stepStartedAt
                )
                continue
            }

            if (toolMap[resolved]) {
                this.runState!.pendingToolCalls.push({
                    callId: call.callId,
                    tool: resolved,
                    argsJson: call.arguments,
                    requestedAt: this.now(),
                    ...(approvalRequired ? { approvalRequired } : {}),
                })
            } else {
                // Hallucinated name: answer in-band with the closest real tools
                // so the model can correct itself in the next turn.
                const error = unknownToolError(wanted, toolMap)
                this.journal!.append({
                    type: 'tool.completed',
                    callId: call.callId,
                    tool: resolved,
                    ok: false,
                    error,
                    durationMs: 0,
                })
                this.runState!.messages.push({
                    role: 'tool',
                    tool_call_id: call.callId,
                    name: resolved,
                    content: stringifyToolResult({ error }),
                })
                this.recordObservation(resolved, call.callId, false, error, stepStartedAt)
            }
        }

        // A batch interrupted by a cancel before its first call would otherwise leave
// an assistant turn with `tool_calls: []`, which some providers reject. Keep
// the text (if any) and drop the empty call list.
        if (assistant.tool_calls!.length === 0) {
            if (assistant.content) {
                delete assistant.tool_calls
            } else {
                this.runState!.messages.pop()
            }
        }

        if (this.pendingCalls().length > 0) {
            await this.parkForTools()
            return 'parked'
        }
        return 'continue'
    }

    private async delegate(callId: string, argsJson: string): Promise<{ ok: boolean; result?: unknown; error?: string }> {
        const port = this.options.subAgents
        if (!port) return { ok: false, error: '子 agent 调度在当前客户端不可用' }
        const args = parseToolArgs(argsJson)
        const task = String(args.task ?? '').trim()
        if (!task) return { ok: false, error: 'delegate 需要 task' }
        const name = typeof args.name === 'string' && args.name.trim()
            ? args.name.trim()
            : undefined
        try {
            const spawned = await port.spawn(
                {
                    task,
                    name,
                    systemPrompt: typeof args.systemPrompt === 'string' ? args.systemPrompt : undefined,
                    maxSteps: typeof args.maxSteps === 'number' ? args.maxSteps : undefined,
                    // Taint is a capability restriction: a child must start no
                    // more trusted than the parent that spawned it.
                    untrusted: this.runState!.untrustedContent === true,
                },
                {
                    runId: this.envelope!.runId,
                    conversationId: this.envelope!.conversationId,
                    spaceId: this.envelope!.spaceId,
                    pageId: this.envelope!.pageId,
                }
            )
            // The stop may have landed while spawn was in flight. A child that
            // was never announced to the model is still work: cancel it instead
            // of letting it run as an orphan the parent no longer tracks.
            if (this.cancelled) {
                void port.cancel?.([spawned.subRunId])
                return { ok: false, error: '用户已停止运行，子 agent 已取消' }
            }
            this.runState!.delegations.push({ callId, subRunId: spawned.subRunId, task })
            this.journal!.append({
                type: 'sub.spawned',
                callId,
                subRunId: spawned.subRunId,
                task,
                agentName: name,
            })
            return {
                ok: true,
                result: {
                    status: 'running',
                    subRunId: spawned.subRunId,
                    note: '子 agent 已在后台执行；需要结果时调用 wait_for_children。',
                },
            }
        } catch (error) {
            return { ok: false, error: error instanceof Error ? error.message : String(error) }
        }
    }

    private async waitForChildren(callId: string, argsJson: string): Promise<{ ok: boolean; result?: unknown; error?: string }> {
        const port = this.options.subAgents
        if (!port) return { ok: false, error: '子 agent 调度在当前客户端不可用' }
        const args = parseToolArgs(argsJson)
        const requested = Array.isArray(args.subRunIds) ? args.subRunIds.map(String) : []
        const known = this.runState!.delegations
        const watching = requested.length > 0
            ? known.filter(item => requested.includes(item.subRunId))
            : known
        if (watching.length === 0) {
            return { ok: true, result: { results: [], note: '没有在飞的子 agent' } }
        }
        // Never block the parent loop forever: a child may be waiting for a
        // human/editor that this host cannot provide. The model can call again.
        const timeoutSec = typeof args.timeoutSec === 'number'
            ? Math.max(1, Math.min(3600, args.timeoutSec))
            : DEFAULT_WAIT_FOR_CHILDREN_SEC
        try {
            const waited = await this.raceCancel(
                port.wait(watching.map(item => item.subRunId), timeoutSec * 1000)
            )
            if ('cancelled' in waited) {
                return { ok: false, error: '用户已停止运行，不再等待子 agent' }
            }
            const outcomes = waited.value
            const byId = new Map(outcomes.map(item => [item.subRunId, item]))
            const results = watching.map(item => {
                const outcome = byId.get(item.subRunId)
                const delivered = item.delivered === true
                if (outcome && !delivered && outcome.status !== 'RUNNING'
                        && outcome.status !== 'unknown') {
                    item.delivered = true
                    this.journal!.append(outcome.status === 'COMPLETED'
                        ? { type: 'sub.completed', callId: item.callId, subRunId: item.subRunId, ok: true, result: { text: outcome.text } }
                        : { type: 'sub.failed', callId: item.callId, subRunId: item.subRunId, ok: false, error: outcome.status })
                }
                return {
                    subRunId: item.subRunId,
                    status: outcome?.status ?? 'running',
                    text: outcome?.text,
                }
            })
            return { ok: true, result: { results } }
        } catch (error) {
            return { ok: false, error: error instanceof Error ? error.message : String(error) }
        }
    }

    // ------------------------------------------------------------------
    // parking / terminal
    // ------------------------------------------------------------------

    private async parkForTools(): Promise<void> {
        this.transition({ type: 'run.suspended', reason: 'waiting_tools' })
        this.runState!.suspendReason = 'waiting_tools'
        await this.journal!.flush()
        await this.saveCheckpoint()
        this.journal!.append({
            type: 'run.suspended',
            reason: 'waiting_tools',
            pendingCallIds: this.pendingCalls().map(call => call.callId),
        })
        await this.journal!.flush()
    }

    private async parkForPlan(): Promise<void> {
        this.transition({ type: 'run.suspended', reason: 'plan_approval' })
        this.runState!.suspendReason = 'plan_approval'
        await this.journal!.flush()
        await this.saveCheckpoint()
        this.journal!.append({
            type: 'run.suspended',
            reason: 'plan_approval',
            pendingCallIds: this.runState!.pendingPlanCallId ? [this.runState!.pendingPlanCallId] : undefined,
        })
        await this.journal!.flush()
    }

    private async complete(finishReason: string): Promise<boolean> {
        if (this.hasUnappliedUserInput()) return false
        this.runState!.suspendReason = undefined
        // Checkpoint BEFORE the terminal event: the server rejects every write
        // once the run row is terminal (the append transaction marks it), and
        // finalize/projection needs the final messages. The terminal event is
        // then the only thing after the snapshot, which finalize does not need.
        try {
            await this.saveCheckpoint()
        } catch (error) {
            // A rejected snapshot must not cost the answer: the terminal event
            // still ends the run, and finalize carries the projection payload.
            this.options.onWarning?.('final checkpoint failed; projecting from finalize payload', error)
        }
        // A steer can land while the checkpoint is in flight. Nothing terminal
        // has been written yet, so hand control back to the loop instead of
        // closing a run that owes the user a turn.
        if (this.hasUnappliedUserInput()) return false
        this.transition({ type: 'run.completed' })
        await this.finishTerminal({
            type: 'run.completed',
            finishReason,
            usage: this.runState!.usage,
            // Only attached when the deterministic guard could not anchor the
            // answer; the text itself is left untouched for the UI to annotate.
            ...(this.runState!.grounding?.status === 'unverified'
                ? { grounding: this.runState!.grounding }
                : {}),
        })
        return true
    }

    private async fail(error: unknown): Promise<void> {
        if (this.leaseLost || isTerminalStatus(this.status)) return
        const code = error instanceof LlmProxyError
            ? error.code
            : error instanceof AgentStepLimitError ? error.code : 'loop_error'
        const message = error instanceof Error ? error.message : String(error)
        this.failureState = { code, message }
        this.preserveUnappliedSteers()
        this.transition({ type: 'run.failed' })
        // Best effort: the failure itself must be recorded even when the
        // checkpoint is what failed (a wedged/large snapshot used to swallow
        // the terminal event and leave the run QUEUED forever).
        try {
            await this.saveCheckpoint()
        } catch (checkpointError) {
            this.options.onWarning?.('Agent run failure checkpoint skipped', checkpointError)
        }
        try {
            await this.finishTerminal({
                type: 'run.failed',
                code,
                error: message,
                usage: this.runState?.usage,
                ...(this.runState?.grounding?.status === 'unverified'
                    ? { grounding: this.runState.grounding }
                    : {}),
            })
        } catch (writeError) {
            if (isLeaseLost(writeError)) this.leaseLost = true
            this.options.onWarning?.('Agent run failure could not be persisted', writeError)
        }
    }

    private async finishCancelled(): Promise<void> {
        if (isTerminalStatus(this.status)) return
        this.preserveUnappliedSteers()
        this.transition({ type: 'run.cancelled' })
        this.runState!.suspendReason = undefined
        await this.saveCheckpoint()
        await this.finishTerminal({ type: 'run.cancelled', usage: this.runState!.usage })
    }

    /**
     * Keep steers that never reached a safe boundary in the transcript.
     *
     * A user turn that arrived while a tool batch was pending is held back
     * (see `consumeInbox`), because folding it in early would split the batch.
     * A terminal run — stop or failure — will never reach a safe boundary, so
     * the utterance would silently disappear from the durable transcript even
     * though the user watched it being sent. The projector repairs the dangling
     * tool pairing ahead of these turns, so the sequence it writes stays valid.
     * The steering note is omitted: no model call follows.
     */
    private preserveUnappliedSteers(): void {
        const stranded: AgentRunInputRecord[] = []
        for (const record of this.inbox) {
            if (record.input.kind === 'user_message' && !this.runState!.appliedInputIds.includes(record.id)) {
                stranded.push(record)
            }
        }
        if (stranded.length === 0) return
        for (const record of stranded) {
            if (record.input.kind === 'user_message') {
                const attachment = Array.isArray(record.input.contentParts)
                    ? { contentParts: record.input.contentParts as AgentChatMessage['contentParts'] }
                    : {}
                this.runState!.messages.push({ role: 'user', content: record.input.content, ...attachment })
            }
            rememberAppliedInput(this.runState!, record.id)
        }
        this.inbox = this.inbox.filter(record => !stranded.includes(record))
        const pending = new Set(this.pendingAcks)
        for (const record of stranded) pending.add(record.id)
        this.pendingAcks = Array.from(pending)
    }

    /**
     * `consumeInbox` can apply an input while the run is already parked on a
     * pending tool/plan. Without a checkpoint, the input stays unacked and the
     * heartbeat re-plays it every tick. Persist the applied state before
     * returning parked (a failed write safely leaves the input pending).
     */
    private async checkpointBeforePark(): Promise<void> {
        if (this.pendingAcks.length === 0) return
        try {
            await this.saveCheckpoint()
        } catch (error) {
            this.options.onWarning?.('checkpoint before park failed; pending inputs will replay', error)
        }
    }

    private async saveCheckpoint(): Promise<void> {
        await this.journal!.flush()
        const state = this.runState!
        const snapshotOf = (current: AgentRunState) => ({
            seq: this.journal!.committedSeq,
            schemaVersion: AGENT_RUN_STATE_VERSION,
            state: {
                ...current,
                messages: current.messages.slice(),
                pendingToolCalls: current.pendingToolCalls.slice(),
                todos: current.todos.slice(),
                appliedInputIds: current.appliedInputIds.slice(),
                // The ledger must survive a park/resume, otherwise a resumed run
                // could not verify claims about tools it already ran.
                observations: current.observations.slice(),
                activatedTools: current.activatedTools.slice(),
            },
        })
        if (this.checkpointCompacted) {
            await this.options.state.putCheckpoint(
                this.envelope!.runId,
                this.fence!,
                snapshotOf(this.compactStateForCheckpoint(state)),
            )
        } else {
            try {
                await this.options.state.putCheckpoint(
                    this.envelope!.runId,
                    this.fence!,
                    snapshotOf(state),
                )
            } catch (error) {
                if (!isCheckpointTooLarge(error)) throw error
                // The server has a hard byte cap (8MB by default). Failing the
                // whole run because one screenshot/tool dump is oversized is
                // worse than degrading the durable copy. Compact ONLY that copy:
                // the live state and the finalize projection keep everything.
                this.checkpointCompacted = true
                console.warn('[agent] checkpoint exceeded the host limit; retrying compacted')
                await this.options.state.putCheckpoint(
                    this.envelope!.runId,
                    this.fence!,
                    snapshotOf(this.compactStateForCheckpoint(state)),
                )
            }
        }
        await this.flushInputAcks()
    }

    /**
     * Acknowledge inputs only after a checkpoint contains their effects. A
     * failed ack leaves them pending in memory, so the next checkpoint retries;
     * the server's pending-input list then remains the fallback if the host dies.
     */
    private async flushInputAcks(): Promise<void> {
        if (this.pendingAcks.length === 0) return
        const ids = this.pendingAcks.slice()
        try {
            await this.options.state.ackInputs(this.envelope!.runId, this.fence!, ids)
            const acked = new Set(ids)
            this.pendingAcks = this.pendingAcks.filter(id => !acked.has(id))
        } catch (error) {
            this.options.onWarning?.('Agent input ack failed; inputs will replay safely', error)
        }
    }

    /**
     * Deterministic degradation for a checkpoint that exceeds the host cap.
     * Tool results and the tool_calls that produced them are immutable evidence
     * and stay verbatim; only narrative messages lose multimodal parts and have
     * long bodies truncated in two passes. Message count is preserved so
     * `inputMessageCount` (the projection boundary) stays valid.
     */
    private compactStateForCheckpoint(
        state: AgentRunState,
        targetBytes = CHECKPOINT_COMPACT_TARGET_BYTES,
    ): AgentRunState {
        const copy: AgentRunState = {
            ...state,
            // Keeping the 20k working notes costs little compared with the
            // messages and keeps the restored run's contract intact.
            scratchpad: state.scratchpad,
            messages: state.messages.map(message => {
                const next: AgentChatMessage = { ...message }
                if (message.role !== 'tool') delete next.contentParts
                if (message.tool_calls) {
                    next.tool_calls = message.tool_calls.map(call => ({
                        ...call,
                        function: call.function ? { ...call.function } : call.function,
                    }))
                }
                return next
            }),
            pendingToolCalls: state.pendingToolCalls.slice(),
            todos: state.todos.slice(),
            appliedInputIds: state.appliedInputIds.slice(),
            observations: state.observations.slice(),
            activatedTools: state.activatedTools.slice(),
        }
        const bytes = () => utf8ByteLength(JSON.stringify(copy))
        if (bytes() <= targetBytes) return copy
        for (const limit of [8_000, 1_000]) {
            for (const message of copy.messages) {
                // A tool result is the model's factual evidence; never shorten
                // it or its tool_calls arguments, even when the checkpoint is
                // over the host cap. The local state store chunks large runs.
                if (message.role === 'tool') continue
                if (typeof message.content === 'string' && message.content.length > limit) {
                    message.content = message.content.slice(0, limit) + '\n…[已截断以保存检查点]'
                }
            }
            if (bytes() <= targetBytes) return copy
        }
        return copy
    }

    private async finalize(): Promise<void> {
        const state = this.runState
        const projection = state
            ? {
                inputMessageCount: state.inputMessageCount,
                messages: state.messages.slice(),
                schemaVersion: AGENT_RUN_STATE_VERSION,
            }
            : undefined
        let lastError: unknown
        for (let attempt = 0; attempt < 3; attempt++) {
            try {
                const result = await this.options.state.finalizeRun(
                    this.envelope!.runId,
                    this.fence!,
                    projection
                )
                if (result && result.projected === false && result.reason !== 'already_finalized') {
                    this.options.onWarning?.(
                        'transcript projection skipped: ' + (result.reason ?? 'unknown')
                    )
                }
                return
            } catch (error) {
                lastError = error
                // The run is already terminal and checkpointed; finalize only
                // projects the transcript. A retry is safe (the server clears a
                // failed finalize row), so warn instead of failing the run.
                if (isLeaseLost(error)) {
                    this.leaseLost = true
                    break
                }
                if (attempt < 2) {
                    await new Promise(resolve => setTimeout(resolve, 250 * (attempt + 1)))
                }
            }
        }
        this.options.onWarning?.('Agent run finalize failed', lastError)
    }

    /**
     * Persist and publish a terminal event in the safe order:
     * durable flush → transcript finalize → UI publish. A subscriber must not
     * see "completed" while the server can still claim the run or before the
     * previous turn is in the canonical session log (a UI may start the next
     * run as soon as it sees this event).
     */
    private async finishTerminal(draft: AgentEventDraft): Promise<void> {
        const event = this.journal!.append(draft, false)
        await this.journal!.flush()
        try {
            await this.finalize()
        } finally {
            this.journal!.publish(event)
        }
    }

    // ------------------------------------------------------------------
    // helpers
    // ------------------------------------------------------------------

    /**
     * Record one tool result in the run's observation ledger. `startedAt` is
     * when the step/tool began; `finishedAt` is stamped here.
     */
    private recordObservation(
        tool: string,
        callId: string | undefined,
        ok: boolean,
        resultText: string,
        startedAt: number,
        options: ObservationFromResultOptions = {}
    ): void {
        const observation = observationFromResult(tool, callId, ok, resultText, this.now(), {
            runId: this.envelope?.runId,
            startedAt,
            ...options,
        })
        appendObservation(this.runState!.observations, observation)
    }

    /**
     * Put the run's working notes in front of the model every step. The notes
     * belong to run state, not to the foldable transcript: compaction can
     * replace the original tool result with a 160-character snippet, but it
     * cannot remove what the model recorded here. This is also why the model
     * no longer needs to re-read a source just to rebuild its notes.
     */
    private injectWorkingMemoryContext(messages: AgentChatMessage[]): void {
        const notes = this.runState!.scratchpad.trim()
        if (!notes) return
        messages.push({
            role: 'user',
            name: WORKING_MEMORY_MESSAGE_NAME,
            content:
                '【工作记忆（scratchpad）】这是你此前写给自己的笔记，每轮都会原样附在这里，摘要压缩不会改动它。\n' +
                '<<<\n' + notes + '\n>>>\n' +
                '直接以它为依据继续，不要因为对话被压缩就重新调研或重写同样的总结。' +
                '需要更新时用 update_scratchpad(mode=replace) 覆盖为收敛后的整份笔记；' +
                '只有确实缺少某个具体事实时才重读一次对应来源。',
        })
    }

    /**
     * Tell the model, once per duplicate signature, that the read it just
     * repeated returned the same bytes as before. The reminder is a volatile
     * tail block like the grounding nudge; only the bookkeeping is persisted.
     */
    private consumeLoopNudge(): string | null {
        const state = this.runState!
        if (state.loopNudges >= MAX_LOOP_NUDGES) return null
        const specs = this.routableSpecs()
        // Only the current run can be "looping". The envelope may contain
        // thousands of older turns; finding the same read there would fire a
        // spurious reminder on the new run's first request.
        const messages = state.messages.slice(Math.max(0, state.inputMessageCount))
        const results = new Map<string, string>()
        for (const message of messages) {
            if (message.role !== 'tool' || !message.tool_call_id) continue
            results.set(message.tool_call_id, message.content ?? '')
        }
        const counts = new Map<string, { count: number; tool: string }>()
        const nudged = new Set(state.loopNudgedKeys)
        let candidate: { key: string; tool: string; count: number } | null = null
        for (const message of messages) {
            if (message.role !== 'assistant' || !message.tool_calls) continue
            for (const call of message.tool_calls) {
                const name = call.function?.name
                if (!name || LOOP_GUARD_SKIP_TOOLS.has(name)) continue
                // Only reads: repeating a write is a different (and possibly
                // intentional) story, while a read-only duplicate is exactly
                // the re-derivation loop this guard is for.
                if (!specs.get(name)?.readOnly) continue
                const result = results.get(call.id)
                if (result === undefined) continue
                const key = loopCallSignature(name, call.function?.arguments ?? '', result)
                const seen = counts.get(key)
                if (!seen) {
                    counts.set(key, { count: 1, tool: name })
                    continue
                }
                seen.count++
                if (seen.count >= 2 && !nudged.has(key)) {
                    candidate = { key, tool: name, count: seen.count }
                }
            }
        }
        if (!candidate) return null
        state.loopNudges++
        state.loopNudgedKeys = [...state.loopNudgedKeys, candidate.key].slice(-MAX_LOOP_NUDGES)
        return `你已经用相同参数调用 ${candidate.tool} ${candidate.count} 次，并拿到了完全相同的结果。` +
            '这说明来源没有变化，缺少的只是被压缩掉的细节。' +
            '先把需要的结论用 update_scratchpad(mode=replace) 收进工作记忆，然后直接推进下一步；' +
            '不要再次重复同样的读取，也不要重新总结已经确认的结论。' +
            '确实缺某个具体字段时，只针对它调用一次。'
    }

    /**
     * Append the volatile grounding tail to a freshly built request. It is
     * added to a copy of the prompt messages, never to `state.messages`, so it
     * neither enters a checkpoint nor shifts the provider prefix cache.
     */
    private injectGroundingContext(messages: AgentChatMessage[]): void {
        const blocks: string[] = []
        const loopNudge = this.consumeLoopNudge()
        if (loopNudge) blocks.push('【重复调用提醒】\n' + loopNudge)
        const index = buildObservationIndex(this.runState!.observations)
        if (index) blocks.push(index)
        if (this.runState!.groundingNudge) {
            blocks.push('【修正要求】\n' + this.runState!.groundingNudge)
            // One shot: a later turn must not repeat a stale repair request.
            this.runState!.groundingNudge = undefined
        }
        if (blocks.length === 0) return
        messages.push({ role: 'user', content: blocks.join('\n\n') })
    }

    /** The user's words for this run, used to anchor URLs they pasted. */
    private groundingUserText(): string {
        const parts: string[] = []
        for (const message of this.runState!.messages) {
            if (message.role !== 'user' || message.name === '__nudge__') continue
            if (typeof message.content === 'string' && message.content.trim()) {
                parts.push(message.content)
            }
        }
        return parts.slice(-3).join('\n').slice(-4000)
    }

    private transition(event: { type: string; reason?: 'waiting_tools' | 'plan_approval' | 'budget' | 'children' }): void {
        this.status = nextRunStatus(
            {
                status: this.status,
                suspendReason: this.runState?.suspendReason,
                pendingToolCalls: this.pendingCalls().length,
            },
            event
        )
    }

    private pendingCalls(): PendingToolCall[] {
        return this.runState?.pendingToolCalls ?? []
    }

    /**
     * Every tool this run may route to an executor: the advertised catalog,
     * the tools this conversation discovered on an earlier turn
     * (`envelope.deferredTools`) and the ones a discovery result handed over
     * during this run. Only `toolCatalog` is sent to the model — the other two
     * are callable but schema-withheld, which keeps the cached prefix intact.
     */
    private routableSpecs(): Map<string, AgentToolSpec> {
        const specs = new Map<string, AgentToolSpec>()
        const sources = [
            this.envelope!.toolCatalog,
            this.envelope!.deferredTools ?? [],
            this.runState?.activatedTools ?? [],
        ]
        for (const source of sources) {
            for (const spec of source) {
                if (spec?.name && !specs.has(spec.name)) specs.set(spec.name, spec)
            }
        }
        return specs
    }

    private now(): number {
        return this.options.now ? this.options.now() : Date.now()
    }

    private outcome(reason: AgentRunStopReason): AgentRunOutcome {
        return { runId: this.envelope!.runId, status: this.status, reason }
    }
}

/** Name-keyed view of the routable specs for name recovery and error hints. */
function toolRecordOf(specs: Map<string, AgentToolSpec>): ToolsRecord {
    const record: ToolsRecord = {}
    for (const spec of specs.values()) {
        record[spec.name] = {
            description: spec.description,
            inputSchema: spec.inputSchema,
            execute: async () => undefined,
        }
    }
    return record
}

/** Result field a discovery tool uses to hand over tool specs (see `load_skill`). */
const ACTIVATE_TOOLS_FIELD = 'activateTools'

/**
 * Specs a client tool result hands over. Never throws: a malformed payload
 * yields nothing, because a bad discovery result must not fail the run.
 */
function extractActivatedTools(result: unknown): AgentToolSpec[] {
    if (!result || typeof result !== 'object') return []
    const raw = (result as Record<string, unknown>)[ACTIVATE_TOOLS_FIELD]
    if (!Array.isArray(raw)) return []
    const specs: AgentToolSpec[] = []
    for (const item of raw) {
        if (!item || typeof item !== 'object') continue
        const name = typeof item.name === 'string' ? item.name.trim() : ''
        if (!name) continue
        const schema = item.inputSchema
        specs.push({
            name,
            description: typeof item.description === 'string' ? item.description : '',
            inputSchema: schema && typeof schema === 'object' && !Array.isArray(schema)
                ? schema
                : { type: 'object', properties: {} },
            // Whatever the payload claims, a handed-over tool runs on the client.
            kind: 'frontend',
            readOnly: item.readOnly === true,
            source: 'client',
        })
    }
    return specs
}

function parsePlan(argsJson: string): string {
    try {
        const parsed = JSON.parse(argsJson || '{}')
        const plan = parsed?.plan
        if (typeof plan === 'string') return plan
    } catch {
        // fall through: show the raw arguments rather than an empty plan
    }
    return argsJson
}

function stringifyToolResult(result: unknown): string {
    if (typeof result === 'string') return result
    try {
        const text = JSON.stringify(result ?? null)
        return text === undefined ? 'null' : text
    } catch {
        return String(result)
    }
}

/**
 * Identity of one duplicate-read occurrence: tool + arguments + result. Hashed
 * so remembering it in the checkpoint never re-stores file contents.
 */
function loopCallSignature(name: string, args: string, result: string): string {
    return name + '|' + textFingerprint(args) + '|' + textFingerprint(result)
}

/** Length + FNV-1a so trivial collisions (same prefix) are not treated as equal. */
function textFingerprint(text: string): string {
    let hash = 2166136261
    for (let index = 0; index < text.length; index++) {
        hash ^= text.charCodeAt(index)
        hash = Math.imul(hash, 16777619)
    }
    return text.length.toString(36) + ':' + (hash >>> 0).toString(36)
}

/** Server caps are UTF-8 bytes; JS `.length` counts UTF-16 code units. */
function utf8ByteLength(text: string): number {
    if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(text).length
    return text.length * 3
}

function isLeaseLost(error: unknown): boolean {
    return error instanceof AgentStateError && error.code === AGENT_HOST_ERRORS.LEASE_LOST
}

function defaultId(): string {
    const cryptoObject = typeof globalThis !== 'undefined' ? (globalThis as any).crypto : undefined
    if (cryptoObject && typeof cryptoObject.randomUUID === 'function') return cryptoObject.randomUUID()
    return 'id-' + Math.random().toString(36).slice(2) + '-' + Date.now().toString(36)
}

/** The host rejects oversized checkpoint state with a generic 400 message. */
function isCheckpointTooLarge(error: unknown): boolean {
    const message = error instanceof Error ? error.message : String(error ?? '')
    return /checkpoint state exceeds|maxCheckpointBytes|payload too large|\b413\b/i.test(message)
}

/** Aim below the 8MB default so the retry has headroom. */
const CHECKPOINT_COMPACT_TARGET_BYTES = 6_000_000
