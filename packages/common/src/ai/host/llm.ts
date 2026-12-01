/**
 * Stateless LLM proxy contract.
 *
 * The decision behind this file: **orchestration moves to the client, provider
 * credentials do not.** A browser tab cannot be trusted with a tenant's API key,
 * and a desktop app should not become a second billing system. So the server
 * keeps one narrow, stateless endpoint that:
 *
 * - resolves the provider for a model from its own allow-list (never a
 *   client-supplied base URL),
 * - attaches the key,
 * - applies the global/per-provider concurrency gate,
 * - retries transport failures,
 * - records usage for billing,
 * - and streams deltas back in one normalised shape.
 *
 * It must **not** know about runs, tools, prompts, plans or teams. If a decision
 * needs the conversation, the tool catalog or the agent's identity, it belongs
 * to the client host. That is the line that keeps the proxy disposable.
 *
 * `continuation` is the deliberate exception worth naming: the Java gateway
 * silently appends a "continue from where you stopped" nudge when a stream
 * breaks mid-answer. The proxy cannot do that without owning transcript
 * semantics, so it reports `error` with `partialText` and the client host
 * re-requests with its own continuation nudge. The client already owns the
 * message log, so this keeps the transcript honest.
 */

import type { AgentChatMessage, AgentToolSpec, RunUsage } from '../agent/types'

/** Where a request came from, for usage attribution only — never instructions. */
export type LlmRequestPurpose = 'run' | 'sub_run' | 'compaction' | 'title' | 'profile' | 'skill' | 'other'

export interface LlmStreamRequest {
    /** Server-side model id. Omitted = the configured default. */
    model?: string
    /**
     * The full message list. The client owns the system prompt, the per-turn
     * `<context>` block and the cacheable prefix; the proxy must not rewrite it.
     */
    messages: AgentChatMessage[]
    /** Tools offered to the model. Empty/omitted means a pure-text request. */
    tools?: AgentToolSpec[]
    /**
     * `required` is supported by the providers but must not be invented by the
     * client when the model rejects it; the loop falls back to `auto`.
     */
    toolChoice?: 'auto' | 'none' | 'required' | { name: string }
    temperature?: number
    maxTokens?: number
    /** Attribution + billing metadata. Never interpreted as model input. */
    meta?: {
        runId?: string
        conversationId?: string
        purpose?: LlmRequestPurpose
    }
    /**
     * Client-generated idempotency key. A retry with the same id must not be
     * billed twice — and must NOT replay a cached answer either: the proxy is
     * stateless and a replayed answer could belong to a context that has since
     * changed. Same id + same body hash => dedupe the usage record only.
     */
    requestId?: string
}

/**
 * One normalised streaming frame. Text and reasoning are deltas, not snapshots.
 *
 * The proxy emits a `start` frame before the first delta so the loop can show
 * the model/provider actually used (the server may fall back to a default) and
 * attribute price; a 15s keepalive comment frame keeps proxies/CDNs from
 * closing an idle upstream (a reasoning model can be silent for 30-60s).
 */
export type LlmStreamEvent =
    | {
        type: 'start'
        requestId: string
        /** Model resolved by the server, after allow-list / fallback. */
        model: string
        provider?: string
    }
    | { type: 'text.delta'; content: string }
    | { type: 'reasoning.delta'; content: string }
    | {
        type: 'tool_call.delta'
        /**
         * Position in the assistant's tool-call array; stable across fragments.
         * Some providers omit it — the proxy must synthesise a stable value in
         * first-seen order. It must never coerce a missing index to 0: two
         * concurrent calls would merge into one.
         */
        index: number
        /** Present on the first fragment for the call. */
        id?: string
        /** Present once, usually on the first fragment. */
        name?: string
        argumentsDelta?: string
    }
    | { type: 'usage'; usage: RunUsage }
    | { type: 'finish'; reason: string }
    | {
        type: 'error'
        code: string
        message: string
        retryable: boolean
        /**
         * Whether the break happened before or after the first visible delta.
         * The client owns the partial text (it accumulated it for rendering);
         * the proxy must not send it back. `after_first_delta` plus a
         * half-built tool call means continuation is forbidden — the client
         * must finish or fail the call instead of resuming into a truncated
         * JSON argument.
         */
        stage?: 'before_first_delta' | 'after_first_delta'
    }

/**
 * Thrown by `AgentLlmClient.stream` when the proxy rejects the request before
 * any delta (auth, unknown model, quota). Transport breaks after the first
 * delta surface as an `error` frame instead, because the caller needs the
 * partial answer to build a continuation request.
 */
export class LlmProxyError extends Error {
    readonly code: string
    readonly retryable: boolean
    readonly status?: number

    constructor(code: string, message: string, retryable = false, status?: number) {
        super(message)
        this.name = 'LlmProxyError'
        this.code = code
        this.retryable = retryable
        this.status = status
    }
}

/**
 * The seam the client loop talks to. Implemented over the host's `authorizedFetch`
 * in `@kn/core`; tests use a fake that replays a recorded chunk script.
 */
export interface AgentLlmClient {
    stream(request: LlmStreamRequest, signal?: AbortSignal): AsyncIterable<LlmStreamEvent>
}

/** Finish reasons that mean "the answer was cut off by the token ceiling". */
const TRUNCATED_FINISH_REASONS: ReadonlySet<string> = new Set([
    'length',
    'max_tokens',
    'max_output_tokens',
    'token_limit',
])

export function isTruncatedFinish(reason: string | undefined): boolean {
    return !!reason && TRUNCATED_FINISH_REASONS.has(reason)
}