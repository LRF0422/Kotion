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
    onWarning?: (message: string, meta?: unknown) => void
    /** Server-backed long-term memory, injected by the host. */
    memory?: AgentMemoryPort
    /** Stateless web egress, injected by the host. */
    web?: AgentWebPort
    /** Child run orchestration, injected by the host. */
    subAgents?: AgentSubAgentPort
    /** Resident-team tools, injected for a team-bound run. */
    team?: AgentTeamPort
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
const DEFAULT_WAIT_FOR_CHILDREN_SEC = 120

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

export class AgentRunEngine {
    private readonly options: AgentRunEngineOptions
    private journal: AgentEventJournal | null = null
    private envelope: AgentRunEnvelope | null = null
    private fence: AgentFence | null = null
    private runState: AgentRunState | null = null
    private status: RunStatus = 'QUEUED'
    private inbox: AgentRunInputRecord[] = []
    private abort: AbortController | null = null
    private cancelled = false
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
            } else if (this.status === 'QUEUED') {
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
        this.inbox.push(...inputs.filter(input => input.status !== 'consumed'))
        return this.drive()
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
                    if (this.pendingCalls().length > 0) return this.outcome('parked')
                    this.status = 'RUNNING'
                    this.runState!.suspendReason = undefined
                }
                if (this.status === 'SUSPENDED') {
                    // Budget/plan/children parks stay parked until an input
                    // changes the status; consumeInbox() already applied any.
                    return this.outcome('parked')
                }

                if (this.runState!.nextStep > this.runState!.maxSteps) {
                    await this.parkForBudget()
                    return this.outcome('parked')
                }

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
        // Ack strictly after the resulting events are durable; a lost ack only
        // replays inputs, and `appliedInputIds` makes that replay a no-op.
        await this.journal!.flush()
        try {
            await this.options.state.ackInputs(this.envelope!.runId, this.fence!, ackable)
        } catch (error) {
            this.options.onWarning?.('Agent input ack failed; inputs will replay safely', error)
        }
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
                this.applyUserMessage(record.input.content)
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
        for (const result of results) {
            const index = pending.findIndex(call => call.callId === result.callId)
            if (index < 0) continue // idempotent: duplicate/unknown call
            const [call] = pending.splice(index, 1)
            const content = result.ok
                ? stringifyToolResult(result.result)
                : stringifyToolResult({ error: result.error ?? '工具执行失败' })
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
                content,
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

    private applyUserMessage(content: string): void {
        // A turn that arrives mid-run is an interjection, not a new task. Say so
        // before the words themselves and let the model judge urgency: forcing
        // the pivot lost in-flight work, while ignoring it would swallow the
        // user's correction. Engine-authored (`__nudge__`), so the transcript
        // projector drops this block and keeps the user's own message verbatim.
        this.runState!.messages.push({ role: 'user', name: '__nudge__', content: USER_STEER_NOTE })
        this.runState!.messages.push({ role: 'user', content })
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
        const messages = compactAgentPromptMessages(promptMessages, {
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

        const accumulator = new ToolCallAccumulator()
        this.abort = new AbortController()
        let finishReason: string | undefined
        this.runState!.assistantText = ''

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
        if (text.trim().length > 0) {
            this.runState!.messages.push({ role: 'assistant', content: text })
        }
        this.runState!.assistantText = ''

        if (isTruncatedFinish(finishReason) && this.runState!.truncationContinues < MAX_TRUNCATION_CONTINUES) {
            this.runState!.truncationContinues++
            this.runState!.messages.push({ role: 'user', name: '__nudge__', content: TRUNCATION_NUDGE })
            return 'continue'
        }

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
        await this.complete(finishReason ?? 'stop')
        return 'terminal'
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
        const assistant: AgentChatMessage = {
            role: 'assistant',
            content: this.runState!.assistantText.trim().length > 0 ? this.runState!.assistantText : undefined,
            tool_calls: [],
        }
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
            this.journal!.append({
                type: 'tool.requested', callId: call.callId, tool: resolved, args: call.arguments,
                kind: spec?.kind,
            })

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
                this.journal!.append({
                    type: 'tool.completed', callId: call.callId, tool: resolved,
                    ok: native.ok, result: native.result, error: native.error, durationMs: 0,
                })
                this.runState!.messages.push({
                    role: 'tool', tool_call_id: call.callId, name: resolved,
                    content: stringifyToolResult(native.ok ? native.result : { error: native.error }),
                })
                this.recordObservation(
                    resolved,
                    call.callId,
                    native.ok,
                    stringifyToolResult(native.ok ? native.result : { error: native.error }),
                    stepStartedAt
                )
                continue
            }

            if (resolved === 'wait_for_children') {
                const native = await this.waitForChildren(call.callId, call.arguments)
                this.journal!.append({
                    type: 'tool.completed', callId: call.callId, tool: resolved,
                    ok: native.ok, result: native.result, error: native.error, durationMs: 0,
                })
                this.runState!.messages.push({
                    role: 'tool', tool_call_id: call.callId, name: resolved,
                    content: stringifyToolResult(native.ok ? native.result : { error: native.error }),
                })
                this.recordObservation(
                    resolved,
                    call.callId,
                    native.ok,
                    stringifyToolResult(native.ok ? native.result : { error: native.error }),
                    stepStartedAt
                )
                continue
            }

            if (isNativeTool(resolved)) {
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
                    content: stringifyToolResult(native.ok ? native.result : { error: native.error }),
                })
                this.recordObservation(
                    resolved,
                    call.callId,
                    native.ok,
                    stringifyToolResult(native.ok ? native.result : { error: native.error }),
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

    private async parkForBudget(): Promise<void> {
        this.transition({ type: 'run.suspended', reason: 'budget' })
        this.runState!.suspendReason = 'budget'
        await this.journal!.flush()
        await this.saveCheckpoint()
        this.journal!.append({ type: 'run.suspended', reason: 'budget' })
        await this.journal!.flush()
    }

    private async complete(finishReason: string): Promise<void> {
        this.transition({ type: 'run.completed' })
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
        this.journal!.append({
            type: 'run.completed',
            finishReason,
            usage: this.runState!.usage,
            // Only attached when the deterministic guard could not anchor the
            // answer; the text itself is left untouched for the UI to annotate.
            ...(this.runState!.grounding?.status === 'unverified'
                ? { grounding: this.runState!.grounding }
                : {}),
        })
        await this.journal!.flush()
        await this.finalize()
    }

    private async fail(error: unknown): Promise<void> {
        if (this.leaseLost || isTerminalStatus(this.status)) return
        const code = error instanceof LlmProxyError ? error.code : 'loop_error'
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
            this.journal!.append({
                type: 'run.failed',
                code,
                error: message,
                usage: this.runState?.usage,
                ...(this.runState?.grounding?.status === 'unverified'
                    ? { grounding: this.runState.grounding }
                    : {}),
            })
            await this.journal!.flush()
            await this.finalize()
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
        this.journal!.append({ type: 'run.cancelled', usage: this.runState!.usage })
        await this.journal!.flush()
        await this.finalize()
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
                this.runState!.messages.push({ role: 'user', content: record.input.content })
            }
            rememberAppliedInput(this.runState!, record.id)
        }
        this.inbox = this.inbox.filter(record => !stranded.includes(record))
        void this.options.state
            .ackInputs(this.envelope!.runId, this.fence!, stranded.map(record => record.id))
            .catch(error => this.options.onWarning?.('Agent steer ack failed; input will replay safely', error))
    }

    private async saveCheckpoint(): Promise<void> {
        await this.journal!.flush()
        const state = this.runState!
        const snapshot = () => ({
            seq: this.journal!.committedSeq,
            schemaVersion: AGENT_RUN_STATE_VERSION,
            state: {
                ...state,
                messages: state.messages.slice(),
                pendingToolCalls: state.pendingToolCalls.slice(),
                todos: state.todos.slice(),
                appliedInputIds: state.appliedInputIds.slice(),
                // The ledger must survive a park/resume, otherwise a resumed run
                // could not verify claims about tools it already ran.
                observations: state.observations.slice(),
                activatedTools: state.activatedTools.slice(),
            },
        })
        try {
            await this.options.state.putCheckpoint(this.envelope!.runId, this.fence!, snapshot())
        } catch (error) {
            if (!isCheckpointTooLarge(error)) throw error
            // The server has a hard byte cap (8MB by default). Failing the whole
            // run because one screenshot/tool dump is oversized is worse than
            // degrading the durable state; the in-memory state is compacted too
            // so the next prompt and checkpoint stay consistent.
            this.shrinkCheckpointState()
            console.warn('[agent] checkpoint exceeded the host limit; retrying compacted')
            await this.options.state.putCheckpoint(this.envelope!.runId, this.fence!, snapshot())
        }
    }

    /**
     * Deterministic degradation for a checkpoint that exceeds the host cap:
     * drop multimodal parts (text fallback stays), empty the scratchpad, then
     * truncate long message bodies in two passes. Message count is preserved so
     * `inputMessageCount` (the projection boundary) stays valid.
     */
    private shrinkCheckpointState(): void {
        const state = this.runState!
        for (const message of state.messages) {
            if (message.contentParts) delete message.contentParts
        }
        state.scratchpad = ''
        const bytes = () => JSON.stringify(state).length
        if (bytes() <= CHECKPOINT_COMPACT_TARGET_BYTES) return
        for (const limit of [8_000, 1_000]) {
            for (const message of state.messages) {
                if (typeof message.content === 'string' && message.content.length > limit) {
                    message.content = message.content.slice(0, limit) + '\n…[已截断以保存检查点]'
                }
                if (message.tool_calls) {
                    for (const call of message.tool_calls) {
                        const args = call.function?.arguments
                        if (typeof args === 'string' && args.length > limit) {
                            call.function!.arguments = args.slice(0, limit)
                        }
                    }
                }
            }
            if (bytes() <= CHECKPOINT_COMPACT_TARGET_BYTES) return
        }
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
     * Append the volatile grounding tail to a freshly built request. It is
     * added to a copy of the prompt messages, never to `state.messages`, so it
     * neither enters a checkpoint nor shifts the provider prefix cache.
     */
    private injectGroundingContext(messages: AgentChatMessage[]): void {
        const blocks: string[] = []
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
