/**
 * Adapter-level integration checks: `AgentRunManager` + in-memory state +
 * scripted LLM. This is the same create → stream → tool → resume → terminal
 * path `HostedAgentClient` exposes to the UI, minus HTTP and React.
 *
 * `pnpm --filter @kn/common check:agent-manager` compiles and runs this.
 */
import type { AgentEvent } from '../../agent/types'
import type { AgentRunEnvelope } from '../protocol'
import type { LlmStreamEvent, LlmStreamRequest } from '../llm'
import { AgentRunManager } from './run-manager'
import { InMemoryAgentState } from './in-memory-state'
import { ScriptedLlm } from './scripted-llm'

let pass = 0
let fail = 0

function check(name: string, cond: boolean, extra?: unknown): void {
    if (cond) {
        pass++
        console.log('  ok   ' + name)
    } else {
        fail++
        console.log('  FAIL ' + name + (extra !== undefined ? '  -> ' + JSON.stringify(extra) : ''))
    }
}

function envelope(): AgentRunEnvelope {
    return {
        runId: 'run-1',
        conversationId: 'conv-1',
        host: 'client',
        model: 'test-model',
        mode: 'execute',
        messages: [
            { role: 'system', content: 'sys' },
            { role: 'user', content: 'hi' },
        ],
        toolCatalog: [],
        maxSteps: 10,
        createdAt: 0,
    }
}

function textScript(text: string): LlmStreamEvent[] {
    return [
        { type: 'start', requestId: 'req', model: 'test-model' },
        { type: 'text.delta', content: text },
        { type: 'usage', usage: { promptTokens: 3, completionTokens: 1, cachedPromptTokens: 0 } },
        { type: 'finish', reason: 'stop' },
    ]
}

function managerFor(state: InMemoryAgentState, llm: ScriptedLlm): AgentRunManager {
    return new AgentRunManager({
        state,
        llm,
        prompts: context => context.state.messages,
        hostId: 'host-a',
        deviceId: 'tab-1',
        enableHeartbeatTimer: false,
    })
}

/**
 * Scripted LLM that parks inside the model call until the test releases it, so
 * a lease can be stolen while a run is genuinely mid-flight.
 */
class GatedLlm extends ScriptedLlm {
    readonly entered: Promise<void>
    private readonly gate: Promise<void>
    private enter!: () => void

    constructor(scripts: LlmStreamEvent[][], gate: Promise<void>) {
        super(scripts)
        this.gate = gate
        this.entered = new Promise<void>(resolve => {
            this.enter = resolve
        })
    }

    async *stream(request: LlmStreamRequest, signal?: AbortSignal): AsyncIterable<LlmStreamEvent> {
        this.enter()
        await this.gate
        yield* super.stream(request, signal)
    }
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
    const started = Date.now()
    while (!predicate()) {
        if (Date.now() - started > timeoutMs) throw new Error('waitFor timed out')
        await new Promise(resolve => setTimeout(resolve, 5))
    }
}

async function collect(events: AsyncGenerator<AgentEvent>, stop: () => boolean): Promise<AgentEvent[]> {
    const out: AgentEvent[] = []
    for await (const event of events) {
        out.push(event)
        if (stop()) break
    }
    return out
}

