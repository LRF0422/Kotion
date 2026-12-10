import { strict as assert } from 'node:assert'
import {
    acceptAgentEvent,
    AgentControlError,
    AgentSequenceGapError,
    readSseDataLines,
} from './events'
import {
    createPendingToolBatch,
    decidePendingAck,
    matchesPendingToolBatch,
    pendingAckBackoffMs,
    pendingAckForcesExecution,
    executablePendingCalls,
    pendingBatchIsEditorIndependent,
    pendingCallIdCandidates,
} from './tool-batch'
import { inferToolNeedsEditor } from '../discovery/tool-metadata'
import { initialState, reducer } from './editor-agent-state'
import { EditorToolExecutor, ensureSerializableToolResult } from './tool-executor'
import { documentLockSnapshot, resetDocumentWriteLocks, withDocumentWrite } from './document-write-lock'
import { SubRunWorker } from './sub-run-worker'
import { mergeAgentDocument } from './document-merge'
import { isMissingRunError } from './retry-policy'
import { USER_STOPPED_TURN_NOTE, joinContextNote } from './stopped-turn'
import type { AgentEvent } from './types'

/**
 * A user stop must not turn the next instruction into a continuation of the
 * abandoned task. The note is the only signal the model gets, so both its
 * content and the "no empty context block" rule are pinned here.
 */
function checkStoppedTurnContext(): void {
    assert.equal(joinContextNote([]), undefined, 'no parts must mean no contextNote')
    assert.equal(joinContextNote([undefined, null, '   ']), undefined, 'blank parts must not create a block')
    assert.equal(joinContextNote([' a ', '', 'b']), 'a\n\nb', 'parts keep their order, joined by a blank line')
    assert.ok(
        USER_STOPPED_TURN_NOTE.includes('停止')
            && USER_STOPPED_TURN_NOTE.includes('不是待办')
            && USER_STOPPED_TURN_NOTE.includes('明确要求'),
        'the note must say the turn was stopped, that its leftovers are not a todo list, and that only an explicit request resumes it: '
            + USER_STOPPED_TURN_NOTE,
    )
    // The server dedupes its durable copy against this exact prefix
    // (SessionTranscriptProjector.STOPPED_TURN_MARKER).
    assert.ok(
        USER_STOPPED_TURN_NOTE.startsWith('【上一轮已被中止】'),
        'the marker prefix is the contract with the server-side projection: ' + USER_STOPPED_TURN_NOTE,
    )
}

async function checkExecutorSingleFlight(): Promise<void> {
    let executions = 0
    let release: ((value: unknown) => void) | undefined
    const result = new Promise(resolve => { release = resolve })
    const executor = new EditorToolExecutor({
        resolveTools: () => ({
            updateDocument: {
                description: 'test',
                inputSchema: {},
                execute: async () => {
                    executions += 1
                    return result
                },
            },
        }),
    })

    const first = executor.execute('call-1', 'updateDocument', { value: 1 })
    const second = executor.execute('call-1', 'updateDocument', { value: 1 })
    await Promise.resolve()
    assert.equal(executions, 1, 'concurrent callId executions must share one side effect')
    release?.({ ok: true })
    assert.deepEqual(await first, await second)
    await executor.execute('call-1', 'updateDocument', { value: 1 })
    assert.equal(executions, 1, 'completed callId executions must use the cache')
}

async function checkInBandErrorIsFailure(): Promise<void> {
    const executor = new EditorToolExecutor({
        resolveTools: () => ({
            brokenBridge: {
                description: 'test',
                inputSchema: {},
                execute: async () => ({ error: '页面服务不可用' }),
            },
        }),
    })
    const outcome = await executor.execute('call-in-band', 'brokenBridge', {})
    assert.equal(outcome.ok, false, 'an in-band error result must not be recorded as success')
    assert.match(outcome.error ?? '', /页面服务不可用/)
}

function checkToolBatchSnapshot(): void {
    const ids = ['call-a', 'call-b']
    const batch = createPendingToolBatch('run-1', ids)
    ids.pop()
    assert.deepEqual(batch.callIds, ['call-a', 'call-b'], 'batch must retain the full pending snapshot')
    assert.equal(matchesPendingToolBatch(batch, 'run-1', ['call-a', 'call-b']), true)
    assert.equal(matchesPendingToolBatch(batch, 'run-1', ['call-b']), true)
    assert.equal(matchesPendingToolBatch(batch, 'run-1', ['call-b', 'call-c']), false)
}

function checkSerializableResults(): void {
    const cyclic: Record<string, unknown> = {}
    cyclic.self = cyclic
    const outcome = ensureSerializableToolResult({ ok: true, result: cyclic })
    assert.equal(outcome.ok, false)
    assert.match(outcome.error ?? '', /not JSON serializable/)
}

function checkStreamSequenceRules(): void {
    assert.equal(acceptAgentEvent({ seq: 1, type: 'step.started', step: 1 }, 0), true)
    assert.equal(acceptAgentEvent({ seq: 1, type: 'step.started', step: 1 }, 1), false)
    assert.throws(
        () => acceptAgentEvent({ seq: 3, type: 'step.started', step: 2 }, 1),
        AgentSequenceGapError
    )
    assert.throws(
        () => acceptAgentEvent({ seq: 0, type: 'control.error', code: 'RUN_BUSY', error: 'busy' }, 4),
        AgentControlError
    )
    assert.throws(
        () => acceptAgentEvent({ seq: 0, type: 'run.failed', code: 'RUN_BUSY', error: 'busy' }, 4),
        AgentControlError
    )
}

