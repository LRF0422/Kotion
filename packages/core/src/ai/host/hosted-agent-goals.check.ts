/**
 * End-to-end check for local durable goals through HostedAgentClient: create
 * and list a goal offline, start a local attempt, execute it through the
 * normal local run engine, judge a text criterion with the direct model
 * client, and settle the goal from the run's terminal event.
 *
 * Run with: `pnpm --filter @kn/core check:agent-goals`
 */
import { HostedAgentClient } from './hosted-agent-client'
import { LocalAgentState } from './local-agent-state'
import { LocalAgentSessions } from './local-agent-sessions'
import type { AgentGoalDetail, AgentLlmClient, LlmStreamRequest, StorageService } from '@kn/common'

let pass = 0
let fail = 0
function check(name: string, condition: boolean, actual?: unknown): void {
    if (condition) {
        pass += 1
        console.log('  ok   ' + name)
    } else {
        fail += 1
        console.log('  FAIL ' + name + (actual === undefined ? '' : '  -> ' + JSON.stringify(actual)))
    }
}

class MemoryStorage {
    readonly entries = new Map<string, unknown>()
    async get(namespace: string, key: string) {
        const value = this.entries.get(`${namespace}/${key}`)
        return value === undefined ? null : { value }
    }
    async set(namespace: string, key: string, value: unknown) {
        this.entries.set(`${namespace}/${key}`, value)
        return { value }
    }
    async delete(namespace: string, key: string) {
        return this.entries.delete(`${namespace}/${key}`)
    }
    async batch(operations: Array<{ type: string; namespace: string; key: string; value?: unknown }>) {
        for (const operation of operations) {
            if (operation.type === 'set') this.entries.set(`${operation.namespace}/${operation.key}`, operation.value)
            else if (operation.type === 'delete') this.entries.delete(`${operation.namespace}/${operation.key}`)
        }
        return { results: [] }
    }
    async list(options: { namespace: string; prefix?: string; limit?: number; cursor?: string | null }) {
        const prefix = `${options.namespace}/${options.prefix ?? ''}`
        const keys = [...this.entries.keys()].filter((key) => key.startsWith(prefix)).sort()
        const limit = options.limit ?? 500
        const start = options.cursor ? Number(options.cursor) : 0
        const page = keys.slice(start, start + limit)
        return {
            entries: page.map((key) => ({
                key: key.slice(options.namespace.length + 1),
                value: this.entries.get(key),
            })),
            cursor: start + limit < keys.length ? String(start + limit) : null,
        }
    }
}

let runCalls = 0
let judgeCalls = 0
const runRequests: LlmStreamRequest[] = []
const judgeRequests: LlmStreamRequest[] = []
const llm: AgentLlmClient = {
    async *stream(request) {
        const isJudge = request.messages.some(
            (message) => message.role === 'user' && (message.content ?? '').includes('严格的任务验收员'),
        )
        if (isJudge) {
            judgeCalls += 1
            judgeRequests.push(request)
            yield { type: 'start', requestId: 'judge', model: 'fake' }
            yield { type: 'text.delta', content: JSON.stringify({ pass: true, reason: '回答里列出了结论' }) }
            yield { type: 'finish', reason: 'stop' }
            return
        }
        runCalls += 1
        runRequests.push(request)
        yield { type: 'start', requestId: 'goal-run', model: 'fake' }
        yield { type: 'text.delta', content: '已完成：三条结论分别是甲、乙、丙。' }
        yield { type: 'finish', reason: 'stop' }
    },
}

async function waitForGoal(
    client: HostedAgentClient,
    goalId: string,
    accept: (status: string | null | undefined) => boolean,
) {
    for (let attempt = 0; attempt < 400; attempt += 1) {
        const detail = await client.getGoal(goalId)
        if (accept(detail.goal.status)) return detail
        await new Promise((resolve) => setTimeout(resolve, 25))
    }
    throw new Error('goal did not reach the expected state')
}

async function waitForDetail(
    client: HostedAgentClient,
    goalId: string,
    accept: (detail: AgentGoalDetail) => boolean,
): Promise<AgentGoalDetail> {
    for (let attempt = 0; attempt < 400; attempt += 1) {
        const detail = await client.getGoal(goalId)
        if (accept(detail)) return detail
        await new Promise((resolve) => setTimeout(resolve, 25))
    }
    throw new Error('goal detail did not reach the expected state')
}

