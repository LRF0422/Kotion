/**
 * Engine-native tools: the small set of backend tools whose whole job is run
 * state. They used to execute inside the Java loop; they now execute inside the
 * client engine, which is why they never park the run.
 *
 * This is deliberately not a general tool runtime: editor/plugin tools still go
 * through the UI executor + `tool.requested`/`resume`, because they need a live
 * editor, approvals and permissions. These four only touch `AgentRunState` (and
 * one server-side index), so routing them through the UI would add a round trip
 * and a window where the run is parked for no reason.
 */

import type { AgentToolSpec, AgentTodoItem } from '../../agent/types'
import { parseToolArgs } from '../../agent/types'
import type { AgentRunState } from './state'

export const NATIVE_TOOL_NAMES = [
    'update_todos',
    'get_scratchpad',
    'update_scratchpad',
    'get_run_state',
    'remember',
    'recall_memory',
    'forget_memory',
    'web_search',
    'web_fetch',
    'present_plan',
    'delegate',
    'wait_for_children',
    'team_spawn',
    'team_publish',
    'team_inbox',
] as const
export type NativeToolName = (typeof NATIVE_TOOL_NAMES)[number]

/**
 * Run-state tools are part of the loop's own bookkeeping and stay available in
 * `state` policy. Capability tools (web/memory/delegate/team) are withheld.
 * Team tools are never added by {@link withNativeTools}; a team-bound run adds
 * them through {@link withTeamTools}.
 */
export const STATE_NATIVE_TOOL_NAMES: ReadonlySet<string> = new Set([
    'update_todos',
    'get_scratchpad',
    'update_scratchpad',
    'get_run_state',
    'present_plan',
])
const TEAM_NATIVE_TOOL_NAMES: ReadonlySet<string> = new Set([
    'team_spawn',
    'team_publish',
    'team_inbox',
])

