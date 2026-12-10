/**
 * Host implementation of the plugin Agent runtime.
 *
 * This is the **P0 slice** from `docs/AGENT_MULTI_AGENT_RUNTIME_PLAN.md`:
 * - a plugin can call its own (and read-only host) capabilities directly, with
 *   no LLM and no token spend;
 * - a plugin can start a scoped, headless agent run over the same least-
 *   privilege catalog and await/stream its answer.
 *
 * It deliberately does not depend on React or on the visible chat surface. The
 * run is driven by `HostedAgentClient` (`host=client`), so it survives a
 * conversation switch by construction; the UI work is attaching an approval /
 * attention surface later.
 *
 * Boundaries kept on purpose for this slice:
 * - only the default agent (multi-agent identity is a later phase);
 * - no document target, so page-scoped tools are not offered;
 * - `delegate` / child runs are refused: a plugin run has no sub-run tool
 *   executor, and silently hanging on a child would be worse than an error;
 * - mutating calls are denied by default; a caller that passes
 *   `approval: 'require'` must have a surface able to answer, otherwise the
 *   call fails closed.
 */

import {
    AgentClient,
    PluginAgentPolicyError,
    TERMINAL_EVENT_TYPES,
    buildPluginAgentContextNote,
    buildPluginAgentToolSpecs,
    capabilityNeedsApproval,
    createConfiguredAgentClient,
    normalizeAgentScopes,
    normalizePluginAgentRunInput,
    parseToolArgs,
    selectPluginAgentTools,
    toolApprovals,
    type AgentEvent,
    type AgentToolContext,
    type CreateRunInput,
    type PendingToolApproval,
    type PluginAgentAnswer,
    type PluginAgentApproval,
    type PluginAgentApprovalDecision,
    type PluginAgentApprovals,
    type PluginAgentCapability,
    type PluginAgentDescriptor,
    type PluginAgentInvokeOptions,
    type PluginAgentRunHandle,
    type PluginAgentRunInput,
    type PluginAgentRuntime,
    type PluginAgentToolResult,
    type ResolvedAgentCapabilities,
    type ResolvedAgentScope,
    type RuntimeCapabilityLike,
    type ToolApprovalDecision,
    type ToolApprovalRequest,
    type AgentRuntimeService,
} from '@kn/common'

const DEFAULT_AGENT: PluginAgentDescriptor = {
    id: 'default',
    name: '主 Agent',
    description: '当前用户的默认 Agent；插件发起的运行默认使用它。',
    source: 'system',
    isDefault: true,
}

const DEFAULT_DIRECT_TIMEOUT_MS = 90_000
const DEFAULT_RUN_TOOL_TIMEOUT_MS = 180_000
const DEFAULT_APPROVAL_TIMEOUT_MS = 120_000
const MAX_EVENTS_BUFFERED = 4_000

export interface AgentRuntimeServiceOptions {
    /**
     * The host's plugin manager. Only the two capabilities the runtime needs
     * are required, so tests can pass a small fake.
     */
    pluginManager: {
        resolveAgentCapabilities(scope?: ResolvedAgentScope): ResolvedAgentCapabilities
        readonly serviceRegistry: { get(name: string): unknown }
    }
    /** Defaults to the configured hosted client (throws when unavailable). */
    createClient?: () => AgentClient | null
    /** Defaults to the host's default agent. */
    defaultAgent?: PluginAgentDescriptor
    maxConcurrentRunsPerPlugin?: number
    /**
     * Plugin keys whose read-only tools are shared with every plugin. Defaults
     * to the host pack (`@kn/plugin-main`). Pass an empty array to share none.
     */
    hostPluginKeys?: readonly string[]
    newId?: () => string
}