async function checkCrlfSseFrames(): Promise<void> {
    const encoder = new TextEncoder()
    const body = new ReadableStream<Uint8Array>({
        start(controller) {
            controller.enqueue(encoder.encode('data: {"seq":1,"type":"step.started","step":1}\r\n\r\n'))
            controller.enqueue(encoder.encode('data: {"seq":2,"type":"text.delta","content":"ok"}\n\n'))
            controller.close()
        },
    })
    const payloads: string[] = []
    for await (const payload of readSseDataLines(body)) payloads.push(payload)
    assert.deepEqual(payloads, [
        '{"seq":1,"type":"step.started","step":1}',
        '{"seq":2,"type":"text.delta","content":"ok"}',
    ])
}

async function checkStreamIdleWatchdog(): Promise<void> {
    // A stream that opens but never delivers a byte must fail fast instead of
    // parking the reconnect loop (and the UI) forever.
    const body = new ReadableStream<Uint8Array>({ start() { /* never emits */ } })
    await assert.rejects(
        (async () => {
            for await (const _payload of readSseDataLines(body, 50)) {
                // drain
            }
        })(),
        /idle/
    )
}

async function checkDocumentWriteSerialization(): Promise<void> {
    resetDocumentWriteLocks()
    const events: string[] = []
    let inFlight = 0
    let overlapped = false
    const task = (name: string, delay: number) => async () => {
        inFlight += 1
        if (inFlight > 1) overlapped = true
        events.push(`${name}:start`)
        await new Promise(resolve => setTimeout(resolve, delay))
        events.push(`${name}:end`)
        inFlight -= 1
        return name
    }

    // Two agents writing the SAME document: strictly serialized, FIFO.
    const results = await Promise.all([
        withDocumentWrite('page-1', task('a', 20)),
        withDocumentWrite('page-1', task('b', 0)),
    ])
    assert.deepEqual(results, ['a', 'b'])
    assert.equal(overlapped, false, 'mutating calls on one document must not interleave')
    assert.deepEqual(events, ['a:start', 'a:end', 'b:start', 'b:end'])

    // Different documents are independent: b2 must not wait for a2.
    const parallel: string[] = []
    await Promise.all([
        withDocumentWrite('page-2', async () => {
            await new Promise(resolve => setTimeout(resolve, 20))
            parallel.push('a2')
        }),
        withDocumentWrite('page-3', async () => { parallel.push('b2') }),
    ])
    assert.deepEqual(parallel, ['b2', 'a2'], 'documents must not serialize against each other')

    // A wedged holder must not park a later call forever, and the error must
    // NAME the holder: "Working…" with no event is otherwise unattributable,
    // and one wedged document silently slowed every later document tool.
    void withDocumentWrite('page-4', () => new Promise<never>(() => { /* never settles */ }), { label: 'applyEdits' })
    await new Promise(resolve => setTimeout(resolve, 5))
    await assert.rejects(
        withDocumentWrite('page-4', async () => 'x', { timeoutMs: 30, label: 'editPage' }),
        /等待文档写锁超时.*applyEdits/s
    )
    assert.deepEqual(
        documentLockSnapshot().map(entry => ({ pageId: entry.pageId, holder: entry.holder })),
        [{ pageId: 'page-4', holder: 'applyEdits' }],
        'the snapshot reports who holds the document',
    )
    resetDocumentWriteLocks()
}


/**
 * A frontend tool that never settles must not park the run at "Working…"
 * forever: the executor's deadline turns it into a tool error the model can
 * react to (and logs which tool is stuck).
 */
async function checkToolDeadlineUnsticksAHangingTool(): Promise<void> {
    const executor = new EditorToolExecutor({
        resolveTools: () => ({
            hangRead: {
                description: 'read tool that never settles',
                inputSchema: {},
                execute: () => new Promise<never>(() => { /* never settles */ }),
            },
            hangWrite: {
                description: 'mutating tool that never settles',
                inputSchema: {},
                execute: () => new Promise<never>(() => { /* never settles */ }),
            },
        }),
        isReadOnlyTool: name => name === 'hangRead',
        executionTimeoutMs: { readOnly: 25, mutating: 35 },
    })

    const read = await executor.execute('deadline-r', 'hangRead', {})
    assert.equal(read.ok, false, 'a hanging read tool must fail instead of hanging the run')
    assert.match(String(read.error), /工具执行超时/, 'the error names the deadline')

    const write = await executor.execute('deadline-w', 'hangWrite', {})
    assert.equal(write.ok, false, 'a hanging mutating tool must fail instead of hanging the run')
    assert.match(String(write.error), /工具执行超时/, 'the error names the deadline')
}

/**
 * A tool parked on a person must never be timed out. The deadline would turn
 * "waiting for the user" into an error the model reads as permission to keep
 * going (askUserChoice 超时了 → 我直接做了).
 */
async function checkToolsWaitingForAUserOutliveTheDeadline(): Promise<void> {
    const executor = new EditorToolExecutor({
        resolveTools: () => ({
            askUserChoice: {
                description: 'waits for a human',
                inputSchema: {},
                waitsForUser: true,
                execute: () => new Promise(resolve => setTimeout(
                    () => resolve({ selectedOption: 'yes' }),
                    80,
                )),
            },
        }),
        isReadOnlyTool: () => true,
        executionTimeoutMs: { readOnly: 10, mutating: 10 },
    })

    const outcome = await executor.execute('wait-for-user', 'askUserChoice', {})
    assert.equal(outcome.ok, true, 'a user-facing tool must outlive the generic deadline')
    assert.equal((outcome.result as any)?.selectedOption, 'yes')
}

