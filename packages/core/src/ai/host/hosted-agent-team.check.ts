/**
 * End-to-end check for the local resident team:
 * root chat preparation → team tools → member run → terminal event → tick wake.
 *
 * Run with: `pnpm --filter @kn/core check:agent-team` (together with the
 * service-level check).
 */
import { HostedAgentClient } from './hosted-agent-client'
import { LocalAgentState } from './local-agent-state'
import { LocalAgentSessions } from './local-agent-sessions'
import type { AgentLlmClient, LlmStreamRequest, StorageService } from '@kn/common'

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

let coordinatorCalls = 0
let memberCalls = 0
let spawned = false
const llm: AgentLlmClient = {
    async *stream(request: LlmStreamRequest) {
        const text = request.messages.map((message) => message.content ?? '').join('\n')
        if (text.includes('你是团队成员')) {
            memberCalls += 1
            yield { type: 'start', requestId: 'member', model: 'fake' }
            yield { type: 'text.delta', content: 'member finished' }
            yield { type: 'finish', reason: 'stop' }
            return
        }
        if (text.includes('常驻主 Agent')) {
            coordinatorCalls += 1
            if (!spawned) {
                spawned = true
                yield { type: 'start', requestId: 'coordinator-tool', model: 'fake' }
                yield {
                    type: 'tool_call.delta',
                    index: 0,
                    id: 'team-call',
                    name: 'team_spawn',
                    argumentsDelta: JSON.stringify({ role: 'coder', name: 'Coder', task: 'write code' }),
                }
                yield { type: 'finish', reason: 'tool_calls' }
                return
            }
            yield { type: 'start', requestId: `coordinator-${coordinatorCalls}`, model: 'fake' }
            yield { type: 'text.delta', content: 'coordinator finished' }
            yield { type: 'finish', reason: 'stop' }
            return
        }
        yield { type: 'start', requestId: 'fallback', model: 'fake' }
        yield { type: 'text.delta', content: 'other' }
        yield { type: 'finish', reason: 'stop' }
    },
}

async function waitFor(predicate: () => Promise<boolean>, label: string): Promise<void> {
    for (let attempt = 0; attempt < 150; attempt += 1) {
        if (await predicate()) return
        await new Promise((resolve) => setTimeout(resolve, 20))
    }
    throw new Error('timed out: ' + label)
}

async function main(): Promise<void> {
    const timeout = setTimeout(() => {
        console.error('hosted team check timed out')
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
        hostId: 'h-team-check',
        deviceId: 'd-team-check',
    })
    const boot = await client.ensureTeam('Team E2E')
    const teamId = boot.team.teamId
    const run = await client.createRun({
        clientRequestId: 'team-e2e-1',
        conversationId: 'team-chat',
        messages: [{ role: 'user', content: 'delegate the coding task' }],
    } as any)
    let team = await client.getTeam(teamId)
    check(
        'createRun binds the chat run as the coordinator',
        team.runningRuns === 1 && team.conversationId === 'team-chat',
        team,
    )
    for await (const event of client.streamEvents(run.runId)) {
        if (event.type === 'run.completed' || event.type === 'run.failed' || event.type === 'run.cancelled') break
    }
    await waitFor(async () => {
        team = await client.getTeam(teamId)
        return team.runningRuns === 0
    }, 'initial coordinator/member runs')
    check(
        'team_spawn created a member run and its terminal event reached the coordinator',
        team.memberCount === 2 && team.pendingEvents === 1 && coordinatorCalls >= 2 && memberCalls >= 1,
        { team, coordinatorCalls, memberCalls },
    )
    const timeline = await client.getTeamTimeline(teamId)
    check(
        'the team timeline exposes the member completion event',
        timeline.events.some((event) => event.type === 'agent.run.completed' && event.toMember === 'coordinator'),
        timeline.events,
    )
    const tick = await client.tickTeam()
    check('the local tick wakes the idle coordinator', tick.woken === 1 && tick.startedRuns.length === 1, tick)
    await waitFor(async () => {
        team = await client.getTeam(teamId)
        return team.runningRuns === 0 && team.pendingEvents === 0
    }, 'wake run')
    check(
        'the wake run consumes the pending event and finishes',
        team.runningRuns === 0 && team.pendingEvents === 0 && coordinatorCalls >= 3,
        { team, coordinatorCalls },
    )
    const sessionsList = await sessions.listChatSessions(20, 0)
    const memberSession = sessionsList.find((session) => session.sessionKind === 'team_member')
    check(
        'the spawned member session is a team-member conversation under the coordinator chat',
        Boolean(memberSession) && memberSession?.parentSessionId === 'team-chat'
            && memberSession?.agentName === 'Coder' && memberSession?.teamId === teamId,
        memberSession,
    )
    clearTimeout(timeout)
    console.log(`\n${pass} passed, ${fail} failed`)
    process.exit(fail === 0 ? 0 : 1)
}

main().catch((error) => {
    console.error(error)
    process.exit(1)
})