export function createAgentRuntimeService(options: AgentRuntimeServiceOptions): AgentRuntimeService {
    const defaultAgent = options.defaultAgent ?? DEFAULT_AGENT
    const maxConcurrent = Math.max(1, options.maxConcurrentRunsPerPlugin ?? 2)
    const newId = options.newId ?? randomId

    const getClient = (): AgentClient => {
        const created = options.createClient
            ? options.createClient()
            : createConfiguredAgentClient()
        if (!created) {
            throw new Error(
                'Plugin agent runtime is unavailable: the client-hosted agent runtime has not been registered',
            )
        }
        return created
    }

    return {
        forPlugin(pluginKey: string): PluginAgentRuntime {
            const owner = typeof pluginKey === 'string' ? pluginKey.trim() : ''
            if (!owner) throw new PluginAgentPolicyError('INVALID_PLUGIN_KEY', '插件 key 不能为空')

            const client = (): AgentClient => getClient()

            const resolveTools = (): RuntimeCapabilityLike[] => {
                const capabilities = options.pluginManager.resolveAgentCapabilities('workspace')
                return selectPluginAgentTools(
                    capabilities.tools as RuntimeCapabilityLike[],
                    owner,
                    'own+readonly',
                    { hostPluginKeys: options.hostPluginKeys },
                )
            }

            const resolveForRun = (policy: PluginAgentRunInput['tools']): RuntimeCapabilityLike[] => {
                const capabilities = options.pluginManager.resolveAgentCapabilities('workspace')
                return selectPluginAgentTools(
                    capabilities.tools as RuntimeCapabilityLike[],
                    owner,
                    policy ?? 'own+readonly',
                    { hostPluginKeys: options.hostPluginKeys },
                )
            }

            const listCapabilities = (): PluginAgentCapability[] =>
                resolveTools().map(tool => ({
                    name: tool.name,
                    description: tool.description,
                    readOnly: tool.readOnly === true,
                    scope: normalizeAgentScopes(tool.scope),
                    pluginKey: tool.pluginKey,
                }))

            const invoke = async (
                name: string,
                args: unknown,
                invokeOptions: PluginAgentInvokeOptions = {},
            ): Promise<PluginAgentToolResult> => {
                const toolName = typeof name === 'string' ? name.trim() : ''
                if (!toolName) {
                    return { ok: false, error: '工具名不能为空' }
                }
                const tool = resolveTools().find(candidate => candidate.name === toolName)
                if (!tool) {
                    return {
                        ok: false,
                        error:
                            'TOOL_NOT_FOUND: 这个插件不能直接调用 "' + toolName +
                            '"（不在其 workspace 目录，或不是只读工具）',
                    }
                }
                const needsApproval = capabilityNeedsApproval(tool)
                if (needsApproval && invokeOptions.approval !== 'require') {
                    return {
                        ok: false,
                        error:
                            'APPROVAL_REQUIRED: "' + toolName +
                            '" 会修改数据；需要用户批准时传 approval: "require"',
                    }
                }
                if (invokeOptions.signal?.aborted) {
                    return { ok: false, error: '操作已取消' }
                }
                const callId = 'plugin-invoke:' + owner + ':' + newId()
                const approvalScope = 'plugin-invoke:' + owner + ':' + callId
                let decision: ToolApprovalDecision | null = null
                if (needsApproval) {
                    decision = await requestApproval(callId, tool, owner, approvalScope, args)
                    if (!decision.allowed) {
                        return {
                            ok: false,
                            error: '审批被拒绝：' + (decision.reason || '用户未批准该操作'),
                        }
                    }
                }
                const context = buildToolContext({
                    signal: invokeOptions.signal,
                    serviceRegistry: options.pluginManager.serviceRegistry,
                    requestApproval: () => Promise.resolve(
                        decision ?? { allowed: false, reason: '该调用没有申请审批' },
                    ),
                })
                try {
                    return await executeTool(
                        tool,
                        context,
                        args,
                        callId,
                        null,
                        invokeOptions.timeoutMs ?? DEFAULT_DIRECT_TIMEOUT_MS,
                    )
                } finally {
                    // The approval promise is scoped by callId; a late decision
                    // after a timeout must not linger in the registry. The scope
                    // is per-call so finishing one never cancels a concurrent one.
                    toolApprovals.cancelScope(approvalScope, '调用已结束，审批自动拒绝')
                }
            }

            const run = async (input: PluginAgentRunInput): Promise<PluginAgentRunHandle> => {
                const normalized = normalizePluginAgentRunInput(input)
                if (normalized.agentId && normalized.agentId !== defaultAgent.id) {
                    throw new PluginAgentPolicyError(
                        'AGENT_NOT_FOUND',
                        '当前只支持默认 Agent（' + defaultAgent.id + '）；多 Agent 身份在下一阶段接入',
                    )
                }
                const tools = resolveForRun(normalized.tools)
                const specs = buildPluginAgentToolSpecs(tools)
                if (normalized.conversationId) {
                    // A plugin continuing an existing conversation must not
                    // silently cancel the user's in-flight turn (the server's
                    // default create policy is cancelActive=true) and must not
                    // create a second active root run in one thread.
                    const thread = await client().getThread(normalized.conversationId).catch(() => null)
                    if (thread?.activeRunId) {
                        throw new PluginAgentPolicyError(
                            'CONVERSATION_BUSY',
                            '该会话还有正在进行的运行；等它结束，或换一个新的 conversationId',
                        )
                    }
                }
                const conversationId = normalized.conversationId
                    ?? ('plugin-' + sanitizeSegment(owner, 40) + '-' + newId())
                const createInput: CreateRunInput = {
                    conversationId,
                    messages: [{ role: 'user', content: normalized.prompt }],
                    tools: specs,
                    contextNote: buildPluginAgentContextNote({
                        pluginKey: owner,
                        instructions: normalized.instructions,
                        context: normalized.context,
                    }),
                    maxSteps: normalized.maxSteps,
                    model: normalized.model,
                    mode: 'execute',
                }
                const driver = new PluginRunDriver({
                    client: client(),
                    pluginKey: owner,
                    conversationId,
                    tools,
                    createInput,
                    signal: normalized.signal,
                    serviceRegistry: options.pluginManager.serviceRegistry,
                    maxConcurrent,
                    approval: normalized.approval === 'require' ? 'require' : 'deny',
                })
                return driver.start()
            }

            return {
                pluginKey: owner,
                async listAgents() {
                    return [defaultAgent]
                },
                capabilities: {
                    async list() {
                        return listCapabilities()
                    },
                    invoke,
                },
                approvals: {
                    list: () => listPluginApprovals(owner),
                    subscribe: listener => toolApprovals.subscribe(listener),
                    decide: (callId, decision) => decidePluginApproval(callId, owner, decision),
                },
                run,
                async ask(input: PluginAgentRunInput): Promise<PluginAgentAnswer> {
                    const handle = await run(input)
                    return handle.result
                },
            }
        },
    }
}

