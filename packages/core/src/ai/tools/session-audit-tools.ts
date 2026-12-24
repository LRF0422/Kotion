/**
 * Read-only tools for auditing an Agent conversation.
 *
 * The transcript is the engine-owned UI projection returned by
 * `GET /sessions/{sessionId}`. The audit chat runs as an ordinary conversation,
 * so the user can keep asking follow-up questions while the agent reads the
 * target transcript through these tools. Nothing here writes to the audited
 * session.
 *
 * Outputs are deliberately bounded: the client's context compactor prunes a
 * single tool result that exceeds ~12k characters, so a read returns a page of
 * compact records (and a `nextFrom` cursor) instead of dumping the whole
 * transcript.
 */
import { z } from '@kn/ui'
import { AgentClient, createConfiguredAgentClient } from '@kn/common'
import type { AgentToolImplementation, ToolExecutionContext } from '@kn/common'
import {
    buildAuditMessage,
    buildAuditSessionMeta,
    clampInt,
    readAuditMessages,
    searchAuditMessages,
    summarizeAuditSession,
} from './session-audit-format'

let sessionClient: AgentClient | null = null
const getSessionClient = (): AgentClient => (sessionClient ??= createConfiguredAgentClient() ?? new AgentClient())

const MAX_SESSION_FETCH = 200
const LIST_BUDGET_CHARS = 9_000
const READ_BUDGET_CHARS = 9_500
const SEARCH_BUDGET_CHARS = 9_000

function targetSessionId(params: { sessionId?: unknown }, context?: ToolExecutionContext): string | undefined {
    const explicit = typeof params.sessionId === 'string' ? params.sessionId.trim() : ''
    if (explicit) return explicit
    const current = context?.conversationId
    return typeof current === 'string' && current.trim() ? current.trim() : undefined
}

const listTool: AgentToolImplementation = {
    name: 'listAgentSessions',
    description: '列出当前用户的 Agent 会话（标题、ID、消息数、更新时间等），用于审计前定位目标会话。query 可按标题或会话 ID 模糊过滤；默认不返回已归档会话。',
    inputSchema: z.object({
        query: z.string().optional().describe('按标题或会话 ID 模糊过滤'),
        limit: z.number().optional().describe('最多返回多少条；默认 20，最大 50'),
        includeArchived: z.boolean().optional().describe('是否包含已归档会话，默认 false'),
        includeCurrent: z.boolean().optional().describe('是否把当前正在对话的会话也列出来，默认 false'),
    }),
    readOnly: true,
    scope: 'any',
    create: () => async (
        params: { query?: string; limit?: number; includeArchived?: boolean; includeCurrent?: boolean },
        _callId?: string,
        context?: ToolExecutionContext,
    ) => {
        try {
            const rows = await getSessionClient().listChatSessions(MAX_SESSION_FETCH)
            const currentId = typeof context?.conversationId === 'string' ? context.conversationId : undefined
            const needle = typeof params?.query === 'string' ? params.query.trim().toLocaleLowerCase() : ''
            const filtered = rows
                .filter(row => {
                    if (!params?.includeCurrent && currentId && row.sessionId === currentId) return false
                    if (!params?.includeArchived && row.archivedAt) return false
                    if (!needle) return true
                    return (row.title || '').toLocaleLowerCase().includes(needle)
                        || row.sessionId.toLocaleLowerCase().includes(needle)
                })
                .sort((left, right) => (right.updatedAt || 0) - (left.updatedAt || 0))
            const limit = clampInt(params?.limit, 20, 1, 50)
            const sessions: Array<Record<string, unknown>> = []
            let used = 0
            for (const row of filtered.slice(0, limit)) {
                const summary = buildAuditSessionMeta(row)
                const size = JSON.stringify(summary).length
                if (sessions.length > 0 && used + size > LIST_BUDGET_CHARS) break
                sessions.push(summary)
                used += size
            }
            const hidden = filtered.length - sessions.length
            return {
                success: true,
                total: filtered.length,
                returned: sessions.length,
                truncated: hidden > 0,
                sessions,
                ...(hidden > 0
                    ? { note: `还有 ${hidden} 个会话未返回；缩小 query 或继续用 readAgentSession 读取。` }
                    : {}),
            }
        } catch (error) {
            return {
                success: false,
                error: '读取会话列表失败: ' + (error instanceof Error ? error.message : '未知错误'),
            }
        }
    },
}

