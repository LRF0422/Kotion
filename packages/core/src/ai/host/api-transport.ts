/**
 * Concrete client for the stateless agent web capabilities.
 *
 * Deliberately thin: path building, JSON, and turning a server rejection into
 * `AgentStateError` with a stable `code`. Everything else (which method to call,
 * when to retry, what a conflict means) belongs to the engine and the host —
 * if this file starts making decisions, the contract has failed.
 */

import {
    AGENT_TOOL_APIS,
    AGENT_HOST_PROTOCOL_VERSION,
    AgentStateError,
    fillAgentHostPath,
    getAgentTransport,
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
    // A capability call must never hang the UI either.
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

/**
 * Stateless web egress. No fence, no run: the server only performs the request
 * a browser cannot (provider key / CORS).
 */
export function createAgentWebPort(): AgentWebPort {
    return {
        search: input => requestJson(AGENT_TOOL_APIS.WEB_SEARCH, {}, input),
        fetch: url => requestJson(AGENT_TOOL_APIS.WEB_FETCH, {}, { url }),
    }
}