async function main(): Promise<void> {
    const timeout = setTimeout(() => {
        console.error('hosted goal check timed out')
        process.exit(1)
    }, 15_000)
    const storage = new MemoryStorage() as unknown as StorageService
    const sessions = new LocalAgentSessions(storage)
    const state = new LocalAgentState(storage, { sessions })
    const client = new HostedAgentClient({
        state,
        llm,
        sessions,
        storage,
        hostId: 'h-goal-check',
        deviceId: 'd-goal-check',
    })

    const goal = await client.createGoal({
        title: '本地目标冒烟',
        objective: '完成一个本地目标并列出三条结论',
        scheduleKind: 'manual',
        criteriaJson: JSON.stringify([
            { type: 'run_completed' },
            { type: 'text', rubric: '回答必须列出三条结论' },
        ]),
        maxAttempts: 1,
    })
    const listed = await client.listGoals()
    check(
        'goals can be created and listed without a server',
        listed.length === 1 && listed[0].goalId === goal.goalId && listed[0].title === '本地目标冒烟',
        listed,
    )

    const before = await client.tickGoals()
    check(
        'a manual goal is not dispatched by tick',
        before.dispatched === 0 && runCalls === 0,
        before,
    )

    const running = await client.runGoalNow(goal.goalId)
    check(
        'run now starts a local goal attempt',
        running.status === 'running' && Boolean(running.lastRunId) && Boolean(running.conversationId),
        running,
    )
    const sessionId = running.conversationId
    const session = sessionId ? await sessions.getChatSessionMeta(sessionId) : null
    check(
        'the attempt runs in a titled local chat session',
        Boolean(session) && session?.title === '本地目标冒烟',
        session,
    )

    const finished = await waitForGoal(
        client,
        goal.goalId,
        (status) => status === 'done' || status === 'blocked',
    )
    check(
        'the completed local run is judged and settles the goal',
        finished.goal.status === 'done' && runCalls >= 1 && judgeCalls === 1
            && finished.runs.length === 1 && finished.runs[0].status === 'done',
        { goal: finished.goal, runs: finished.runs, runCalls, judgeCalls },
    )
    check(
        'the text judge was a direct side-channel call',
        judgeRequests[0]?.meta?.purpose === 'other'
            && judgeRequests[0]?.messages.some((message) => message.role === 'user'
                && (message.content ?? '').includes('回答必须列出三条结论')),
        judgeRequests[0],
    )

    const eventGoal = await client.createGoal({
        title: '本地事件目标',
        objective: '处理本地页面保存事件',
        scheduleKind: 'event',
        eventSource: 'wiki',
        eventType: 'page.updated',
        eventFilterJson: JSON.stringify({ spaceId: 's1' }),
        maxAttempts: 1,
    })
    const filtered = await client.publishGoalEvent({
        source: 'wiki',
        type: 'page.updated',
        key: 'e2e-filtered-out',
        payload: { spaceId: 's2' },
    })
    check(
        'a non-matching event is not queued for the event goal',
        (filtered.matchedGoalIds ?? []).length === 0 && (filtered.queued ?? 0) === 0,
        filtered,
    )
    const accepted = await client.publishGoalEvent({
        source: 'wiki',
        type: 'page.updated',
        key: 'e2e-match',
        dedupeKey: 'e2e-match',
        payload: { spaceId: 's1', pageId: 'p1' },
    })
    check(
        'a matching local event is queued for the event goal',
        (accepted.matchedGoalIds ?? []).includes(eventGoal.goalId) && (accepted.queued ?? 0) === 1,
        accepted,
    )
    const eventFinished = await waitForDetail(
        client,
        eventGoal.goalId,
        (detail) => detail.runs.length >= 1 && detail.runs[0].status === 'done',
    )
    check(
        'the event run executes through the local runner and leaves the goal subscribed',
        eventFinished.goal.status === 'active' && eventFinished.runs.length === 1
            && eventFinished.runs[0].status === 'done' && !eventFinished.goal.lastError,
        eventFinished,
    )
    check(
        'the event prompt wraps the external payload for the model',
        runRequests.some((request) => request.messages.some((message) =>
            message.role === 'user' && (message.content ?? '').includes('e2e-match')
            && (message.content ?? '').includes('<event-data>')
            && (message.content ?? '').includes('"spaceId":"s1"'))),
        runRequests.map((request) => request.messages.map((message) => message.content)),
    )

    const ticked = await client.tickGoals()
    check(
        'a finished goal is no longer dispatched by tick',
        ticked.dispatched === 0 && ticked.settled === 0,
        ticked,
    )

    clearTimeout(timeout)
    console.log(`\n${pass} passed, ${fail} failed`)
    process.exit(fail === 0 ? 0 : 1)
}

main().catch((error) => {
    console.error(error)
    process.exit(1)
})
