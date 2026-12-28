/**
 * Headless API-client request task.
 *
 * Runs in the plugin's sandbox Worker. Must stay self-contained: only arguments,
 * globals and `ctx` are available (see docs/PLUGIN_SANDBOX_RUNTIME.md).
 */
import type { PluginSandboxConfig, PluginSandboxContext } from '@kn/common'

export interface ApiRequestTaskInput {
    url: string
    method?: string
    /** Raw header editor text, one "Key: Value" per line. */
    headersText?: string
    bodyText?: string
}

export interface ApiRequestTaskResult {
    status: number
    statusText: string
    headers: Record<string, string>
    bodyText: string
    bodyBytes: number
    durationMs: number
}

/**
 * Parse the header editor text, build the host request, and call the declared
 * `http.request` capability. The host enforces the network policy and returns
 * the complete response (including timing/size fields the UI displays).
 */
export async function sendApiRequestTask(
    input: ApiRequestTaskInput,
    ctx: PluginSandboxContext,
): Promise<ApiRequestTaskResult> {
    const headers: Record<string, string> = {}
    const lines = String(input.headersText || '').split(/\r?\n/)
    for (const line of lines) {
        const trimmed = line.trim()
        if (!trimmed) continue
        const index = trimmed.indexOf(':')
        if (index <= 0) continue
        const key = trimmed.slice(0, index).trim()
        const value = trimmed.slice(index + 1).trim()
        if (key) headers[key] = value
    }

    const method = String(input.method || 'GET').toUpperCase()
    const params: any = {
        url: String(input.url || ''),
        method,
        headers,
    }
    if (method !== 'GET' && method !== 'HEAD' && input.bodyText !== undefined && input.bodyText !== null) {
        params.body = String(input.bodyText)
    }

    return await ctx.call('http.request', params) as ApiRequestTaskResult
}

export const apiClientSandbox: PluginSandboxConfig = {
    tasks: {
        sendRequest: {
            handler: sendApiRequestTask,
            runtime: 'node',
            permissions: ['http.request'],
            timeoutMs: 60_000,
            description: 'Execute an API-client request through the host HTTP capability.',
        },
    },
}
