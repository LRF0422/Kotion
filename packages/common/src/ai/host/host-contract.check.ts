/**
 * Executable checks for the Agent Host contracts.
 *
 * These pin the decisions that are easy to get subtly wrong and expensive to
 * debug once a loop runs on a client:
 *
 * - which events may move a run between states (and which must be rejected);
 * - when a lease is still usable, and that fencing is equality — a host with an
 *   older token must lose even though its token is "still valid-looking";
 * - that streaming tool-call fragments merge exactly like the Java
 *   accumulator (the two hosts must agree on what the model asked for);
 * - that adoption of a run with unavailable tools is *reported*, not silent.
 *
 * `pnpm --filter @kn/common check:agent-host` compiles and runs this.
 */
import { AGENT_HOST_APIS, fillAgentHostPath } from './protocol'
import {
    AgentRunTransitionError,
    assertContiguousSeq,
    canAcceptInput,
    isActiveStatus,
    isTerminalStatus,
    nextRunStatus,
} from './run-machine'
import {
    DEFAULT_LEASE_TTL_MS,
    canClaim,
    claimRetryDelayMs,
    fenceIsValid,
    fenceMatches,
    leaseIsLive,
    mustStopWriting,
    nextFencingToken,
    renewalDelayMs,
} from './lease'
import { ToolCallAccumulator } from './tool-call-accumulator'
import { isTruncatedFinish } from './llm'
import { adoptionReport, missingRunCapabilities, preferredBackgroundHost } from './host'
import type { AgentRunLease, AgentRunEnvelope } from './protocol'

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

function throws(fn: () => unknown): boolean {
    try {
        fn()
        return false
    } catch {
        return true
    }
}

// ============================================================================
console.log('\nrun state machine')
// ============================================================================

check('a queued run starts on run.created',
    nextRunStatus({ status: 'QUEUED' }, { type: 'run.created' }) === 'RUNNING')
check('run.created is rejected once running',
    throws(() => nextRunStatus({ status: 'RUNNING' }, { type: 'run.created' })))
check('deltas keep a running run running',
    nextRunStatus({ status: 'RUNNING' }, { type: 'text.delta' }) === 'RUNNING' &&
    nextRunStatus({ status: 'RUNNING' }, { type: 'reasoning.delta' }) === 'RUNNING')
check('deltas are rejected before the run starts',
    throws(() => nextRunStatus({ status: 'QUEUED' }, { type: 'text.delta' })))
check('a tool request keeps the run running',
    nextRunStatus({ status: 'RUNNING' }, { type: 'tool.requested' }) === 'RUNNING')

check('waiting for client tools parks as WAITING_TOOLS',
    nextRunStatus({ status: 'RUNNING' }, { type: 'run.suspended', reason: 'waiting_tools' }) === 'WAITING_TOOLS')
check('the server-only client_detached edge may park a tool wait further',
    nextRunStatus({ status: 'WAITING_TOOLS' }, { type: 'run.suspended', reason: 'waiting_tools' }) === 'SUSPENDED')
check('plan approval parks as SUSPENDED',
    nextRunStatus({ status: 'RUNNING' }, { type: 'run.suspended', reason: 'plan_approval' }) === 'SUSPENDED')
check('budget parks as SUSPENDED',
    nextRunStatus({ status: 'RUNNING' }, { type: 'run.suspended', reason: 'budget' }) === 'SUSPENDED')

check('a completed tool keeps WAITING_TOOLS while calls remain',
    nextRunStatus({ status: 'WAITING_TOOLS', pendingToolCalls: 2 }, { type: 'tool.completed' }) === 'WAITING_TOOLS')
check('the last completed tool resumes the run',
    nextRunStatus({ status: 'WAITING_TOOLS', pendingToolCalls: 0 }, { type: 'tool.completed' }) === 'RUNNING')
check('a backend tool completing while RUNNING does not park the run',
    nextRunStatus({ status: 'RUNNING', pendingToolCalls: 3 }, { type: 'tool.completed' }) === 'RUNNING')
check('an unknown pending count keeps the run parked instead of guessing',
    nextRunStatus({ status: 'WAITING_TOOLS' }, { type: 'tool.completed' }) === 'WAITING_TOOLS')
check('tool.completed is rejected in QUEUED',
    throws(() => nextRunStatus({ status: 'QUEUED' }, { type: 'tool.completed' })))

check('a child completing wakes a parent parked on children',
    nextRunStatus({ status: 'SUSPENDED', suspendReason: 'children' }, { type: 'sub.completed' }) === 'RUNNING')