export const NATIVE_TOOL_SPECS: AgentToolSpec[] = [
    {
        name: 'update_todos',
        description:
            '维护当前任务清单（整表覆盖）。任务 3 步以上或用户一次列了多项要求时使用；' +
            '每开始一项标 in_progress，每完成一项立刻改成 completed 并重发整份清单。',
        inputSchema: {
            type: 'object',
            properties: {
                items: {
                    type: 'array',
                    description: '整份任务清单（覆盖式），最多 30 条',
                    items: {
                        type: 'object',
                        properties: {
                            id: { type: 'string', description: '稳定 id，省略时自动生成 t1/t2…' },
                            title: { type: 'string', description: '面向用户的任务描述' },
                            status: { type: 'string', enum: ['pending', 'in_progress', 'completed'] },
                        },
                        required: ['title', 'status'],
                    },
                },
            },
            required: ['items'],
        },
        kind: 'backend',
        readOnly: true,
        source: 'builtin',
    },
    {
        name: 'get_scratchpad',
        description: '读取工作记忆草稿（长任务的细节笔记，不面向用户）。草稿每轮已自动附在上下文中，通常不需要调用本工具。',
        inputSchema: { type: 'object', properties: {} },
        kind: 'backend',
        readOnly: true,
        source: 'builtin',
    },
    {
        name: 'update_scratchpad',
        description: '写工作记忆草稿：mode=replace 覆盖（推荐，把整份笔记收敛成当前有效的内容），mode=append 追加。' +
            '每轮会自动附在上下文中；只记当前有效的事实/约定/进度，不要把重复的阶段总结追加进去。' +
            '超过 20000 字符时最早的笔记会被丢弃，结果里的 truncated 会标明。',
        inputSchema: {
            type: 'object',
            properties: {
                mode: { type: 'string', enum: ['replace', 'append'] },
                content: { type: 'string' },
            },
            required: ['content'],
        },
        kind: 'backend',
        readOnly: false,
        source: 'builtin',
    },
    {
        name: 'get_run_state',
        description: '读取当前 run 的状态：runId、步数、草稿与任务清单。',
        inputSchema: { type: 'object', properties: {} },
        kind: 'backend',
        readOnly: true,
        source: 'builtin',
    },
    {
        name: 'remember',
        description: '写入一条长期记忆（跨会话）。只记用户明确表达的偏好/事实/结论，不要记闲聊。',
        inputSchema: {
            type: 'object',
            properties: {
                content: { type: 'string' },
                type: { type: 'string', enum: ['fact', 'preference', 'note'] },
                importance: { type: 'number', description: '0-100，默认 50' },
                tags: { type: 'array', items: { type: 'string' } },
            },
            required: ['content'],
        },
        kind: 'backend',
        readOnly: false,
        source: 'builtin',
    },
    {
        name: 'recall_memory',
        description: '按关键词检索长期记忆。scope=* 表示跨所有作用域。',
        inputSchema: {
            type: 'object',
            properties: {
                query: { type: 'string' },
                tags: { type: 'array', items: { type: 'string' } },
                limit: { type: 'number', description: '默认 5，最大 50' },
            },
        },
        kind: 'backend',
        readOnly: true,
        source: 'builtin',
    },
    {
        name: 'team_spawn',
        description: '团队成员：创建一个成员并派一个自包含任务，立即返回 subRunId。',
        inputSchema: {
            type: 'object',
            properties: {
                role: { type: 'string', description: 'researcher|coder|reviewer|custom' },
                name: { type: 'string' },
                task: { type: 'string' },
                maxSteps: { type: 'number' },
            },
            required: ['task'],
        },
        kind: 'backend',
        readOnly: false,
        source: 'builtin',
    },
    {
        name: 'team_publish',
        description: '向团队总线发布消息（to=coordinator|*|成员名/ID）。',
        inputSchema: {
            type: 'object',
            properties: {
                to: { type: 'string' },
                type: { type: 'string' },
                payload: {},
                key: { type: 'string' },
            },
            required: ['to'],
        },
        kind: 'backend',
        readOnly: false,
        source: 'builtin',
    },
    {
        name: 'team_inbox',
        description: '读取团队总线里发给当前成员的消息（按 id 游标）。',
        inputSchema: {
            type: 'object',
            properties: { sinceId: { type: 'number' }, limit: { type: 'number' } },
        },
        kind: 'backend',
        readOnly: true,
        source: 'builtin',
    },
    {
        name: 'delegate',
        description:
            '把一个可独立完成的子任务交给子 agent 后台并行执行，立即返回 subRunId；' +
            '需要结果时用 wait_for_children。子 agent 看不到当前对话，任务描述要自包含。',
        inputSchema: {
            type: 'object',
            properties: {
                task: { type: 'string', description: '自包含的任务描述（含必要背景与验收标准）' },
                name: {
                    type: 'string',
                    description: '可选：子 agent 名称（会话标题/导航里显示，例如 reviewer）',
                },
                systemPrompt: { type: 'string', description: '可选：子 agent 的角色/规则覆盖' },
                maxSteps: { type: 'number' },
                timeoutSec: { type: 'number' },
            },
            required: ['task'],
        },
        kind: 'backend',
        readOnly: false,
        source: 'builtin',
    },
    {
        name: 'wait_for_children',
        description: '等待子 agent 完成并取回结果；不传 subRunIds 表示等待全部在飞子 run。',
        inputSchema: {
            type: 'object',
            properties: {
                subRunIds: { type: 'array', items: { type: 'string' } },
                timeoutSec: { type: 'number' },
            },
        },
        kind: 'backend',
        readOnly: true,
        source: 'builtin',
    },
    {
        name: 'present_plan',
        description: 'plan 模式下提交计划并等待用户批准；批准前不能调用写工具。',
        inputSchema: {
            type: 'object',
            properties: { plan: { type: 'string', description: '计划全文' } },
            required: ['plan'],
        },
        kind: 'backend',
        readOnly: true,
        source: 'builtin',
    },
    {
        name: 'web_search',
        description: '联网搜索（服务端出网，无状态）。返回 title/url/content 列表。',
        inputSchema: {
            type: 'object',
            properties: {
                query: { type: 'string' },
                maxResults: { type: 'number', description: '1-20，默认 5' },
            },
            required: ['query'],
        },
        kind: 'backend',
        readOnly: true,
        source: 'builtin',
    },
    {
        name: 'web_fetch',
        description: '抓取一个 http(s) 页面并返回纯文本（服务端出网，无状态）。',
        inputSchema: {
            type: 'object',
            properties: { url: { type: 'string' } },
            required: ['url'],
        },
        kind: 'backend',
        readOnly: true,
        source: 'builtin',
    },
    {
        name: 'forget_memory',
        description: '删除一条自己写入的长期记忆（需要 memoryId）。',
        inputSchema: {
            type: 'object',
            properties: { memoryId: { type: 'string' } },
            required: ['memoryId'],
        },
        kind: 'backend',
        readOnly: false,
        source: 'builtin',
    },
]