// ============================================================================
// Run driver
// ============================================================================

interface PluginRunDriverOptions {
    client: AgentClient
    pluginKey: string
    conversationId: string
    tools: RuntimeCapabilityLike[]
    createInput: CreateRunInput
    signal?: AbortSignal
    serviceRegistry: { get(name: string): unknown }
    maxConcurrent: number
    approval: 'deny' | 'require'
}

class PluginRunDriver {
    private readonly client: AgentClient
    private readonly pluginKey: string
    private conversationId: string
    private readonly tools: Map<string, RuntimeCapabilityLike>
    private readonly createInput: CreateRunInput
    private readonly signal?: AbortSignal
    private readonly serviceRegistry: { get(name: string): unknown }
    private readonly maxConcurrent: number
    private readonly approval: 'deny' | 'require'

    private runId = ''
    private lastSeq = 0
    private text = ''
    private settled = false
    private readonly executed = new Set<string>()
    private readonly queue = new AsyncEventQueue<AgentEvent>(MAX_EVENTS_BUFFERED)
    private resolveResult!: (answer: PluginAgentAnswer) => void
    private readonly result: Promise<PluginAgentAnswer>

    constructor(options: PluginRunDriverOptions) {
        this.client = options.client
        this.pluginKey = options.pluginKey
        this.conversationId = options.conversationId
        this.tools = new Map(options.tools.map(tool => [tool.name, tool]))
        this.createInput = options.createInput
        this.signal = options.signal
        this.serviceRegistry = options.serviceRegistry
        this.maxConcurrent = options.maxConcurrent
        this.approval = options.approval
        this.result = new Promise<PluginAgentAnswer>(resolve => {
            this.resolveResult = resolve
        })
    }