check('a child failing also wakes the parent',
    nextRunStatus({ status: 'SUSPENDED', suspendReason: 'children' }, { type: 'sub.failed' }) === 'RUNNING')
check('a child event cannot wake a plan-approval park',
    throws(() => nextRunStatus({ status: 'SUSPENDED', suspendReason: 'plan_approval' }, { type: 'sub.completed' })))

check('completing from RUNNING is terminal',
    nextRunStatus({ status: 'RUNNING' }, { type: 'run.completed' }) === 'COMPLETED')
check('failing from WAITING_TOOLS is terminal',
    nextRunStatus({ status: 'WAITING_TOOLS' }, { type: 'run.failed' }) === 'FAILED')
check('cancelling a parked run works',
    nextRunStatus({ status: 'SUSPENDED', suspendReason: 'budget' }, { type: 'run.cancelled' }) === 'CANCELLED')
check('terminal states absorb nothing',
    throws(() => nextRunStatus({ status: 'COMPLETED' }, { type: 'run.completed' })) &&
    throws(() => nextRunStatus({ status: 'FAILED' }, { type: 'text.delta' })) &&
    throws(() => nextRunStatus({ status: 'CANCELLED' }, { type: 'run.cancelled' })))
check('an unknown event type is rejected',
    throws(() => nextRunStatus({ status: 'RUNNING' }, { type: 'mystery.event' })))
check('a transition error names both the status and the event', (() => {
    try {
        nextRunStatus({ status: 'QUEUED' }, { type: 'tool.completed' })
        return false
    } catch (error) {
        return error instanceof AgentRunTransitionError &&
            error.status === 'QUEUED' && error.eventType === 'tool.completed'
    }
})())

check('terminal / active classification matches the platform statuses',
    isTerminalStatus('COMPLETED') && isTerminalStatus('FAILED') && isTerminalStatus('CANCELLED') &&
    isActiveStatus('QUEUED') && isActiveStatus('RUNNING') && isActiveStatus('WAITING_TOOLS') &&
    isActiveStatus('SUSPENDED'))

// ============================================================================
console.log('\ninput acceptance')
// ============================================================================

check('tool results are accepted while parked',
    canAcceptInput({ status: 'WAITING_TOOLS' }, 'tool_results') &&
    canAcceptInput({ status: 'SUSPENDED', suspendReason: 'plan_approval' }, 'tool_results'))
check('tool results are not accepted mid-generation',
    !canAcceptInput({ status: 'RUNNING' }, 'tool_results'))
check('plan decisions need a plan park',
    canAcceptInput({ status: 'SUSPENDED', suspendReason: 'plan_approval' }, 'plan_decision') &&
    !canAcceptInput({ status: 'SUSPENDED', suspendReason: 'budget' }, 'plan_decision'))
check('budget decisions need a budget park',
    canAcceptInput({ status: 'SUSPENDED', suspendReason: 'budget' }, 'budget_decision') &&
    !canAcceptInput({ status: 'SUSPENDED', suspendReason: 'plan_approval' }, 'budget_decision'))
check('a user turn is accepted while active but not after the end',
    canAcceptInput({ status: 'RUNNING' }, 'user_message') &&
    !canAcceptInput({ status: 'COMPLETED' }, 'user_message'))
check('an unknown input kind is refused',
    !canAcceptInput({ status: 'RUNNING' }, 'something_else'))

// ============================================================================
console.log('\nevent sequence')
// ============================================================================

check('a contiguous batch passes',
    (() => {
        assertContiguousSeq([{ seq: 4 }, { seq: 5 }, { seq: 6 }], 3)
        return true
    })() && true)
check('an empty batch always passes',
    (() => {
        assertContiguousSeq([], 99)
        return true
    })())
check('a gap is rejected',
    throws(() => assertContiguousSeq([{ seq: 4 }, { seq: 6 }], 3)))
check('a batch starting too early is rejected',
    throws(() => assertContiguousSeq([{ seq: 2 }], 3)))
check('a duplicated seq is rejected',
    throws(() => assertContiguousSeq([{ seq: 4 }, { seq: 4 }], 3)))

// ============================================================================
console.log('\nlease + fencing')
// ============================================================================

const now = 1_000_000
const lease: AgentRunLease = {
    runId: 'run-1',
    hostId: 'host-a',
    deviceId: 'tab-1',
    fencingToken: 7,
    ttlMs: DEFAULT_LEASE_TTL_MS,
    acquiredAt: now,
    expiresAt: now + 30_000,
}

