/**
 * In-memory `AgentHostStateApi` for engine tests.
 *
 * It is not a mock: it enforces the protocol invariants the real server must
 * enforce (fence equality, baseSeq CAS, batch idempotency, terminal absorption,
 * checkpoint monotonicity). If the engine passes against this, it will exercise
 * the same failures against the Java implementation — and a test that forgets to
 * fence will fail here instead of only in production.
 *
 * One knob exists for failure injection: `loseNextAppendResponse` commits the
 * batch and *then* throws the sequence conflict a lost HTTP response produces.
 */

import type { AgentEvent, AgentTodoItem, RunStatus } from '../../agent/types'
import type {
    AgentEventAppendRequest,
    AgentEventAppendResult,
    AgentFence,
    AgentHeartbeatResult,
    AgentRunCheckpoint,
    AgentRunClaimRequest,
    AgentRunClaimResult,
    AgentRunCreateRequest,
    AgentRunCreateResult,
    AgentRunEnvelope,
    AgentRunInput,
    AgentRunInputRecord,
    AgentRunLease,
} from '../protocol'
import { AGENT_HOST_ERRORS } from '../protocol'
import {
    AgentStateError,
    type AgentActiveRun,
    type AgentHostStateApi,
    type AgentRunStateSnapshot,
} from '../state-client'

export interface InMemoryRun {
    runId: string
    conversationId: string
    status: RunStatus
    envelope: AgentRunEnvelope
    lastSeq: number
    lease: AgentRunLease | null
    checkpoint: AgentRunCheckpoint | null
    events: AgentEvent[]
    batches: Map<string, { firstSeq: number; lastSeq: number }>
    inputs: AgentRunInputRecord[]
    cancelRequested: boolean
    finalized: boolean
    finalProjection?: import('../state-client').AgentFinalizeProjection
    todos: AgentTodoItem[]
}

export interface SeedRunOptions {
    envelope: AgentRunEnvelope
    status?: RunStatus
    lastSeq?: number
    checkpoint?: AgentRunCheckpoint | null
    inputs?: AgentRunInputRecord[]
}

export class InMemoryAgentState implements AgentHostStateApi {
    readonly runs = new Map<string, InMemoryRun>()
    readonly warnings: string[] = []
    /** When set, the next append commits and then throws a conflict. */
    loseNextAppendResponse = false
    private clockValue = 1_000_000

    constructor(seed?: SeedRunOptions) {
        if (seed) this.seed(seed)
    }

    clock(): number {
        return this.clockValue
    }

    advance(ms: number): void {
        this.clockValue += ms
    }

    seed(options: SeedRunOptions): InMemoryRun {
        const run: InMemoryRun = {
            runId: options.envelope.runId,
            conversationId: options.envelope.conversationId,
            status: options.status ?? 'QUEUED',
            envelope: options.envelope,
            lastSeq: options.lastSeq ?? 0,
            lease: null,
            checkpoint: options.checkpoint ?? null,
            events: [],
            batches: new Map(),
            inputs: options.inputs ?? [],
            cancelRequested: false,
            finalized: false,
            todos: [],
        }
        this.runs.set(run.runId, run)
        return run
    }

    /** Simulate another host taking over: bumps the fence behind our back. */
    stealLease(runId: string, hostId = 'other-host'): AgentRunLease {
        const run = this.must(runId)
        const token = (run.lease?.fencingToken ?? 0) + 1
        run.lease = {
            runId,
            hostId,
            fencingToken: token,
            ttlMs: 30_000,
            acquiredAt: this.clock(),
            expiresAt: this.clock() + 30_000,
        }
        return run.lease
    }

    async createRun(request: AgentRunCreateRequest): Promise<AgentRunCreateResult> {
        const runId = 'run-' + (this.runs.size + 1)
        const envelope: AgentRunEnvelope = {
            runId,
            conversationId: request.conversationId,
            host: request.host,
            model: request.model,
            mode: request.mode ?? 'execute',
            messages: request.systemPrompt
                ? [{ role: 'system' as const, content: request.systemPrompt }, ...request.messages]
                : request.messages,
            toolCatalog: request.tools ?? [],
            deferredTools: request.deferredTools,
            skills: request.skills,
            contextNote: request.contextNote,
            temperature: request.temperature,
            maxTokens: request.maxTokens,
            ...(request.teamRun ? { teamRun: true } : {}),
            ...(request.untrustedContext ? { untrustedContext: true } : {}),
            ...(request.nativeToolPolicy === undefined ? {} : { nativeToolPolicy: request.nativeToolPolicy }),
            createdAt: this.clock(),
        }
        this.seed({ envelope })
        return { runId, conversationId: request.conversationId, status: 'QUEUED', host: request.host }
    }