    async start(): Promise<PluginAgentRunHandle> {
        const active = activeRuns.get(this.pluginKey) ?? new Set<string>()
        if (active.size >= this.maxConcurrent) {
            throw new PluginAgentPolicyError(
                'TOO_MANY_RUNS',
                '插件同时运行的 Agent 数已达上限（' + this.maxConcurrent + '），等当前运行结束后再试',
            )
        }
        // Reserve before the network round-trip: two panels asking at the same
        // moment must not both pass the check and then double the quota.
        const reservation = 'pending:' + randomId()
        active.add(reservation)
        activeRuns.set(this.pluginKey, active)
        try {
            const run = await this.client.createRun(this.createInput)
            this.runId = run.runId
            this.conversationId = run.conversationId
            active.delete(reservation)
            active.add(this.runId)
        } catch (error) {
            active.delete(reservation)
            if (active.size === 0) activeRuns.delete(this.pluginKey)
            throw error
        }
        void this.drive()
        return {
            runId: this.runId,
            conversationId: this.conversationId,
            events: this.queue,
            result: this.result,
            cancel: (reason?: string) => this.cancel(reason),
            steer: (message: string) => this.steer(message),
        }
    }

    private async drive(): Promise<void> {
        try {
            const stream = this.client.streamEvents(this.runId, 0, this.signal)
            for await (const event of stream) {
                if (event.seq <= this.lastSeq) continue
                this.lastSeq = event.seq
                this.observe(event)
                this.queue.push(event)

                if (event.type === 'sub.spawned') {
                    await this.fail(
                        'PLUGIN_AGENT_DELEGATION_UNSUPPORTED',
                        '插件发起的运行不支持 delegate / 子 agent；请直接完成任务',
                    )
                    return
                }
                if (event.type === 'run.suspended') {
                    if (event.reason === 'waiting_tools') {
                        await this.servePendingTools()
                        continue
                    }
                    if (event.reason === 'children') {
                        // The host's run manager drives children itself; the parent
                        // resumes when they settle. Nothing to do here.
                        continue
                    }
                    await this.fail(
                        'PLUGIN_AGENT_SUSPENDED_UNSUPPORTED',
                        '插件发起的运行停在 ' + event.reason + '；该模式没有可用的交互界面',
                    )
                    return
                }
                if (TERMINAL_EVENT_TYPES.has(event.type)) {
                    await this.finish(event)
                    return
                }
            }
            await this.fail('PLUGIN_AGENT_STREAM_ENDED', '运行事件流结束，但没有收到终态事件')
        } catch (error) {
            if (this.settled) return
            const message = error instanceof Error ? error.message : String(error)
            await this.fail('PLUGIN_AGENT_RUN_FAILED', message)
        }
    }

    private observe(event: AgentEvent): void {
        switch (event.type) {
            case 'step.started':
                // The answer is the last step's text; earlier steps are working
                // notes and must not be glued onto the final answer.
                this.text = ''
                break
            case 'text.delta':
                this.text += event.content
                break
            default:
                break
        }
    }

