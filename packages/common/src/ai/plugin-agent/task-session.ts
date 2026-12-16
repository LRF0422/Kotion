/**
 * Task-session identity.
 *
 * A plugin task is processed in its own conversation. The prefix is the
 * contract the host uses to tell those conversations apart: the headless task
 * driver owns their runs and tool execution, so a chat surface that opens one
 * must **follow** it (display events) instead of driving it a second time.
 */

export const PLUGIN_TASK_CONVERSATION_PREFIX = 'plugin-task-'

export function pluginTaskConversationId(pluginKey: string, taskId: string): string {
    const owner = (pluginKey || 'plugin')
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, '_')
        .replace(/^[_-]+|[_-]+$/g, '')
        .slice(0, 24) || 'plugin'
    return PLUGIN_TASK_CONVERSATION_PREFIX + owner + '-' + taskId
}

export function isPluginTaskConversation(conversationId: string | null | undefined): boolean {
    return typeof conversationId === 'string'
        && conversationId.startsWith(PLUGIN_TASK_CONVERSATION_PREFIX)
}
