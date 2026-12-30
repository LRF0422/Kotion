/**
 * Transport-agnostic run manager: the piece the product `AgentClient` adapter
 * delegates to.
 *
 * It owns everything that is not HTTP-specific:
 * - claim + attach (checkpoint/pending inputs) and the local run view;
 * - the engine's event channel and `afterSeq` replay;
 * - serialising engine drives (a parked run resumed twice must not interleave);
 * - the lease heartbeat for parked runs;
 * - resume-payload → durable input mapping.
 *
 * Keeping it here (not in `@kn/core`) is what makes an end-to-end test possible
 * without a browser: in-memory state + scripted LLM + this manager exercise the
 * same create → stream → tool → resume → terminal path the UI uses.
 */

import type {
    AgentEvent,
    CreateRunInput,
    ResumePayload,
    RunStatus,
    RunView,
} from '../../agent/types'
import type { AgentStreamOptions } from '../../agent/stream-budget'
import type {
    AgentRunClaimResult,
    AgentRunInput,
    AgentRunInputRecord,
    AgentRunLease,
    AgentRunCreateRequest,
    AgentRunEnvelope,
} from '../protocol'
import type { AgentHostStateApi } from '../state-client'
import { AgentStateError } from '../state-client'
import type { AgentLlmClient } from '../llm'
import { AgentSequenceGapError } from '../../agent/events'
import type { AgentPromptBuilder, AgentRunOutcome, AgentRunStopReason } from './run-engine'
import type { AgentMemoryPort, AgentSubAgentPort, AgentTeamPort, AgentWebPort } from './native-tools'
import { AgentRunEngine } from './run-engine'
import { AgentEventChannel } from './event-channel'
import { defaultAgentPromptBuilder } from '../prompt'
import { withNativeTools, withTeamTools } from './native-tools'
import { AGENT_HOST_ERRORS, AGENT_HOST_PROTOCOL_VERSION } from '../protocol'

const DEFAULT_SUBAGENT_WAIT_MS = 120_000

export interface AgentRunManagerOptions {
    state: AgentHostStateApi
    llm: AgentLlmClient
    prompts?: AgentPromptBuilder
    hostId: string
    deviceId?: string
    availableTools?: string[]
    heartbeatMs?: number
    /** Disable the per-run timer (tests drive `heartbeatAll()` themselves). */
    enableHeartbeatTimer?: boolean
    /** Keep at most this many terminal runs in memory (0 disables pruning). */
    maxRetainedTerminalRuns?: number
    memory?: AgentMemoryPort
    web?: AgentWebPort
    teamCall?: (runId: string, tool: string, args: Record<string, unknown>) => Promise<unknown>
    onEvent?: (runId: string, event: AgentEvent) => void
    onWarning?: (message: string, meta?: unknown) => void
    newId?: () => string
    /** Forward prompt-compaction switch; see AgentRunEngineOptions. */
    compactContext?: boolean
}

/** Small per-run snapshots for terminal runs evicted from the live map. */
const MAX_TERMINAL_SNAPSHOTS = 500

interface ManagedRun {
    runId: string
    conversationId: string
    model?: string
    mode: 'execute' | 'plan'
    engine: AgentRunEngine
    channel: AgentEventChannel
    lease: AgentRunLease
    status: RunStatus
    lastSeq: number
    /** Highest seq the server has acknowledged; may trail `lastSeq`. */
    committedSeq: number
    /** Tool catalog this run was created with, inherited by delegated children. */
    toolCatalog: AgentRunEnvelope['toolCatalog']
    /** Native-tool scope frozen on the envelope (defaults to `all`). */
    nativeToolPolicy: 'all' | 'state' | 'none'
    createdAt: number
    queue: Promise<void>
    timer: ReturnType<typeof setInterval> | null
    closed: boolean
    /** The engine task (including finalize) has resolved; safe to prune. */
    settled: boolean
    pendingTasks: number
    heartbeating: boolean
    finished: Promise<AgentRunOutcome>
    resolveFinished: (outcome: AgentRunOutcome) => void
    finishedDone: boolean
}

interface TerminalSnapshot {
    view: RunView
    lastText?: string
}

export class AgentRunManager {
    private readonly options: AgentRunManagerOptions
    private readonly hostId: string
    private readonly deviceId: string
    private readonly heartbeatMs: number
    private readonly timerEnabled: boolean
    private readonly maxRetainedTerminalRuns: number
    private readonly runs = new Map<string, ManagedRun>()
    private readonly terminalSnapshots = new Map<string, TerminalSnapshot>()
    private readonly opening = new Map<string, Promise<ManagedRun>>()
    private readonly subAgents: AgentSubAgentPort
    private readonly team?: AgentTeamPort