const NATIVE_SET: ReadonlySet<string> = new Set(NATIVE_TOOL_NAMES)

export function isNativeTool(name: string): boolean {
    return NATIVE_SET.has(name)
}

/**
 * Append the native specs a client run should advertise (dedup by name).
 * Team tools are only ever added by {@link withTeamTools} for a team-bound run.
 */
export function withNativeTools(
    tools: AgentToolSpec[] | undefined,
    policy: 'all' | 'state' | 'none' = 'all',
): AgentToolSpec[] {
    // A delegated child inherits its parent's catalog, which may contain team
    // tools. Team tools are only valid for a team-bound run, so strip them
    // first; `withTeamTools` re-adds them for that case.
    const result = (tools ?? []).filter(tool => !TEAM_NATIVE_TOOL_NAMES.has(tool.name))
    if (policy === 'none') return result
    const names = new Set(result.map(tool => tool.name))
    for (const spec of NATIVE_TOOL_SPECS) {
        if (TEAM_NATIVE_TOOL_NAMES.has(spec.name)) continue
        if (policy === 'state' && !STATE_NATIVE_TOOL_NAMES.has(spec.name)) continue
        if (!names.has(spec.name)) result.push(spec)
    }
    return result
}

export interface AgentTeamPort {
    call(runId: string, tool: string, args: Record<string, unknown>): Promise<unknown>
}

export interface AgentSubAgentPort {
    spawn(
        input: {
            task: string
            name?: string
            systemPrompt?: string
            maxSteps?: number
            /** Parent had already observed untrusted content; the child inherits the gate. */
            untrusted?: boolean
        },
        parent: { runId: string; conversationId: string; spaceId?: string; pageId?: string }
    ): Promise<{ subRunId: string }>
    wait(
        subRunIds: string[],
        timeoutMs?: number
    ): Promise<Array<{ subRunId: string; status: string; text?: string }>>
    /**
     * Stop these children. Optional for scripted ports, but a real host must
     * implement it: a delegated child that keeps editing after its parent was
     * cancelled is the parent's work still running under another id.
     */
    cancel?(subRunIds: string[]): Promise<void>
}

export interface AgentWebPort {
    search(input: { query: string; maxResults?: number }): Promise<unknown>
    fetch(url: string): Promise<unknown>
}

export interface AgentMemoryPort {
    remember(input: {
        content: string
        type?: 'fact' | 'preference' | 'note'
        importance?: number
        tags?: string[]
    }): Promise<unknown>
    recall(query: { query?: string; tags?: string[]; limit?: number }): Promise<unknown>
    forget(memoryId: string): Promise<void>
}

/** Team tools are only advertised to a run bound to a resident team. */
export function withTeamTools(tools: AgentToolSpec[] | undefined): AgentToolSpec[] {
    const result = (tools ?? []).slice()
    const names = new Set(result.map(tool => tool.name))
    for (const spec of NATIVE_TOOL_SPECS) {
        if (spec.name === 'team_spawn' || spec.name === 'team_publish' || spec.name === 'team_inbox') {
            if (!names.has(spec.name)) result.push(spec)
        }
    }
    return result
}

