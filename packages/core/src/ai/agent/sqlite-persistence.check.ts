import { strict as assert } from 'node:assert'
import { readFileSync } from 'node:fs'
import type { StorageService } from '@kn/common'
import { SqliteAgentRunStore, type LegacyRunStorage } from './sqlite-persistence'

/**
 * The Agent SDK's synchronous run/tool-result cache is write-behind SQLite.
 * Pinned here:
 *  - run handles and tool results survive a store restart (SQLite hydrate);
 *  - a save made while hydration is still reading wins over the old row;
 *  - the 7-day TTL drops stale handles;
 *  - legacy localStorage keys are copied, then removed only after the write;
 *  - a failed legacy write keeps the old key for the next start.
 */

class TestStorage {
    private readonly data = new Map<string, unknown>()
    failSet = false

    async get<T = unknown>(namespace: string, key: string): Promise<{ value: T } | null> {
        if (!this.data.has(`${namespace}:${key}`)) return null
        return { value: this.data.get(`${namespace}:${key}`) as T }
    }

    async set<T = unknown>(namespace: string, key: string, value: T): Promise<unknown> {
        if (this.failSet) throw new Error('disk full')
        this.data.set(`${namespace}:${key}`, value)
        return { value, rev: 1, updatedAt: 0, createdAt: 0, key, namespace }
    }

    async delete(namespace: string, key: string): Promise<boolean> {
        return this.data.delete(`${namespace}:${key}`)
    }

    async keys(namespace: string, prefix = ''): Promise<string[]> {
        const start = `${namespace}:${prefix}`
        return [...this.data.keys()]
            .filter(full => full.startsWith(start))
            .map(full => full.slice(`${namespace}:`.length))
            .sort()
    }

    raw(namespace: string, key: string): unknown {
        return this.data.get(`${namespace}:${key}`)
    }
}

class TestLegacy implements LegacyRunStorage {
    readonly values = new Map<string, string>()
    get length(): number { return this.values.size }
    key(index: number): string | null { return [...this.values.keys()][index] ?? null }
    getItem(key: string): string | null { return this.values.get(key) ?? null }
    removeItem(key: string): void { this.values.delete(key) }
}

const storageOf = (storage: TestStorage): StorageService => storage as unknown as StorageService
const namespace = 'app.agent-run'
const runKey = (id: string): string => `run/${encodeURIComponent(id)}`
const toolsKey = (id: string): string => `tools/${encodeURIComponent(id)}`

const run = (conversationId: string, runId: string, lastSeq = 1, updatedAt = Date.now()) => ({
    conversationId,
    runId,
    lastSeq,
    status: 'running',
    updatedAt,
})