    constructor(options: AgentRunManagerOptions) {
        this.options = options
        this.hostId = options.hostId
        this.deviceId = options.deviceId ?? ''
        this.heartbeatMs = options.heartbeatMs ?? 10_000
        this.timerEnabled = options.enableHeartbeatTimer !== false
        this.maxRetainedTerminalRuns = options.maxRetainedTerminalRuns ?? 100
        this.subAgents = {
            spawn: (input, parent) => this.spawnSubAgent(input, parent),
            wait: (ids, timeoutMs) => this.waitForSubAgents(ids, timeoutMs),
            // A cancelled parent cancels its children: on this host they are
            // separate managed runs (own timer, own LLM calls), so leaving them
            // alive means the stopped task keeps editing under a child id.
            cancel: async ids => {
                for (const id of ids) {
                    await this.cancel(id).catch(() => undefined)
                }
            },
        }
        this.team = options.teamCall
            ? {
                call: async (runId, tool, args) => {
                    const result = await options.teamCall!(runId, tool, args)
                    if (tool === 'team_spawn') {
                        const subRunId = (result as { subRunId?: string } | null)?.subRunId
                        if (subRunId) await this.ensure(subRunId).catch(() => undefined)
                    }
                    return result
                },
            }
            : undefined
    }

    // ------------------------------------------------------------------
    // lifecycle
    // ------------------------------------------------------------------

    async createRun(input: CreateRunInput): Promise<RunView> {
        const nativeToolPolicy = input.nativeToolPolicy ?? 'all'
        const nativeTools = input.noTools
            ? input.tools
            : withNativeTools(input.tools, nativeToolPolicy)
        const tools = input.noTools
            ? nativeTools
            : (input.teamRun && nativeToolPolicy === 'all'
                ? withTeamTools(nativeTools)
                : nativeTools)
        const created = await this.options.state.createRun({
            ...input,
            tools,
            host: 'client',
            nativeToolPolicy,
            clientRequestId: input.clientRequestId ?? (this.options.newId ?? defaultId)(),
        })
        if (created.host !== 'client') {
            throw new AgentStateError(
                'AGENT_HOST_NOT_ENABLED',
                'The server did not honour host=client; refusing to start a second executor'
            )
        }
        return this.viewOf(await this.ensure(created.runId))
    }

    /** Attach (claim) a run; safe after refresh/crash and for goal/team runs. */
    async attach(runId: string): Promise<RunView> {
        try {
            return this.viewOf(await this.ensure(runId))
        } catch (error) {
            if (!this.isRunTerminalError(error)) throw error
            const view = await this.rememberTerminalFromDurable(runId)
            if (view) return view
            throw error
        }
    }

    getView(runId: string): RunView | null {
        const run = this.runs.get(runId)
        // A run this host stopped driving (lease lost / engine crash) is not a
        // valid local view: the caller must read the durable state instead of
        // believing the stale RUNNING snapshot. Terminal runs keep their view.
        if (!run) {
            const snapshot = this.terminalSnapshots.get(runId)
            return snapshot ? snapshot.view : null
        }
        if (run.closed && !isTerminalStatus(run.status)) return null
        return this.viewOf(run)
    }

    async *streamEvents(
        runId: string,
        afterSeq = 0,
        signal?: AbortSignal,
        _options?: AgentStreamOptions
    ): AsyncGenerator<AgentEvent> {
        const snapshot = this.terminalSnapshots.get(runId)
        if (snapshot) {
            yield* this.replayTerminalEvents(runId, afterSeq,
                snapshot.view.lastSeq ?? 0, signal)
            return
        }
        let run: ManagedRun
        try {
            run = await this.ensure(runId)
        } catch (error) {
            // A UI re-attaching a finished run from another host/session (or
            // after a reload) must not try to claim it: terminal is absorbing,
            // so claimRun rejects with RUN_TERMINAL. Serve the durable log
            // instead — the run is over, not "temporarily unavailable".
            if (!this.isRunTerminalError(error)) throw error
            const view = await this.rememberTerminalFromDurable(runId)
            if (!view) throw error
            yield* this.replayTerminalEvents(runId, afterSeq, view.lastSeq ?? 0, signal)
            return
        }
        yield* this.drainEvents(run, afterSeq, signal)
    }

    async resume(
        runId: string,
        payload: ResumePayload,
        afterSeq = 0,
        signal?: AbortSignal,
        _options?: AgentStreamOptions
    ): Promise<AsyncGenerator<AgentEvent>> {
        if (this.terminalSnapshots.has(runId)) {
            throw new AgentStateError(AGENT_HOST_ERRORS.RUN_TERMINAL,
                'run ' + runId + ' is terminal and no longer driven by this host')
        }
        const run = await this.ensure(runId)
        const { input, key } = toRunInput(runId, payload, {
            pendingPlanCallId: run.engine.state?.pendingPlanCallId,
        })
        const record = await this.options.state.appendInput(runId, input, key)
        this.enqueue(run, () => run.engine.resume([record]))
        return this.drainEvents(run, afterSeq, signal)
    }

