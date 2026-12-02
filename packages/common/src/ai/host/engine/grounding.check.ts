/**
 * Executable checks for grounding: the observation ledger, the index injected
 * into each turn, and the deterministic completion guard.
 *
 * These are pure-function tests. The engine-level "nudge then complete with a
 * report" path lives in `run-engine.check.ts`.
 *
 * `pnpm --filter @kn/common check:grounding` compiles and runs this.
 */
import type { AgentObservation } from './grounding'
import {
    appendObservation,
    buildObservationIndex,
    checkGrounding,
    isWriteTool,
    observationFromResult,
    trustForTool,
} from './grounding'
import { restoreRunState } from './state'
import type { AgentRunCheckpoint, AgentRunEnvelope } from '../protocol'

let pass = 0
let fail = 0

function check(name: string, cond: boolean, extra?: unknown): void {
    if (cond) {
        pass++
        console.log('  ok  ' + name)
    } else {
        fail++
        console.log('  FAIL ' + name, extra === undefined ? '' : extra)
    }
}

function observation(
    tool: string,
    status: AgentObservation['status'],
    extra: Partial<AgentObservation> = {}
): AgentObservation {
    return {
        id: `run-1:${tool}`,
        tool,
        status,
        trust: trustForTool(tool),
        startedAt: 1,
        finishedAt: 2,
        ...extra,
    }
}

function codes(report: { violations: Array<{ code: string }> }): string[] {
    return report.violations.map(violation => violation.code)
}

function envelope(): AgentRunEnvelope {
    return {
        runId: 'run-1',
        conversationId: 'conv-1',
        host: 'client',
        model: 'test-model',
        mode: 'execute',
        messages: [{ role: 'user', content: 'hi' }],
        toolCatalog: [],
        maxSteps: 10,
        createdAt: 0,
    }
}