export interface NativeToolContext {
    runId: string
    step: number
    mode: 'execute' | 'plan'
    state: AgentRunState
    /** Long-term memory lives on the server; the host injects the API seam. */
    memory?: AgentMemoryPort
    /** Stateless egress (search/fetch); no run state on the server side. */
    web?: AgentWebPort
    /** Resident-team tools for this run. */
    team?: AgentTeamPort
    /** Child run orchestration (delegate / wait_for_children). */
    subAgents?: AgentSubAgentPort
}

export interface NativeToolResult {
    ok: boolean
    result?: unknown
    error?: string
}

const MAX_TODOS = 30
const MAX_TITLE = 300
const MAX_SCRATCHPAD = 20_000

/**
 * Execute one native call. Pure with respect to IO: it mutates `state` and
 * returns the payload the model sees; the engine owns events/checkpoints.
 */
export async function executeNativeTool(
    name: string,
    argsJson: string,
    context: NativeToolContext
): Promise<NativeToolResult> {
    const args = parseToolArgs(argsJson)
    if (name === 'remember' || name === 'recall_memory' || name === 'forget_memory') {
        return executeMemoryTool(name, args, context)
    }
    if (name === 'web_search' || name === 'web_fetch') {
        return executeWebTool(name, args, context)
    }
    if (name === 'team_spawn' || name === 'team_publish' || name === 'team_inbox') {
        return executeTeamTool(name, args, context)
    }
    switch (name) {
        case 'update_todos':
            return updateTodos(args, context.state)
        case 'get_scratchpad':
            return { ok: true, result: { scratchpad: context.state.scratchpad } }
        case 'update_scratchpad':
            return updateScratchpad(args, context.state)
        case 'get_run_state':
            return {
                ok: true,
                result: {
                    runId: context.runId,
                    step: context.step,
                    mode: context.mode,
                    scratchpad: context.state.scratchpad,
                    todos: context.state.todos,
                },
            }
        default:
            return { ok: false, error: '未知的内置工具：' + name }
    }
}

async function executeTeamTool(
    name: string,
    args: Record<string, any>,
    context: NativeToolContext
): Promise<NativeToolResult> {
    if (!context.team) {
        return { ok: false, error: '当前 run 不属于团队，团队工具不可用' }
    }
    try {
        return { ok: true, result: await context.team.call(context.runId, name, args) }
    } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
}

async function executeWebTool(
    name: string,
    args: Record<string, any>,
    context: NativeToolContext
): Promise<NativeToolResult> {
    if (!context.web) {
        return { ok: false, error: '联网能力在当前客户端不可用' }
    }
    try {
        if (name === 'web_search') {
            const query = String(args.query ?? '').trim()
            if (!query) return { ok: false, error: 'web_search 需要 query' }
            const maxResults = typeof args.maxResults === 'number' ? args.maxResults : undefined
            return { ok: true, result: await context.web.search({ query, maxResults }) }
        }
        const url = String(args.url ?? '').trim()
        if (!url) return { ok: false, error: 'web_fetch 需要 url' }
        return { ok: true, result: await context.web.fetch(url) }
    } catch (error) {
        return { ok: false, error: explainWebToolError(name, error) }
    }
}

/**
 * Turn a backend egress error into something the user can act on. The tool
 * still fails (never a fake empty result), but the card and the model get a
 * concrete next step instead of `WEB_SEARCH_NOT_CONFIGURED: ...`.
 */
function explainWebToolError(name: string, error: unknown): string {
    const raw = error instanceof Error ? error.message : String(error)
    if (/WEB_SEARCH_NOT_CONFIGURED/i.test(raw)) {
        return '联网搜索未配置：管理员需要在服务端设置 agent.skill.web-search.api-key。可以先用 web_fetch 打开已知网址，或直接说明无法联网检索。'
    }
    if (/WEB_SEARCH_DISABLED/i.test(raw)) {
        return '联网搜索已被服务端关闭（agent.skill.web-search.enabled=false），请改用 web_fetch 或直接回答。'
    }
    if (/WEB_SEARCH_QUERY_REQUIRED/i.test(raw)) {
        return 'web_search 需要 query 参数。'
    }
    if (/timeout|timed out/i.test(raw)) {
        return `${name} 超时，请缩小检索范围或稍后重试。`
    }
    if (name === 'web_fetch' && /WEB_FETCH_(URL_REQUIRED|BLOCKED|FAILED)/i.test(raw)) {
        return `网页抓取失败：${raw.replace(/^WEB_FETCH_[A-Z_]+:\s*/, '')}`
    }
    return raw
}