    private async servePendingTools(): Promise<void> {
        const view = await this.client.getRun(this.runId)
        const pending = view.pendingTools.filter(call => !this.executed.has(call.callId))
        if (pending.length === 0) return
        const results: Array<{
            callId: string
            ok: boolean
            result?: unknown
            error?: string
        }> = []
        for (const call of pending) {
            if (this.settled) return
            this.executed.add(call.callId)
            const tool = this.tools.get(call.tool)
            if (!tool) {
                results.push({
                    callId: call.callId,
                    ok: false,
                    error: '工具 "' + call.tool + '" 不在本次运行的目录里',
                })
                continue
            }
            const needsApproval = capabilityNeedsApproval(tool)
            if (needsApproval && this.approval !== 'require') {
                results.push({
                    callId: call.callId,
                    ok: false,
                    error:
                        'APPROVAL_REQUIRED: "' + tool.name +
                        '" 会修改数据；插件发起的运行默认不写。需要写入时由插件显式传 approval: "require"，' +
                        '并确保有人能处理审批。',
                })
                continue
            }
            let decision: ToolApprovalDecision | null = null
            const args = parseToolArgs(call.argsJson)
            if (needsApproval) {
                decision = await requestApproval(
                    call.callId,
                    tool,
                    this.pluginKey,
                    'plugin-run:' + this.runId,
                    args,
                )
                if (!decision.allowed) {
                    results.push({
                        callId: call.callId,
                        ok: false,
                        error: '审批被拒绝：' + (decision.reason || '用户未批准该操作'),
                    })
                    continue
                }
            }
            const context = buildToolContext({
                signal: this.signal,
                serviceRegistry: this.serviceRegistry,
                requestApproval: () => Promise.resolve(
                    decision ?? { allowed: false, reason: '该调用没有申请审批' },
                ),
            })
            const outcome = await executeTool(
                tool,
                context,
                args,
                call.callId,
                this.conversationId,
                DEFAULT_RUN_TOOL_TIMEOUT_MS,
            )
            results.push({
                callId: call.callId,
                ok: outcome.ok,
                result: outcome.result,
                error: outcome.error,
            })
        }
        if (this.settled) return
        await this.client.resume(
            this.runId,
            { action: 'tool_results', toolResults: results },
            this.lastSeq + 1,
            this.signal,
        )
    }

    private async finish(event: AgentEvent): Promise<void> {
        if (this.settled) return
        this.settled = true
        this.release()
        toolApprovals.cancelScope('plugin-run:' + this.runId, '运行已结束，审批自动拒绝')
        let answer: PluginAgentAnswer
        if (event.type === 'run.completed') {
            let finalText = this.text
            try {
                const view = await this.client.getRun(this.runId)
                if (view.assistantText && view.assistantText.trim()) finalText = view.assistantText
            } catch {
                // Local buffer is an acceptable fallback; the durable view is
                // already gone/terminal.
            }
            answer = {
                runId: this.runId,
                conversationId: this.conversationId,
                text: finalText,
                status: 'completed',
                finishReason: event.finishReason,
                usage: event.usage,
            }
        } else if (event.type === 'run.cancelled') {
            answer = {
                runId: this.runId,
                conversationId: this.conversationId,
                text: this.text,
                status: 'cancelled',
                finishReason: 'cancelled',
                error: '运行已取消',
            }
        } else {
            answer = {
                runId: this.runId,
                conversationId: this.conversationId,
                text: this.text,
                status: 'failed',
                error: event.type === 'run.failed' ? (event.error || '运行失败') : '运行失败',
            }
        }
        this.queue.close()
        this.resolveResult(answer)
    }

    private async fail(code: string, message: string): Promise<void> {
        if (this.settled) return
        this.settled = true
        this.release()
        toolApprovals.cancelScope('plugin-run:' + this.runId, '运行已结束，审批自动拒绝')
        try {
            await this.client.cancelRun(this.runId)
        } catch {
            // The run may already be terminal.
        }
        this.queue.close()
        this.resolveResult({
            runId: this.runId,
            conversationId: this.conversationId,
            text: this.text,
            status: 'failed',
            error: code + ': ' + message,
        })
    }