    /**
     * Yield events after `afterSeq` without silently skipping a gap.
     *
     * The local channel is bounded and receives events before they are
     * durable. A late subscriber can therefore be behind the buffer while the
     * durable journal has not caught up yet. We replay from `readEvents` only
     * up to what the server has actually committed (`committedSeq`), and wait
     * while the channel is ahead. An empty buffer is not treated as "no gap":
     * a reattached running/terminal claim may have a durable tail that was
     * never replayed into this channel.
     */
    private async *drainEvents(
        run: ManagedRun,
        afterSeq: number,
        signal?: AbortSignal
    ): AsyncGenerator<AgentEvent> {
        let cursor = afterSeq
        for (;;) {
            if (signal?.aborted) return
            const oldest = run.channel.oldestSeq
            const durableTarget = oldest === null
                ? run.committedSeq
                : Math.min(oldest - 1, run.committedSeq)
            if (cursor < durableTarget) {
                const batch = await this.options.state.readEvents(
                    run.runId, cursor, Math.min(500, durableTarget - cursor)
                )
                let advanced = false
                let terminalPending = false
                for (const event of batch) {
                    if (!event || event.seq <= cursor) continue
                    if (event.seq > durableTarget) break
                    if (event.seq > cursor + 1) {
                        throw new AgentSequenceGapError(cursor + 1, event.seq)
                    }
                    // Terminal is durable before finalize, but the engine only
                    // publishes it after finalize. Do not expose it through a
                    // durable read early; let the channel deliver the publish.
                    if (this.isTerminalEvent(event)
                            && !run.closed && !isTerminalStatus(run.status)) {
                        terminalPending = true
                        break
                    }
                    cursor = event.seq
                    advanced = true
                    yield event
                }
                if (terminalPending) break
                if (advanced) continue
                // `committedSeq` says these seqs are durable; an empty read is
                // a real hole (retention trim or a broken read), not lag.
                throw new AgentSequenceGapError(cursor + 1, durableTarget + 1)
            }
            if (oldest !== null && cursor < oldest - 1) {
                if (signal?.aborted) return
                if (run.closed && run.settled) {
                    throw new AgentSequenceGapError(cursor + 1, oldest)
                }
                // Emitted but not flushed yet (a long single-turn stream). Do
                // not skip it; wait for the journal batch to commit.
                await new Promise(resolve => setTimeout(resolve, 200))
                continue
            }
            break
        }
        yield* run.channel.iterate(cursor, signal)
    }

    private isTerminalEvent(event: AgentEvent): boolean {
        return event.type === 'run.completed'
            || event.type === 'run.failed'
            || event.type === 'run.cancelled'
    }

    /** Replay a terminal run after its live engine/channel was evicted. */
    private async *replayTerminalEvents(
        runId: string,
        afterSeq: number,
        lastSeq: number,
        signal?: AbortSignal
    ): AsyncGenerator<AgentEvent> {
        let cursor = afterSeq
        while (cursor < lastSeq) {
            if (signal?.aborted) return
            const batch = await this.options.state.readEvents(
                runId, cursor, Math.min(500, lastSeq - cursor)
            )
            let advanced = false
            for (const event of batch) {
                if (!event || event.seq <= cursor) continue
                if (event.seq > lastSeq) break
                if (event.seq > cursor + 1) {
                    throw new AgentSequenceGapError(cursor + 1, event.seq)
                }
                cursor = event.seq
                advanced = true
                yield event
            }
            if (!advanced) {
                throw new AgentSequenceGapError(cursor + 1, lastSeq + 1)
            }
        }
    }

    async sendMessage(runId: string, input: { content?: string; contentParts?: unknown[] }): Promise<boolean> {
        if (this.terminalSnapshots.has(runId)) return false
        let run: ManagedRun
        try {
            run = await this.ensure(runId)
        } catch (error) {
            if (!this.isRunTerminalError(error)) throw error
            // The run completed on another host: it is not a steer target. Let
            // the caller start a fresh turn instead of surfacing a terminal
            // error as if the agent were unavailable.
            await this.rememberTerminalFromDurable(runId)
            return false
        }
        // A terminal/closed run cannot be driven by this manager; returning true
        // here made the caller mark the message as steered while `enqueue`
        // dropped it. Let the caller start a new turn instead.
        if (run.closed || isTerminalStatus(run.status)) return false
        const content = input.content ?? ''
        const hasParts = Array.isArray(input.contentParts) && input.contentParts.length > 0
        if (!content.trim() && !hasParts) return false
        const record = await this.options.state.appendInput(
            runId,
            { kind: 'user_message', content, contentParts: input.contentParts },
            // One key per user action, not per content: two identical "继续"
            // messages in one run are two turns. A content hash made the second
            // one collapse onto the first durable input and disappear.
            'msg:' + runId + ':' + (this.options.newId ?? defaultId)()
        )
        // The run may have finished while appendInput was in flight; in that
        // case the caller must answer the turn with a new run. Never return
        // true for an input no engine will consume.
        if (run.closed || isTerminalStatus(run.status)) return false
        // Deliver immediately so the current drive can adopt the turn at its
        // next safe boundary; a queued resume would be skipped if that drive
        // happened to end first.
        run.engine.offerInputs([record])
        this.enqueue(run, () => run.engine.resume([]))
        return true
    }