function main(): void {
    console.log('grounding checks')

    // --- observation model -------------------------------------------------
    check(
        'a successful write observation verifies a completion claim',
        checkGrounding('已完成页面更新，共修改 3 个段落。', [
            observation('editPage', 'ok', { target: { kind: 'page', id: 'p1', rev: 3 } }),
        ], { now: 7 }).status === 'verified',
    )

    check(
        'claiming completion with no observations is unverified_action',
        codes(checkGrounding('已完成页面创建。', []))[0] === 'unverified_action',
    )

    check(
        'a read-only observation never verifies a write claim',
        codes(checkGrounding('已写入新内容。', [observation('readPage', 'ok')]))
            .includes('unverified_action'),
    )

    check(
        'a negated completion sentence is not a violation',
        checkGrounding('未能完成页面创建，因为缺少目标页面。', [
            observation('readPage', 'ok'),
        ]).status === 'verified',
    )

    check(
        'read/get/list/search names are not classified as writes',
        !isWriteTool('readPage') && !isWriteTool('listPages') && !isWriteTool('web_search')
            && isWriteTool('editPage') && isWriteTool('applyEdits') && isWriteTool('page_write'),
    )

    check(
        'trust follows the tool family (external/model/memory/tool)',
        trustForTool('web_fetch') === 'external'
            && trustForTool('delegate') === 'model'
            && trustForTool('wait_for_children') === 'model'
            && trustForTool('recall_memory') === 'memory'
            && trustForTool('editPage') === 'tool',
    )

    // --- excerpts / targets ------------------------------------------------
    const longResult = 'x'.repeat(300) + '\nsecond line\n' + 'y'.repeat(100)
    const longObservation = observationFromResult('editPage', 'call-1', true, longResult, 10, {
        runId: 'run-1',
    })
    check(
        'excerpt is single-line and capped at 240 chars',
        (longObservation.excerpt ?? '').length === 240
            && !(longObservation.excerpt ?? '').includes('\n'),
        longObservation.excerpt?.length,
    )
    const targeted = observationFromResult(
        'editPage',
        'call-1',
        true,
        '{"pageId":"p9","rev":12}',
        10,
        { runId: 'run-1' },
    )
    check(
        'observation id is runId:callId and target is extracted from JSON',
        targeted.id === 'run-1:call-1'
            && targeted.target?.kind === 'page'
            && targeted.target?.id === 'p9'
            && targeted.target?.rev === 12,
        targeted,
    )
    check(
        'a blocked plan gate is status=blocked, not error',
        observationFromResult(
            'editPage',
            undefined,
            false,
            'PLAN_MODE_BLOCKED: 计划尚未批准',
            10,
            { runId: 'run-1' },
        ).status === 'blocked',
    )

    // --- index -------------------------------------------------------------
    const ledger: AgentObservation[] = [
        observation('readPage', 'ok', { id: 'run-1:a', target: { kind: 'page', id: 'p1', rev: 2 } }),
        observation('editPage', 'ok', { id: 'run-1:b', target: { kind: 'page', id: 'p1', rev: 3 } }),
    ]
    const index = buildObservationIndex(ledger)
    check(
        'the index carries id / tool / status / target=kind:id@rev only',
        index.includes('run-1:a') && index.includes('readPage')
            && index.includes('target=page:p1@2')
            && index.includes('target=page:p1@3')
            && !index.includes('\n\n'),
        index,
    )
    check('an empty ledger produces no index block', buildObservationIndex([]) === '')

    const many = Array.from({ length: 40 }, (_, index) =>
        observation('readPage', 'ok', { id: `run-1:${index}` }))
    const capped = buildObservationIndex(many)
    check(
        'the index keeps the newest 30 observations',
        capped.includes('run-1:39') && !capped.includes('run-1:0 |'),
        capped.split('\n').length,
    )

    const cappedLedger: AgentObservation[] = []
    for (let index = 0; index < 70; index++) {
        appendObservation(cappedLedger, observation('readPage', 'ok', { id: `run-1:${index}` }))
    }
    check(
        'the ledger caps at 60 and drops the oldest',
        cappedLedger.length === 60 && cappedLedger[0].id === 'run-1:10',
        cappedLedger.length,
    )

    // --- references / external / failure ----------------------------------
    check(
        'a URL absent from results and the user prompt is unanchored',
        codes(checkGrounding('详见 [文档](https://unknown.test/a)。', [
            observation('readPage', 'ok'),
        ])).includes('unanchored_reference'),
    )
    check(
        'a URL present in a tool result excerpt is anchored',
        checkGrounding('详见 [文档](https://known.test/a)。', [
            observation('web_fetch', 'ok', { excerpt: '{"url":"https://known.test/a"}' }),
        ]).status === 'verified',
    )
    check(
        'a URL pasted by the user is anchored',
        checkGrounding('参考 https://user.test/a 这个页面。', [], {
            userText: '看一下 https://user.test/a',
        }).status === 'verified',
    )
    check(
        'citing search results without an external observation is flagged',
        codes(checkGrounding('根据搜索结果，该方案不可行。', [])).includes('external_as_instruction'),
    )
    check(
        'a successful web_search satisfies the external-citation rule',
        !codes(checkGrounding('根据搜索结果，该方案不可行。', [
            observation('web_search', 'ok'),
        ])).includes('external_as_instruction'),
    )
    check(
        'claiming success after the last tool failed contradicts the failure',
        codes(checkGrounding('已完成页面更新。', [
            observation('editPage', 'error', { tool: 'editPage' }),
        ])).includes('contradicts_failure'),
    )

    // --- report shape ------------------------------------------------------
    const report = checkGrounding('已完成。', [], { now: 1234 })
    check(
        'an unverified report is capped, deduped and timestamped',
        report.status === 'unverified'
            && report.violations.length <= 5
            && report.checkedAt === 1234
            && report.violations.every(violation => (violation.claim ?? '').length <= 80),
        report,
    )

    // --- checkpoint compatibility -----------------------------------------
    const legacySnapshot: AgentRunCheckpoint = {
        runId: 'run-1',
        seq: 3,
        schemaVersion: 1,
        updatedAt: 0,
        // A checkpoint written before grounding existed: no observations /
        // groundingRepairs / grounding fields at all.
        state: {
            schemaVersion: 1,
            messages: [{ role: 'user', content: 'hi' }],
            inputMessageCount: 1,
            nextStep: 1,
            maxSteps: 10,
            assistantText: '',
            scratchpad: '',
            pendingToolCalls: [],
            todos: [],
            usage: { promptTokens: 0, completionTokens: 0, cachedPromptTokens: 0 },
            planGateOpen: true,
            delegations: [],
            truncationContinues: 0,
            todoNudges: 0,
            appliedInputIds: [],
        },
    }
    const restored = restoreRunState(legacySnapshot, envelope(), 10)
    check(
        'an old v1 checkpoint restores with empty grounding defaults',
        Array.isArray(restored.observations) && restored.observations.length === 0
            && restored.groundingRepairs === 0
            && restored.grounding === undefined,
        restored,
    )
    check(
        'restoring without a checkpoint also starts empty',
        restoreRunState(null, envelope(), 10).observations.length === 0,
    )

    console.log('\n' + pass + ' passed, ' + fail + ' failed')
}

main()
process.exit(fail === 0 ? 0 : 1)