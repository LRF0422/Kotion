/**
 * AgentClient — the single frontend entry point to the AgentCore backend
 * (/api/knowledge-agent/api/agent/v1). UI code never parses SSE or manages
 * reconnects itself; the client owns create/attach/resume/cancel and streams
 * typed events with automatic reconnection from the last durable seq.
 */

import type {
    AgentGoalCreateInput,
    AgentGoalDetail,
    AgentGoalEventInput,
    AgentGoalEventResult,
    AgentGoalView,
} from './goal-state'
import type {
    AgentTeamBootstrap,
    AgentTeamConnectorInput,
    AgentTeamConnectorView,
    AgentTeamEventView,
    AgentTeamIngestInput,
    AgentTeamIngestResult,
    AgentTeamTimeline,
    AgentTeamView,
} from './team'
import {
    AgentTransportNotConfiguredError,
    getAgentTransport,
    type AgentTransport,
} from './transport'
import {
    acquireAgentStreamSlot,
    acquireAgentStreamSlotWithTimeout,
    agentStreamBudgetSnapshot,
    type AgentStreamOptions,
} from './stream-budget'
import {
    acceptAgentEvent,
    AgentControlError,
    AgentSequenceGapError,
    normalizeAgentEvent,
    readSseDataLines,
    wireNumber,
} from './events'
import type {
    AgentChatMessage,
    AgentChatSession,
    AgentEvent,
    AgentProfile,
    AgentProfileEvidence,
    AgentProfileTrait,
    AgentSessionGroup,
    CreateMemoryInput,
    CreateRunInput,
    ImportAgentChatSessionInput,
    ListMemoryParams,
    MemoryItem,
    MemoryListPage,
    ResumePayload,
    RunView,
    SaveAgentChatSessionInput,
    SaveAgentSessionGroupInput,
    ThreadView,
} from './types'
import { TERMINAL_EVENT_TYPES } from './types'
import type {
    AgentActiveRunView,
    AgentFormAnswerInput,
    AgentFormCreateInput,
    AgentFormRequestView,
    AgentToolApprovalInput,
    AgentToolCallCompleteInput,
    AgentToolCallStartInput,
    AgentToolCallView,
    AgentToolDecisionInput,
} from './runtime-state'

export type {
    AgentGoalCreateInput,
    AgentGoalDetail,
    AgentGoalEventInput,
    AgentGoalEventResult,
    AgentGoalRunView,
    AgentGoalView,
} from './goal-state'

const MAX_RECONNECTS = 5
const RECONNECT_BASE_DELAY_MS = 500
const RECONNECT_MAX_DELAY_MS = 8_000
const RESUME_RESPONSE_TIMEOUT_MS = 30_000
const REQUEST_TIMEOUT_MS = 15_000
/**
 * How long a resume POST may wait for a stream slot before it proceeds anyway.
 *
 * Tool results are the run's only route forward: while the client's stream
 * budget is saturated (four cached surfaces' parked run tails, or sub-run
 * streams), an unbounded wait here means the POST never leaves, the backend
 * stays parked in WAITING_TOOLS, and the backend parks the run as
 * SUSPENDED/client_detached 180s later (resumable on the next attach). The slot is accounting, not correctness — after the
 * deadline the POST is sent unbudgeted and the saturation is logged.
 */
const RESUME_SLOT_WAIT_MS = 5_000

function isPermanentStreamError(error: unknown): boolean {
    const message = error instanceof Error ? error.message : String(error)
    return /\((400|401|403|404)\)/.test(message)
}

/** Roles accepted by the AgentCore wire contract. */
const AGENT_ROLES: readonly string[] = ['system', 'user', 'assistant', 'tool']

/** Short single-line content excerpt for diagnostics. */
function contentPreview(content?: string): string {
    if (!content) return ''
    const flat = content.replace(/\s+/g, ' ').trim()
    return flat.length > 60 ? flat.slice(0, 60) + '…' : flat
}

/**
 * The LLM provider rejects `role: null` with 400 BAD_REQUEST (the backend
 * forwards client messages as-is), and a null entry breaks serialization too.
 * `role` is required by the wire type, but dynamically assembled history can
 * still carry a blank one — so normalize here, at the single transport choke
 * point every producer goes through, and name the culprit in the console.
 */
