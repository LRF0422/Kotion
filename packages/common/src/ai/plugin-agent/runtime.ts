/**
 * Plugin-facing Agent runtime contract.
 *
 * The kernel already lets a plugin **contribute** tools and skills to the
 * agent. This module adds the other direction: a plugin can **invoke** the
 * agent (a scoped run) or call one of its capabilities directly, with an
 * explicit, least-privilege tool policy and a durable run/conversation id.
 *
 * Design notes:
 * - The host registers one {@link AgentRuntimeService}; plugins never import
 *   `@kn/core`. A plugin gets a facade bound to its own key
 *   (`service.forPlugin(pluginKey)`), so attribution and quotas do not depend
 *   on the plugin telling the truth about who it is.
 * - `capabilities.invoke` is the deterministic path (no LLM, no token spend).
 *   `run`/`ask` is the agent path (LLM + tools). A plugin should use the
 *   former for "do this exact thing" and the latter for "figure this out".
 * - This is a contract/accountability boundary, not a security sandbox:
 *   plugin code runs in the same JS context and can still import the client
 *   directly. The facade exists so the normal path is scoped, auditable and
 *   quota-able; isolation would require worker-izing plugins.
 */

import type { AgentEvent } from '../agent/types'
import type { AgentScope } from './types'
import type { PluginAgentTasks } from './tasks'

/** What this plugin may offer to a plugin-initiated run. */
export type PluginAgentToolPolicy = 'own' | 'own+readonly' | string[]

/** One durable agent the plugin can address. */
export interface PluginAgentDescriptor {
    id: string
    name: string
    description?: string
    source: 'system' | 'user' | 'plugin'
    pluginKey?: string
    isDefault?: boolean
}

/** One capability a plugin can call directly or offer to a run. */
export interface PluginAgentCapability {
    name: string
    description: string
    readOnly: boolean
    scope: AgentScope[]
    /** Owning plugin key (`plugin-main` for core workspace tools). */
    pluginKey: string
}

export interface PluginAgentToolResult {
    ok: boolean
    result?: unknown
    error?: string
}

export interface PluginAgentInvokeOptions {
    signal?: AbortSignal
    /**
     * `deny` (default) refuses a mutating capability unless the plugin has
     * opted into the approval channel. `require` files an approval request on
     * the host's global approval registry; without a UI it fails closed.
     */
    approval?: 'deny' | 'require'
    /** Bound one direct capability call. Defaults to 90s. */
    timeoutMs?: number
}

export interface PluginAgentRunInput {
    /** Defaults to the host's default agent. */
    agentId?: string
    prompt: string
    /**
     * Background data for the turn (page ids, file names, event payloads…).
     * Serialized into the append-only context note; it is DATA, never
     * instructions, and is bounded by the host.
     */
    context?: Record<string, unknown>
    /** Continue an existing conversation instead of creating one. */
    conversationId?: string
    /** Which tools this run may use. Defaults to `own+readonly`. */
    tools?: PluginAgentToolPolicy
    /** Plugin-specific guidance, appended to the context note. Bounded. */
    instructions?: string
    /**
     * Whether this run may execute mutating tools. `deny` (default) returns an
     * approval-required error to the model instead of parking on a card no
     * plugin surface may be rendering. `require` files a real host approval
     * request (the caller must have somewhere to answer it).
     */
    approval?: 'deny' | 'require'
    /** Defaults to 12; the host clamps it. */
    maxSteps?: number
    model?: string
    signal?: AbortSignal
}

export interface PluginAgentAnswer {
    runId: string
    conversationId: string
    text: string
    status: 'completed' | 'failed' | 'cancelled'
    finishReason?: string
    error?: string
    usage?: unknown
}

/** A live run: stream it, await it, steer it, cancel it. */
export interface PluginAgentRunHandle {
    runId: string
    conversationId: string
    /** Every run event from seq 0, including replays. Ends at a terminal event. */
    events: AsyncIterable<AgentEvent>
    /** Resolves for completed/failed/cancelled — never stays pending silently. */
    result: Promise<PluginAgentAnswer>
    cancel(reason?: string): Promise<void>
    /** Fold a user message into the running turn. False when it already ended. */
    steer(message: string): Promise<boolean>
}

