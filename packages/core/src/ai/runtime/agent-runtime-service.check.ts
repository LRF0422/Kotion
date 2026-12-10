/**
 * Checks for the plugin Agent runtime host wiring.
 *
 * Uses a scripted client (no browser, no HTTP) so the create → stream → tool →
 * resume → terminal path is exercised exactly as the host drives it.
 *
 * Run with: `pnpm --filter @kn/core check:agent-runtime-service`
 */

import type {
    AgentClient,
    AgentEvent,
    CreateRunInput,
    RunView,
    ResolvedAgentCapabilities,
} from '@kn/common'
import { toolApprovals } from '@kn/common'
import { createAgentRuntimeService } from './agent-runtime-service'

const assert = (condition: unknown, message: string): void => {
    if (!condition) throw new Error(message)
}

const echoTool = {
    name: 'echo',
    description: 'Echo the input',
    inputSchema: { type: 'object', properties: { value: { type: 'string' } } },
    readOnly: true,
    scope: 'any' as const,
    pluginKey: 'plugin-test',
    create: () => async (args: any) => ({ echoed: args?.value ?? null }),
}

let writes = 0
const writeTool = {
    name: 'writeThing',
    description: 'Mutate something',
    inputSchema: { type: 'object', properties: {} },
    readOnly: false,
    scope: 'any' as const,
    pluginKey: 'plugin-test',
    create: () => async () => {
        writes += 1
        return { written: true }
    },
}

const capabilities: ResolvedAgentCapabilities = {
    tools: [echoTool, writeTool] as any,
    skills: [],
    context: [],
    actions: [],
    toolRenderers: [],
    artifactRenderers: [],
}

const calls: Array<{ method: string; args: any[] }> = []
let pendingServed = false
let pendingTool = 'echo'

const view = (overrides: Partial<RunView> = {}): RunView => ({
    runId: 'run-1',
    conversationId: 'conv-1',
    mode: 'execute',
    status: 'RUNNING',
    lastSeq: 0,
    replayThroughSeq: 0,
    promptTokens: 0,
    completionTokens: 0,
    cachedPromptTokens: 0,
    pendingTools: [],
    createTime: 0,
    updateTime: 0,
    ...overrides,
})

const fakeClient = {
    async createRun(input: CreateRunInput) {
        calls.push({ method: 'createRun', args: [input] })
        return view()
    },
    async *streamEvents(): AsyncGenerator<AgentEvent> {
        yield { seq: 1, type: 'run.created', runId: 'run-1', conversationId: 'conv-1' }
        yield { seq: 2, type: 'step.started', step: 1 }
        yield { seq: 3, type: 'text.delta', content: 'working' }
        yield {
            seq: 4,
            type: 'run.suspended',
            reason: 'waiting_tools',
            pendingCallIds: ['call-1'],
        }
        yield { seq: 5, type: 'text.delta', content: ' done' }
        yield { seq: 6, type: 'run.completed', finishReason: 'stop' }
    },
    async getRun() {
        return view({
            assistantText: 'working done',
            pendingTools: pendingServed
                ? []
                : [{
                    callId: 'call-1',
                    tool: pendingTool,
                    argsJson: JSON.stringify({ value: 'hi' }),
                    requestedAt: 0,
                }],
        })
    },
    async resume(_runId: string, payload: any) {
        calls.push({ method: 'resume', args: [payload] })
        pendingServed = true
        return (async function* () {})()
    },
    async cancelRun() {
        calls.push({ method: 'cancelRun', args: [] })
    },
    async sendRunMessage() {
        return true
    },
} as unknown as AgentClient

const service = createAgentRuntimeService({
    pluginManager: {
        resolveAgentCapabilities: () => capabilities,
        serviceRegistry: { get: () => undefined },
    },
    createClient: () => fakeClient,
    newId: () => 'id-1',
})

const runtime = service.forPlugin('plugin-test')

