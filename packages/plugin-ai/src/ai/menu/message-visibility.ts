/**
 * Which transcript entries the chat can actually paint.
 *
 * Kept dependency-free (no React, no editor/agent types) so the predicate is
 * cheap to call from every transcript boundary and testable in isolation. The
 * structural input matches the UI `Message` shape without importing it.
 */
export interface RenderableMessage {
    id?: string
    timestamp?: number
    sender: 'user' | 'ai'
    content: string
    images?: readonly unknown[]
    reasoningContent?: string
    errorType?: string
    errorMessage?: string
    stopped?: boolean
    todos?: readonly unknown[]
    subRuns?: readonly unknown[]
    grounding?: { status: string; violations: readonly unknown[]; checkedAt?: number } | null
    steps?: readonly { toolName: string; subRunId?: string }[]
    answerStepId?: string
    activitySteps?: readonly { id: string; step?: number; startedSeq?: number; reasoning?: string; text?: string }[]
}

/** Matches `TODO_TOOL_NAME` in chat-types (that name is folded into the task panel). */
const TODO_TOOL_NAME = 'update_todos'

/**
 * Whether a transcript entry has anything the chat can actually paint.
 *
 * A run that only emitted `step.started` (or whitespace-only text) leaves the
 * agent state with `steps.length > 0` while the rendered Message has no text,
 * tool, task list or error. Appending such a snapshot produced an invisible
 * message: it takes vertical space, counts as history, and accumulates as a
 * blank stretch in the conversation. The same filter is therefore applied to
 * both the live snapshot and transcripts loaded from the engine (which can
 * contain empty projections saved before this guard existed).
 */
export function isRenderableMessage(message: RenderableMessage): boolean {
    if (message.sender === 'user') {
        return Boolean(message.content?.trim() || message.images?.length)
    }
    if (message.content?.trim()) return true
    if (message.reasoningContent?.trim()) return true
    if (message.errorType || message.errorMessage) return true
    if (message.stopped) return true
    if (message.subRuns?.length || message.todos?.length) return true
    if (message.grounding?.status === 'unverified' && message.grounding.violations.length > 0) return true
    // A tool step paints only as a parent row; update_todos folds into the task
    // panel and a child's tools stay inside its SubAgentTree.
    if (message.steps?.some(step => !step.subRunId && step.toolName !== TODO_TOOL_NAME)) return true
    // Activity text paints only when it is not the selected answer (the answer
    // text is `content`, checked above).
    if (message.activitySteps?.some(step =>
        Boolean(step.reasoning?.trim())
        || (Boolean(step.text?.trim()) && step.id !== message.answerStepId),
    )) return true
    return false
}
