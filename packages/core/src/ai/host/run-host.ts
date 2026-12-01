/**
 * Client-side run host — the piece that replaces the server's
 * `DefaultRunSupervisor` + dispatcher loops.
 *
 * It owns the runs this client is executing: create/claim, drive, park, accept
 * user inputs, keep the lease warm, and let go when another host takes over.
 * There is no background thread: the app calls `tick()` on an interval (and on
 * focus / visibility change), which is enough for heartbeats, input pickup and
 * cancel requests.
 *
 * Deliberately not here yet: prompt assembly and tool execution. Those are
 * injected seams (`prompts`) or owned by the existing UI tool executor, which
 * already knows about editors, approvals and permissions.
 */

import {
    AgentRunEngine,
    AGENT_HOST_PROTOCOL_VERSION,
    AgentStateError,
    AGENT_HOST_ERRORS,
    type AgentActiveRun,
    type AgentEvent,
    type AgentFence,
    type AgentHostStateApi,
    type AgentLlmClient,
    type AgentPromptBuilder,
    defaultAgentPromptBuilder,
    type AgentRunCreateRequest,
    type AgentRunInput,
    type AgentRunLease,
    type AgentRunOutcome,
} from '@kn/common'

export interface ClientRunHostOptions {
    state: AgentHostStateApi
    llm: AgentLlmClient
    /** Defaults to the domain-blind agent prompt (`buildAgentPrompt`). */
    prompts?: AgentPromptBuilder
    hostId: string
    deviceId?: string
    /** Tool names this client can actually execute (adoption report). */
    availableTools?: string[]
    onEvent?: (runId: string, event: AgentEvent) => void
    onWarning?: (message: string, meta?: unknown) => void
}

interface ActiveRun {
    engine: AgentRunEngine
    lease: AgentRunLease
}

export class ClientRunHost {
    private readonly active = new Map<string, ActiveRun>()

    constructor(private readonly options: ClientRunHostOptions) {}

    get hostId(): string {
        return this.options.hostId
    }

    /** Create a record-only run and start executing it on this client. */
    async start(request: Omit<AgentRunCreateRequest, 'host'> & { host?: 'client' }): Promise<AgentRunOutcome> {
        const created = await this.options.state.createRun({
            ...request,
            host: 'client',
        } as AgentRunCreateRequest)
        // Until `POST /runs` is switched to record-only (P2) the backend still
        // starts its own loop. Refusing here is what keeps an early wiring
        // mistake from producing two executors on one run.
        if (created.host !== 'client') {
            throw new AgentStateError(
                'AGENT_HOST_NOT_ENABLED',
                'The server did not create a client-hosted run; POST /runs still owns execution (P2)'
            )
        }
        return this.attach(created.runId)
    }

    /**
     * Claim and drive a run. Safe to call after a refresh, a crash or a
     * hand-off: the claim carries the checkpoint and any inputs the previous
     * host did not consume.
     */
    async attach(runId: string): Promise<AgentRunOutcome> {
        const claim = await this.options.state.claimRun(runId, {
            hostId: this.options.hostId,
            deviceId: this.options.deviceId,
            protocolVersion: AGENT_HOST_PROTOCOL_VERSION,
            availableTools: this.options.availableTools,
        })
        // Hard cut: legacy `host=server` runs are read-only/cancellable, never
        // adopted. Otherwise this host and the still-existing Java loop would
        // both drive the same run.
        if (claim.envelope.host !== 'client') {
            throw new AgentStateError(
                'AGENT_HOST_NOT_ENABLED',
                'Run ' + runId + ' is server-hosted and cannot be adopted'
            )
        }
        const engine = new AgentRunEngine({
            state: this.options.state,
            llm: this.options.llm,
            prompts: this.options.prompts ?? defaultAgentPromptBuilder,
            onEvent: event => this.options.onEvent?.(runId, event),
            onWarning: this.options.onWarning,
        })
        this.active.set(runId, { engine, lease: claim.lease })
        const outcome = await engine.run(claim)
        this.forgetIfFinished(runId, outcome)
        return outcome
    }

    /** Persist a user action, then wake the owning engine. */
    async submit(runId: string, input: AgentRunInput, idempotencyKey: string): Promise<AgentRunOutcome> {
        await this.options.state.appendInput(runId, input, idempotencyKey)
        return this.resume(runId)
    }

    /** Consume whatever is pending without adding a new input. */
    async resume(runId: string): Promise<AgentRunOutcome> {
        const current = this.active.get(runId)
        if (!current) return this.attach(runId)
        const inputs = await this.options.state.listPendingInputs(runId)
        const outcome = await current.engine.resume(inputs)
        this.forgetIfFinished(runId, outcome)
        return outcome
    }

    async cancel(runId: string, reason?: string): Promise<void> {
        await this.options.state.cancelRun(runId, reason)
        const current = this.active.get(runId)
        if (current) {
            await current.engine.cancel()
            await this.resume(runId).catch(() => undefined)
        }
    }

    /**
     * Periodic housekeeping: renew leases, pick up inputs, honour cancellation.
     * Returns the runs this client is still executing.
     */
    async tick(): Promise<string[]> {
        const stillActive: string[] = []
        for (const [runId, entry] of Array.from(this.active.entries())) {
            try {
                const heartbeat = await this.options.state.heartbeat(runId, this.fenceFor(runId, entry))
                entry.lease = heartbeat.lease
                if (heartbeat.terminal) {
                    this.active.delete(runId)
                    continue
                }
                if (heartbeat.cancelRequested) {
                    await entry.engine.cancel()
                }
                const inputs = await this.options.state.listPendingInputs(runId)
                if (inputs.length > 0 || heartbeat.cancelRequested) {
                    const outcome = await entry.engine.resume(inputs)
                    this.forgetIfFinished(runId, outcome)
                    if (outcome.reason === 'terminal' || outcome.reason === 'cancelled') continue
                }
                stillActive.push(runId)
            } catch (error) {
                if (error instanceof AgentStateError && error.code === AGENT_HOST_ERRORS.LEASE_LOST) {
                    // Another client owns it now; stop writing immediately.
                    this.active.delete(runId)
                    continue
                }
                this.options.onWarning?.('Agent host tick failed for ' + runId, error)
                stillActive.push(runId)
            }
        }
        return stillActive
    }

    /** Runs of this user that are not terminal (for a "resume where I left off" prompt). */
    listRecoverable(): Promise<AgentActiveRun[]> {
        return this.options.state.listActiveRuns()
    }

    /** Stop writing without cancelling: the run stays resumable elsewhere. */
    async detach(runId: string): Promise<void> {
        const entry = this.active.get(runId)
        if (!entry) return
        this.active.delete(runId)
        await this.options.state.releaseRun(runId, this.fenceFor(runId, entry)).catch(() => undefined)
    }

    async shutdown(): Promise<void> {
        const runIds = Array.from(this.active.keys())
        await Promise.all(runIds.map(runId => this.detach(runId)))
    }

    activeRuns(): string[] {
        return Array.from(this.active.keys())
    }

    /** Fence always comes from the *current* lease, never from a cached token. */
    private fenceFor(runId: string, entry: ActiveRun): AgentFence {
        return {
            runId,
            hostId: entry.lease.hostId,
            fencingToken: entry.lease.fencingToken,
        }
    }

    private forgetIfFinished(runId: string, outcome: AgentRunOutcome): void {
        if (outcome.reason === 'terminal' || outcome.reason === 'cancelled') {
            this.active.delete(runId)
        }
    }
}