    async cancel(runId: string): Promise<void> {
        await this.options.state.cancelRun(runId)
        const run = this.runs.get(runId)
        if (run) {
            await run.engine.cancel()
            this.enqueue(run, () => run.engine.resume([]))
        }
    }

    /** Claim every client-run nobody is executing (bounded by `limit`). */
    async recoverOrphanedRuns(limit = 20, active?: Array<{ runId: string }>): Promise<string[]> {
        let runs = active
        if (!runs) {
            try {
                runs = await this.options.state.listActiveRuns()
            } catch (error) {
                this.options.onWarning?.('active run discovery failed', error)
                return []
            }
        }
        const opened: string[] = []
        for (const item of runs.slice(0, limit)) {
            const runId = item?.runId
            if (!runId) continue
            const existing = this.runs.get(runId)
            // A controller that parked or lost its lease keeps a closed
            // non-terminal entry in the map. It is exactly the run recovery is
            // for; only a still-live entry (or a terminal one) may be skipped.
            if (existing && (!existing.closed || isTerminalStatus(existing.status))) continue
            try {
                await this.ensure(runId)
                opened.push(runId)
            } catch (error) {
                if (!(error instanceof AgentStateError)) {
                    this.options.onWarning?.('could not adopt run ' + runId, error)
                }
            }
        }
        return opened
    }

    /** Renew every lease and pick up inputs/cancel (tests call this directly). */
    async heartbeatAll(): Promise<string[]> {
        for (const run of Array.from(this.runs.values())) {
            await this.heartbeat(run)
        }
        return Array.from(this.runs.keys())
    }

    async shutdown(): Promise<void> {
        for (const runId of Array.from(this.runs.keys())) {
            const run = this.runs.get(runId)!
            // Closing a live run without a terminal event is indistinguishable
            // from "the stream silently ended", which the UI can only report as
            // a generic failure. Say what actually happened instead.
            this.close(run, stopError(run.status, 'host_stopped'))
        }
    }

    activeRuns(): string[] {
        return Array.from(this.runs.keys())
    }

    // ------------------------------------------------------------------
    // internals
    // ------------------------------------------------------------------

    private ensure(runId: string): Promise<ManagedRun> {
        const existing = this.runs.get(runId)
        if (existing) {
            // Re-open a run this host stopped driving; a terminal run is final
            // and its view is still the right answer.
            if (!existing.closed || isTerminalStatus(existing.status)) return Promise.resolve(existing)
            this.runs.delete(runId)
        }
        const opening = this.opening.get(runId)
        if (opening) return opening
        const pending = this.open(runId).finally(() => this.opening.delete(runId))
        this.opening.set(runId, pending)
        return pending
    }

    private isRunTerminalError(error: unknown): boolean {
        return error instanceof AgentStateError && error.code === AGENT_HOST_ERRORS.RUN_TERMINAL
    }

    /**
     * Load a finished run this manager never drove. Terminal is absorbing, so
     * the only useful response is to cache its durable view and let the UI
     * replay the terminal event — never to keep claiming it.
     */
    private async rememberTerminalFromDurable(runId: string): Promise<RunView | null> {
        try {
            const snapshot = await this.options.state.getRunState(runId)
            if (!snapshot || !isTerminalStatus(snapshot.status)) return null
            const view = snapshot.run
            const state = snapshot.checkpoint?.state as {
                messages?: Array<{ role?: string; content?: unknown }>
            } | undefined
            let lastText: string | undefined
            const messages = Array.isArray(state?.messages) ? state.messages : []
            for (let index = messages.length - 1; index >= 0; index -= 1) {
                const message = messages[index]
                if (message?.role === 'assistant' && typeof message.content === 'string' && message.content.trim()) {
                    lastText = message.content
                    break
                }
            }
            this.terminalSnapshots.set(runId, { view, ...(lastText ? { lastText } : {}) })
            if (this.terminalSnapshots.size > MAX_TERMINAL_SNAPSHOTS) {
                const oldest = this.terminalSnapshots.keys().next().value
                if (oldest !== undefined) this.terminalSnapshots.delete(oldest)
            }
            return view
        } catch {
            return null
        }
    }