async function main(): Promise<void> {
    // ---- direct capability invocation ----
    const listed = await runtime.capabilities.list()
    assert(listed.some(tool => tool.name === 'echo'), 'echo should be listed')
    const echoed = await runtime.capabilities.invoke('echo', { value: 'x' })
    assert(echoed.ok && (echoed.result as any).echoed === 'x', 'direct invoke should run the tool')

    const denied = await runtime.capabilities.invoke('writeThing', {})
    assert(!denied.ok && (denied.error || '').includes('APPROVAL_REQUIRED'), 'mutating invoke should require approval')

    const missing = await runtime.capabilities.invoke('nope', {})
    assert(!missing.ok && (missing.error || '').includes('TOOL_NOT_FOUND'), 'unknown invoke should fail clearly')

    // ---- scoped run: create → stream → tool → resume → terminal ----
    const answer = await runtime.ask({ prompt: 'say hi' })
    assert(answer.status === 'completed', 'run should complete, got ' + answer.status)
    assert(answer.text === 'working done', 'run should return the final assistant text, got ' + answer.text)
    assert(answer.runId === 'run-1', 'run id should be propagated')

    const create = calls.find(call => call.method === 'createRun')
    assert(create, 'createRun should be called')
    const input = create!.args[0] as CreateRunInput
    assert(input.tools?.some(tool => tool.name === 'echo'), 'own read-only tool should be in the catalog')
    assert(input.tools?.some(tool => tool.name === 'writeThing'), 'mutating own tool stays in the catalog for approval, not removed')
    assert((input.contextNote || '').includes('plugin-test'), 'context note should name the plugin')

    const resume = calls.find(call => call.method === 'resume')
    assert(resume, 'resume should be called with tool results')
    const payload = resume!.args[0]
    assert(payload.action === 'tool_results', 'resume should send tool results')
    assert(payload.toolResults?.[0]?.ok === true, 'the echo tool should succeed')

    // ---- mutating tool in a run is denied by default, without executing ----
    pendingServed = false
    pendingTool = 'writeThing'
    calls.length = 0
    const deniedAnswer = await runtime.ask({ prompt: 'write it' })
    assert(deniedAnswer.status === 'completed', 'the run should still finish after a denied tool')
    assert(writes === 0, 'a default-deny plugin run must not execute a mutating tool')
    const deniedResume = calls.find(call => call.method === 'resume')
    assert(deniedResume, 'the denied tool still needs a resume so the model can react')
    const deniedResult = deniedResume!.args[0]?.toolResults?.[0]
    assert(deniedResult?.ok === false, 'the denied tool should be reported as a failure')
    assert((deniedResult?.error || '').includes('APPROVAL_REQUIRED'), 'the error should explain the approval gate')

    // ---- approval inbox: scoped listing + ownership + decide ----
    const pendingDecision = toolApprovals.request(
        'approval-1',
        {
            title: '插件请求执行：writeThing',
            message: '会修改数据',
            meta: { pluginKey: 'plugin-test', tool: 'writeThing' },
        },
        { scope: 'plugin-run:run-x' },
    )
    const approvals = runtime.approvals.list()
    assert(approvals.length === 1, 'the plugin should see its own pending approval')
    assert(approvals[0].callId === 'approval-1', 'approval callId should be preserved')
    let changes = 0
    const unsubscribe = runtime.approvals.subscribe(() => { changes += 1 })
    assert(service.forPlugin('other').approvals.decide('approval-1', { allowed: true }) === false,
        'another plugin must not decide this approval')
    assert(runtime.approvals.decide('approval-1', { allowed: false, reason: '不要写' }) === true,
        'the owner should be able to decide')
    unsubscribe()
    assert(changes > 0, 'approval subscription should fire')
    const decision = await pendingDecision
    assert(decision.allowed === false, 'the decision should reach the waiting tool')
    assert(runtime.approvals.list().length === 0, 'decided approvals leave the inbox')
    toolApprovals.cancelScope('plugin-run:run-x')

    console.log('[plugin-runtime-service] checks passed')
}

void main().catch(error => {
    console.error(error)
    process.exitCode = 1
})