function sanitizeOutgoingMessages(messages?: AgentChatMessage[]): AgentChatMessage[] {
    if (!Array.isArray(messages)) return []
    return messages.reduce<AgentChatMessage[]>((out, message, index) => {
        if (!message) {
            console.warn(`[AgentClient] dropping null message at messages[${index}]`)
            return out
        }
        const normalized = typeof message.role === 'string' ? message.role.trim() : ''
        if (!normalized) {
            console.warn(
                `[AgentClient] messages[${index}] has a blank role — sending as "user" (content: ${contentPreview(message.content)})`
            )
            out.push({ ...message, role: 'user' })
            return out
        }
        if (!AGENT_ROLES.includes(normalized)) {
            console.warn(`[AgentClient] messages[${index}] has an unknown role "${normalized}"`)
            out.push(message)
            return out
        }
        // Membership in AGENT_ROLES (which mirrors the wire union) is checked
        // above; TS cannot narrow an arbitrary string through `includes`.
        const role = normalized as AgentChatMessage['role']
        out.push(role === message.role ? message : { ...message, role })
        return out
    }, [])
}

export interface AgentClientOptions {
    /**
     * Override the agent API base. Ordinary callers omit this: the base comes
     * from the host-registered {@link AgentTransport}.
     */
    apiBase?: string
    /** Explicit transport (tests / non-app hosts); defaults to the registered one. */
    transport?: AgentTransport
}

interface ApiResponse<T> {
    code?: number
    success?: boolean
    data?: T
    msg?: string
}

/**
 * Coerce the RunView counters the backend serializes as strings (long fields)
 * back to numbers, so callers can compare/arithmetic them safely.
 */
function normalizeRunView(view: RunView): RunView {
    if (!view) return view
    return {
        ...view,
        lastSeq: wireNumber(view.lastSeq),
        replayThroughSeq: wireNumber(view.replayThroughSeq),
        promptTokens: wireNumber(view.promptTokens),
        completionTokens: wireNumber(view.completionTokens),
        cachedPromptTokens: wireNumber(view.cachedPromptTokens),
        createTime: wireNumber(view.createTime),
        updateTime: wireNumber(view.updateTime),
    }
}

export class AgentClient {
    private readonly options: AgentClientOptions
    private resolvedTransport: AgentTransport | null = null

    constructor(options: AgentClientOptions = {}) {
        this.options = options
    }

    /**
     * Resolve the host transport lazily so constructing a client never throws
     * at module load. Resolution happens on first request, by which point the
     * host has registered the transport.
     */
    private transport(): AgentTransport {
        if (this.resolvedTransport) return this.resolvedTransport
        const base = this.options.transport ?? getAgentTransport()
        if (!base) throw new AgentTransportNotConfiguredError()
        const apiBase = (this.options.apiBase ?? base.apiBase).replace(/\/+$/, '')
        this.resolvedTransport = { fetch: base.fetch, apiBase }
        return this.resolvedTransport
    }

    // ==================== resident team ====================

    /** One resident team per user; creates it (and returns the token once) on first call. */
    async ensureTeam(name?: string): Promise<AgentTeamBootstrap> {
        const query = name && name.trim()
            ? '?name=' + encodeURIComponent(name.trim())
            : ''
        return await this.request<AgentTeamBootstrap>('/teams' + query)
    }

    async getTeam(teamId: string): Promise<AgentTeamView> {
        return await this.request<AgentTeamView>('/teams/' + encodeURIComponent(teamId))
    }

    async getTeamTimeline(teamId: string, sinceId = 0, limit = 100): Promise<AgentTeamTimeline> {
        const query = new URLSearchParams({ sinceId: String(sinceId), limit: String(limit) })
        return await this.request<AgentTeamTimeline>(
            '/teams/' + encodeURIComponent(teamId) + '/timeline?' + query.toString()
        )
    }

    async pauseTeam(teamId: string): Promise<AgentTeamView> {
        return await this.request<AgentTeamView>(
            '/teams/' + encodeURIComponent(teamId) + '/pause',
            { method: 'POST' }
        )
    }

    async resumeTeam(teamId: string): Promise<AgentTeamView> {
        return await this.request<AgentTeamView>(
            '/teams/' + encodeURIComponent(teamId) + '/resume',
            { method: 'POST' }
        )
    }

    async rotateTeamToken(teamId: string): Promise<string> {
        const result = await this.request<{ token: string }>(
            '/teams/' + encodeURIComponent(teamId) + '/token/rotate',
            { method: 'POST' }
        )
        return result.token
    }

    async getTeamConnectors(teamId: string): Promise<AgentTeamConnectorView[]> {
        return await this.request<AgentTeamConnectorView[]>(
            '/teams/' + encodeURIComponent(teamId) + '/connectors'
        )
    }