async function main(): Promise<void> {
    // 0. The runtime actually selects the SQLite store when storage is durable.
    const runtime = readFileSync('src/ai/agent/runtime.ts', 'utf8')
    assert(runtime.includes('SqliteAgentRunStore'), 'runtime must register the SQLite run store')
    assert(runtime.includes('storage?.durable'), 'runtime must choose it only when storage is durable')
    assert(
        runtime.includes('createInMemoryPersistence'),
        'runtime must use the shared in-memory store when storage is not durable',
    )
    assert(
        runtime.includes('memoryRunStore ??='),
        'runtime must share one in-memory fallback store across surfaces',
    )
    assert(
        !runtime.includes('new RunStore()'),
        'runtime must not fall back to the localStorage RunStore',
    )

    // 1. Run handle survives a restart.
    {
        const storage = new TestStorage()
        const now = { value: 10_000 }
        const first = new SqliteAgentRunStore(storageOf(storage), { now: () => now.value })
        first.save(run('conv-1', 'run-1', 3, now.value))
        first.updateLastSeq('conv-1', 7, 'running')
        await first.flush()

        const second = new SqliteAgentRunStore(storageOf(storage), { now: () => now.value })
        await second.flush()
        const loaded = second.load('conv-1')
        assert.equal(loaded?.runId, 'run-1')
        assert.equal(loaded?.lastSeq, 7)
        second.clear('conv-1')
        await second.flush()
        assert.equal(second.load('conv-1'), null)
        const third = new SqliteAgentRunStore(storageOf(storage), { now: () => now.value })
        await third.flush()
        assert.equal(third.load('conv-1'), null)
    }

    // 2. Tool results survive a restart and clear one/all calls.
    {
        const storage = new TestStorage()
        const now = { value: 20_000 }
        const first = new SqliteAgentRunStore(storageOf(storage), { now: () => now.value })
        assert.equal(first.saveToolStarted('run-a', 'call-1'), true)
        first.saveToolResult('run-a', 'call-2', { ok: true, result: { pageId: 'p1' } })
        await first.flush()

        const second = new SqliteAgentRunStore(storageOf(storage), { now: () => now.value })
        await second.flush()
        assert.equal(second.loadToolResult('run-a', 'call-1')?.status, 'started')
        assert.equal(second.loadToolResult('run-a', 'call-2')?.ok, true)
        assert.deepEqual(second.loadToolResult('run-a', 'call-2')?.result, { pageId: 'p1' })
        second.clearToolResult('run-a', 'call-1')
        second.clearToolResults('run-a')
        await second.flush()
        assert.equal(second.loadToolResult('run-a', 'call-2'), null)
    }

    // 3. TTL drops stale handles and results.
    {
        const storage = new TestStorage()
        const now = { value: 30_000 }
        const first = new SqliteAgentRunStore(storageOf(storage), { ttlMs: 100, now: () => now.value })
        first.save(run('conv-ttl', 'run-ttl', 1, now.value))
        first.saveToolResult('run-ttl', 'call-ttl', { ok: true })
        await first.flush()

        now.value += 101
        const second = new SqliteAgentRunStore(storageOf(storage), { ttlMs: 100, now: () => now.value })
        await second.flush()
        assert.equal(second.load('conv-ttl'), null)
        assert.equal(second.loadToolResult('run-ttl', 'call-ttl'), null)
        await second.flush()
        assert.equal(storage.raw(namespace, runKey('conv-ttl')), undefined)
        assert.equal(storage.raw(namespace, toolsKey('run-ttl')), undefined)
    }

    // 4. A write during hydration is not overwritten by the old row.
    {
        const storage = new TestStorage()
        const old = run('conv-race', 'run-old', 1, 1_000)
        await storage.set(namespace, runKey('conv-race'), old)
        const now = { value: 40_000 }
        const store = new SqliteAgentRunStore(storageOf(storage), { now: () => now.value })
        // Constructing started hydrate(); save immediately so it can race.
        store.save(run('conv-race', 'run-new', 9, now.value))
        await store.flush()
        assert.equal(store.load('conv-race')?.runId, 'run-new')
        const restarted = new SqliteAgentRunStore(storageOf(storage), { now: () => now.value })
        await restarted.flush()
        assert.equal(restarted.load('conv-race')?.runId, 'run-new')
    }

    // 5. Legacy localStorage run/tool entries migrate and are removed.
    {
        const storage = new TestStorage()
        const legacy = new TestLegacy()
        const now = { value: 50_000 }
        legacy.values.set('agentcore:run:conv-legacy', JSON.stringify(run('conv-legacy', 'run-legacy', 4, now.value)))
        legacy.values.set(
            'agentcore:tool-results:run-legacy',
            JSON.stringify({ updatedAt: now.value, results: { c1: { status: 'completed', ok: true, result: 1 } } }),
        )
        legacy.values.set('agentcore:lock:conv-legacy', '{"epoch":1}')
        legacy.values.set('agentcore:run:conv-expired', JSON.stringify(run('conv-expired', 'run-expired', 1, now.value - 10_000)))

        const store = new SqliteAgentRunStore(storageOf(storage), { now: () => now.value, legacy, ttlMs: 5_000 })
        await store.flush()
        assert.equal(store.load('conv-expired'), null)
        assert.equal(store.load('conv-legacy')?.runId, 'run-legacy')
        assert.equal(store.loadToolResult('run-legacy', 'c1')?.ok, true)
        assert.equal(legacy.values.has('agentcore:run:conv-legacy'), false)
        assert.equal(legacy.values.has('agentcore:tool-results:run-legacy'), false)
        assert.equal(legacy.values.has('agentcore:run:conv-expired'), false)
        assert.equal(legacy.values.has('agentcore:lock:conv-legacy'), true)
    }

    // 6. A failed legacy write keeps the old key for a retry.
    {
        const storage = new TestStorage()
        const legacy = new TestLegacy()
        const now = { value: 60_000 }
        legacy.values.set('agentcore:run:conv-fail', JSON.stringify(run('conv-fail', 'run-fail', 1, now.value)))
        storage.failSet = true
        const store = new SqliteAgentRunStore(storageOf(storage), {
            now: () => now.value,
            legacy,
            ttlMs: 100_000,
        })
        await store.flush()
        assert.equal(legacy.values.has('agentcore:run:conv-fail'), true)
        // The in-memory copy is still available for this process.
        assert.equal(store.load('conv-fail')?.runId, 'run-fail')
    }

    console.log('agent run store checks passed')
}

void main().catch(error => {
    console.error(error)
    process.exit(1)
})