async function checkExecutorOwnerAndWriteLease(): Promise<void> {
    resetDocumentWriteLocks()
    const ownersSeen: Array<string | null | undefined> = []
    let releaseWrite: (() => void) | undefined
    const writeGate = new Promise<void>(resolve => { releaseWrite = resolve })
    let writeStarted = 0

    const executor = new EditorToolExecutor({
        resolveTools: owner => {
            ownersSeen.push(owner)
            return {
                writeDocument: {
                    description: 'mutating',
                    inputSchema: {},
                    execute: async () => { writeStarted += 1; await writeGate; return 'written' },
                },
                readDocument: {
                    description: 'read only',
                    inputSchema: {},
                    execute: async () => 'read',
                },
                insertAtBlockId: {
                    description: '在指定 blockId 的块之前或之后插入内容',
                    inputSchema: {
                        type: 'object',
                        properties: { blockId: { type: 'string' }, markdown: { type: 'string' } },
                        required: ['blockId', 'markdown'],
                    },
                    execute: async () => 'inserted',
                },
            }
        },
        isReadOnlyTool: name => name === 'readDocument',
        resolveDocumentId: () => 'page-9',
    })

    // A delegated child's mutating call holds the document's write lease…
    const write = executor.execute('w-1', 'writeDocument', {}, 'sub-42')
    await new Promise(resolve => setTimeout(resolve, 5))
    assert.equal(writeStarted, 1)

    // …while a read-only call must NOT queue behind it.
    const readOutcome = await Promise.race([
        executor.execute('r-1', 'readDocument', {}, 'sub-42'),
        new Promise<'timeout'>(resolve => setTimeout(() => resolve('timeout'), 50)),
    ])
    assert.notEqual(readOutcome, 'timeout', 'read-only calls must not wait for the write lease')
    assert.deepEqual(ownersSeen, ['sub-42', 'sub-42'], 'the owner must reach resolveTools')

    releaseWrite?.()
    assert.deepEqual(await write, { ok: true, result: 'written' })

    // A mangled/namespace-less name is ROUTED to the real tool rather than
    // rejected — the backend does the same (AgentLoop#resolveToolName), otherwise
    // a plugin tool is unreachable by its bare local name.
    const rescued = await executor.execute('x-1', 'editor_insertBlocks', {})
    assert.equal(rescued.ok, true, 'an invented namespace must not make a real tool unreachable')
    assert.equal(rescued.result, 'inserted')

    // A name that matches nothing is reported back with guidance (and, when a
    // near match exists, the closest tool names + signatures — covered in
    // tool-name-recovery.check.ts).
    const invented = await executor.execute('x-2', 'editor_totallyMadeUp', {})
    assert.equal(invented.ok, false)
    assert.match(String(invented.error), /editor_totallyMadeUp/, 'the invented name must be echoed back')
    assert.match(String(invented.error), /tool catalog|Closest available/, 'the error must tell the model what to do')

    resetDocumentWriteLocks()
}


function checkMissingRunIsRecognised(): void {
    assert.equal(isMissingRunError(new Error('no such run: 4361bb12')), true)
    assert.equal(isMissingRunError(new AgentControlError('RUN_NOT_FOUND', 'gone')), true)
    assert.equal(isMissingRunError(new Error('Agent API error (404)')), true)
    assert.equal(isMissingRunError(new Error('Agent API error (500)')), false)
    assert.equal(isMissingRunError(new Error('该会话正在另一个窗口')), false)
}

function checkMergeRefusesToClobber(): void {
    const block = (id: string, text: string) => ({
        type: 'paragraph',
        attrs: { blockId: id },
        content: [{ type: 'text', text }],
    })
    const doc = (...blocks: any[]) => ({ type: 'doc', content: blocks })

    const baseline = doc(block('a', 'A'), block('b', 'B'), block('c', 'C'))

    // 1) Additions land in order, anchored to the agent's preceding block.
    const added = mergeAgentDocument(
        baseline,
        doc(block('a', 'A'), block('b', 'B'), block('new1', 'N1'), block('new2', 'N2'), block('c', 'C')),
        baseline
    )
    assert.deepEqual(
        added.ops.map(op => (op.kind === 'insert' ? [op.kind, op.anchorKey] : [op.kind])),
        [['insert', 'b'], ['insert', 'new1']],
        'insertions keep the agent order and follow their anchor'
    )
    assert.equal(added.conflicts.length, 0)

    // 2) A block nobody else touched is replaced.
    const replaced = mergeAgentDocument(
        baseline,
        doc(block('a', 'A'), block('b', 'B-edited'), block('c', 'C')),
        baseline
    )
    assert.deepEqual(replaced.ops, [{ kind: 'replace', key: 'b', node: block('b', 'B-edited') }])

    // 3) Both sides changed the same block → conflict, never a silent overwrite.
    const conflicted = mergeAgentDocument(
        baseline,
        doc(block('a', 'A'), block('b', 'agent-version'), block('c', 'C')),
        doc(block('a', 'A'), block('b', 'human-version'), block('c', 'C'))
    )
    assert.equal(conflicted.ops.length, 0, 'a conflicting block must not be applied')
    assert.equal(conflicted.conflicts.length, 1)
    assert.equal(conflicted.conflicts[0].key, 'b')
    assert.equal(conflicted.conflicts[0].reason, 'both-changed')

    // 4) Deletions apply only while the live block is untouched…
    const deleted = mergeAgentDocument(
        baseline,
        doc(block('a', 'A'), block('c', 'C')),
        baseline
    )
    assert.deepEqual(deleted.ops, [{ kind: 'delete', key: 'b' }])

    // …and become conflicts once someone else edited it.
    const deleteConflict = mergeAgentDocument(
        baseline,
        doc(block('a', 'A'), block('c', 'C')),
        doc(block('a', 'A'), block('b', 'touched'), block('c', 'C'))
    )
    assert.equal(deleteConflict.ops.length, 0)
    assert.equal(deleteConflict.conflicts[0].reason, 'changed-and-deleted')

    // 5) Other people's edits survive the merge.
    const concurrent = mergeAgentDocument(
        baseline,
        doc(block('a', 'A-agent'), block('b', 'B'), block('c', 'C')),
        doc(block('a', 'A'), block('b', 'B'), block('c', 'C'), block('d', 'D-human'))
    )
    assert.deepEqual(concurrent.ops.map(op => op.kind), ['replace'])
    assert.equal((concurrent.ops[0] as any).key, 'a')

    // 6) Reorders are reported but not applied.
    const reordered = mergeAgentDocument(
        baseline,
        doc(block('c', 'C'), block('a', 'A'), block('b', 'B')),
        baseline
    )
    assert.equal(reordered.reorderDetected, true)
    assert.deepEqual(reordered.ops, [])
}