    /** Called by a connector plugin; the host stores config, the plugin implements the source. */
    async registerTeamConnector(
        teamId: string,
        input: AgentTeamConnectorInput
    ): Promise<AgentTeamConnectorView> {
        return await this.request<AgentTeamConnectorView>(
            '/teams/' + encodeURIComponent(teamId) + '/connectors',
            { method: 'POST', body: JSON.stringify(input) }
        )
    }

    async setTeamConnectorEnabled(
        teamId: string,
        connectorKey: string,
        enabled: boolean
    ): Promise<AgentTeamConnectorView> {
        return await this.request<AgentTeamConnectorView>(
            '/teams/' + encodeURIComponent(teamId) + '/connectors/'
                + encodeURIComponent(connectorKey) + '/' + (enabled ? 'enable' : 'disable'),
            { method: 'POST' }
        )
    }

    async ingestTeamEvent(
        teamId: string,
        input: AgentTeamIngestInput
    ): Promise<AgentTeamIngestResult> {
        return await this.request<AgentTeamIngestResult>(
            '/teams/' + encodeURIComponent(teamId) + '/events',
            { method: 'POST', body: JSON.stringify(input) }
        )
    }

    // ==================== runs ====================

    async createRun(input: CreateRunInput): Promise<RunView> {
        const payload: CreateRunInput = {
            ...input,
            messages: sanitizeOutgoingMessages(input.messages),
        }
        return normalizeRunView(
            await this.request<RunView>('/runs', {
                method: 'POST',
                body: JSON.stringify(payload),
            })
        )
    }

    async getRun(runId: string): Promise<RunView> {
        return normalizeRunView(await this.request<RunView>('/runs/' + encodeURIComponent(runId)))
    }

    async cancelRun(runId: string): Promise<void> {
        await this.request('/runs/' + encodeURIComponent(runId) + '/cancel', { method: 'POST' })
    }

    // ==================== runtime state (V48) ====================

    /** Non-terminal runs for boot recovery (optionally scoped to one conversation). */
    async listActiveRuns(conversationId?: string | null, limit = 20): Promise<AgentActiveRunView[]> {
        const query = new URLSearchParams()
        if (conversationId) query.set('conversationId', conversationId)
        query.set('limit', String(limit))
        const data = await this.request<{ runs?: AgentActiveRunView[] }>('/runs?' + query.toString())
        return data && Array.isArray(data.runs) ? data.runs : []
    }

    /** Write execution intent before a frontend tool touches the world. */
    async startToolCall(runId: string, callId: string, input: AgentToolCallStartInput): Promise<AgentToolCallView> {
        return await this.request<AgentToolCallView>(
            '/runs/' + encodeURIComponent(runId) + '/tool-calls/' + encodeURIComponent(callId) + '/started',
            { method: 'POST', body: JSON.stringify(input) },
        )
    }

    async completeToolCall(
        runId: string,
        callId: string,
        input: AgentToolCallCompleteInput,
    ): Promise<AgentToolCallView> {
        return await this.request<AgentToolCallView>(
            '/runs/' + encodeURIComponent(runId) + '/tool-calls/' + encodeURIComponent(callId) + '/completed',
            { method: 'POST', body: JSON.stringify(input) },
        )
    }

    async markToolCallUncertain(runId: string, callId: string): Promise<AgentToolCallView> {
        return await this.request<AgentToolCallView>(
            '/runs/' + encodeURIComponent(runId) + '/tool-calls/' + encodeURIComponent(callId) + '/uncertain',
            { method: 'POST' },
        )
    }

    async getToolCall(runId: string, callId: string): Promise<AgentToolCallView> {
        return await this.request<AgentToolCallView>(
            '/runs/' + encodeURIComponent(runId) + '/tool-calls/' + encodeURIComponent(callId),
        )
    }

    async listToolCalls(runId: string, status?: string): Promise<AgentToolCallView[]> {
        const query = status ? '?status=' + encodeURIComponent(status) : ''
        const data = await this.request<{ calls?: AgentToolCallView[] }>(
            '/runs/' + encodeURIComponent(runId) + '/tool-calls' + query,
        )
        return data && Array.isArray(data.calls) ? data.calls : []
    }

    async requestToolApproval(
        runId: string,
        callId: string,
        input: AgentToolApprovalInput,
    ): Promise<AgentToolCallView> {
        return await this.request<AgentToolCallView>(
            '/runs/' + encodeURIComponent(runId) + '/tool-calls/' + encodeURIComponent(callId) + '/approval-request',
            { method: 'POST', body: JSON.stringify(input) },
        )
    }