    async claimRun(runId: string, request: AgentRunClaimRequest): Promise<AgentRunClaimResult> {
        const run = this.must(runId)
        const now = this.clock()
        if (run.lease && now < run.lease.expiresAt && run.lease.hostId !== request.hostId) {
            throw new AgentStateError(AGENT_HOST_ERRORS.LEASE_HELD, 'lease held', {
                lease: {
                    hostId: run.lease.hostId,
                    expiresAt: run.lease.expiresAt,
                    fencingToken: run.lease.fencingToken,
                },
            })
        }
        const fencingToken = (run.lease?.fencingToken ?? 0) + 1
        const ttlMs = request.ttlMs ?? 30_000
        run.lease = {
            runId,
            hostId: request.hostId,
            deviceId: request.deviceId,
            fencingToken,
            ttlMs,
            acquiredAt: now,
            expiresAt: now + ttlMs,
        }
        return {
            protocolVersion: 1,
            lease: run.lease,
            envelope: run.envelope,
            status: run.status,
            lastSeq: run.lastSeq,
            checkpoint: run.checkpoint,
            pendingInputs: run.inputs.filter(input => input.status === 'pending'),
        }
    }

    async heartbeat(runId: string, fence: AgentFence, ttlMs?: number): Promise<AgentHeartbeatResult> {
        const run = this.must(runId)
        this.assertFence(run, fence, true)
        const now = this.clock()
        const ttl = ttlMs ?? run.lease!.ttlMs
        run.lease = { ...run.lease!, expiresAt: now + ttl, ttlMs: ttl }
        return {
            lease: run.lease,
            cancelRequested: run.cancelRequested,
            pendingInputCount: run.inputs.filter(input => input.status === 'pending').length,
            terminal: isTerminal(run.status),
        }
    }

    async releaseRun(runId: string, fence: AgentFence): Promise<void> {
        const run = this.must(runId)
        this.assertFence(run, fence, false)
        run.lease = null
    }

    async appendEvents(runId: string, request: AgentEventAppendRequest): Promise<AgentEventAppendResult> {
        const run = this.must(runId)
        this.assertFence(run, request, true)
        if (isTerminal(run.status)) {
            throw new AgentStateError(AGENT_HOST_ERRORS.RUN_TERMINAL, 'run is terminal')
        }
        const existing = run.batches.get(request.batchId)
        if (existing) {
            return { firstSeq: existing.firstSeq, lastSeq: existing.lastSeq, accepted: request.events.length, replayed: true }
        }
        if (request.baseSeq !== run.lastSeq) {
            throw new AgentStateError(AGENT_HOST_ERRORS.SEQ_CONFLICT, 'seq conflict', { lastSeq: run.lastSeq })
        }
        const firstSeq = run.lastSeq + 1
        for (let index = 0; index < request.events.length; index++) {
            run.events.push({ ...request.events[index], seq: firstSeq + index } as AgentEvent)
        }
        run.lastSeq = firstSeq + request.events.length - 1
        run.batches.set(request.batchId, { firstSeq, lastSeq: run.lastSeq })
        if (this.loseNextAppendResponse) {
            this.loseNextAppendResponse = false
            throw new AgentStateError(AGENT_HOST_ERRORS.SEQ_CONFLICT, 'response lost', { lastSeq: run.lastSeq })
        }
        return { firstSeq, lastSeq: run.lastSeq, accepted: request.events.length }
    }

    async putCheckpoint(
        runId: string,
        fence: AgentFence,
        checkpoint: Omit<AgentRunCheckpoint, 'runId' | 'updatedAt'>
    ): Promise<void> {
        const run = this.must(runId)
        this.assertFence(run, fence, true)
        if (run.checkpoint && checkpoint.seq < run.checkpoint.seq) {
            throw new AgentStateError(AGENT_HOST_ERRORS.SEQ_CONFLICT, 'checkpoint went backwards', {
                lastSeq: run.checkpoint.seq,
            })
        }
        run.checkpoint = { ...checkpoint, runId, updatedAt: this.clock() }
    }