async function checkSubRunWorkersRunInParallel(): Promise<void> {
    // Two delegated children, each pausing for one of its own frontend tools.
    // They must execute concurrently, and each resume must address the child
    // that owned the call — the whole point of driving children directly.
    const resumes: Array<{ runId: string; payload: any }> = []
    const settled: string[] = []
    const eventsSeen: string[] = []

    const childScript = (runId: string, callId: string) => ({
        runId,
        callId,
    })
    const children = [childScript('child-a', 'call-a'), childScript('child-b', 'call-b')]

    const fakeClient = {
        streamEvents(runId: string): AsyncGenerator<AgentEvent> {
            const child = children.find(c => c.runId === runId)!
            return (async function* () {
                yield { seq: 1, type: 'tool.requested', callId: child.callId, tool: 'writeDocument', args: '{"markdown":"x"}' } as AgentEvent
                yield { seq: 2, type: 'run.suspended', reason: 'waiting_tools', pendingCallIds: [child.callId] } as AgentEvent
            })()
        },
        async resume(runId: string, payload: any): Promise<AsyncGenerator<AgentEvent>> {
            resumes.push({ runId, payload })
            return (async function* () {
                yield { seq: 3, type: 'tool.completed', callId: 'ignored', tool: 'writeDocument', ok: true } as AgentEvent
                yield { seq: 4, type: 'run.completed', finishReason: 'stop' } as AgentEvent
            })()
        },
        async getRun() {
            throw new Error('getRun must not be needed when calls arrived on the stream')
        },
    }

    let inFlight = 0
    let maxInFlight = 0
    const worker = new SubRunWorker({
        client: fakeClient as any,
        executeTool: async (callId, _tool, _args, owner) => {
            inFlight += 1
            maxInFlight = Math.max(maxInFlight, inFlight)
            await new Promise(resolve => setTimeout(resolve, 20))
            inFlight -= 1
            return { ok: true, result: { callId, owner } }
        },
        onEvent: (runId, event) => { eventsSeen.push(`${runId}:${event.type}`) },
        onSettled: (runId, settlement) => { settled.push(`${runId}:${settlement}`) },
    })

    worker.attach('child-a')
    worker.attach('child-b')

    await waitFor(() => settled.length === 2, 3000)

    assert.equal(maxInFlight, 2, 'two children must have a tool call in flight at the same time')
    assert.deepEqual(
        resumes.map(entry => entry.runId).sort(),
        ['child-a', 'child-b'],
        'each child must be resumed directly, by its own run id'
    )
    const resumedCalls = resumes.flatMap(entry => entry.payload.toolResults.map((r: any) => r.callId)).sort()
    assert.deepEqual(resumedCalls, ['call-a', 'call-b'])
    assert.ok(
        resumes.every(entry => entry.payload.action === 'tool_results'),
        'children are resumed with their own tool results'
    )
    assert.deepEqual(settled.sort(), ['child-a:completed', 'child-b:completed'])
    assert.ok(eventsSeen.includes('child-a:text.delta') === false, 'unrelated event types are ignored by the check script')
    assert.deepEqual(worker.activeRunIds, [], 'settled children must be detached')
    worker.dispose()
}

async function checkChildResumeFailureKeepsToolResults(): Promise<void> {
    // A child's resume POST can fail in flight (gateway 5xx, connection
    // starvation, header timeout) while the child is parked in WAITING_TOOLS.
    // Its tool results must stay queued and be re-submitted — dropping them
    // stranded the child forever: the call kept spinning in the UI and a parent
    // parked in `wait_for_children` never returned.
    let resumeAttempts = 0
    let toolExecutions = 0
    const settled: string[] = []

    const fakeClient = {
        // A tail from afterSeq >= 2 has nothing new to replay: the child is
        // parked server-side waiting for the tool results.
        streamEvents(_runId: string, afterSeq = 0): AsyncGenerator<AgentEvent> {
            return (async function* () {
                if (afterSeq >= 2) return
                yield { seq: 1, type: 'tool.requested', callId: 'call-a', tool: 'writeDocument', args: '{"markdown":"x"}' } as AgentEvent
                yield { seq: 2, type: 'run.suspended', reason: 'waiting_tools', pendingCallIds: ['call-a'] } as AgentEvent
            })()
        },
        async resume(): Promise<AsyncGenerator<AgentEvent>> {
            resumeAttempts += 1
            if (resumeAttempts === 1) throw new Error('Resume failed (502)')
            return (async function* () {
                yield { seq: 3, type: 'run.completed', finishReason: 'stop' } as AgentEvent
            })()
        },
        async getRun() {
            return { pendingTools: [{ callId: 'call-a', tool: 'writeDocument', argsJson: '{"markdown":"x"}' }] }
        },
    }

    const worker = new SubRunWorker({
        client: fakeClient as any,
        executeTool: async () => {
            toolExecutions += 1
            return { ok: true, result: { done: true } }
        },
        onSettled: (runId, settlement) => { settled.push(`${runId}:${settlement}`) },
    })

    worker.attach('child-a')
    await waitFor(() => settled.length === 1, 8000)

    assert.ok(resumeAttempts >= 2, 'a failed resume must be retried, not dropped')
    assert.equal(toolExecutions, 1, 'the retry must not re-execute the tool')
    assert.deepEqual(settled, ['child-a:completed'], 'the child must still reach its terminal state')
    worker.dispose()
}