    private async open(runId: string): Promise<ManagedRun> {
        const claim = await this.options.state.claimRun(runId, {
            hostId: this.hostId,
            deviceId: this.deviceId || undefined,
            protocolVersion: AGENT_HOST_PROTOCOL_VERSION,
            availableTools: this.options.availableTools,
            takeover: true,
        })
        if (claim.protocolVersion !== AGENT_HOST_PROTOCOL_VERSION) {
            // Refuse to interpret a checkpoint/event stream we do not understand.
            // Release immediately so the run can be claimed by a compatible host.
            try {
                await this.options.state.releaseRun(runId, claim.lease)
            } catch {
                // best effort; the lease expires on its own
            }
            throw new AgentStateError(
                AGENT_HOST_ERRORS.PROTOCOL_UNSUPPORTED,
                'Run ' + runId + ' speaks protocol ' + claim.protocolVersion
                    + ', this client speaks ' + AGENT_HOST_PROTOCOL_VERSION
            )
        }
        if (claim.envelope.host !== 'client') {
            throw new AgentStateError(
                'AGENT_HOST_NOT_ENABLED',
                'Run ' + runId + ' is server-hosted and cannot be adopted'
            )
        }
        return this.attachClaim(claim)
    }

    private async attachClaim(claim: AgentRunClaimResult): Promise<ManagedRun> {
        if (!claim.envelope.noTools) {
            const nativeToolPolicy = claim.envelope.nativeToolPolicy ?? 'all'
            const nativeCatalog = withNativeTools(claim.envelope.toolCatalog, nativeToolPolicy)
            claim.envelope.toolCatalog = claim.envelope.teamRun && nativeToolPolicy === 'all'
                ? withTeamTools(nativeCatalog)
                : nativeCatalog
        }
        const channel = new AgentEventChannel()
        // A newly attached run has no local buffer: hydrate the durable log
        // before the engine appends its next event, otherwise a refresh sees
        // only the future (and loses steps/todos/sub.spawned that happened
        // before it attached).
        const replay = claim.status === 'RUNNING'
            ? []
            : await this.replayEvents(claim.envelope.runId, claim.lastSeq)
        const run: ManagedRun = {
            runId: claim.envelope.runId,
            conversationId: claim.envelope.conversationId,
            model: claim.envelope.model,
            mode: claim.envelope.mode,
            engine: null as unknown as AgentRunEngine,
            channel,
            lease: claim.lease,
            status: claim.status === 'QUEUED' ? 'QUEUED' : claim.status,
            lastSeq: claim.lastSeq,
            committedSeq: claim.lastSeq,
            toolCatalog: claim.envelope.toolCatalog,
            nativeToolPolicy: claim.envelope.nativeToolPolicy ?? 'all',
            createdAt: claim.envelope.createdAt || Date.now(),
            queue: Promise.resolve(),
            timer: null,
            closed: false,
            settled: false,
            pendingTasks: 0,
            heartbeating: false,
            finished: Promise.resolve({ runId: claim.envelope.runId, status: claim.status, reason: 'parked' }),
            resolveFinished: () => undefined,
            finishedDone: false,
        }
        let resolveFinished: (outcome: AgentRunOutcome) => void = () => undefined
        run.finished = new Promise<AgentRunOutcome>(resolve => {
            resolveFinished = resolve
        })
        run.resolveFinished = outcome => {
            if (run.finishedDone) return
            run.finishedDone = true
            resolveFinished(outcome)
        }
        run.engine = new AgentRunEngine({
            state: this.options.state,
            llm: this.options.llm,
            prompts: this.options.prompts ?? defaultAgentPromptBuilder,
            memory: this.options.memory,
            web: this.options.web,
            subAgents: this.subAgents,
            team: claim.envelope.teamRun ? this.team : undefined,
            onEvent: event => this.onEvent(run, event),
            compactContext: this.options.compactContext,
            onCommit: seq => {
                if (seq > run.committedSeq) run.committedSeq = seq
            },
            onWarning: this.options.onWarning,
        })
        // Prepare synchronously so the first view already knows checkpoint
        // state (pending tools / assistant text); then drive in the background.
        run.engine.prepare(claim)
        run.status = run.engine.runStatus
        for (const event of replay) channel.push(event)
        this.runs.set(run.runId, run)
        this.pruneTerminalRuns()
        // A parent restored from its checkpoint owns child runs it may no longer
        // have locally. Adopt them in the background so wait_for_children sees
        // their real terminal state instead of "unknown".
        for (const delegation of run.engine.state?.delegations ?? []) {
            void this.ensure(delegation.subRunId).catch(() => undefined)
        }
        this.enqueue(run, () => run.engine.run(claim))
        if (this.timerEnabled) {
            run.timer = setInterval(() => {
                void this.heartbeat(run)
            }, this.heartbeatMs)
        }
        return run
    }

    private onEvent(run: ManagedRun, event: AgentEvent): void {
        run.lastSeq = event.seq
        switch (event.type) {
            case 'run.created':
            case 'step.started':
                run.status = 'RUNNING'
                break
            case 'run.suspended':
                run.status = event.reason === 'waiting_tools' ? 'WAITING_TOOLS' : 'SUSPENDED'
                break
            case 'run.completed':
                run.status = 'COMPLETED'
                break
            case 'run.failed':
                run.status = 'FAILED'
                break
            case 'run.cancelled':
                run.status = 'CANCELLED'
                break
        }
        run.channel.push(event)
        this.options.onEvent?.(run.runId, event)
        if (run.status === 'COMPLETED' || run.status === 'FAILED' || run.status === 'CANCELLED') {
            this.close(run)
        }
    }