check('a fresh lease is live', leaseIsLive(lease, now + 1))
check('an expired lease is not live', !leaseIsLive(lease, now + 30_000 + 5_000))
check('a missing lease is never live', !leaseIsLive(null, now) && !leaseIsLive(undefined, now))
check('renewal is not due immediately', renewalDelayMs(lease, now) > 0)
check('renewal is due at the heartbeat point', renewalDelayMs(lease, now + 10_000) === 0)

check('a live lease held by another host blocks claiming',
    canClaim(lease, now, 'host-b').ok === false && canClaim(lease, now, 'host-b').reason === 'held_by_other')
check('a host re-claiming its own live lease is told it already owns it',
    canClaim(lease, now, 'host-a').reason === 'already_owned')
check('an expired lease is claimable again',
    canClaim(lease, now + 120_000).ok === true)
check('an expired lease is not claimable during the takeover cooldown',
    canClaim(lease, now + 30_000 + 500).ok === false)
check('a zero cooldown allows immediate takeover',
    canClaim(lease, now + 30_000 + 1, undefined, 0).ok === true)
check('fencing tokens increase strictly',
    nextFencingToken(null) === 1 && nextFencingToken(0) === 1 &&
    nextFencingToken(1) === 2 && nextFencingToken(41) === 42)
check('fencing is equality, not "greater or equal"',
    fenceMatches(7, 7) && !fenceMatches(7, 6) && !fenceMatches(7, 8) && !fenceMatches(7, NaN))

check('a fence from the wrong host is rejected',
    !fenceIsValid(lease, { runId: 'run-1', hostId: 'host-b', fencingToken: 7 }, now))
check('a fence from the wrong run is rejected',
    !fenceIsValid(lease, { runId: 'run-2', hostId: 'host-a', fencingToken: 7 }, now))
check('a stale fence is rejected',
    !fenceIsValid(lease, { runId: 'run-1', hostId: 'host-a', fencingToken: 6 }, now))
check('a live correct fence is accepted',
    fenceIsValid(lease, { runId: 'run-1', hostId: 'host-a', fencingToken: 7 }, now + 1))
check('an expired lease invalidates an otherwise correct fence',
    !fenceIsValid(lease, { runId: 'run-1', hostId: 'host-a', fencingToken: 7 }, now + 60_000))

check('a terminal run must not be written even with a live lease',
    mustStopWriting('COMPLETED', lease, now))
check('an expired lease stops the writer', mustStopWriting('RUNNING', lease, now + 60_000))
check('a healthy writer keeps going', !mustStopWriting('RUNNING', lease, now + 1))

check('claim retry backs off and is capped',
    claimRetryDelayMs(0) < claimRetryDelayMs(3) && claimRetryDelayMs(30) <= 12_500)

// ============================================================================
console.log('\ntool-call accumulation')
// ============================================================================

{
    const acc = new ToolCallAccumulator()
    acc.onFragment({ id: 'call_1', index: 0, name: 'editPage', argumentsDelta: '{"page' })
    acc.onFragment({ index: 0, argumentsDelta: 'Id":"p1"}' })
    const calls = acc.results()
    check('id + name on the first fragment, args split across fragments',
        calls.length === 1 && calls[0].callId === 'call_1' && calls[0].name === 'editPage' &&
        calls[0].arguments === '{"pageId":"p1"}', calls)
    check('hasFragments reports activity', acc.hasFragments())
}

{
    const acc = new ToolCallAccumulator()
    acc.onFragment({ index: 1, argumentsDelta: '{"a":1}' })
    acc.onFragment({ index: 0, name: 'searchPages', argumentsDelta: '{}' })
    acc.onFragment({ index: 1, name: 'createPage' })
    const calls = acc.results()
    check('index-only first fragments still merge by index',
        calls.length === 2 && calls[0].index === 1 && calls[0].name === 'createPage' &&
        calls[1].index === 0 && calls[1].name === 'searchPages', calls)
    check('first-seen order is preserved', calls[0].index === 1 && calls[1].index === 0)
}

{
    const acc = new ToolCallAccumulator()
    acc.onFragment({ id: 'dup', index: 0, name: 'a', argumentsDelta: '{"x":' })
    acc.onFragment({ id: 'dup', index: 0, argumentsDelta: '1}' })
    check('a repeated id is one call, not two', acc.results().length === 1 && acc.results()[0].arguments === '{"x":1}')
}

