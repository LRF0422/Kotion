/**
 * The "skills this conversation loaded" memory has to survive the process.
 *
 * Reported failure it prevents: load a plugin skill's tools in a conversation,
 * restart the app, come back to the SAME conversation. The transcript still shows
 * the `load_skill` result (and the model is told not to load it again), but the
 * client forgot, so those tools fell out of the deferred channel and the loop
 * answered "unknown tool" — reading exactly like "工具不可用".
 *
 * Three properties are pinned here:
 *  1. a loaded skill is written through to durable storage;
 *  2. a fresh client (app restart) merges it back before the next run is built;
 *  3. the transcript itself re-establishes the memory — that is what heals
 *     conversations that predate the durable store;
 * plus the two edges that make it safe: forgetting deletes the durable copy, and
 * a missing/unreadable storage service degrades to in-memory instead of throwing.
 */

import { strict as assert } from 'node:assert'

import { CORE_SERVICE_OWNER, ServiceRegistry } from '../../core/ServiceRegistry'
import { bindServiceRegistry, unbindServiceRegistry } from '../../services/service-resolver'
import { createMemoryStorage } from '../../storage/memory-storage'
import { appStorageNamespace } from '../../storage/types'
import {
    clearLoadedSkillCache,
    forgetLoadedSkills,
    hydrateLoadedSkills,
    loadedSkillsFor,
    rememberLoadedSkill,
    rememberLoadedSkillsFromTranscript,
} from './loaded-skill-cache'

const NAMESPACE = appStorageNamespace('agent-loaded-skills')
const storageKey = (conversationId: string) => 'loaded.' + conversationId

const storage = createMemoryStorage()
const registry = new ServiceRegistry()
registry.register('storage', storage, CORE_SERVICE_OWNER)
bindServiceRegistry(registry)

/** Let the fire-and-forget write/merge chain settle. */
const settle = async () => {
    for (let i = 0; i < 4; i += 1) await new Promise<void>(resolve => setTimeout(resolve, 0))
}

async function storedSkills(conversationId: string): Promise<string[]> {
    const entry = await storage.get<string[]>(NAMESPACE, storageKey(conversationId))
    return entry?.value ?? []
}

async function main() {
    // 1. A load is written through.
    clearLoadedSkillCache()
    assert.equal(rememberLoadedSkill('c-1', 'bitable-ops'), true)
    await settle()
    assert.deepEqual(await storedSkills('c-1'), ['bitable-ops'], 'a load reaches durable storage')

    // 2. Restart: same storage, empty memory. The next run must see the skill.
    clearLoadedSkillCache()
    assert.deepEqual(loadedSkillsFor('c-1'), [], 'a fresh client starts empty')
    await hydrateLoadedSkills('c-1')
    assert.deepEqual(loadedSkillsFor('c-1'), ['bitable-ops'], 'opening the conversation restores it')

    // Hydration is idempotent and a no-op for unknown conversations.
    await hydrateLoadedSkills('c-1')
    await hydrateLoadedSkills('c-unknown')
    assert.deepEqual(loadedSkillsFor('c-1'), ['bitable-ops'])
    assert.deepEqual(loadedSkillsFor('c-unknown'), [])

    // 3. A load that lands BEFORE the read must not overwrite the stored copy.
    await storage.set(NAMESPACE, storageKey('c-2'), ['chart-ops'])
    clearLoadedSkillCache()
    rememberLoadedSkill('c-2', 'bitable-ops')
    await settle()
    assert.deepEqual(
        (await storedSkills('c-2')).sort(),
        ['bitable-ops', 'chart-ops'],
        'remember merges the durable copy instead of replacing it',
    )
    assert.deepEqual(loadedSkillsFor('c-2').sort(), ['bitable-ops', 'chart-ops'])

    // 4. The transcript is the authority a reopened conversation still has.
    clearLoadedSkillCache()
    const learned = rememberLoadedSkillsFromTranscript('c-3', [
        {
            id: 'a-1',
            steps: [
                // The canonical name comes from the RESULT, not the argument: the
                // model may have typed an alias.
                { toolName: 'load_skill', args: { skill: 'chart' }, result: { skill: 'chart-ops', activateTools: [] } },
                { toolName: 'readChunk', result: { text: 'irrelevant' } },
            ],
        },
        // Persisted transcripts may carry the result as serialized JSON.
        { id: 'a-2', steps: [{ toolName: 'load_skill', result: '{"skill":"bitable-ops"}' }] },
        // A call with no result (still running when the app died) teaches nothing.
        { id: 'a-3', steps: [{ toolName: 'load_skill', args: { skill: 'ghost-skill' } }] },
    ])
    assert.deepEqual(learned, ['chart-ops', 'bitable-ops'], 'recall uses canonical names only')
    assert.deepEqual(loadedSkillsFor('c-3'), ['chart-ops', 'bitable-ops'])
    // Junk shapes never throw.
    assert.deepEqual(rememberLoadedSkillsFromTranscript(null, [{ steps: [{}] }]), [])
    assert.deepEqual(rememberLoadedSkillsFromTranscript('c-4', 'not-an-array' as any), [])

    // 5. Clearing a conversation forgets it durably: reopening must not resurrect.
    forgetLoadedSkills('c-3')
    await settle()
    assert.deepEqual(await storedSkills('c-3'), [], 'forget deletes the durable copy')
    clearLoadedSkillCache()
    await hydrateLoadedSkills('c-3')
    assert.deepEqual(loadedSkillsFor('c-3'), [], 'and the merge has nothing left to restore')

    // 6. No storage service (or a failing one) degrades to in-memory only.
    unbindServiceRegistry(registry)
    clearLoadedSkillCache()
    rememberLoadedSkill('c-9', 'chart-ops')
    await settle()
    assert.deepEqual(loadedSkillsFor('c-9'), ['chart-ops'], 'memory still works without storage')
    await hydrateLoadedSkills('c-9')

    console.log('loaded-skill-cache: all checks passed')
}

main().catch(error => {
    console.error(error)
    process.exit(1)
})