/**
 * End-to-end check for local rolling summary: a completed root chat run
 * triggers the side-channel model call and the summary is visible through
 * HostedAgentClient.getThread.
 *
 * Run with: `pnpm --filter @kn/core check:agent-summary`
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

let summaryCalls = 0
let runCalls = 0
const llm: AgentLlmClient = {
    async *stream(request: LlmStreamRequest) {
        const isSummary = request.meta?.purpose === 'other'
            || request.messages.some((message) => message.role === 'system' && (message.content ?? '').includes('会话记忆'))
        if (isSummary) {
            summaryCalls += 1
            yield { type: 'start', requestId: 'summary', model: 'fake' }
            yield { type: 'text.delta', content: '这次会话在规划本地笔记应用，已完成页面与搜索设计。' }
            yield { type: 'finish', reason: 'stop' }
            return
        }
        runCalls += 1
        yield { type: 'start', requestId: 'run', model: 'fake' }
        yield { type: 'text.delta', content: '收到。' }
        yield { type: 'finish', reason: 'stop' }
    },
}

async function waitFor<T>(read: () => Promise<T>, accept: (value: T) => boolean, label: string): Promise<T> {
    for (let attempt = 0; attempt < 100; attempt += 1) {
        const value = await read()
        if (accept(value)) return value
        await new Promise((resolve) => setTimeout(resolve, 20))
    }
    throw new Error('timed out: ' + label)
}

async function main(): Promise<void> {
    const timeout = setTimeout(() => {
        console.error('hosted summary check timed out')
        process.exit(1)
    }, 10_000)
    const storage = new MemoryStorage() as unknown as StorageService
    const sessions = new LocalAgentSessions(storage)
    const state = new LocalAgentState(storage, { sessions })
    const client = new HostedAgentClient({
        state,
        llm,
        sessions,
        threadSummary: true,
        threadSummaryMinMessages: 2,
        hostId: 'h-summary-check',
        deviceId: 'd-summary-check',
    })
    const run = await client.createRun({
        clientRequestId: 'summary-e2e-1',
        conversationId: 'summary-chat',
        messages: [{ role: 'user', content: '做一个本地笔记应用' }],
    } as any)
    for await (const event of client.streamEvents(run.runId)) {
        if (event.type === 'run.completed' || event.type === 'run.failed' || event.type === 'run.cancelled') break
    }
    const thread = await waitFor(
        () => client.getThread('summary-chat'),
        (value) => Boolean(value?.summary),
        'thread summary',
    )
    check(
        'a completed chat run triggers one local summary call',
        summaryCalls === 1 && runCalls >= 1 && Boolean(thread?.summary?.includes('本地笔记应用')),
        { summaryCalls, runCalls, thread },
    )
    const stored = await sessions.getThreadSummary('summary-chat')
    check(
        'the rolling summary is persisted with its covered message count',
        stored?.summary === thread?.summary && stored?.messageCount === 2,
        stored,
    )
    clearTimeout(timeout)
    console.log(`\n${pass} passed, ${fail} failed`)
    process.exit(fail === 0 ? 0 : 1)
}

main().catch((error) => {
    console.error(error)
    process.exit(1)
})