    private enqueue(run: ManagedRun, task: () => Promise<AgentRunOutcome>): void {
        run.settled = false
        run.pendingTasks += 1
        run.queue = run.queue
            .then(async () => {
                if (run.closed) {
                    return
                }
                const outcome = await task()
                run.status = outcome.status
                if (outcome.reason !== 'parked') {
                    run.resolveFinished(outcome)
                    // A drive that ended without a terminal event (lease lost,
                    // another host took over) must reach the subscriber as a
                    // failure. Closing the channel silently left the UI with
                    // "事件流已结束，但运行没有返回终态" and no reason.
                    this.close(run, stopError(outcome.status, outcome.reason))
                }
            })
            .catch(error => {
                // An engine crash is not a successful end. Keep the failure
                // visible to the subscriber so it can re-attach or surface it.
                this.close(
                    run,
                    isTerminalStatus(run.status) ? undefined : asError(error, 'run stopped unexpectedly')
                )
                this.options.onWarning?.('run ' + run.runId + ' stopped', error)
            })
            .finally(() => {
                run.pendingTasks = Math.max(0, run.pendingTasks - 1)
                if (run.pendingTasks === 0) this.markRunSettled(run)
            })
    }

    private async heartbeat(run: ManagedRun): Promise<void> {
        if (run.closed || run.heartbeating) return
        run.heartbeating = true
        try {
            const heartbeat = await this.options.state.heartbeat(run.runId, fenceOf(run))
            run.lease = heartbeat.lease
            if (heartbeat.terminal) {
                // Our own engine task may have just made the server terminal and
                // still be running finalize. With terminal events published after
                // finalize, treating this as "another host finished" would close
                // the channel before the subscriber sees run.completed.
                if (run.pendingTasks > 0 && !run.settled) {
                    return
                }
                // Another host finished the run (or finalize did). Read the
                // durable status once so the local view/outcome are not stale.
                await this.syncTerminalStatus(run)
                this.close(run, new Error('运行已在其他客户端结束，请重新打开会话'))
                return
            }
            if (heartbeat.cancelRequested) {
                await run.engine.cancel()
                this.enqueue(run, () => run.engine.resume([]))
                return
            }
            if (heartbeat.pendingInputCount > 0) {
                const inputs = await this.options.state.listPendingInputs(run.runId)
                if (inputs.length > 0) {
                    if (run.closed || isTerminalStatus(run.status)) return
                    // Same rule as sendMessage: deliver to the live engine
                    // immediately, then wake it. Queueing the record behind the
                    // current drive would drop it if that drive reached a
                    // terminal outcome first.
                    run.engine.offerInputs(inputs)
                    this.enqueue(run, () => run.engine.resume([]))
                }
            }
        } catch (error) {
            if (isLeaseLost(error)) {
                this.close(run, asError(error, '运行租约已失效'))
            } else {
                this.options.onWarning?.('run ' + run.runId + ' heartbeat failed', error)
            }
        } finally {
            run.heartbeating = false
        }
    }

    private close(run: ManagedRun, failure?: Error): void {
        if (run.closed) return
        if (!run.finishedDone) {
            run.resolveFinished({
                runId: run.runId,
                status: run.status,
                reason: isTerminalStatus(run.status) ? 'terminal' : 'lease_lost',
            })
        }
        run.closed = true
        if (run.timer) clearInterval(run.timer)
        run.timer = null
        if (failure) run.channel.fail(failure)
        else run.channel.close()
    }

    private markRunSettled(run: ManagedRun): void {
        run.settled = true
        if (this.runs.get(run.runId) === run
                && run.closed && isTerminalStatus(run.status)) {
            // Keep terminal retention in completion order, not creation order.
            this.runs.delete(run.runId)
            this.runs.set(run.runId, run)
        }
        this.pruneTerminalRuns()
    }

    /**
     * Terminal views are kept only for the active UI/tab and child waits. A
     * long-lived host must not retain every completed run's state, checkpoint
     * and 4000-event buffer forever. Active runs are never candidates.
     */
    private pruneTerminalRuns(): void {
        if (this.maxRetainedTerminalRuns <= 0) return
        const protectedIds = new Set<string>()
        for (const run of this.runs.values()) {
            if (run.closed) continue
            for (const delegation of run.engine?.state?.delegations ?? []) {
                protectedIds.add(delegation.subRunId)
            }
        }
        let terminal = 0
        for (const run of this.runs.values()) {
            if (run.settled && run.closed && isTerminalStatus(run.status)) terminal += 1
        }
        if (terminal <= this.maxRetainedTerminalRuns) return
        for (const [runId, run] of this.runs) {
            if (terminal <= this.maxRetainedTerminalRuns) break
            if (!run.settled || !run.closed || !isTerminalStatus(run.status)) continue
            if (protectedIds.has(runId)) continue
            this.terminalSnapshots.set(runId, {
                view: this.viewOf(run),
                lastText: lastAssistantText(run),
            })
            if (this.terminalSnapshots.size > MAX_TERMINAL_SNAPSHOTS) {
                const oldest = this.terminalSnapshots.keys().next().value
                if (oldest !== undefined) this.terminalSnapshots.delete(oldest)
            }
            this.runs.delete(runId)
            terminal -= 1
        }
    }

