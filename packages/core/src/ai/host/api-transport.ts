/**
 * Concrete client for the host state API (`@kn/common` contract).
 *
 * Deliberately thin: path building, JSON, and turning a server rejection into
 * `AgentStateError` with a stable `code`. Everything else (which method to call,
 * when to retry, what a conflict means) belongs to the engine and the host —
 * if this file starts making decisions, the contract has failed.
 */

import {
    AGENT_HOST_APIS,
    AGENT_TOOL_APIS,
    AGENT_HOST_PROTOCOL_VERSION,
    AgentStateError,
    fillAgentHostPath,
    getAgentTransport,
    notifyAgentSessionsChanged,
    normalizeAgentEvent,
    type AgentActiveRun,
    type AgentEvent,
    type AgentEventAppendRequest,
    type AgentEventAppendResult,
    type AgentFence,
    type AgentFinalizeProjection,
    type AgentFinalizeResult,
    type AgentHeartbeatResult,
    type AgentHostStateApi,
    type AgentRunCheckpoint,
    type AgentRunClaimRequest,
    type AgentRunClaimResult,
    type AgentRunCreateRequest,
    type AgentRunCreateResult,
    type AgentRunInput,
    type AgentRunInputRecord,
    type AgentRunStateSnapshot,
    type AgentTodoItem,
    type AgentTransport,
    type AgentWebPort,
} from '@kn/common'

interface AgentApiDescriptor {
    method: string
    url: string
}

function resolveTransport(): AgentTransport {
    const transport = getAgentTransport()
    if (!transport) {
        throw new AgentStateError('AGENT_TRANSPORT_MISSING', 'Agent transport is not configured')
    }
    return transport
}

/**
 * The platform wraps every JSON response in `{ code, success, data, msg }`.
 * `code` is the business status (200 on success); HTTP stays 200 even for a
 * rejected host call. Unwrap it here so neither the engine nor the host has to
 * know about the platform envelope, and turn a failure into the stable
 * `AgentStateError` the engine branches on.
 */
function unwrapEnvelope<T>(payload: any): T {
    if (!payload || typeof payload !== 'object' || typeof payload.code !== 'number' || !('success' in payload)) {
        return payload as T
    }
    if (payload.success === false || payload.code >= 400) {
        const detail = payload.data && typeof payload.data === 'object' ? payload.data : {}
        throw new AgentStateError(
            detail.code || 'AGENT_STATE_' + payload.code,
            detail.message || payload.msg || 'Agent state request failed',
            {
                status: payload.code,
                lastSeq: typeof detail.lastSeq === 'number' ? detail.lastSeq : undefined,
                lease: detail.lease,
            }
        )
    }
    return payload.data as T
}

const STATE_REQUEST_TIMEOUT_MS = 30_000

async function requestJson<T>(
    api: AgentApiDescriptor,
    params: Record<string, string | number> = {},
    body?: unknown
): Promise<T> {
    const transport = resolveTransport()
    const url = transport.apiBase + fillAgentHostPath(api.url, params)
    // A state call must never hang the run: a wedged checkpoint/lease write
    // otherwise leaves the UI spinning forever with no event to react to.
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), STATE_REQUEST_TIMEOUT_MS)
    let response: Response
    try {
        response = await transport.fetch(url, {
            method: api.method,
            headers: {
                'Content-Type': 'application/json',
                Accept: 'application/json',
                'X-Agent-Protocol-Version': String(AGENT_HOST_PROTOCOL_VERSION),
            },
            body: body === undefined ? undefined : JSON.stringify(body),
            signal: controller.signal,
        })
    } catch (error) {
        if (controller.signal.aborted) {
            throw new AgentStateError(
                'AGENT_STATE_TIMEOUT',
                'Agent state request timed out after ' + STATE_REQUEST_TIMEOUT_MS + 'ms: ' + api.method + ' ' + api.url
            )
        }
        throw error
    } finally {
        clearTimeout(timeout)
    }
    if (response.status === 204) return undefined as T
    const text = await response.text()
    let payload: any = null
    try {
        payload = text ? JSON.parse(text) : null
    } catch {
        payload = null
    }
    if (!response.ok) {
        throw new AgentStateError(
            payload?.code || 'AGENT_STATE_' + response.status,
            payload?.message || payload?.msg || payload?.error || text || response.statusText,
            {
                status: response.status,
                lastSeq: typeof payload?.lastSeq === 'number' ? payload.lastSeq : undefined,
                lease: payload?.lease,
            }
        )
    }
    return unwrapEnvelope<T>(payload)
}