    async decideToolApproval(
        runId: string,
        callId: string,
        input: AgentToolDecisionInput,
    ): Promise<AgentToolCallView> {
        return await this.request<AgentToolCallView>(
            '/runs/' + encodeURIComponent(runId) + '/tool-calls/' + encodeURIComponent(callId) + '/approval-decision',
            { method: 'POST', body: JSON.stringify(input) },
        )
    }

    async createForm(input: AgentFormCreateInput): Promise<AgentFormRequestView> {
        return await this.request<AgentFormRequestView>('/forms', {
            method: 'POST',
            body: JSON.stringify(input),
        })
    }

    async listPendingForms(conversationId?: string | null, status = 'pending'): Promise<AgentFormRequestView[]> {
        const query = new URLSearchParams()
        if (conversationId) query.set('conversationId', conversationId)
        query.set('status', status)
        const data = await this.request<{ forms?: AgentFormRequestView[] }>('/forms/pending?' + query.toString())
        return data && Array.isArray(data.forms) ? data.forms : []
    }

    async getForm(formId: string): Promise<AgentFormRequestView> {
        return await this.request<AgentFormRequestView>('/forms/' + encodeURIComponent(formId))
    }

    async answerForm(formId: string, input: AgentFormAnswerInput): Promise<AgentFormRequestView> {
        return await this.request<AgentFormRequestView>('/forms/' + encodeURIComponent(formId) + '/answer', {
            method: 'POST',
            body: JSON.stringify(input),
        })
    }

    async cancelForm(formId: string, reason?: string): Promise<AgentFormRequestView> {
        return await this.request<AgentFormRequestView>('/forms/' + encodeURIComponent(formId) + '/cancel', {
            method: 'POST',
            body: JSON.stringify({ reason }),
        })
    }

    async ackForm(formId: string): Promise<AgentFormRequestView> {
        return await this.request<AgentFormRequestView>('/forms/' + encodeURIComponent(formId) + '/ack', {
            method: 'POST',
        })
    }

    /**
     * Send a user turn to a run that is already executing — the agent keeps
     * working and folds the turn in between two model calls, so nothing already
     * streaming is interrupted.
     *
     * Resolves to `false` when the run is past its last safe boundary (or is
     * driven by another node): the caller answers the turn by starting a new run
     * instead, which re-reads the transcript so the turn is still handled.
     */
    async sendRunMessage(
        runId: string,
        input: { content?: string; contentParts?: unknown[] },
    ): Promise<boolean> {
        const result = await this.request<{ runId?: string; accepted?: boolean }>(
            '/runs/' + encodeURIComponent(runId) + '/messages',
            { method: 'POST', body: JSON.stringify(input) }
        )
        return result?.accepted === true
    }

    async deleteActiveRun(conversationId: string): Promise<void> {
        await this.request('/threads/' + encodeURIComponent(conversationId) + '/active-run', {
            method: 'DELETE',
        })
    }

    /**
     * Stream a run's events from afterSeq. Reconnects automatically (exponential
     * backoff, max 5 attempts) whenever the stream drops without a terminal
     * event, resuming from the last received seq — events are never duplicated.
     */
    async *streamEvents(
        runId: string,
        afterSeq = 0,
        signal?: AbortSignal,
        options?: AgentStreamOptions,
    ): AsyncGenerator<AgentEvent> {
        // Hold one stream slot for the whole subscription: within its lifetime
        // this generator keeps at most one HTTP connection open (reconnects
        // replace the previous one), so a slot maps 1:1 to a live connection.
        const release = await acquireAgentStreamSlot(options?.priority ?? 'root', signal)
        try {
            yield* this.streamEventsUnbudgeted(runId, afterSeq, signal)
        } finally {
            release()
        }
    }

    private async *streamEventsUnbudgeted(
        runId: string,
        afterSeq = 0,
        signal?: AbortSignal,
    ): AsyncGenerator<AgentEvent> {
        let cursor = wireNumber(afterSeq)
        let reconnects = 0
        while (true) {
            const cursorAtStart = cursor
            const events = this.streamOnce(runId, cursor, signal)
            let receivedAny = false
            let streamError: unknown
            try {
                for await (const event of events) {
                    receivedAny = true
                    if (event.seq > cursor) cursor = event.seq
                    yield event
                    if (TERMINAL_EVENT_TYPES.has(event.type)) {
                        return
                    }
                }
                // Stream ended without a terminal event. This normally means
                // an intermediary (nginx / gateway / vite proxy) closed the
                // connection, NOT that the run is done — the AgentCore protocol
                // guarantees a terminal event as the last frame. Treat this the
                // same as a network error and reconnect from the last seq.
            } catch (error) {
                if (signal?.aborted) throw error
                if (error instanceof AgentControlError || isPermanentStreamError(error)) throw error
                streamError = error
            }
            if (signal?.aborted) return
            // Reset the attempt counter only on genuine forward progress. A
            // clean non-terminal close (e.g. the server's durable gap-close)
            // must NOT reset it, otherwise the client reconnects every 500ms
            // forever without ever surfacing an error.
            if (receivedAny
                && cursor > cursorAtStart
                && !(streamError instanceof AgentSequenceGapError)) {
                reconnects = 0
            }
            if (reconnects >= MAX_RECONNECTS) {
                throw new Error('Agent stream disconnected after ' + MAX_RECONNECTS + ' reconnect attempts')
            }
            reconnects += 1
            const delay = Math.min(RECONNECT_MAX_DELAY_MS, RECONNECT_BASE_DELAY_MS * Math.pow(2, reconnects - 1))
            await new Promise(resolve => setTimeout(resolve, delay))
        }
    }