async function executeMemoryTool(
    name: string,
    args: Record<string, any>,
    context: NativeToolContext
): Promise<NativeToolResult> {
    if (!context.memory) {
        return { ok: false, error: '长期记忆服务在当前客户端不可用' }
    }
    try {
        if (name === 'remember') {
            const content = String(args.content ?? '').trim()
            if (!content) return { ok: false, error: 'remember 需要 content' }
            const importance = typeof args.importance === 'number'
                ? Math.max(0, Math.min(100, Math.round(args.importance)))
                : undefined
            const result = await context.memory.remember({
                content,
                type: args.type === 'fact' || args.type === 'preference' ? args.type : 'note',
                importance,
                tags: Array.isArray(args.tags) ? args.tags.map(String) : undefined,
            })
            return { ok: true, result }
        }
        if (name === 'recall_memory') {
            const limit = typeof args.limit === 'number' ? Math.max(1, Math.min(50, Math.round(args.limit))) : 5
            const result = await context.memory.recall({
                query: typeof args.query === 'string' ? args.query : undefined,
                tags: Array.isArray(args.tags) ? args.tags.map(String) : undefined,
                limit,
            })
            return { ok: true, result }
        }
        const memoryId = String(args.memoryId ?? '').trim()
        if (!memoryId) return { ok: false, error: 'forget_memory 需要 memoryId' }
        await context.memory.forget(memoryId)
        return { ok: true, result: { memoryId, forgotten: true } }
    } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
}

function updateTodos(args: Record<string, any>, state: AgentRunState): NativeToolResult {
    const raw = Array.isArray(args.items) ? args.items : null
    if (!raw) return { ok: false, error: 'update_todos 需要 items 数组' }
    const items: AgentTodoItem[] = []
    const used = new Set<string>()
    for (let index = 0; index < raw.length && items.length < MAX_TODOS; index++) {
        const entry = raw[index]
        if (!entry || typeof entry !== 'object') continue
        const title = String(entry.title ?? '').trim()
        if (!title) continue
        const base = String(entry.id ?? '').trim() || 't' + (index + 1)
        let id = base
        let suffix = 1
        while (used.has(id)) {
            suffix++
            id = base + '-' + suffix
        }
        used.add(id)
        items.push({
            id,
            title: title.length > MAX_TITLE ? title.slice(0, MAX_TITLE) : title,
            status: normalizeTodoStatus(entry.status),
        })
    }
    const changed = JSON.stringify(items) !== JSON.stringify(state.todos)
    state.todos = items
    return { ok: true, result: { items, count: items.length, changed } }
}

function updateScratchpad(args: Record<string, any>, state: AgentRunState): NativeToolResult {
    const content = String(args.content ?? '')
    if (!content) return { ok: false, error: 'update_scratchpad 需要 content' }
    const mode = args.mode === 'append' ? 'append' : 'replace'
    const next = mode === 'append'
        ? (state.scratchpad ? state.scratchpad + '\n' : '') + content
        : content
    state.scratchpad = next.length > MAX_SCRATCHPAD ? next.slice(next.length - MAX_SCRATCHPAD) : next
    return {
        ok: true,
        result: {
            mode,
            length: state.scratchpad.length,
            maxLength: MAX_SCRATCHPAD,
            truncated: next.length > MAX_SCRATCHPAD,
        },
    }
}

function normalizeTodoStatus(value: unknown): AgentTodoItem['status'] {
    const text = String(value ?? '').trim().toLowerCase()
    if (text === 'completed' || text === 'done' || text === 'complete' || text === 'finished') return 'completed'
    if (text === 'in_progress' || text === 'inprogress' || text === 'running'
        || text === 'active' || text === 'doing') return 'in_progress'
    return 'pending'
}