    private async syncTerminalStatus(run: ManagedRun): Promise<void> {
        try {
            const snapshot = await this.options.state.getRunState(run.runId)
            run.status = snapshot.status
        } catch {
            // The terminal flag is authoritative enough; a failed status read
            // must not turn into a second failure for the user.
        }
    }

    /** Durable events this run already has, oldest first, bounded by `lastSeq`. */
    private async replayEvents(runId: string, lastSeq: number): Promise<AgentEvent[]> {
        if (lastSeq <= 0) return []
        const events: AgentEvent[] = []
        let cursor = 0
        // A page stop is a protocol/read failure, not a reason to refuse the
        // attach; the caller still gets the live tail.
        try {
            // Do not cap this at a fixed number of pages: silently stopping
            // before `lastSeq` leaves a hole that the no-gap drain cannot see
            // (it thinks the channel is already hydrated). A long run must be
            // replayed in full, just like the terminal replay below.
            while (cursor < lastSeq) {
                const batch = await this.options.state.readEvents(runId, cursor, 500)
                if (!batch.length) break
                let progressed = false
                for (const event of batch) {
                    if (event.seq <= lastSeq) events.push(event)
                    if (event.seq > cursor) {
                        cursor = event.seq
                        progressed = true
                    }
                }
                if (!progressed) break
            }
        } catch (error) {
            this.options.onWarning?.('could not replay run ' + runId, error)
        }
        return events
    }

    private async spawnSubAgent(
        input: { task: string; name?: string; systemPrompt?: string; maxSteps?: number; untrusted?: boolean },
        parent: { runId: string; conversationId: string; spaceId?: string; pageId?: string }
    ): Promise<{ subRunId: string }> {
        const parentRun = this.runs.get(parent.runId)
        // A delegated child is its own conversation/session. Sharing the
        // parent's conversation makes the state layer mark the parent session
        // as a subagent of itself and lets both projections overwrite the same
        // transcript. The old server used the child run id here; the state
        // layer only learns the id after creating the run, so the manager mints
        // a fresh conversation id and the local session tree links it to the
        // parent through `parentSessionId`.
        const conversationId = (this.options.newId ?? defaultId)()
        const created = await this.options.state.createRun({
            conversationId,
            parentRunId: parent.runId,
            host: 'client',
            clientRequestId: (this.options.newId ?? defaultId)(),
            messages: [{ role: 'user', content: input.task }],
            agentName: input.name,
            // A delegated child is still a full agent: it needs the same
            // non-native tools as its parent (document/page/plugin tools).
            tools: parentRun?.toolCatalog ?? [],
            nativeToolPolicy: parentRun?.nativeToolPolicy ?? 'all',
            systemPrompt: input.systemPrompt,
            maxSteps: input.maxSteps,
            ...(input.untrusted === true ? { untrustedContext: true } : {}),
            spaceId: parent.spaceId,
            pageId: parent.pageId,
        } as AgentRunCreateRequest)
        await this.ensure(created.runId)
        return { subRunId: created.runId }
    }

    private async waitForSubAgents(
        subRunIds: string[],
        timeoutMs?: number
    ): Promise<Array<{ subRunId: string; status: string; text?: string }>> {
        for (const id of subRunIds) {
            if (!this.runs.has(id) && !this.terminalSnapshots.has(id)) {
                try {
                    await this.ensure(id)
                } catch {
                    // Terminal children cannot be claimed; the read-only state
                    // snapshot below still gives wait_for_children an answer.
                }
            }
        }
        const runs = subRunIds
            .map(id => this.runs.get(id))
            .filter((run): run is ManagedRun => !!run)
        const waitMs = timeoutMs && timeoutMs > 0 ? timeoutMs : DEFAULT_SUBAGENT_WAIT_MS
        if (runs.length > 0) {
            let timer: ReturnType<typeof setTimeout> | undefined
            try {
                await Promise.race([
                    Promise.all(runs.map(run => run.finished)),
                    new Promise(resolve => {
                        timer = setTimeout(resolve, waitMs)
                    }),
                ])
            } finally {
                if (timer) clearTimeout(timer)
            }
        }
        return Promise.all(subRunIds.map(async id => {
            const run = this.runs.get(id)
            if (run) {
                const status = run.closed && run.status === 'RUNNING' ? 'FAILED' : run.status
                return { subRunId: id, status, text: lastAssistantText(run) }
            }
            const snapshot = this.terminalSnapshots.get(id)
            if (snapshot) {
                return { subRunId: id, status: snapshot.view.status, text: snapshot.lastText }
            }
            try {
                const snapshot = await this.options.state.getRunState(id)
                return { subRunId: id, status: snapshot.status }
            } catch {
                return { subRunId: id, status: 'unknown' as const }
            }
        }))
    }