async function checkStaleRunViewDoesNotDropPendingCalls(): Promise<void> {
    // The backend emits run.suspended BEFORE the new pending list is visible
    // through GET /runs/{id} (the run's hot state is written after the event).
    // A view older than the suspend must not prune the batch: dropping it left
    // the call "running" until the server's 10-minute tool timeout.
    const resumes: any[] = []
    const settled: string[] = []
    let executions = 0

    const fakeClient = {
        streamEvents(_runId: string, afterSeq = 0): AsyncGenerator<AgentEvent> {
            return (async function* () {
                if (afterSeq >= 2) return
                yield { seq: 1, type: 'tool.requested', callId: 'call-a', tool: 'readFile', args: '{}' } as AgentEvent
                yield { seq: 2, type: 'run.suspended', reason: 'waiting_tools', pendingCallIds: ['call-a'] } as AgentEvent
            })()
        },
        async resume(_runId: string, payload: any): Promise<AsyncGenerator<AgentEvent>> {
            resumes.push(payload)
            return (async function* () {
                yield { seq: 3, type: 'run.completed', finishReason: 'stop' } as AgentEvent
            })()
        },
        // Stale: the pause at seq 2 is not visible yet, and no call is listed.
        async getRun() {
            return { status: 'RUNNING', lastSeq: 0, pendingTools: [] }
        },
    }

    const worker = new SubRunWorker({
        client: fakeClient as any,
        executeTool: async () => { executions += 1; return { ok: true, result: 'contents' } },
        onSettled: (runId, settlement) => { settled.push(`${runId}:${settlement}`) },
    })

    worker.attach('child-a')
    await waitFor(() => settled.length === 1, 5000)

    assert.equal(executions, 1, 'a stale run view must not suppress a batch the suspend announced')
    assert.equal(resumes.length, 1, 'the child must still be resumed with its result')
    assert.deepEqual(
        resumes[0].toolResults.map((r: any) => r.callId),
        ['call-a']
    )
    worker.dispose()
}

async function checkParkedChildWatchdogRecovers(): Promise<void> {
    // Nothing follows the suspend on the stream, and the first view still claims
    // no pending call. The watchdog must re-check later and answer the call once
    // the server reports it, instead of waiting for the tool timeout.
    let viewReads = 0
    const settled: string[] = []
    const resumes: any[] = []

    const fakeClient = {
        streamEvents(_runId: string, afterSeq = 0): AsyncGenerator<AgentEvent> {
            return (async function* () {
                if (afterSeq >= 2) return
                yield { seq: 1, type: 'tool.requested', callId: 'call-b', tool: 'readFile', args: '{}' } as AgentEvent
                yield { seq: 2, type: 'run.suspended', reason: 'waiting_tools', pendingCallIds: ['call-b'] } as AgentEvent
            })()
        },
        async getRun() {
            viewReads += 1
            return viewReads === 1
                // Contradiction: parked, yet nothing listed (the race window).
                ? { status: 'WAITING_TOOLS', lastSeq: 2, pendingTools: [] }
                : {
                    status: 'WAITING_TOOLS',
                    lastSeq: 2,
                    pendingTools: [{ callId: 'call-b', tool: 'readFile', argsJson: '{}' }],
                }
        },
        async resume(_runId: string, payload: any): Promise<AsyncGenerator<AgentEvent>> {
            resumes.push(payload)
            return (async function* () {
                yield { seq: 3, type: 'run.completed', finishReason: 'stop' } as AgentEvent
            })()
        },
    }

    const worker = new SubRunWorker({
        client: fakeClient as any,
        executeTool: async () => ({ ok: true, result: 'contents' }),
        onSettled: (runId, settlement) => { settled.push(`${runId}:${settlement}`) },
    })

    worker.attach('child-a')
    await waitFor(() => settled.length === 1, 15000)

    assert.ok(viewReads >= 2, 'the parked child must be re-checked, not left tailing a silent stream')
    assert.equal(resumes.length, 1)
    assert.deepEqual(settled, ['child-a:completed'])
    worker.dispose()
}