    private async cancel(reason?: string): Promise<void> {
        if (this.settled) return
        try {
            await this.client.cancelRun(this.runId)
        } catch (error) {
            if (!this.settled) {
                const message = error instanceof Error ? error.message : String(error)
                await this.fail('PLUGIN_AGENT_CANCEL_FAILED', message)
            }
            return
        }
        // The terminal event normally resolves first; this is the bounded
        // fallback for a host that dropped the stream.
        setTimeout(() => {
            if (this.settled) return
            this.settleCancelled(reason || '运行已取消')
        }, 2_000)
    }

    private async steer(message: string): Promise<boolean> {
        if (this.settled) return false
        return this.client.sendRunMessage(this.runId, { content: message })
    }

    private settleCancelled(reason: string): void {
        if (this.settled) return
        this.settled = true
        this.release()
        toolApprovals.cancelScope('plugin-run:' + this.runId, '运行已取消，审批自动拒绝')
        this.queue.close()
        this.resolveResult({
            runId: this.runId,
            conversationId: this.conversationId,
            text: this.text,
            status: 'cancelled',
            finishReason: 'cancelled',
            error: reason,
        })
    }

    private release(): void {
        const active = activeRuns.get(this.pluginKey)
        if (!active) return
        active.delete(this.runId)
        if (active.size === 0) activeRuns.delete(this.pluginKey)
    }
}

// The per-plugin concurrency guard is process-wide on purpose: two plugin
// panels must not double the quota by creating two facades.
const activeRuns = new Map<string, Set<string>>()

// ============================================================================
// Plugin approvals
// ============================================================================

function isPluginApprovalScope(scope: string | null | undefined): boolean {
    return typeof scope === 'string'
        && (scope.startsWith('plugin-run:') || scope.startsWith('plugin-invoke:'))
}

function isOwnApproval(entry: PendingToolApproval, pluginKey: string): boolean {
    return isPluginApprovalScope(entry.scope)
        && entry.request.meta?.pluginKey === pluginKey
}

function toPluginApproval(entry: PendingToolApproval): PluginAgentApproval {
    return {
        callId: entry.callId,
        title: entry.request.title,
        message: entry.request.message,
        reasons: entry.request.reasons,
        tool: typeof entry.request.meta?.tool === 'string' ? entry.request.meta.tool : undefined,
        pluginKey: typeof entry.request.meta?.pluginKey === 'string'
            ? entry.request.meta.pluginKey
            : undefined,
        scope: entry.scope,
        createdAt: entry.createdAt,
        expiresAt: entry.expiresAt,
    }
}

function listPluginApprovals(pluginKey: string): PluginAgentApproval[] {
    return toolApprovals.snapshot()
        .filter(entry => isOwnApproval(entry, pluginKey))
        .sort((a, b) => a.createdAt - b.createdAt)
        .map(toPluginApproval)
}

function decidePluginApproval(
    callId: string,
    pluginKey: string,
    decision: PluginAgentApprovalDecision,
): boolean {
    const entry = toolApprovals.get(callId)
    if (!entry || !isOwnApproval(entry, pluginKey)) return false
    return toolApprovals.decide(callId, decision)
}

// ============================================================================
// Tool execution
// ============================================================================

function buildToolContext(input: {
    signal?: AbortSignal
    serviceRegistry: { get(name: string): unknown }
    requestApproval: (req: ToolApprovalRequest) => Promise<ToolApprovalDecision>
}): AgentToolContext {
    return {
        scope: 'workspace',
        signal: input.signal,
        resolveService: (name: string) => {
            // Never expose the runtime itself to a tool (a tool could otherwise
            // recursively start runs without attribution).
            if (name === 'agentRuntime') return undefined
            return input.serviceRegistry.get(name)
        },
        requestApproval: input.requestApproval,
    }
}