    async finalizeRun(
        runId: string,
        fence: AgentFence,
        projection?: import('../state-client').AgentFinalizeProjection
    ): Promise<import('../state-client').AgentFinalizeResult> {
        const run = this.must(runId)
        this.assertFence(run, fence, false)
        if (projection) run.finalProjection = projection
        run.finalized = true
        return { finalized: true, projected: true, status: run.status }
    }

    async getRunState(runId: string): Promise<AgentRunStateSnapshot> {
        const run = this.must(runId)
        return {
            run: {
                runId,
                conversationId: run.conversationId,
                mode: run.envelope.mode,
                status: run.status,
                lastSeq: run.lastSeq,
                replayThroughSeq: run.lastSeq,
                promptTokens: 0,
                completionTokens: 0,
                cachedPromptTokens: 0,
                pendingTools: [],
                createTime: 0,
                updateTime: this.clock(),
            },
            status: run.status,
            checkpoint: run.checkpoint,
            pendingInputs: run.inputs.filter(input => input.status === 'pending'),
            lease: run.lease,
        }
    }

    async readEvents(runId: string, afterSeq: number, limit = 500): Promise<AgentEvent[]> {
        return this.must(runId).events.filter(event => event.seq > afterSeq).slice(0, limit)
    }

    async listPendingInputs(runId: string): Promise<AgentRunInputRecord[]> {
        return this.must(runId).inputs.filter(input => input.status === 'pending')
    }

    async ackInputs(runId: string, fence: AgentFence, inputIds: string[]): Promise<void> {
        const run = this.must(runId)
        this.assertFence(run, fence, false)
        for (const input of run.inputs) {
            if (inputIds.includes(input.id)) {
                input.status = 'consumed'
                input.consumedAt = this.clock()
            }
        }
    }

    async appendInput(runId: string, input: AgentRunInput, idempotencyKey: string): Promise<AgentRunInputRecord> {
        const run = this.must(runId)
        const existing = run.inputs.find(item => item.idempotencyKey === idempotencyKey)
        if (existing) return existing
        const record: AgentRunInputRecord = {
            id: 'input-' + (run.inputs.length + 1),
            runId,
            input,
            idempotencyKey,
            status: 'pending',
            createdAt: this.clock(),
        }
        run.inputs.push(record)
        return record
    }

    async cancelRun(runId: string): Promise<void> {
        this.must(runId).cancelRequested = true
    }

    async syncTodos(runId: string, fence: AgentFence, items: AgentTodoItem[]): Promise<void> {
        const run = this.must(runId)
        this.assertFence(run, fence, false)
        run.todos = items
    }

    async listActiveRuns(): Promise<AgentActiveRun[]> {
        return Array.from(this.runs.values())
            .filter(run => !isTerminal(run.status))
            .map(run => ({
                runId: run.runId,
                conversationId: run.conversationId,
                status: run.status,
                host: run.envelope.host,
                lastSeq: run.lastSeq,
                updateTime: this.clock(),
            }))
    }

    // ------------------------------------------------------------------

    private must(runId: string): InMemoryRun {
        const run = this.runs.get(runId)
        if (!run) throw new AgentStateError('RUN_NOT_FOUND', 'no such run: ' + runId, { status: 404 })
        return run
    }

    private assertFence(run: InMemoryRun, fence: AgentFence, requireLive: boolean): void {
        const lease = run.lease
        if (!lease || lease.fencingToken !== fence.fencingToken || lease.hostId !== fence.hostId) {
            throw new AgentStateError(AGENT_HOST_ERRORS.LEASE_LOST, 'lease lost')
        }
        if (requireLive && this.clock() >= lease.expiresAt) {
            throw new AgentStateError(AGENT_HOST_ERRORS.LEASE_LOST, 'lease expired')
        }
    }
}

function isTerminal(status: RunStatus): boolean {
    return status === 'COMPLETED' || status === 'FAILED' || status === 'CANCELLED'
}