async function checkSettledChildIsNotRedriven(): Promise<void> {
    // A settled child must never be driven again: attach() would replay its whole
    // log from seq 0, and the parent's sub.completed is withheld while it parks
    // on children — so the old code replayed every finished child on every event
    // of every other child (holding the child stream slots the live runs need).
    let streams = 0
    const settled: string[] = []
    const fakeClient = {
        streamEvents(): AsyncGenerator<AgentEvent> {
            streams += 1
            return (async function* () {
                yield { seq: 1, type: 'run.completed', finishReason: 'stop' } as AgentEvent
            })()
        },
        async resume(): Promise<AsyncGenerator<AgentEvent>> {
            return (async function* () { /* unused */ })()
        },
        async getRun() {
            return { status: 'COMPLETED', lastSeq: 1, pendingTools: [] }
        },
    }
    const worker = new SubRunWorker({
        client: fakeClient as any,
        executeTool: async () => ({ ok: true }),
        onSettled: (runId, settlement) => { settled.push(`${runId}:${settlement}`) },
    })

    worker.attach('child-a')
    await waitFor(() => settled.length === 1, 3000)
    worker.attach('child-a')
    await new Promise(resolve => setTimeout(resolve, 150))

    assert.equal(streams, 1, 'a terminal child must not be re-attached and replayed')
    assert.deepEqual(worker.activeRunIds, [])
    worker.dispose()
}

async function checkLostSuspendFrameStillServes(): Promise<void> {
    // Only the tool.requested frame arrives (the suspend frame was lost and the
    // stream closed). The request alone must leave the child watched, so the run
    // view drives the call instead of a silent tail.
    const settled: string[] = []
    const resumes: any[] = []
    const fakeClient = {
        streamEvents(_runId: string, afterSeq = 0): AsyncGenerator<AgentEvent> {
            return (async function* () {
                if (afterSeq >= 1) return
                yield { seq: 1, type: 'tool.requested', callId: 'call-c', tool: 'readFile', args: '{}' } as AgentEvent
            })()
        },
        async getRun() {
            return { status: 'RUNNING', lastSeq: 0, pendingTools: [] }
        },
        async resume(_runId: string, payload: any): Promise<AsyncGenerator<AgentEvent>> {
            resumes.push(payload)
            return (async function* () {
                yield { seq: 2, type: 'run.completed', finishReason: 'stop' } as AgentEvent
            })()
        },
    }
    const worker = new SubRunWorker({
        client: fakeClient as any,
        executeTool: async () => ({ ok: true, result: 'contents' }),
        onSettled: (runId, settlement) => { settled.push(`${runId}:${settlement}`) },
    })

    worker.attach('child-a')
    await waitFor(() => settled.length === 1, 15000)

    assert.equal(resumes.length, 1, 'a request whose suspend frame was lost must still be served')
    assert.deepEqual(resumes[0].toolResults.map((r: any) => r.callId), ['call-c'])
    worker.dispose()
}

function checkWatchdogReachesItsForcePass(): void {
    // The watchdog must ESCALATE on its own: with the server parked there is no
    // further event, so a pass that only runs on the next state change fires once
    // ("第 1 次等待") and the run hangs until the server's ten-minute tool timeout.
    // The schedule is therefore a pure function of the pass count.
    assert.deepEqual(
        [0, 1, 2, 3, 4, 9].map(pendingAckBackoffMs),
        [3_000, 6_000, 12_000, 20_000, 20_000, 20_000],
        'the watchdog backs off 3s → 6s → 12s and caps at 20s'
    )
    assert.equal(pendingAckForcesExecution(0), false, 'pass 1 waits')
    assert.equal(pendingAckForcesExecution(1), false, 'pass 2 waits')
    assert.equal(pendingAckForcesExecution(2), false, 'pass 3 waits')
    assert.equal(pendingAckForcesExecution(3), true, 'pass 4 must execute — that is the whole point')
    assert.equal(
        pendingAckBackoffMs(0) + pendingAckBackoffMs(1) + pendingAckBackoffMs(2),
        21_000,
        'a page switch gets ≈21s to settle before the batch runs anyway'
    )
    assert.equal(pendingAckBackoffMs(-1), 3_000, 'a negative count must not shorten the first pass')

    // Simulate the loop the hook runs: every waiting pass arms the next one, so a
    // stream with nothing further to say still ends in a forced execution. Before
    // the fix the chain died after the first pass — that was the hang.
    let waitedMs = 0
    let waitPasses = 0
    while (!pendingAckForcesExecution(waitPasses)) {
        waitedMs += pendingAckBackoffMs(waitPasses)
        waitPasses += 1
        assert.ok(waitPasses < 10, 'the watchdog must reach its force pass, not wait forever')
    }
    assert.equal(waitPasses, 3, 'three waits, then the fourth pass executes')
    assert.equal(waitedMs, 21_000, 'the whole escalation stays far below the 600s tool timeout')
}

function checkBuiltinProtocolToolsReadNoEditor(): void {
    // `load_skill` and the background-task tools are protocol-level
    // (`scope: 'any'`): they touch no editor, so the frontend-tool gate must run
    // them on a surface with no document (a plugin route, a released offscreen
    // session). Classifying them from the tool RECORD alone — which is all the SDK
    // fallback has — called them editor-bound and parked their batch behind an
    // editor that was never coming.
    assert.equal(inferToolNeedsEditor('load_skill'), false, 'load_skill needs no editor')
    assert.equal(inferToolNeedsEditor('listBackgroundTasks'), false, 'background-task tools need no editor')
    assert.equal(inferToolNeedsEditor('getBackgroundTask'), false)
    assert.equal(inferToolNeedsEditor('cancelBackgroundTask'), false)
    assert.equal(inferToolNeedsEditor('getDocumentStructure'), true, 'document tools stay editor-bound')
    assert.equal(inferToolNeedsEditor('write'), true, 'document writes stay editor-bound')
    assert.equal(inferToolNeedsEditor('no-such-tool-at-all'), true, 'an unknown tool is never assumed safe')
    assert.equal(
        inferToolNeedsEditor('writePluginProjectFile', { requiresEditor: false }),
        false,
        'a plugin tool that declared no editor dependency is honoured'
    )
    assert.equal(
        inferToolNeedsEditor('somePluginDocumentTool', { requiresEditor: true }),
        true,
        'a plugin tool that declared an editor dependency is honoured'
    )
    assert.equal(
        inferToolNeedsEditor('somePluginToolWithoutFlag'),
        true,
        'a plugin tool with no declaration is treated as editor-bound'
    )
}