    private viewOf(run: ManagedRun): RunView {
        const state = run.engine.state
        return {
            runId: run.runId,
            conversationId: run.conversationId,
            model: run.model,
            mode: run.mode,
            status: run.status,
            finishReason: run.status === 'COMPLETED' ? 'stop' : undefined,
            // A terminal view without its failure reason forces every surface
            // that only has the view to invent one ("unknown error").
            errorCode: run.engine.failure?.code,
            errorMessage: run.engine.failure?.message,
            suspendReason:
                state?.suspendReason === 'plan_approval' || state?.suspendReason === 'budget' || state?.suspendReason === 'children'
                    ? state.suspendReason
                    : undefined,
            lastSeq: run.lastSeq,
            replayThroughSeq: run.lastSeq,
            promptTokens: state?.usage.promptTokens ?? 0,
            completionTokens: state?.usage.completionTokens ?? 0,
            cachedPromptTokens: state?.usage.cachedPromptTokens ?? 0,
            assistantText: state?.assistantText || undefined,
            pendingTools: state?.pendingToolCalls ?? [],
            createTime: run.createdAt,
            updateTime: Date.now(),
        }
    }
}

// ============================================================================
// helpers
// ============================================================================

function lastAssistantText(run: ManagedRun | undefined): string | undefined {
    const messages = run?.engine.state?.messages ?? []
    for (let index = messages.length - 1; index >= 0; index--) {
        const message = messages[index]
        if (message.role === 'assistant' && typeof message.content === 'string' && message.content.trim()) {
            return message.content
        }
    }
    return undefined
}

function fenceOf(run: ManagedRun) {
    return { runId: run.runId, hostId: run.lease.hostId, fencingToken: run.lease.fencingToken }
}

function isLeaseLost(error: unknown): boolean {
    return error instanceof AgentStateError && error.code === AGENT_HOST_ERRORS.LEASE_LOST
}

function isTerminalStatus(status: RunStatus): boolean {
    return status === 'COMPLETED' || status === 'FAILED' || status === 'CANCELLED'
}

/**
 * Why this host stopped driving a run that never reached a terminal state.
 *
 * The subscriber can only show what it is told: a silent channel close was
 * reported upstream as "事件流已结束，但运行没有返回终态", which reads like a
 * server bug and hides the two real causes (another client took the lease, the
 * surface went away). A terminal status is a normal end and carries no error.
 */
function stopError(status: RunStatus, reason: AgentRunStopReason | 'host_stopped'): Error | undefined {
    if (isTerminalStatus(status)) return undefined
    if (reason === 'lease_lost') {
        return new Error('这次运行已由另一个客户端接管（或租约已过期），这里不会再收到它的事件')
    }
    if (reason === 'host_stopped') {
        return new Error('页面已关闭，这次运行不在本机继续执行了')
    }
    return new Error('运行在本机停止（' + String(reason) + '），请重新打开会话')
}

function asError(error: unknown, fallback: string): Error {
    return error instanceof Error ? error : new Error(fallback)
}

export function toRunInput(
    runId: string,
    payload: ResumePayload,
    context: { pendingPlanCallId?: string } = {}
): { input: AgentRunInput; key: string } {
    if (payload.action === 'tool_results') {
        const results = payload.toolResults ?? []
        return {
            input: { kind: 'tool_results', results },
            key: 'tr:' + runId + ':' + results.map(result => result.callId).sort().join(','),
        }
    }
    if (payload.action === 'approve_plan') {
        const decision = payload.planDecision
        return {
            input: { kind: 'plan_decision', approved: !!decision?.approved, feedback: decision?.feedback },
            // Two different plans in one run (reject A, then reject B) must not
            // share an idempotency key, or the second decision is dropped as a
            // replay and the run stays parked forever.
            key: 'pd:' + runId + ':'
                + (context.pendingPlanCallId ? context.pendingPlanCallId + ':' : '')
                + (decision?.approved ? 'y' : 'n'),
        }
    }
    if (payload.action === 'continue') {
        return { input: { kind: 'budget_decision', granted: true }, key: 'bd:' + runId }
    }
    throw new Error('Unsupported resume action: ' + String((payload as { action?: string }).action))
}

export function hashText(text: string): string {
    let hash = 5381
    for (let index = 0; index < text.length; index++) {
        hash = ((hash << 5) + hash) ^ text.charCodeAt(index)
    }
    return (hash >>> 0).toString(36)
}

function defaultId(): string {
    const cryptoObject = typeof globalThis !== 'undefined' ? (globalThis as any).crypto : undefined
    if (cryptoObject && typeof cryptoObject.randomUUID === 'function') return cryptoObject.randomUUID()
    return 'id-' + Math.random().toString(36).slice(2) + '-' + Date.now().toString(36)
}
