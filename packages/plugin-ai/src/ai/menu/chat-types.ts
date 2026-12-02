import { i18n } from '@kn/common'
import type { AgentStepRecord, SubRunRecord, RunUsage, AgentTodoItem, AgentGroundingReport } from '@kn/common'
import type { SubToolCallView } from '@kn/ui'
import { toolLabel } from './tool-titles'

// Types
export interface Message {
    id: string
    content: string
    /**
     * Images the user attached, as `data:` URLs for display. The same bytes are
     * sent to the model as multimodal content parts (see AgentChatMessage).
     */
    images?: string[]
    /** Reasoning/thinking content from reasoning models (e.g. deepseek-reasoner). */
    reasoningContent?: string
    /** Step-scoped activity used to rebuild the reasoning/tool timeline. */
    activitySteps?: AgentStepRecord[]
    /**
     * The run's task list (whole-list snapshot). Rendered as a checklist under
     * the turn; absent for a turn whose agent never planned with todos.
     */
    todos?: AgentTodoItem[]
    /** Canonical step selected by AgentCore as the user-facing answer. */
    answerStepId?: string
    sender: "user" | "ai"
    timestamp: number
    /**
     * Set once the backend accepted this turn as a mid-run steer (the run was
     * already executing and folds it in at its next safe boundary). A turn that
     * was refused is re-sent as a fresh run and never carries this flag.
     */
    steered?: boolean
    steps?: ExecutionStep[]
    /** Sub-agent delegation records (AgentCore SubRunRecord). */
    subRuns?: SubRunRecord[]
    /** Token accounting for the run that produced this AI turn (cache-hit share). */
    usage?: RunUsage
    /**
     * Completion guard result. `unverified` means some claim in the answer could
     * not be mapped to this run's tool observations; the text is shown as-is and
     * annotated, never rewritten.
     */
    grounding?: AgentGroundingReport | null
    stopped?: boolean
    error?: boolean
    errorType?: ChatError['type']
    errorMessage?: string
}

export interface ExecutionStep {
    id: string
    /** Stable tool-call id from the backend (correlates start/end events). */
    callId?: string
    toolName: string
    args: any
    result?: any
    error?: string
    status: 'running' | 'success' | 'error'
    timestamp: number
    step?: number
    stepId?: string
    sequence?: number
    duration?: number
    /**
     * Owning sub-agent run for a delegated child's frontend tool call. Such a
     * step belongs to the sub-agent tree, not to the parent's activity timeline.
     */
    subRunId?: string
    /**
     * Human-approval state of this call, mirrored from ToolCallRecord. While
     * `status === 'running' && approval.status === 'pending'` the timeline
     * shows an approval card in place of the (still empty) result.
     */
    approval?: import('@kn/common').ToolCallRecord['approval']
}

// Pending user choice state
export interface PendingUserChoice {
    request: import("@kn/common").UserChoiceRequest
    resolve: (value: string) => void
    reject: (reason?: any) => void
}

// Error classification
export interface ChatError {
    type: 'network' | 'auth' | 'rate_limit' | 'timeout' | 'server' | 'unknown'
    message: string
    retryable: boolean
}

// Constants
export const AI_AVATAR_URL = undefined

export const AVATAR_FALLBACKS = {
    ai: "AI",
} as const

// Empty state is handled by the greeting UI component instead of a synthetic message
export const INITIAL_MESSAGES: Message[] = []

const SENSITIVE_TOOL_KEY = /(api[-_]?key|authorization|cookie|password|secret|token)/i

/** Depth cap for tool payloads — deeper branches are elided instead of walked. */
const MAX_SANITIZE_DEPTH = 8

/** Emitted where a branch points back at one of its own ancestors. */
const CIRCULAR_MARKER = '[circular]'

/** Emitted for branches nested deeper than {@link MAX_SANITIZE_DEPTH}. */
const TRUNCATED_MARKER = '[truncated]'

/**
 * Redact credentials before tool records are rendered from the persisted engine
 * projection (tool args/results must never surface a secret in a transcript).
 *
 * Frontend tool results are arbitrary live objects (editor/page tools return
 * ProseMirror-ish structures with parent pointers, or objects whose `toJSON`
 * hides a back-reference). Walking them naively recursed until the JS stack
 * overflowed, so traversal is now cycle-safe (ancestors tracked on the current
 * path only) and depth-bounded.
 */
export function sanitizeToolPayload(
    value: unknown,
    key = '',
    ancestors?: WeakSet<object>,
    depth = 0,
): unknown {
    if (SENSITIVE_TOOL_KEY.test(key)) return '••••••'
    if (typeof value === 'string') {
        return value
            .replace(/(bearer\s+)[a-z0-9._~+\/-]+/gi, '$1••••••')
            .replace(/((?:api[-_]?key|password|secret|token)\s*[:=]\s*)[^\s,;]+/gi, '$1••••••')
    }
    if (value === null || typeof value !== 'object') return value
    if (depth >= MAX_SANITIZE_DEPTH) return TRUNCATED_MARKER

    const seen = ancestors ?? new WeakSet<object>()
    if (seen.has(value)) return CIRCULAR_MARKER
    seen.add(value)
    try {
        if (Array.isArray(value)) {
            return value.map(item => sanitizeToolPayload(item, key, seen, depth + 1))
        }
        return Object.fromEntries(
            Object.entries(value as Record<string, unknown>).map(([entryKey, entryValue]) => [
                entryKey,
                sanitizeToolPayload(entryValue, entryKey, seen, depth + 1),
            ]),
        )
    } finally {
        // Only the current path counts as visited: the same object may
        // legitimately appear in sibling branches and must still render there.
        seen.delete(value)
    }
}

