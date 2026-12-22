/**
 * SSE client for the stateless LLM proxy.
 *
 * The proxy speaks one normalised frame per `data:` line (`{type, ...}`), not
 * the OpenAI wire format — that translation stays server-side so provider
 * quirks do not leak into every client. This reader does the minimum: buffer
 * lines, parse JSON, yield typed frames, and surface an in-stream `error` as a
 * rejection the engine can turn into a failed/parked run.
 */

import {
    AGENT_HOST_APIS,
    AGENT_HOST_PROTOCOL_VERSION,
    ENTITLEMENT_ERROR_CODES,
    LlmProxyError,
    getAgentTransport,
    notifyEntitlementRequired,
    type AgentLlmClient,
    type LlmStreamEvent,
    type LlmStreamRequest,
} from '@kn/common'

export function createAgentLlmClient(): AgentLlmClient {
    return {
        async *stream(request: LlmStreamRequest, signal?: AbortSignal): AsyncIterable<LlmStreamEvent> {
            const transport = getAgentTransport()
            if (!transport) {
                throw new LlmProxyError('AGENT_TRANSPORT_MISSING', 'Agent transport is not configured')
            }
            const requestId = request.requestId || randomId()
            const response = await transport.fetch(transport.apiBase + AGENT_HOST_APIS.LLM_STREAM.url, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    Accept: 'text/event-stream',
                    'X-Agent-Protocol-Version': String(AGENT_HOST_PROTOCOL_VERSION),
                    'Idempotency-Key': requestId,
                },
                body: JSON.stringify({ ...request, requestId }),
                signal,
            })

            if (!response.ok) {
                const text = await response.text().catch(() => '')
                let payload: any = null
                try {
                    payload = text ? JSON.parse(text) : null
                } catch {
                    payload = null
                }
                const code = typeof payload?.code === 'number' ? payload.code : undefined
                if (code !== undefined && (ENTITLEMENT_ERROR_CODES as readonly number[]).includes(code)) {
                    notifyEntitlementRequired(code, payload?.msg || payload?.message || '该功能需要升级订阅方案')
                }
                throw new LlmProxyError(
                    payload?.code || 'LLM_PROXY_' + response.status,
                    payload?.message || text || response.statusText,
                    !!payload?.retryable,
                    response.status
                )
            }
            if (!response.body) {
                throw new LlmProxyError('LLM_PROXY_NO_BODY', 'LLM stream returned no body', true)
            }

            const reader = response.body.getReader()
            const decoder = new TextDecoder()
            let buffer = ''
            try {
                for (;;) {
                    const { done, value } = await reader.read()
                    if (done) break
                    buffer += decoder.decode(value, { stream: true })
                    let newline = buffer.indexOf('\n')
                    while (newline >= 0) {
                        const line = buffer.slice(0, newline).replace(/\r$/, '')
                        buffer = buffer.slice(newline + 1)
                        const frame = parseFrame(line)
                        if (frame) {
                            if (frame.type === 'error') {
                                throw new LlmProxyError(frame.code, frame.message, frame.retryable)
                            }
                            yield frame
                        }
                        newline = buffer.indexOf('\n')
                    }
                }
                const tail = parseFrame(buffer)
                if (tail) {
                    if (tail.type === 'error') throw new LlmProxyError(tail.code, tail.message, tail.retryable)
                    yield tail
                }
            } finally {
                try {
                    reader.releaseLock()
                } catch {
                    // already released by the abort path
                }
            }
        },
    }
}

function parseFrame(line: string): LlmStreamEvent | null {
    const trimmed = line.trim()
    if (!trimmed.startsWith('data:')) return null // comments are keepalives
    const data = trimmed.slice(5).trim()
    if (!data || data === '[DONE]') return null
    try {
        const payload = JSON.parse(data)
        return payload && typeof payload.type === 'string' ? (payload as LlmStreamEvent) : null
    } catch {
        return null
    }
}

function randomId(): string {
    const cryptoObject = typeof globalThis !== 'undefined' ? (globalThis as any).crypto : undefined
    if (cryptoObject && typeof cryptoObject.randomUUID === 'function') return cryptoObject.randomUUID()
    return 'llm-' + Math.random().toString(36).slice(2) + '-' + Date.now().toString(36)
}