function checkPendingAckDecision(): void {
    // The parent-path watchdog decides whether an unacknowledged batch must be
    // re-submitted; the run view is the authority (same rule as the child worker).
    assert.equal(decidePendingAck(null, ['c1']), 'wait', 'an unknown view must not settle the batch')
    assert.equal(
        decidePendingAck({ status: 'WAITING_TOOLS', pendingTools: [{ callId: 'c1' }] }, ['c1']),
        'resubmit',
        'still parked on our call → re-submit'
    )
    assert.equal(
        decidePendingAck({ status: 'WAITING_TOOLS', pendingTools: [] }, ['c1']),
        'ack',
        'nothing pending server-side → the batch was applied'
    )
    assert.equal(
        decidePendingAck({ status: 'RUNNING', pendingTools: [{ callId: 'c1' }] }, ['c1']),
        'ack',
        'a run that is not parked is not waiting for us'
    )
    assert.equal(
        decidePendingAck({ status: 'SUSPENDED', pendingTools: [{ callId: 'c2' }] }, ['c1']),
        'ack',
        'another call pending means ours was applied'
    )
    assert.equal(decidePendingAck({ status: 'WAITING_TOOLS' }, ['c1']), 'ack')
    assert.equal(decidePendingAck({ status: 'WAITING_TOOLS', pendingTools: [{ callId: 'c1' }] }, []), 'ack')
}

function checkEditorIndependentBatchRunsWithoutGate(): void {
    // The chat's edit target is not always ready (page switch, plugin route with
    // no document). A batch whose tools declare no editor dependency must still be
    // executed — that is what froze `writePluginProjectFile` until tool_timeout.
    const tools: Record<string, string> = { c1: 'writePluginProjectFile', c2: 'readPluginProjectFile' }
    const toolOf = (callId: string) => tools[callId]
    const fileTool = (name: string) => !name.endsWith('PluginProjectFile')
    assert.equal(
        pendingBatchIsEditorIndependent(['c1', 'c2'], toolOf, fileTool),
        true,
        'file/studio tools need no editor'
    )
    assert.equal(
        pendingBatchIsEditorIndependent(['c1'], toolOf, () => true),
        false,
        'an editor-bound tool keeps the batch gated'
    )
    assert.equal(
        pendingBatchIsEditorIndependent(['c1', 'unknown'], callId => callId === 'c1' ? tools.c1 : undefined, () => false),
        false,
        'a call with no known tool is never treated as safe'
    )
    assert.equal(
        pendingBatchIsEditorIndependent([], toolOf, () => false),
        false,
        'an empty batch is not "independent"'
    )
    assert.deepEqual(
        executablePendingCalls(['c1', 'c2', 'c3'], toolOf, fileTool, false),
        ['c1', 'c2'],
        'a mixed batch runs its file/studio calls immediately and keeps the editor-bound one pending'
    )
    assert.deepEqual(
        executablePendingCalls(['c1', 'c2', 'c3'], toolOf, fileTool, true),
        ['c1', 'c2', 'c3'],
        'the forced pass includes editor-bound calls'
    )
    assert.deepEqual(
        executablePendingCalls(['unknown'], toolOf, fileTool, false),
        [],
        'an unknown call is never selected by the safe subset'
    )
}

function checkPendingCandidatesComeFromTheTapeToo(): void {
    // A cut stream can drop the run.suspended frame: the tape then shows the calls
    // as running while pendingToolIds stays empty. Keying the batch on
    // pendingToolIds alone left those calls spinning until the server's tool
    // timeout, so the candidate set must cover both sources.
    const calls = [
        { callId: 'c1', status: 'running' },
        { callId: 'c2', status: 'success' },
        { callId: 'c3', status: 'running', subRunId: 'child-a' },
        { callId: 'c5', status: 'running', kind: 'backend' as const },
    ]
    assert.deepEqual(
        pendingCallIdCandidates(['c4'], calls).sort(),
        ['c1', 'c4'],
        'tape-running parent calls join the suspended batch (children, backend and answered calls do not)'
    )
    assert.deepEqual(pendingCallIdCandidates([], []), [])
}

function checkAckPendingSettlesTheTape(): void {
    // After the server stops waiting for a call, nothing will ever emit its
    // tool.completed: the local record must stop spinning, and only the named
    // calls may be touched.
    const base = {
        ...initialState,
        phase: 'waiting-tools' as const,
        runId: 'run-1',
        pendingToolIds: ['c1', 'c2'],
        toolCalls: [
            { callId: 'c1', tool: 'readFile', args: {}, status: 'running' as const },
            { callId: 'c2', tool: 'readFile', args: {}, status: 'running' as const },
        ],
    }
    const next = reducer(base, { type: 'ack-pending', callIds: ['c1'] })
    assert.deepEqual(next.pendingToolIds, ['c2'])
    assert.equal(next.phase, 'waiting-tools', 'other calls are still outstanding')
    assert.equal(next.toolCalls[0].status, 'error', 'the acked call stops running')
    assert.match(next.toolCalls[0].error ?? '', /未回执/)
    assert.equal(next.toolCalls[1].status, 'running', 'an unacked call keeps its state')

    const done = reducer({ ...next, pendingToolIds: ['c2'] }, { type: 'ack-pending', callIds: ['c2'] })
    assert.deepEqual(done.pendingToolIds, [])
    assert.equal(done.phase, 'streaming', 'with nothing outstanding the phase leaves waiting-tools')
}