export function classifyError(err: any): ChatError {
    const message = err?.message || ''
    // The streaming clients throw plain Errors like `V2 Agent API error (401): ...`,
    // so the HTTP status is only recoverable from the message text in that case.
    const statusInMessage = Number(message.match(/\((\d{3})\)/)?.[1])
    const status = err?.status || err?.response?.status || (Number.isNaN(statusInMessage) ? undefined : statusInMessage)

    if (err?.name === 'AbortError' || message.includes('abort')) {
        return { type: 'unknown', message: '生成已停止', retryable: false }
    }

    if (status === 401 || status === 403 || message.includes('auth') || message.includes('unauthorized')) {
        return { type: 'auth', message: '登录状态已失效，请重新登录', retryable: false }
    }

    if (status === 429 || message.includes('rate') || message.includes('too many')) {
        return { type: 'rate_limit', message: '请求过于频繁，请稍后再试', retryable: true }
    }

    if (message.includes('timeout') || message.includes('ETIMEDOUT') || err?.code === 'ETIMEDOUT') {
        return { type: 'timeout', message: '请求超时，请稍后再试', retryable: true }
    }

    if (status >= 500 || message.includes('server') || message.includes('internal')) {
        return { type: 'server', message: '服务器错误，请稍后再试', retryable: true }
    }

    if (message.includes('network') || message.includes('fetch') || message.includes('Failed to fetch') || message.includes('ECONNREFUSED') || !navigator.onLine) {
        return { type: 'network', message: '网络连接失败，请检查网络设置', retryable: true }
    }

    // Keep the engine's own explanation when it has one: a lock conflict
// ("该会话正在另一个窗口…") or a concrete backend rejection is far more
// actionable than a generic "生成失败".
    const detail = message.trim()
    return { type: 'unknown', message: detail || '生成失败，请重试', retryable: true }
}

// ============ Block Reference Types ============

/** Tool name that produces document-block citations. */
export const REFERENCE_TOOL_NAME = 'referenceBlocks'

/**
 * Builtin task-list tool. Its result IS the todo panel, so it never becomes a
 * row in the activity timeline / sub-agent tree — rendering both would show the
 * same thing twice.
 */
export const TODO_TOOL_NAME = 'update_todos'

/** A single document-block citation produced by the referenceBlocks tool. */
export interface BlockReference {
    blockId: string
    /** Why the agent cited this block (one-liner from the tool call). */
    note?: string
    /** False when the tool couldn't resolve the blockId (deleted/moved). */
    found?: boolean
    blockType?: string
    textPreview?: string
    error?: string
}

/**
 * Collect block references from a message's tool-execution tape. Successful
 * referenceBlocks calls carry the resolved display metadata in
 * `result.references`; entries are deduped by blockId, first occurrence wins.
 */
export function extractBlockReferences(steps?: ExecutionStep[]): BlockReference[] {
    const seen = new Set<string>()
    const refs: BlockReference[] = []
    for (const step of steps ?? []) {
        // A delegated child's citations belong to that child, not this message.
        if (step.subRunId) continue
        if (step.toolName !== REFERENCE_TOOL_NAME || step.status !== 'success') continue
        const list = (step.result as any)?.references
        if (!Array.isArray(list)) continue
        for (const ref of list) {
            if (!ref?.blockId || seen.has(ref.blockId)) continue
            seen.add(ref.blockId)
            refs.push(ref)
        }
    }
    return refs
}

// Helper function to format tool names for display. Built-in tools have a
// localized label under `ai.chat.toolNames`; plugin tools keep the readable
// Title Case fallback (their ids are not a closed set the host can translate).
// For a call's own title (with its page/query/argument), see `toolCallTitle`.
export function formatToolName(toolName: string) {
    return toolLabel((key, options) => i18n.t(key, options), toolName)
}

/**
 * Delegated children's tool calls, shaped for the sub-agent tree. The parent's
 * own calls are dropped: `SubAgentTree` groups what is left by `subRunId`.
 */
export function subToolCallsFromSteps(steps?: ExecutionStep[]): SubToolCallView[] {
    const calls: SubToolCallView[] = []
    for (const step of steps ?? []) {
        if (!step.subRunId || !step.callId) continue
        if (step.toolName === TODO_TOOL_NAME) continue
        calls.push({
            callId: step.callId,
            tool: step.toolName,
            status: step.status,
            args: step.args,
            result: step.result,
            error: step.error,
            durationMs: step.duration,
            subRunId: step.subRunId,
        })
    }
    return calls
}