async function executeTool(
    tool: RuntimeCapabilityLike,
    context: AgentToolContext,
    args: unknown,
    callId: string,
    conversationId: string | null,
    timeoutMs: number,
): Promise<PluginAgentToolResult> {
    try {
        const executor = tool.create(context)
        const result = await withTimeout(
            Promise.resolve(executor(args, callId, {
                owner: null,
                conversationId,
                requestApproval: context.requestApproval,
            })),
            timeoutMs,
            '工具 "' + tool.name + '" 执行超时',
        )
        return { ok: true, result: toJsonSafe(result) }
    } catch (error) {
        return {
            ok: false,
            error: error instanceof Error ? error.message : String(error),
        }
    }
}

function requestApproval(
    callId: string,
    tool: RuntimeCapabilityLike,
    pluginKey: string,
    scope: string,
    args: unknown,
): Promise<ToolApprovalDecision> {
    return toolApprovals.request(
        callId,
        {
            title: '插件请求执行：' + tool.name,
            message:
                '插件 "' + pluginKey + '" 请求调用会修改数据的工具 "' + tool.name + '"。' +
                '请确认操作内容和影响范围。\n参数：' + previewArgs(args),
            reasons: ['该工具未声明为只读'],
            timeoutMs: DEFAULT_APPROVAL_TIMEOUT_MS,
            meta: { pluginKey, tool: tool.name, args: previewArgs(args, 1_000) },
        },
        { scope },
    )
}

function previewArgs(args: unknown, max = 500): string {
    try {
        const text = JSON.stringify(args)
        if (typeof text !== 'string') return '（无）'
        return text.length > max ? text.slice(0, max) + '…' : text
    } catch {
        return '（参数无法序列化）'
    }
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
    return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(message)), timeoutMs)
        promise.then(
            value => {
                clearTimeout(timer)
                resolve(value)
            },
            error => {
                clearTimeout(timer)
                reject(error)
            },
        )
    })
}

function toJsonSafe(value: unknown): unknown {
    if (value === undefined) return undefined
    try {
        return JSON.parse(JSON.stringify(value))
    } catch {
        return { error: '工具结果无法序列化为 JSON' }
    }
}

function sanitizeSegment(value: string, max: number): string {
    const cleaned = value.toLowerCase().replace(/[^a-z0-9_-]+/g, '_').replace(/^[_-]+|[_-]+$/g, '')
    return (cleaned || 'plugin').slice(0, max)
}

function randomId(): string {
    const cryptoObject = typeof globalThis !== 'undefined' ? (globalThis as any).crypto : undefined
    if (cryptoObject && typeof cryptoObject.randomUUID === 'function') {
        return cryptoObject.randomUUID()
    }
    return Math.random().toString(36).slice(2) + Date.now().toString(36)
}

// ============================================================================
// A tiny multicast-ish event buffer
// ============================================================================

class AsyncEventQueue<T> implements AsyncIterable<T> {
    private readonly values: T[] = []
    private readonly waiters: Array<(result: IteratorResult<T>) => void> = []
    private closed = false

    constructor(private readonly limit: number) {}

    push(value: T): void {
        if (this.closed) return
        const waiter = this.waiters.shift()
        if (waiter) {
            waiter({ value, done: false })
            return
        }
        this.values.push(value)
        if (this.values.length > this.limit) {
            // Keep the newest events; a plugin that wants the full log can read
            // the durable run events by runId.
            this.values.splice(0, this.values.length - this.limit)
        }
    }

    close(): void {
        if (this.closed) return
        this.closed = true
        for (const waiter of this.waiters.splice(0)) {
            waiter({ value: undefined, done: true })
        }
    }

    async *[Symbol.asyncIterator](): AsyncIterableIterator<T> {
        while (true) {
            const next = this.values.shift()
            if (next !== undefined) {
                yield next
                continue
            }
            if (this.closed) return
            const result = await new Promise<IteratorResult<T>>(resolve => {
                this.waiters.push(resolve)
            })
            if (result.done) return
            yield result.value
        }
    }
}