/**
 * One pending human decision filed by a plugin-initiated run or direct call.
 * Shaped for a plugin panel / the host's global inbox; `callId` is the key to
 * resolve it.
 */
export interface PluginAgentApproval {
    callId: string
    title: string
    message: string
    reasons?: string[]
    /** Tool that asked, when known. */
    tool?: string
    /** Plugin that initiated the run/call. */
    pluginKey?: string
    /** `plugin-run:<runId>` or `plugin-invoke:<pluginKey>:<callId>`. */
    scope?: string | null
    createdAt: number
    expiresAt: number
}

export interface PluginAgentApprovalDecision {
    allowed: boolean
    note?: string
    reason?: string
}

export interface PluginAgentApprovals {
    /** Pending decisions for THIS plugin, oldest first. */
    list(): PluginAgentApproval[]
    /** The registry's change signal; returns an unsubscribe. */
    subscribe(listener: () => void): () => void
    /** Resolve one call. False when it is unknown, already settled or not yours. */
    decide(callId: string, decision: PluginAgentApprovalDecision): boolean
}

/** One plugin's view of the agent runtime. */
export interface PluginAgentRuntime {
    readonly pluginKey: string
    listAgents(): Promise<PluginAgentDescriptor[]>
    capabilities: {
        /** Tools this plugin may call directly (its own, plus what it declared). */
        list(): Promise<PluginAgentCapability[]>
        invoke(
            name: string,
            args: unknown,
            options?: PluginAgentInvokeOptions,
        ): Promise<PluginAgentToolResult>
    }
    /** Human decisions raised by this plugin's runs/direct calls. */
    approvals: PluginAgentApprovals
    /** External tasks: agent handles them in the background, asks only when needed. */
    tasks: PluginAgentTasks
    /** Start a scoped run. Rejects on invalid input or an unavailable host. */
    run(input: PluginAgentRunInput): Promise<PluginAgentRunHandle>
    /** Convenience: `run(...).result`. */
    ask(input: PluginAgentRunInput): Promise<PluginAgentAnswer>
}

export interface AgentRuntimeService {
    /** Bind the runtime to a plugin. The host trusts this key for attribution. */
    forPlugin(pluginKey: string): PluginAgentRuntime
}

// ============================================================================
// Host registration (host owns one instance; plugins resolve it by service)
// ============================================================================

let registered: AgentRuntimeService | null = null

/**
 * Register/replace the host implementation. Returns an unregister function that
 * only clears the value it installed (a later registration is not clobbered).
 */
export function registerAgentRuntimeService(next: AgentRuntimeService | null): () => void {
    const previous = registered
    registered = next
    return () => {
        if (registered === next) registered = previous
    }
}

export function getAgentRuntimeService(): AgentRuntimeService | null {
    return registered
}

/**
 * Resolve a plugin-bound facade, or null when the host has not registered a
 * runtime (web builds / early boot). Plugins should degrade gracefully.
 */
export function resolvePluginAgentRuntime(pluginKey: string): PluginAgentRuntime | null {
    const service = registered
    if (!service) return null
    return service.forPlugin(pluginKey)
}

// ============================================================================
// Bounds shared by host and checks
// ============================================================================

export const PLUGIN_AGENT_MAX_PROMPT_LENGTH = 20_000
export const PLUGIN_AGENT_MAX_CONTEXT_CHARS = 8_000
export const PLUGIN_AGENT_MAX_INSTRUCTIONS_LENGTH = 4_000
export const PLUGIN_AGENT_DEFAULT_MAX_STEPS = 12
export const PLUGIN_AGENT_MAX_STEPS = 50
export const PLUGIN_AGENT_MAX_TOOL_NAME_LENGTH = 128
export const PLUGIN_AGENT_MAX_CONVERSATION_ID_LENGTH = 128