const readTool: AgentToolImplementation = {
    name: 'readAgentSession',
    description: '只读读取某个 Agent 会话的投影记录（用户消息、助手答复、推理、工具调用与结果）。使用 from 和 nextFrom 分页；outline 用于快速浏览，detail 用于深入抽查单条消息。sessionId 省略时读取当前对话。',
    inputSchema: z.object({
        sessionId: z.string().optional().describe('要读取的会话 ID；省略时读取当前对话'),
        from: z.number().optional().describe('起始消息序号（0-based，默认 0）'),
        limit: z.number().optional().describe('返回消息条数；outline 默认 6，detail 默认 1'),
        detail: z.enum(['outline', 'detail']).optional().describe('outline=精简浏览，detail=单条深入'),
        includeReasoning: z.boolean().optional().describe('是否包含推理内容，默认 true'),
        includeToolResults: z.boolean().optional().describe('是否包含工具调用/结果，默认 true'),
        includeActivity: z.boolean().optional().describe('是否包含中间步骤文本，默认 true'),
    }),
    readOnly: true,
    scope: 'any',
    create: () => async (
        params: {
            sessionId?: string
            from?: number
            limit?: number
            detail?: 'outline' | 'detail'
            includeReasoning?: boolean
            includeToolResults?: boolean
            includeActivity?: boolean
        },
        _callId?: string,
        context?: ToolExecutionContext,
    ) => {
        const sessionId = targetSessionId(params ?? {}, context)
        if (!sessionId) return { success: false, error: 'sessionId 不能为空' }
        try {
            const session = await getSessionClient().getChatSession(sessionId, true)
            if (!session) return { success: false, error: '会话不存在，或无权限读取' }
            const messages = readAuditMessages(session)
            const detail = params?.detail === 'detail' ? 'detail' : 'outline'
            const from = clampInt(params?.from, 0, 0, Math.max(0, messages.length))
            const limit = clampInt(params?.limit, detail === 'detail' ? 1 : 6, 1, detail === 'detail' ? 3 : 20)
            const options = {
                includeReasoning: params?.includeReasoning !== false,
                includeToolResults: params?.includeToolResults !== false,
                includeActivity: params?.includeActivity !== false,
            }
            const items: Array<Record<string, unknown>> = []
            let used = 0
            let next = from
            while (next < messages.length && items.length < limit) {
                const item = buildAuditMessage(messages[next], next, detail, options)
                const size = JSON.stringify(item).length
                if (items.length > 0 && used + size > READ_BUDGET_CHARS) break
                items.push(item)
                used += size
                next++
            }
            const summary = summarizeAuditSession(session)
            return {
                success: true,
                session: summary,
                detail,
                from,
                nextFrom: next,
                hasMore: next < messages.length,
                totalMessages: messages.length,
                messages: items,
                note: summary.messageCount === 0
                    ? '该会话目前没有可读取的投影消息。'
                    : '这是 UI 投影，已隐藏系统提示词/注入上下文；工具状态与用量仅在有记录时可见。',
            }
        } catch (error) {
            return {
                success: false,
                error: '读取会话失败: ' + (error instanceof Error ? error.message : '未知错误'),
            }
        }
    },
}

const searchTool: AgentToolImplementation = {
    name: 'searchAgentSession',
    description: '在某个 Agent 会话中按关键词搜索消息正文、推理、中间步骤、工具参数和结果，返回命中消息序号与片段。用于在长会话中定位证据，再配合 readAgentSession 深入查看。',
    inputSchema: z.object({
        sessionId: z.string().optional().describe('要搜索的会话 ID；省略时搜索当前对话'),
        query: z.string().describe('要搜索的关键词（不区分大小写，按字面匹配）'),
        limit: z.number().optional().describe('最多返回多少条命中，默认 20，最大 50'),
    }),
    readOnly: true,
    scope: 'any',
    create: () => async (
        params: { sessionId?: string; query?: string; limit?: number },
        _callId?: string,
        context?: ToolExecutionContext,
    ) => {
        const sessionId = targetSessionId(params ?? {}, context)
        if (!sessionId) return { success: false, error: 'sessionId 不能为空' }
        const query = typeof params?.query === 'string' ? params.query.trim() : ''
        if (!query) return { success: false, error: 'query 不能为空' }
        try {
            const session = await getSessionClient().getChatSession(sessionId, true)
            if (!session) return { success: false, error: '会话不存在，或无权限读取' }
            const messages = readAuditMessages(session)
            const limit = clampInt(params?.limit, 20, 1, 50)
            const matches: Array<Record<string, unknown>> = []
            let used = 0
            // Scan in bulk, then keep the prefix that fits the tool-result budget.
            const all = searchAuditMessages(messages, query, limit)
            for (const match of all) {
                const size = JSON.stringify(match).length
                if (matches.length > 0 && used + size > SEARCH_BUDGET_CHARS) break
                matches.push(match)
                used += size
            }
            return {
                success: true,
                session: summarizeAuditSession(session),
                query,
                totalMatches: all.length,
                returned: matches.length,
                truncated: matches.length < all.length,
                matches,
            }
        } catch (error) {
            return {
                success: false,
                error: '搜索会话失败: ' + (error instanceof Error ? error.message : '未知错误'),
            }
        }
    },
}

export function createSessionAuditTools(): AgentToolImplementation[] {
    return [listTool, readTool, searchTool]
}