{
    const acc = new ToolCallAccumulator()
    acc.onFragment({ name: 'noIds', argumentsDelta: '{}' })
    acc.onFragment({ name: 'second', argumentsDelta: '{}' })
    const calls = acc.results()
    check('fragments with no id and no index get synthetic ids',
        calls.length === 2 && calls[0].callId === 'gen-0' && calls[1].callId === 'gen-1', calls)
}

{
    const acc = new ToolCallAccumulator()
    acc.onFragment({ id: 'x', index: 0, name: 'a', argumentsDelta: '{}' })
    acc.reset()
    check('reset clears state between turns', !acc.hasFragments() && acc.results().length === 0)
}

check('empty and whitespace argument deltas do not corrupt the call',
    (() => {
        const acc = new ToolCallAccumulator()
        acc.onFragment({ id: 'x', index: 0, name: 'a' })
        acc.onFragment({ index: 0, argumentsDelta: '' })
        return acc.results()[0].arguments === ''
    })())

// ============================================================================
console.log('\nllm finish reasons')
// ============================================================================

check('length-capped finishes are detected',
    isTruncatedFinish('length') && isTruncatedFinish('max_tokens') && isTruncatedFinish('MAX_OUTPUT_TOKENS'.toLowerCase()))
check('normal finishes are not treated as truncation',
    !isTruncatedFinish('stop') && !isTruncatedFinish('tool_calls') && !isTruncatedFinish(undefined))

// ============================================================================
console.log('\nhost adoption')
// ============================================================================

const envelope = {
    toolCatalog: [
        { name: 'editPage' },
        { name: 'readPage' },
    ],
    deferredTools: [{ name: 'chartInsert' }],
} as unknown as Pick<AgentRunEnvelope, 'toolCatalog' | 'deferredTools' | 'noTools'>

check('missing tools include deferred ones and are sorted',
    JSON.stringify(missingRunCapabilities(envelope, { tools: ['readPage'] })) === JSON.stringify(['chartInsert', 'editPage']))
check('a fully capable host misses nothing',
    missingRunCapabilities(envelope, { tools: ['editPage', 'readPage', 'chartInsert'] }).length === 0)
check('a noTools run needs no capabilities',
    missingRunCapabilities({ toolCatalog: [], noTools: true }, { tools: [] }).length === 0)
check('adoption reports degraded tools instead of refusing',
    (() => {
        const report = adoptionReport(envelope, { tools: ['editPage', 'readPage'] })
        return report.adoptable && report.missingTools.length === 1 && !!report.reason
    })())

check('the preferred background host is desktop, then the oldest',
    (() => {
        const chosen = preferredBackgroundHost([
            { descriptor: { hostId: 'web-old', platform: 'web', startedAt: 1 }, capabilities: { tools: [], backgroundScheduling: true } },
            { descriptor: { hostId: 'desk-new', platform: 'desktop', startedAt: 5 }, capabilities: { tools: [], backgroundScheduling: true } },
            { descriptor: { hostId: 'desk-old', platform: 'desktop', startedAt: 2 }, capabilities: { tools: [], backgroundScheduling: true } },
        ])
        return chosen?.hostId === 'desk-old'
    })())
check('a web-only fleet falls back to the oldest tab',
    preferredBackgroundHost([
        { descriptor: { hostId: 'w2', platform: 'web', startedAt: 9 }, capabilities: { tools: [], backgroundScheduling: true } },
        { descriptor: { hostId: 'w1', platform: 'web', startedAt: 3 }, capabilities: { tools: [], backgroundScheduling: true } },
    ])?.hostId === 'w1')
check('hosts that cannot schedule in the background are not chosen',
    preferredBackgroundHost([
        { descriptor: { hostId: 'w1', platform: 'web', startedAt: 1 }, capabilities: { tools: [], backgroundScheduling: false } },
    ]) === null)

// ============================================================================
console.log('\nprotocol paths')
// ============================================================================

check('run paths are built from the singular spelling',
    fillAgentHostPath(AGENT_HOST_APIS.APPEND_EVENTS.url, { runId: 'r-1' }) === '/runs/r-1/events')
check('path parameters are encoded',
    fillAgentHostPath('/runs/:runId/claim', { runId: 'a/b c' }) === '/runs/a%2Fb%20c/claim')
check('a missing path parameter throws instead of leaking ":runId"',
    throws(() => fillAgentHostPath('/runs/:runId/claim', {})))
check('the LLM stream path is absolute and version-free',
    AGENT_HOST_APIS.LLM_STREAM.url === '/llm/stream')

console.log('\n' + pass + ' passed, ' + fail + ' failed')
process.exit(fail === 0 ? 0 : 1)