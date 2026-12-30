/**
 * Adapter-level integration checks: `AgentRunManager` + in-memory state +
 * scripted LLM. This is the same create → stream → tool → resume → terminal
 * path `HostedAgentClient` exposes to the UI, minus HTTP and React.
 *
 * `pnpm --filter @kn/common check:agent-manager` compiles and runs this.
 */
import type { AgentEvent } from '../../agent/types'
import type { AgentRunEnvelope } from '../protocol'
import { AGENT_HOST_ERRORS } from '../protocol'
import { AgentStateError } from '../state-client'
import type { LlmStreamEvent, LlmStreamRequest } from '../llm'
import { AgentRunManager, toRunInput } from './run-manager'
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
    console.log('\nterminal run retention is bounded')
    // ========================================================================
    {
        const state = new InMemoryAgentState()
        const llm = new ScriptedLlm([
            textScript('first'), textScript('second'), textScript('third'),
        ])
        const manager = new AgentRunManager({
            state,
            llm,
            prompts: context => context.state.messages,
            hostId: 'host-a',
            deviceId: 'tab-1',
            enableHeartbeatTimer: false,
            maxRetainedTerminalRuns: 2,
        })
        const ids: string[] = []
        for (let index = 0; index < 3; index++) {
            const view = await manager.createRun({
                conversationId: 'conv-retain',
                messages: [{ role: 'user', content: 'turn-' + index }],
                tools: [],
            })
            ids.push(view.runId)
            await waitFor(() => manager.getView(view.runId)?.status === 'COMPLETED')
        }
        const retained = manager.activeRuns()
        check('old terminal runs are evicted once the cap is exceeded',
            retained.length === 2 && !retained.includes(ids[0]),
            { retained, ids })
        check('an evicted terminal run still has a view',
            manager.getView(ids[0])?.status === 'COMPLETED', manager.getView(ids[0]))
        const replayed = await collect(manager.streamEvents(ids[0], 0), () => false)
        const expected = state.runs.get(ids[0])!.events.map(event => event.seq)
        check('an evicted terminal run still replays its durable events',
            JSON.stringify(replayed.map(event => event.seq)) === JSON.stringify(expected),
            { replayed: replayed.map(event => event.seq), expected })
    }

    // ========================================================================
    console.log('\nterminal run attached by a fresh manager')
    // ========================================================================
    {
        const state = new InMemoryAgentState()
        const first = managerFor(state, new ScriptedLlm([textScript('finished elsewhere')]))
        const view = await first.createRun({
            conversationId: 'conv-terminal-elsewhere',
            messages: [{ role: 'user', content: 'hello' }],
            tools: [],
        })
        await waitFor(() => first.getView(view.runId)?.status === 'COMPLETED')
        // Model the real durable store's terminal transition: the in-memory
        // fake does not fold terminal events into `run.status`, so set it here.
        state.runs.get(view.runId)!.status = 'COMPLETED'

        // Simulates a reload / a second surface: this manager has never driven
        // the run, but the durable row is already terminal.
        const second = managerFor(state, new ScriptedLlm([]))
        const claim = state.claimRun.bind(state)
        state.claimRun = async (runId, request) => {
            if (runId === view.runId) {
                throw new AgentStateError(AGENT_HOST_ERRORS.RUN_TERMINAL, 'run is terminal')
            }
            return claim(runId, request)
        }
        const attached = await second.attach(view.runId)
        check('attach returns the durable terminal view instead of throwing RUN_TERMINAL',
            attached?.status === 'COMPLETED')

        // The UI's re-attach path streams directly (after getRun), without a
        // manager.attach call, so exercise that route with its own fresh manager.
        const third = managerFor(state, new ScriptedLlm([]))
        const events = await collect(third.streamEvents(view.runId, 0), () => false)
        check('streamEvents replays a finished run without claiming it',
            events.some(event => event.type === 'run.completed')
            && events.every((event, index) => event.seq === index + 1),
            events.map(event => event.seq))
        check('streaming a terminal run caches a terminal view',
            third.getView(view.runId)?.status === 'COMPLETED')
        const fourth = managerFor(state, new ScriptedLlm([]))
        check('steering into a terminal run reports "not a target", not an error',
            await fourth.sendMessage(view.runId, { content: 'too late' }) === false)
    }

    // ========================================================================
    console.log('\nevent replay bridges a trimmed local buffer')
    // ========================================================================
    {
        const state = new InMemoryAgentState()
        const llm = new ScriptedLlm([textScript('replayed answer')])
        const manager = managerFor(state, llm)
        const view = await manager.createRun({
            conversationId: envelope().conversationId,
            messages: envelope().messages,
            tools: [],
        })
        await waitFor(() => manager.getView(view.runId)?.status === 'COMPLETED')
        const managed = (manager as any).runs.get(view.runId)
        const channel = managed.channel
        const before = channel.buffer as AgentEvent[]
        // Simulate the bounded channel having evicted its oldest events.
        channel.buffer = before.slice(2)
        const replayed: AgentEvent[] = []
        for await (const event of manager.streamEvents(view.runId, 0)) {
            replayed.push(event)
        }
        const expected = state.runs.get(view.runId)!.events.map(event => event.seq)
        check('a late subscriber gets a contiguous replay across the trimmed buffer',
            JSON.stringify(replayed.map(event => event.seq)) === JSON.stringify(expected),
            { replayed: replayed.map(event => event.seq), expected })
        check('the durable prefix is read instead of silently skipping it',
            replayed[0]?.seq === 1 && replayed.length === expected.length)
    }

    // ========================================================================
    console.log('\nan empty local buffer still has a durable tail to replay')
    // ========================================================================
    {
        const state = new InMemoryAgentState()
        const llm = new ScriptedLlm([textScript('empty-buffer answer')])
        const manager = managerFor(state, llm)
        const view = await manager.createRun({
            conversationId: envelope().conversationId,
            messages: envelope().messages,
            tools: [],
        })
        await waitFor(() => manager.getView(view.runId)?.status === 'COMPLETED')
        const managed = (manager as any).runs.get(view.runId)
        managed.channel.buffer = []
        const replayed: AgentEvent[] = []
        for await (const event of manager.streamEvents(view.runId, 0)) {
            replayed.push(event)
        }
        const expected = state.runs.get(view.runId)!.events.map(event => event.seq)
        check('a reattached run with no local events still replays the committed log',
            JSON.stringify(replayed.map(event => event.seq)) === JSON.stringify(expected),
            { replayed: replayed.map(event => event.seq), expected,
              committed: managed.committedSeq })
    }

    // ========================================================================
    console.log('\nmid-run steer at the final answer boundary')
    // ========================================================================
    {
        const state = new InMemoryAgentState()
        let release!: () => void
        const gate = new Promise<void>(resolve => {
            release = resolve
        })
        const llm = new GatedLlm([textScript('first answer'), textScript('after steer')], gate)
        const manager = managerFor(state, llm)
        const view = await manager.createRun({
            conversationId: envelope().conversationId,
            messages: envelope().messages,
            tools: [],
        })
        await llm.entered
        const accepted = await manager.sendMessage(view.runId, { content: 'steer turn' })
        release()
        await waitFor(() => manager.getView(view.runId)?.status === 'COMPLETED')
        const projection = state.runs.get(view.runId)!.finalProjection
        const messages = projection?.messages ?? []

        check('a steer accepted during the final text is acknowledged', accepted)
        check('the accepted steer reaches the transcript before the run closes',
            messages.some(message => message.role === 'user' && message.content === 'steer turn'),
            messages)
        check('the model gets a turn for the steer after the first answer',
            messages.some(message => message.role === 'assistant' && message.content === 'first answer') &&
            messages.some(message => message.role === 'assistant' && message.content === 'after steer'),
            messages)
    }

    {
        const state = new InMemoryAgentState()
        let release!: () => void
        const gate = new Promise<void>(resolve => {
            release = resolve
        })
        const llm = new GatedLlm([textScript('first answer'), textScript('after two steers')], gate)
        const manager = managerFor(state, llm)
        const view = await manager.createRun({
            conversationId: envelope().conversationId,
            messages: envelope().messages,
            tools: [],
        })
        await llm.entered
        const first = await manager.sendMessage(view.runId, { content: 'same text' })
        const second = await manager.sendMessage(view.runId, { content: 'same text' })
        release()
        await waitFor(() => manager.getView(view.runId)?.status === 'COMPLETED')
        const projection = state.runs.get(view.runId)!.finalProjection
        const sameTurns = (projection?.messages ?? [])
            .filter(message => message.role === 'user' && message.content === 'same text').length

        check('two identical messages in one run stay two durable inputs',
            first && second &&
            state.runs.get(view.runId)!.inputs
                .filter(record => record.input.kind === 'user_message').length === 2)
        check('both identical turns reach the transcript', sameTurns === 2, sameTurns)
    }

    {
        const state = new InMemoryAgentState()
        let release!: () => void
        const gate = new Promise<void>(resolve => {
            release = resolve
        })
        const llm = new GatedLlm([textScript('first answer'), textScript('after image')], gate)
        const manager = managerFor(state, llm)
        const view = await manager.createRun({
            conversationId: envelope().conversationId,
            messages: envelope().messages,
            tools: [],
        })
        await llm.entered
        const accepted = await manager.sendMessage(view.runId, {
            content: '',
            contentParts: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AA==' } }],
        })
        release()
        await waitFor(() => manager.getView(view.runId)?.status === 'COMPLETED')
        const projection = state.runs.get(view.runId)!.finalProjection

        check('an image-only steer is accepted and reaches the transcript',
            accepted && (projection?.messages ?? []).some(message =>
                message.role === 'user' && (message.contentParts?.length ?? 0) > 0),
            projection?.messages)
    }

    {
        const state = new InMemoryAgentState()
        let release!: () => void
        const gate = new Promise<void>(resolve => {
            release = resolve
        })
        const llm = new GatedLlm([textScript('first answer'), textScript('after remote input')], gate)
        const manager = managerFor(state, llm)
        const view = await manager.createRun({
            conversationId: envelope().conversationId,
            messages: envelope().messages,
            tools: [],
        })
        await llm.entered
        await state.appendInput(view.runId, {
            kind: 'user_message',
            content: 'from another device',
        }, 'remote-input-1')
        await manager.heartbeatAll()
        release()
        await waitFor(() => manager.getView(view.runId)?.status === 'COMPLETED')
        const projection = state.runs.get(view.runId)!.finalProjection

        check('an input picked up by heartbeat reaches the terminal transcript',
            (projection?.messages ?? []).some(message =>
                message.role === 'user' && message.content === 'from another device'),
            projection?.messages)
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
    console.log('\nclosed non-terminal run is picked up by orphan recovery')
    // ========================================================================
    {
        const state = new InMemoryAgentState()
        const never = new Promise<void>(() => undefined)
        const llm = new GatedLlm([textScript('one'), textScript('two')], never)
        const manager = managerFor(state, llm)
        const view = await manager.createRun({
            conversationId: envelope().conversationId,
            messages: envelope().messages,
            tools: [],
        })
        await llm.entered
        const managed = (manager as any).runs.get(view.runId)
        ;(manager as any).close(managed, new Error('closed for test'))
        check(
            'a closed non-terminal run is not exposed as a live view',
            manager.getView(view.runId) === null,
        )
        const opened = await manager.recoverOrphanedRuns(20, [{ runId: view.runId }])
        check(
            'orphan recovery re-claims a closed non-terminal run',
            opened.includes(view.runId),
            opened,
        )
        await manager.shutdown()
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
        check('a delegated child gets its own conversation, not the parent chat',
            typeof captured?.conversationId === 'string'
            && captured.conversationId.length > 0
            && captured.conversationId !== view.conversationId,
            { parent: view.conversationId, child: captured?.conversationId })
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
    console.log('\nnative tool policy')
    // ========================================================================
    {
        const namesFor = async (extra: Record<string, unknown>): Promise<string[]> => {
            const state = new InMemoryAgentState()
            const manager = managerFor(state, new ScriptedLlm([textScript('done')]))
            const view = await manager.createRun({
                conversationId: envelope().conversationId,
                messages: envelope().messages,
                tools: [],
                ...extra,
            } as any)
            const names = state.runs.get(view.runId)!.envelope.toolCatalog.map(tool => tool.name)
            await manager.shutdown()
            return names
        }
        const stateNames = await namesFor({ nativeToolPolicy: 'state' })
        check(
            'state policy keeps run-state tools but drops capability natives',
            stateNames.includes('update_todos')
                && !stateNames.includes('web_search')
                && !stateNames.includes('remember')
                && !stateNames.includes('delegate')
                && !stateNames.includes('team_spawn'),
            stateNames,
        )
        const noneNames = await namesFor({ nativeToolPolicy: 'none' })
        check('none policy adds no native tools',
            !noneNames.includes('update_todos') && !noneNames.includes('web_search'), noneNames)
        const ordinaryNames = await namesFor({})
        check('an ordinary run does not advertise team tools',
            ordinaryNames.includes('web_search') && !ordinaryNames.includes('team_spawn'), ordinaryNames)
        const teamNames = await namesFor({ teamRun: true })
        check('a team-bound run gets team tools',
            teamNames.includes('team_spawn') && teamNames.includes('web_search'), teamNames)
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

    // ========================================================================
    console.log('\nplan decision idempotency')
    // ========================================================================
    {
        const first = toRunInput(
            'run-plan',
            { action: 'approve_plan', planDecision: { approved: false } },
            { pendingPlanCallId: 'plan-a' },
        )
        const second = toRunInput(
            'run-plan',
            { action: 'approve_plan', planDecision: { approved: false } },
            { pendingPlanCallId: 'plan-b' },
        )
        check(
            'decisions for two different parked plans do not share an idempotency key',
            first.key !== second.key,
            { first: first.key, second: second.key },
        )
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