    /**
     * Resume a paused run and stream from afterSeq (the resume response is an
     * SSE stream continuing the run's event log).
     */
    async resume(
        runId: string,
        payload: ResumePayload,
        afterSeq = 0,
        signal?: AbortSignal,
        options?: AgentStreamOptions,
    ): Promise<AsyncGenerator<AgentEvent>> {
        const priority = options?.priority ?? 'root'
        // Take the stream slot BEFORE issuing the POST: the resume response body
        // IS the long-lived run stream, so its connection is budgeted from the
        // moment it opens. But the wait is BOUNDED — a resume carrying tool
        // results must be delivered even while the budget is saturated, or the
        // run hangs until its tool timeout (see RESUME_SLOT_WAIT_MS). Past the
        // deadline the POST goes out unbudgeted; the slot is handed to the body
        // stream only when one was actually acquired.
        const release = await acquireAgentStreamSlotWithTimeout(priority, RESUME_SLOT_WAIT_MS, signal)
        if (!release) {
            console.warn('[agent] resume proceeds without a stream slot', {
                runId,
                action: payload.action,
                ...agentStreamBudgetSnapshot(),
            })
        }
        const controller = new AbortController()
        const forwardAbort = () => controller.abort()
        if (signal?.aborted) controller.abort()
        else signal?.addEventListener('abort', forwardAbort, { once: true })
        const timer = setTimeout(() => controller.abort(), RESUME_RESPONSE_TIMEOUT_MS)
        const transport = this.transport()
        let response: Response
        try {
            response = await transport.fetch(transport.apiBase + '/runs/' + encodeURIComponent(runId) + '/resume', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ ...payload, afterSeq }),
                signal: controller.signal,
            })
        } catch (error) {
            signal?.removeEventListener('abort', forwardAbort)
            release?.()
            if (controller.signal.aborted && !signal?.aborted) {
                throw new Error('Resume request timed out before response headers')
            }
            throw error
        } finally {
            clearTimeout(timer)
        }
        if (!response.ok) {
            signal?.removeEventListener('abort', forwardAbort)
            release?.()
            throw new Error('Resume failed (' + response.status + ')')
        }
        if (!response.body) {
            signal?.removeEventListener('abort', forwardAbort)
            release?.()
            throw new Error('Resume response body is null')
        }
        const events = this.streamFromBody(response.body, afterSeq)
        return (async function* () {
            // The slot taken for the POST is handed over to the body stream; it
            // is released exactly once, when the stream is closed (by iteration
            // end, terminal event, abort, or an explicit return()). A resume that
            // ran without a slot (saturated budget) simply has nothing to release.
            try {
                yield* events
            } finally {
                signal?.removeEventListener('abort', forwardAbort)
                controller.abort()
                release?.()
            }
        })()
    }

    /**
     * One bounded goal round for this user: dispatch due goals and settle runs
     * that reached a terminal state. Called by the client host's ticker; the
     * server only performs the state transitions.
     */
    async tickGoals(): Promise<{
        enabled?: boolean
        dispatched?: number
        settled?: number
        startedRuns?: string[]
    }> {
        return await this.request('/goals/tick', { method: 'POST' })
    }

    /**
     * One bounded team round for this user: settle member runs and wake idle
     * coordinator/members with pending bus events. Client-driven; no server
     * scheduler remains.
     */
    async tickTeam(): Promise<{
        enabled?: boolean
        settled?: number
        woken?: number
        startedRuns?: string[]
    }> {
        return await this.request('/teams/tick', { method: 'POST' })
    }

    // ==================== durable goals ====================

    /**
     * Goals of the signed-in user, newest first. `status` filters server-side
     * and `limit` is capped by the backend (default 50).
     */
    async listGoals(status?: string, limit = 50): Promise<AgentGoalView[]> {
        const params = new URLSearchParams()
        params.set('limit', String(limit))
        if (status) params.set('status', status)
        const data = await this.request<AgentGoalView[] | { goals?: AgentGoalView[] }>(
            '/goals?' + params.toString(),
        )
        if (Array.isArray(data)) return data
        return Array.isArray(data?.goals) ? data.goals : []
    }

    /** Create a durable goal; the first run is scheduled by the goal ticker. */
    async createGoal(input: AgentGoalCreateInput): Promise<AgentGoalView> {
        return await this.request<AgentGoalView>('/goals', {
            method: 'POST',
            body: JSON.stringify(input),
        })
    }

    /** Publish one event (from a plugin, local change bridge, or caller). */
    async publishGoalEvent(input: AgentGoalEventInput): Promise<AgentGoalEventResult> {
        return await this.request<AgentGoalEventResult>('/goals/events', {
            method: 'POST',
            body: JSON.stringify(input),
        })
    }

    /** One goal plus its attempt history (`Detail { goal, runs }`). */
    async getGoal(goalId: string): Promise<AgentGoalDetail> {
        const data = await this.request<AgentGoalDetail>(
            '/goals/' + encodeURIComponent(goalId),
        )
        return {
            goal: data?.goal,
            runs: Array.isArray(data?.runs) ? data.runs : [],
        }
    }

    /** Manual "run now" / retry; the server refuses busy or terminal goals. */
    async runGoalNow(goalId: string): Promise<AgentGoalView> {
        return await this.request<AgentGoalView>(
            '/goals/' + encodeURIComponent(goalId) + '/run',
            { method: 'POST' },
        )
    }

    async pauseGoal(goalId: string): Promise<AgentGoalView> {
        return await this.request<AgentGoalView>(
            '/goals/' + encodeURIComponent(goalId) + '/pause',
            { method: 'POST' },
        )
    }

    async resumeGoal(goalId: string): Promise<AgentGoalView> {
        return await this.request<AgentGoalView>(
            '/goals/' + encodeURIComponent(goalId) + '/resume',
            { method: 'POST' },
        )
    }

    async cancelGoal(goalId: string): Promise<AgentGoalView> {
        return await this.request<AgentGoalView>(
            '/goals/' + encodeURIComponent(goalId) + '/cancel',
            { method: 'POST' },
        )
    }

    // ==================== threads & memory ====================

    async getThread(conversationId: string, strict = false): Promise<ThreadView | null> {
        try {
            return await this.request<ThreadView>('/threads/' + encodeURIComponent(conversationId))
        } catch (error) {
            if (strict) throw error
            return null
        }
    }

    // ==================== chat sessions (durable UI records) ====================

    /** List the caller's persisted chat sessions (metadata only, newest first). */
    async listChatSessions(limit = 100, offset = 0): Promise<AgentChatSession[]> {
        const query = '/sessions?limit=' + encodeURIComponent(String(limit))
            + (offset > 0 ? '&offset=' + encodeURIComponent(String(offset)) : '')
        const data = await this.request<{ items?: AgentChatSession[] }>(
            query,
        )
        return Array.isArray(data?.items) ? data!.items! : []
    }

    /**
     * Every session row the caller owns, loading pages until the backend runs
     * out. The server caps one page at 200; a single request used to make older
     * active chats and every archived chat disappear from the sidebar. A short
     * page ends the scan, and an empty/duplicate page guards against an older
     * backend that ignores `offset`.
     */
    async listAllChatSessions(pageSize = 200, maxPages = 50): Promise<AgentChatSession[]> {
        const out: AgentChatSession[] = []
        const seen = new Set<string>()
        for (let page = 0; page < maxPages; page++) {
            const batch = await this.listChatSessions(pageSize, page * pageSize)
            let added = 0
            for (const row of batch) {
                if (!row || typeof row.sessionId !== 'string' || seen.has(row.sessionId)) continue
                seen.add(row.sessionId)
                out.push(row)
                added++
            }
            if (batch.length < pageSize || added === 0) break
        }
        return out
    }

    /** Load one chat session including its message blob; null when absent. */
    async getChatSession(sessionId: string, strict = false): Promise<AgentChatSession | null> {
        try {
            return await this.request<AgentChatSession>('/sessions/' + encodeURIComponent(sessionId))
        } catch (error) {
            if (strict) throw error
            return null
        }
    }

    /**
     * Create or update a session. Omit `messages` for a metadata-only write:
     * the stored message blob is left untouched.
     */
    async saveChatSession(sessionId: string, input: SaveAgentChatSessionInput): Promise<void> {
        await this.request('/sessions/' + encodeURIComponent(sessionId), {
            method: 'PUT',
            body: JSON.stringify(input),
        })
    }

    async deleteChatSession(sessionId: string): Promise<void> {
        await this.request('/sessions/' + encodeURIComponent(sessionId), { method: 'DELETE' })
    }

    /**
     * One-time migration: upload a pre-existing local transcript. The backend
     * rejects the upload once it owns a richer engine-projected transcript;
     * returns whether it actually imported (false when the upload was a no-op).
     */
    async importChatSession(sessionId: string, input: ImportAgentChatSessionInput): Promise<boolean> {
        const data = await this.request<{ imported?: boolean }>(
            '/sessions/' + encodeURIComponent(sessionId) + '/import',
            {
                method: 'POST',
                body: JSON.stringify(input),
            },
        )
        return Boolean(data?.imported)
    }

    /** Explicit user command to reset the engine-owned transcript. */
    async clearChatSessionTranscript(sessionId: string): Promise<void> {
        await this.request('/sessions/' + encodeURIComponent(sessionId) + '/transcript', {
            method: 'DELETE',
        })
    }

    // ==================== chat session groups ====================

    /**
     * The caller's conversation groups in display order. Groups are pure UI
     * metadata (a folder for the session list); membership travels on the
     * session itself via {@link saveChatSession}'s `groupId`.
     */
    async listSessionGroups(limit = 200): Promise<AgentSessionGroup[]> {
        const data = await this.request<{ items?: AgentSessionGroup[] }>(
            '/session-groups?limit=' + encodeURIComponent(String(limit)),
        )
        return Array.isArray(data?.items) ? data!.items! : []
    }

    /** Create or rename / reposition one conversation group. */
    async saveSessionGroup(groupId: string, input: SaveAgentSessionGroupInput): Promise<void> {
        await this.request('/session-groups/' + encodeURIComponent(groupId), {
            method: 'PUT',
            body: JSON.stringify(input),
        })
    }

    /** Delete a group; its sessions become ungrouped on the backend too. */
    async deleteSessionGroup(groupId: string): Promise<void> {
        await this.request('/session-groups/' + encodeURIComponent(groupId), { method: 'DELETE' })
    }

    /**
     * Browse / search the caller's long-term memory, with the owner's total for
     * the same filter. Pass `scope: '*'` to span every scope — the only way a UI
     * can show page-scoped memories, since their scope keys embed page ids.
     */
    async listMemoryPage(params: ListMemoryParams = {}): Promise<MemoryListPage> {
        const search = new URLSearchParams()
        if (params.scope) search.set('scope', params.scope)
        if (params.query) search.set('query', params.query)
        if (params.type) search.set('type', params.type)
        if (params.spaceId) search.set('spaceId', params.spaceId)
        if (params.pageId) search.set('pageId', params.pageId)
        if (params.offset != null) search.set('offset', String(params.offset))
        search.set('limit', String(params.limit ?? 20))
        const data = await this.request<{
            memories?: MemoryItem[]
            count?: number
            total?: number
        }>('/memory?' + search.toString())
        const items = Array.isArray(data?.memories) ? data!.memories! : []
        return {
            items,
            count: typeof data?.count === 'number' ? data.count : items.length,
            total: typeof data?.total === 'number' ? data.total : items.length,
        }
    }

    /** Memory items only — the compact form of {@link listMemoryPage}. */
    async listMemory(params: ListMemoryParams = {}): Promise<MemoryItem[]> {
        return (await this.listMemoryPage(params)).items
    }

    /**
     * Write one memory by hand, the same row the `remember` tool would create.
     * Scope defaults to `user` server-side.
     */
    async createMemory(input: CreateMemoryInput): Promise<MemoryItem> {
        return await this.request<MemoryItem>('/memory', {
            method: 'POST',
            body: JSON.stringify(input),
        })
    }

    /** Delete every memory the caller owns; returns how many rows were removed. */
    async purgeMemory(): Promise<number> {
        const data = await this.request<{ removed?: number }>('/memory', { method: 'DELETE' })
        return typeof data?.removed === 'number' ? data.removed : 0
    }

    async deleteMemory(memoryId: string): Promise<void> {
        await this.request('/memory/' + encodeURIComponent(memoryId), { method: 'DELETE' })
    }

    // ==================== derived user profile ====================

    /** Read the caller's own profile (active traits + consent). */
    async getProfile(): Promise<AgentProfile> {
        return await this.request<AgentProfile>('/profile')
    }

    /** Redacted evidence behind one trait (owner only). */
    async listProfileEvidence(traitId: string): Promise<AgentProfileEvidence[]> {
        const data = await this.request<{ evidence?: AgentProfileEvidence[] }>(
            '/profile/traits/' + encodeURIComponent(traitId) + '/evidence',
        )
        return data?.evidence ?? []
    }

    /** Add a user-declared trait; it is locked against extraction. */
    async addProfileTrait(dimension: string, value: string): Promise<AgentProfileTrait> {
        return await this.request<AgentProfileTrait>('/profile/traits', {
            method: 'POST',
            body: JSON.stringify({ dimension, value }),
        })
    }

    async updateProfileTrait(
        traitId: string,
        dimension: string,
        value: string,
    ): Promise<AgentProfileTrait> {
        return await this.request<AgentProfileTrait>(
            '/profile/traits/' + encodeURIComponent(traitId),
            { method: 'PUT', body: JSON.stringify({ dimension, value }) },
        )
    }

    /** Delete one trait (backend keeps a tombstone so it can never return). */
    async deleteProfileTrait(traitId: string): Promise<void> {
        await this.request('/profile/traits/' + encodeURIComponent(traitId), { method: 'DELETE' })
    }

    /** Purge every derived trait and evidence row for the caller. */
    async resetProfile(): Promise<void> {
        await this.request('/profile', { method: 'DELETE' })
    }

    async getProfileConsent(): Promise<boolean> {
        const data = await this.request<{ enabled?: boolean }>('/profile/consent')
        return Boolean(data?.enabled)
    }

    /** Opt in/out; opting out purges all derived data server-side. */
    async setProfileConsent(enabled: boolean): Promise<void> {
        await this.request('/profile/consent', {
            method: 'PUT',
            body: JSON.stringify({ enabled }),
        })
    }

    // ==================== internals ====================

    private async *streamOnce(runId: string, afterSeq: number, signal?: AbortSignal): AsyncGenerator<AgentEvent> {
        const transport = this.transport()
        const response = await transport.fetch(
            transport.apiBase + '/runs/' + encodeURIComponent(runId) + '/events?afterSeq=' + afterSeq,
            { method: 'GET', headers: {}, signal }
        )
        if (!response.ok) {
            throw new Error('Agent events error (' + response.status + ')')
        }
        if (!response.body) {
            throw new Error('Agent events response body is null')
        }
        yield* this.streamFromBody(response.body, afterSeq)
    }

    private async *streamFromBody(body: ReadableStream<Uint8Array>, afterSeq: number): AsyncGenerator<AgentEvent> {
        let cursor = wireNumber(afterSeq)
        for await (const payload of readSseDataLines(body)) {
            let event: AgentEvent | null
            try {
                event = normalizeAgentEvent(JSON.parse(payload))
            } catch {
                continue
            }
            if (!event) continue
            // Dedupe overlapping replay/live frames, but reject forward gaps so
            // a later run.suspended event cannot hide a missing tool.requested.
            if (acceptAgentEvent(event, cursor)) {
                cursor = event.seq
                yield event
            }
        }
    }

    private async request<T>(path: string, init: RequestInit = {}): Promise<T> {
        const controller = new AbortController()
        const sourceSignal = init.signal
        const forwardAbort = () => controller.abort()
        if (sourceSignal?.aborted) controller.abort()
        else sourceSignal?.addEventListener('abort', forwardAbort, { once: true })
        const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
        const transport = this.transport()
        try {
            const response = await transport.fetch(transport.apiBase + path, {
                ...init,
                signal: controller.signal,
                headers: { 'Content-Type': 'application/json', ...(init.headers ?? {}) },
            })
            if (!response.ok) {
                // Keep the server's message: endpoints report the actionable
                // reason ("no such run", "lease lost") in the body, and losing
                // it leaves the UI with a bare status it cannot explain.
                const body = (await response.json().catch(() => null)) as { msg?: string } | null
                throw new Error(body?.msg || 'Agent API error (' + response.status + ')')
            }
            const json = (await response.json().catch(() => ({}))) as ApiResponse<T>
            if (json.success === false || (json.code != null && json.code !== 200 && json.code !== 0)) {
                throw new Error(json.msg || 'Agent API error')
            }
            return json.data as T
        } catch (error) {
            if (controller.signal.aborted && !sourceSignal?.aborted) {
                throw new Error('Agent API request timed out')
            }
            throw error
        } finally {
            clearTimeout(timer)
            sourceSignal?.removeEventListener('abort', forwardAbort)
        }
    }
}