function checkTodoSnapshotsReplaceTheList(): void {
    // `todo.updated` carries the WHOLE list, so a reconnect that only saw the
    // last frame still lands on the authoritative state — never a half-merged one.
    const first = reducer(initialState, {
        type: 'event',
        event: {
            seq: 1,
            type: 'todo.updated',
            items: [
                { id: 't1', title: '读现状', status: 'completed' },
                { id: 't2', title: '改代码', status: 'in_progress' },
            ],
        },
    })
    assert.equal(first.todos.length, 2)
    assert.equal(first.todos[1].status, 'in_progress')

    const second = reducer(first, {
        type: 'event',
        event: { seq: 2, type: 'todo.updated', items: [{ id: 't2', title: '改代码', status: 'completed' }] },
    })
    assert.equal(second.todos.length, 1, 'the snapshot replaces the previous list')
    assert.equal(second.todos[0].status, 'completed')

    // A new run must not inherit the previous run's task list.
    const fresh = reducer(second, { type: 'run-created', runId: 'run-2', lastSeq: 0, text: '', phase: 'streaming' })
    assert.deepEqual(fresh.todos, [])
}

function checkTerminalWithoutMessageKeepsTheRealError(): void {
    // A terminal synthesised from the run view can carry no message (older
    // rows, a view built from status only). Reporting "unknown error" replaced
    // the failure we had already shown with a blank one.
    const running = reducer(initialState, {
        type: 'event',
        event: { seq: 1, type: 'run.created', runId: 'run-1', conversationId: 'conv-1' },
    })
    const failed = reducer(running, {
        type: 'event',
        event: { seq: 2, type: 'run.failed', code: 'llm_error', error: '模型调用失败（502）' },
    })
    assert.equal(failed.phase, 'failed')
    assert.equal(failed.error, '模型调用失败（502）')

    const blank = reducer(failed, { type: 'event', event: { seq: 3, type: 'run.failed' } })
    assert.equal(blank.phase, 'failed')
    assert.equal(blank.error, '模型调用失败（502）', 'a blank terminal must not erase the real reason')

    const alone = reducer(running, { type: 'event', event: { seq: 2, type: 'run.failed' } })
    assert.match(alone.error ?? '', /没有返回原因/, 'with nothing to keep, say so in Chinese instead of "unknown error"')
}

async function waitFor(predicate: () => boolean, timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
        if (predicate()) return
        await new Promise(resolve => setTimeout(resolve, 5))
    }
    throw new Error('timed out waiting for condition')
}

async function checkExecutorHonorsToolAllowList(): Promise<void> {
    let ran = 0
    const executor = new EditorToolExecutor({
        resolveTools: () => ({
            allowedTool: {
                description: 'ok',
                inputSchema: {},
                execute: async () => { ran += 1; return 'allowed' },
            },
            blockedTool: {
                description: 'no',
                inputSchema: {},
                execute: async () => { ran += 1; return 'blocked' },
            },
        }),
        // A custom agent enabled only `allowedTool`. The catalog would not
        // advertise the other one, but a stale transcript (or a delegated child)
        // can still ask for it: execution has to refuse.
        isToolAllowed: (name: string) => name === 'allowedTool',
    })

    const allowed = await executor.execute('call-ok', 'allowedTool', {})
    assert.equal(allowed.ok, true)
    assert.equal(ran, 1)

    const refused = await executor.execute('call-no', 'blockedTool', {})
    assert.equal(refused.ok, false, 'a tool outside the run allow-list must not execute')
    assert.match(String(refused.error), /没有被当前 Agent 启用/)
    assert.equal(ran, 1, 'the refused tool must not run')

    // An unrestricted run (no allow-list) keeps executing everything.
    const open = new EditorToolExecutor({
        resolveTools: () => ({
            anything: { description: 'x', inputSchema: {}, execute: async () => 'ran' },
        }),
    })
    assert.equal((await open.execute('call-open', 'anything', {})).ok, true)
}

async function main(): Promise<void> {
    await checkExecutorSingleFlight()
    await checkInBandErrorIsFailure()
    checkToolBatchSnapshot()
    checkPendingAckDecision()
    checkWatchdogReachesItsForcePass()
    checkBuiltinProtocolToolsReadNoEditor()
    checkEditorIndependentBatchRunsWithoutGate()
    checkPendingCandidatesComeFromTheTapeToo()
    checkAckPendingSettlesTheTape()
    checkTodoSnapshotsReplaceTheList()
    checkTerminalWithoutMessageKeepsTheRealError()
    checkSerializableResults()
    checkStreamSequenceRules()
    await checkCrlfSseFrames()
    await checkStreamIdleWatchdog()
    await checkDocumentWriteSerialization()
    await checkToolDeadlineUnsticksAHangingTool()
    await checkToolsWaitingForAUserOutliveTheDeadline()
    await checkExecutorOwnerAndWriteLease()
    await checkExecutorHonorsToolAllowList()
    await checkSubRunWorkersRunInParallel()
    await checkChildResumeFailureKeepsToolResults()
    await checkStaleRunViewDoesNotDropPendingCalls()
    await checkParkedChildWatchdogRecovers()
    await checkSettledChildIsNotRedriven()
    await checkLostSuspendFrameStillServes()
    checkMissingRunIsRecognised()
    checkStoppedTurnContext()
    checkMergeRefusesToClobber()
    console.log('agent-core checks passed')
}

void main()