async function main(): Promise<void> {
    // ========================================================================
    console.log('\ncreate → stream → terminal')
    // ========================================================================
    {
        const state = new InMemoryAgentState()
        const llm = new ScriptedLlm([textScript('hello')])
        const manager = managerFor(state, llm)
        const view = await manager.createRun({
            conversationId: envelope().conversationId,
            messages: envelope().messages,
            tools: [],
        })
        check('create returns a local run view', view.runId === 'run-1' || view.runId.startsWith('run-'), view)
        const events = await collect(manager.streamEvents(view.runId), () =>
            manager.getView(view.runId)?.status === 'COMPLETED')
        check('the local stream carries the terminal event',
            events.some(event => event.type === 'run.completed'))
        check('the view ends terminal', manager.getView(view.runId)?.status === 'COMPLETED')
        check('the run was finalized exactly once', state.runs.get(view.runId)!.finalized)
        const lateMessage = await manager.sendMessage(view.runId, { content: 'late' })
        check('a completed run refuses another message instead of dropping it', lateMessage === false)
        check('the checkpoint is written before the terminal event',
            state.runs.get(view.runId)!.checkpoint?.seq === state.runs.get(view.runId)!.lastSeq - 1)
        const projection = state.runs.get(view.runId)!.finalProjection
        check('finalize carries the final messages, so projection cannot miss the answer',
            !!projection &&
            projection.messages.some(message => message.role === 'assistant' && message.content === 'hello') &&
            projection.inputMessageCount === 2,
            projection)
    }

    // ========================================================================
    console.log('\ntool call → resume')
    // ========================================================================
    {
        const state = new InMemoryAgentState()
        const llm = new ScriptedLlm([
            [
                { type: 'start', requestId: 'req-1', model: 'test-model' },
                { type: 'tool_call.delta', index: 0, id: 'call-1', name: 'readPage', argumentsDelta: '{}' },
                { type: 'finish', reason: 'tool_calls' },
            ],
            textScript('after tool'),
        ])
        // The manager augments native tools; readPage must exist in the catalog.
        const manager = managerFor(state, llm)
        const view = await manager.createRun({
            conversationId: envelope().conversationId,
            messages: envelope().messages,
            tools: [{
                name: 'readPage', description: 'read', inputSchema: { type: 'object' },
                kind: 'frontend', readOnly: true, source: 'client',
            }],
        })
        await waitFor(() => manager.getView(view.runId)?.status === 'WAITING_TOOLS')
        check('the run parks on a client tool', manager.getView(view.runId)?.status === 'WAITING_TOOLS')
        check('the pending call is in the view', manager.getView(view.runId)?.pendingTools.length === 1)

        const events = await collect(
            await manager.resume(view.runId, {
                action: 'tool_results',
                toolResults: [{ callId: 'call-1', ok: true, result: { ok: true } }],
            }),
            () => manager.getView(view.runId)?.status === 'COMPLETED'
        )
        check('resume completes the run', manager.getView(view.runId)?.status === 'COMPLETED')
        check('the resume stream carries tool.completed and the terminal event',
            events.some(event => event.type === 'tool.completed') &&
            events.some(event => event.type === 'run.completed'))
    }

    // ========================================================================
    console.log('\nrefresh / second host recovery')
    // ========================================================================
    {
        const state = new InMemoryAgentState()
        const llm = new ScriptedLlm([
            [
                { type: 'start', requestId: 'req-1', model: 'test-model' },
                { type: 'tool_call.delta', index: 0, id: 'call-1', name: 'readPage', argumentsDelta: '{}' },
                { type: 'finish', reason: 'tool_calls' },
            ],
            textScript('recovered'),
        ])
        const tools = [{
            name: 'readPage', description: 'read', inputSchema: { type: 'object' },
            kind: 'frontend' as const, readOnly: true, source: 'client' as const,
        }]
        const first = managerFor(state, llm)
        const view = await first.createRun({
            conversationId: envelope().conversationId,
            messages: envelope().messages,
            tools,
        })
        await waitFor(() => first.getView(view.runId)?.status === 'WAITING_TOOLS')
        await first.shutdown()

        const second = managerFor(state, llm)
        await second.attach(view.runId)
        const recovered = second.getView(view.runId)
        check('a second manager rebuilds the parked run from the checkpoint',
            recovered?.status === 'WAITING_TOOLS' && recovered?.pendingTools.length === 1,
            recovered)
        const replayIterator = second.streamEvents(view.runId, 0)[Symbol.asyncIterator]()
        const replayed = await replayIterator.next()
        await replayIterator.return?.(undefined)
        check('a paused attach replays the durable log instead of only the live tail',
            replayed.value?.type === 'run.created', replayed.value)

        await collect(
            await second.resume(view.runId, {
                action: 'tool_results',
                toolResults: [{ callId: 'call-1', ok: true, result: { ok: true } }],
            }),
            () => second.getView(view.runId)?.status === 'COMPLETED'
        )
        check('the recovered manager completes the run', second.getView(view.runId)?.status === 'COMPLETED')
    }

    // ========================================================================
    console.log('\nlease loss')
    // ========================================================================
    {
        const state = new InMemoryAgentState()
        const llm = new ScriptedLlm([textScript('lost')])
        const manager = managerFor(state, llm)
        const view = await manager.createRun({
            conversationId: envelope().conversationId,
            messages: envelope().messages,
            tools: [],
        })
        await waitFor(() => manager.getView(view.runId)?.status === 'RUNNING')
        const stolen = state.stealLease(view.runId)
        await manager.heartbeatAll()
        check('a stolen lease does not leave a stale local RUNNING view',
            manager.getView(view.runId) === null, { stolen, view: manager.getView(view.runId) })
    }

    // ========================================================================
    console.log('\nlease lost mid-run → the stream fails with the reason')
    // ========================================================================
    {
        // The engine's write path (not the heartbeat) hits the stale fence.
        // Closing the channel silently used to surface upstream as
        // "事件流已结束，但运行没有返回终态" — a bug report for a takeover.
        const state = new InMemoryAgentState()
        let release!: () => void
        const gate = new Promise<void>(resolve => {
            release = resolve
        })
        const llm = new GatedLlm([textScript('lost')], gate)
        const manager = managerFor(state, llm)
        const view = await manager.createRun({
            conversationId: envelope().conversationId,
            messages: envelope().messages,
            tools: [],
        })
        const drained = (async () => {
            try {
                for await (const _event of manager.streamEvents(view.runId, 0)) {
                    // drain until the channel settles
                }
                return null
            } catch (error) {
                return error as Error
            }
        })()
        await llm.entered
        state.stealLease(view.runId)
        release()
        const failure = await drained
        check('the subscriber is told the run was taken over, not "no terminal state"',
            !!failure && /接管/.test(failure.message), failure?.message)
        check('the run is not left in a stale local view', manager.getView(view.runId) === null)
    }

    // ========================================================================
    console.log('\nshutdown → an attached stream ends with a reason')
    // ========================================================================
    {
        const state = new InMemoryAgentState()
        const never = new Promise<void>(() => undefined)
        const llm = new GatedLlm([textScript('never')], never)
        const manager = managerFor(state, llm)
        const view = await manager.createRun({
            conversationId: envelope().conversationId,
            messages: envelope().messages,
            tools: [],
        })
        const drained = (async () => {
            try {
                for await (const _event of manager.streamEvents(view.runId, 0)) {
                    // drain until the channel settles
                }
                return null
            } catch (error) {
                return error as Error
            }
        })()
        await llm.entered
        await manager.shutdown()
        const failure = await drained
        check('a shut-down host ends the stream with a reason instead of a silent close',
            !!failure && /页面已关闭/.test(failure.message), failure?.message)
    }

    // ========================================================================
    console.log('\nrun failure → the local view keeps the reason')
    // ========================================================================
    {
        const state = new InMemoryAgentState()
        // No script: the first model call throws, which fails the run.
        const manager = managerFor(state, new ScriptedLlm([]))
        const view = await manager.createRun({
            conversationId: envelope().conversationId,
            messages: envelope().messages,
            tools: [],
        })
        await waitFor(() => manager.getView(view.runId)?.status === 'FAILED')
        const failed = manager.getView(view.runId)
        check('the local view carries the failure message instead of dropping it',
            !!failed && /no script left/.test(failed.errorMessage ?? ''), failed)
        check('the local view names the failure code',
            failed?.errorCode === 'loop_error', failed?.errorCode)
    }

    // ========================================================================
    console.log('\ndelegated tool catalog')
    // ========================================================================
    {
        const state = new InMemoryAgentState()
        let captured: any = null
        const createRun = state.createRun.bind(state)
        state.createRun = async (request: any) => {
            captured = request
            return createRun(request)
        }
        const manager = managerFor(state, new ScriptedLlm([
            textScript('parent'),
            textScript('child 1'),
            textScript('child 2'),
        ]))
        const view = await manager.createRun({
            conversationId: 'conv-1',
            messages: [{ role: 'user', content: 'hi' }],
            tools: [{ name: 'readPage', description: 'read', inputSchema: { type: 'object' }, kind: 'frontend', readOnly: true, source: 'client' }],
        })
        await manager.streamEvents(view.runId, 0)[Symbol.asyncIterator]().next()
        captured = null
        const subAgents = (manager as any).subAgents
        await subAgents.spawn(
            { task: 'inspect the page' },
            { runId: view.runId, conversationId: 'conv-1' }
        )
        check('a delegated child inherits the parent tool catalog',
            captured?.parentRunId === view.runId
            && captured?.tools?.some((tool: any) => tool.name === 'readPage'),
            captured)
        await manager.shutdown()
    }

    // ========================================================================
    console.log('\nprotocol version')
    // ========================================================================
    {
        const state = new InMemoryAgentState({ envelope: envelope() })
        const llm = new ScriptedLlm([textScript('done')])
        const manager = managerFor(state, llm)
        const claim = state.claimRun.bind(state)
        state.claimRun = async (runId: string, request: any) => {
            const result = await claim(runId, request)
            return { ...result, protocolVersion: 99 }
        }
        let code = ''
        try {
            await manager.attach('run-1')
        } catch (error) {
            code = error instanceof Error && 'code' in error ? String((error as any).code) : ''
        }
        check('a host refuses a protocol revision it does not understand',
            code === 'AGENT_PROTOCOL_UNSUPPORTED', code)
    }

    // ========================================================================
    console.log('\ncancel')
    // ========================================================================
    {
        const state = new InMemoryAgentState()
        const llm = new ScriptedLlm([textScript('never')])
        const manager = managerFor(state, llm)
        const view = await manager.createRun({
            conversationId: envelope().conversationId,
            messages: envelope().messages,
            tools: [],
        })
        await manager.cancel(view.runId)
        await waitFor(() => manager.getView(view.runId)?.status === 'CANCELLED')
        check('cancel ends the local run', manager.getView(view.runId)?.status === 'CANCELLED')
        check('the cancellation is durable', state.runs.get(view.runId)!.lastSeq > 0)
    }
}

main()
    .then(() => {
        console.log('\n' + pass + ' passed, ' + fail + ' failed')
        process.exit(fail === 0 ? 0 : 1)
    })
    .catch(error => {
        console.error(error)
        process.exit(1)
    })