/** Normalize the server's input view into the wire contract (`id`, not `inputId`). */
function toInputRecord(raw: any): AgentRunInputRecord {
    if (!raw) throw new AgentStateError('AGENT_INPUT_INVALID', 'empty input record')
    return {
        id: raw.id || raw.inputId,
        runId: raw.runId,
        input: raw.input,
        idempotencyKey: raw.idempotencyKey,
        status: raw.status,
        createdAt: raw.createdAt ?? 0,
        consumedAt: raw.consumedAt ?? undefined,
    }
}

function query(params: Record<string, string | number | undefined>): string {
    const search = new URLSearchParams()
    for (const [key, value] of Object.entries(params)) {
        if (value !== undefined && value !== '') search.set(key, String(value))
    }
    const text = search.toString()
    return text ? '?' + text : ''
}

/**
 * Stateless web egress. No fence, no run: the server only performs the request
 * a browser cannot (provider key / CORS).
 */
export async function callAgentTeamTool(runId: string, tool: string, args: Record<string, unknown>): Promise<unknown> {
    const result = await requestJson(AGENT_TOOL_APIS.TEAM_TOOL, {}, { runId, tool, args })
    // team_spawn materializes a child session on the server; refresh the
    // session index so the new member conversation shows up without a reload.
    if (tool === 'team_spawn') {
        notifyAgentSessionsChanged()
    }
    return result
}

export function createAgentWebPort(): AgentWebPort {
    return {
        search: input => requestJson(AGENT_TOOL_APIS.WEB_SEARCH, {}, input),
        fetch: url => requestJson(AGENT_TOOL_APIS.WEB_FETCH, {}, { url }),
    }
}

