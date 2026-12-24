/**
 * End-to-end check for local profile extraction: a completed root run drives
 * the real HostedAgentClient/AgentRunManager path, the terminal event triggers
 * LocalProfileExtractor, and the derived trait is written to `app.profile`.
 *
 * Run with: `pnpm --filter @kn/core check:agent-profile`
 */
import { HostedAgentClient } from './hosted-agent-client'
import { LocalAgentState } from './local-agent-state'
import { LocalAgentSessions } from './local-agent-sessions'
import { LocalAgentMemory } from './local-agent-memory'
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

let profileCalls = 0
let profilePrompt = ''
const llm: AgentLlmClient = {
    async *stream(request: LlmStreamRequest) {
        const isProfile = request.meta?.purpose === 'profile'
            || request.messages.some((message) => message.role === 'system' && (message.content ?? '').includes('用户画像抽取器'))
        if (isProfile) {
            profileCalls += 1
            profilePrompt = request.messages
                .filter((message) => message.role === 'user')
                .map((message) => message.content ?? '')
                .join('\n')
            yield {
                type: 'text.delta',
                content: JSON.stringify({
                    traits: [
                        { dimension: 'occupation', value: '软件工程师', confidence: 75, evidence: '我平时写软件' },
                    ],
                }),
            }
            return
        }
        yield { type: 'start', requestId: 'run-req', model: 'fake' }
        yield { type: 'text.delta', content: '收到。' }
        yield { type: 'finish', reason: 'stop' }
    },
}

async function main(): Promise<void> {
    const timeout = setTimeout(() => {
        console.error('hosted profile check timed out')
        process.exit(1)
    }, 10_000)
    const storage = new MemoryStorage() as unknown as StorageService
    const sessions = new LocalAgentSessions(storage)
    const memory = new LocalAgentMemory(storage)
    await memory.setProfileConsent(true)
    await memory.createMemory({
        content: '用户偏好中文回复',
        type: 'preference',
        importance: 80,
        scope: 'user',
    })
    const state = new LocalAgentState(storage, { sessions, memory })
    const client = new HostedAgentClient({
        state,
        llm,
        sessions,
        memory,
        profileExtraction: true,
        hostId: 'h-profile-check',
        deviceId: 'd-profile-check',
    })
    const run = await client.createRun({
        clientRequestId: 'profile-e2e-1',
        conversationId: 'profile-e2e-session',
        messages: [{ role: 'user', content: '我是一名软件工程师，平时写 TypeScript' }],
    } as any)
    for await (const event of client.streamEvents(run.runId)) {
        if (event.type === 'run.completed') break
        if (event.type === 'run.failed' || event.type === 'run.cancelled') {
            check('the root run completes', false, event)
            clearTimeout(timeout)
            process.exit(1)
        }
    }
    let traits: any[] = []
    for (let attempt = 0; attempt < 50; attempt += 1) {
        traits = (await memory.getProfile()).traits
        if (traits.length > 0) break
        await new Promise((resolve) => setTimeout(resolve, 20))
    }
    check('the completed run triggers one profile extraction', profileCalls === 1, profileCalls)
    check(
        'the extracted trait is stored as inferred with evidence',
        traits.some((trait) => trait.dimension === 'occupation' && trait.value === '软件工程师'
            && trait.source === 'inferred' && trait.evidenceCount >= 1),
        traits,
    )
    check(
        'the trait keeps supporting evidence',
        traits.length === 1 && (await memory.listProfileEvidence(traits[0].traitId)).length === 1,
        traits,
    )
    check(
        'extraction reads the visible turns and skips injected context',
        profilePrompt.includes('[user] 我是一名软件工程师') &&
            profilePrompt.includes('[assistant] 收到。') &&
            !profilePrompt.includes('用户偏好中文回复') &&
            !profilePrompt.includes('__context') &&
            !profilePrompt.includes('【技能索引】'),
        profilePrompt,
    )
    clearTimeout(timeout)
    console.log(`\n${pass} passed, ${fail} failed`)
    process.exit(fail === 0 ? 0 : 1)
}

main().catch((error) => {
    console.error(error)
    process.exit(1)
})