/** The state half of the host seam, bound to the product's agent transport. */
export function createAgentStateApi(): AgentHostStateApi {
    return {
        async createRun(request: AgentRunCreateRequest): Promise<AgentRunCreateResult> {
            const raw: any = await requestJson<any>(AGENT_HOST_APIS.CREATE_RUN, {}, request)
            // A delegated child now owns a new chat session; surface it in the
            // session tree without waiting for a reload.
            if (request.parentRunId) {
                notifyAgentSessionsChanged()
            }
            // `POST /runs` predates the host split and returns a RunView. Map the
            // fields the host needs, and never assume the host the caller asked for
            // was honoured.
            return {
                runId: raw.runId,
                conversationId: raw.conversationId,
                status: raw.status,
                host: raw.host,
            }
        },

        claimRun(runId: string, request: AgentRunClaimRequest): Promise<AgentRunClaimResult> {
            return requestJson<AgentRunClaimResult>(AGENT_HOST_APIS.CLAIM_RUN, { runId }, {
                ...request,
                protocolVersion: request.protocolVersion ?? AGENT_HOST_PROTOCOL_VERSION,
            })
        },

        heartbeat(runId: string, fence: AgentFence, ttlMs?: number): Promise<AgentHeartbeatResult> {
            return requestJson<AgentHeartbeatResult>(AGENT_HOST_APIS.HEARTBEAT_RUN, { runId }, {
                ...fence,
                ttlMs,
            })
        },

        releaseRun(runId: string, fence: AgentFence): Promise<void> {
            return requestJson<void>(AGENT_HOST_APIS.RELEASE_RUN, { runId }, fence)
        },

        appendEvents(runId: string, request: AgentEventAppendRequest): Promise<AgentEventAppendResult> {
            return requestJson<AgentEventAppendResult>(AGENT_HOST_APIS.APPEND_EVENTS, { runId }, request)
        },

        putCheckpoint(
            runId: string,
            fence: AgentFence,
            checkpoint: Omit<AgentRunCheckpoint, 'runId' | 'updatedAt'>
        ): Promise<void> {
            return requestJson<void>(AGENT_HOST_APIS.PUT_CHECKPOINT, { runId }, { ...fence, ...checkpoint })
        },

        async finalizeRun(
            runId: string,
            fence: AgentFence,
            projection?: AgentFinalizeProjection
        ): Promise<AgentFinalizeResult> {
            const body: Record<string, unknown> = { ...fence }
            if (projection) {
                body.messages = projection.messages
                body.inputMessageCount = projection.inputMessageCount
                body.schemaVersion = projection.schemaVersion
            }
            return await requestJson<AgentFinalizeResult>(
                AGENT_HOST_APIS.FINALIZE_RUN,
                { runId },
                body
            )
        },

        async getRunState(runId: string): Promise<AgentRunStateSnapshot> {
            const raw: any = await requestJson<any>(AGENT_HOST_APIS.GET_RUN_STATE, { runId })
            const status = raw.status
            return {
                run: raw.run ?? {
                    runId,
                    conversationId: raw.conversationId,
                    mode: 'execute',
                    status,
                    lastSeq: raw.lastSeq ?? 0,
                    replayThroughSeq: raw.lastSeq ?? 0,
                    promptTokens: 0,
                    completionTokens: 0,
                    cachedPromptTokens: 0,
                    pendingTools: [],
                    createTime: 0,
                    updateTime: 0,
                },
                status,
                checkpoint: raw.checkpoint ?? null,
                pendingInputs: (raw.pendingInputs ?? []).map(toInputRecord),
                lease: raw.lease ?? null,
            }
        },

        readEvents(runId: string, afterSeq: number, limit?: number): Promise<AgentEvent[]> {
            const transport = resolveTransport()
            const path = fillAgentHostPath(AGENT_HOST_APIS.READ_EVENTS.url, { runId })
            const url = transport.apiBase + path + query({ afterSeq, limit })
            return transport
                .fetch(url, {
                    method: 'GET',
                    headers: {
                        Accept: 'application/json',
                        'X-Agent-Protocol-Version': String(AGENT_HOST_PROTOCOL_VERSION),
                    },
                })
                .then(async response => {
                    if (!response.ok) {
                        throw new AgentStateError('AGENT_EVENTS_READ_FAILED', 'Failed to read run events', {
                            status: response.status,
                        })
                    }
                    const payload: any = await response.json()
                    const data = unwrapEnvelope<any>(payload)
                    const raw = Array.isArray(data) ? data : data?.events ?? []
                    // The platform may serialize long seq numbers as strings;
                    // replay code compares them numerically, so normalize here.
                    return raw
                        .map(normalizeAgentEvent)
                        .filter((event: AgentEvent | null): event is AgentEvent => !!event)
                })
        },

        async listPendingInputs(runId: string): Promise<AgentRunInputRecord[]> {
            const raw: any = await requestJson<any>(AGENT_HOST_APIS.PENDING_INPUTS, { runId })
            const rows = Array.isArray(raw) ? raw : raw?.inputs ?? []
            return rows.map(toInputRecord)
        },

        ackInputs(runId: string, fence: AgentFence, inputIds: string[]): Promise<void> {
            return requestJson<void>(AGENT_HOST_APIS.ACK_INPUTS, { runId }, { ...fence, inputIds })
        },

        async appendInput(runId: string, input: AgentRunInput, idempotencyKey: string): Promise<AgentRunInputRecord> {
            const raw = await requestJson<any>(AGENT_HOST_APIS.APPEND_INPUT, { runId }, {
                input,
                idempotencyKey,
            })
            return toInputRecord(raw)
        },

        cancelRun(runId: string, reason?: string): Promise<void> {
            return requestJson<void>(AGENT_HOST_APIS.CANCEL_RUN, { runId }, { reason })
        },

        syncTodos(runId: string, fence: AgentFence, items: AgentTodoItem[]): Promise<void> {
            return requestJson<void>(AGENT_HOST_APIS.SYNC_TODOS, { runId }, { ...fence, items })
        },

        listActiveRuns(): Promise<AgentActiveRun[]> {
            const transport = resolveTransport()
            const url = transport.apiBase + AGENT_HOST_APIS.ACTIVE_RUNS.url + query({ status: 'active' })
            return transport
                .fetch(url, {
                    method: 'GET',
                    headers: {
                        Accept: 'application/json',
                        'X-Agent-Protocol-Version': String(AGENT_HOST_PROTOCOL_VERSION),
                    },
                })
                .then(async response => {
                    if (!response.ok) {
                        throw new AgentStateError('AGENT_ACTIVE_RUNS_FAILED', 'Failed to list active runs', {
                            status: response.status,
                        })
                    }
                    const payload: any = await response.json()
                    const data = unwrapEnvelope<any>(payload)
                    return (Array.isArray(data) ? data : data?.runs ?? []) as AgentActiveRun[]
                })
        },
    }
}
