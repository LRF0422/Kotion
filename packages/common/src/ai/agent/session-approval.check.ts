/**
 * Self-check for the per-conversation host-gate grant.
 *
 * Run: pnpm --filter @kn/common check:session-approval
 */
import { strict as assert } from 'node:assert'
import {
    hostApprovalGrantKey,
    isHostApprovalGranted,
    loadHostApprovalGrant,
    setHostApprovalGrant,
    subscribeHostApprovalGrants,
} from './session-approval'

function createFakeStorage() {
    const values = new Map<string, unknown>()
    const scope = {
        get: async (key: string) => values.has(key)
            ? { key, value: values.get(key), namespace: 'app.agent' }
            : null,
        set: async (key: string, value: unknown) => {
            values.set(key, value)
            return { key, value, namespace: 'app.agent' }
        },
        delete: async (key: string) => values.delete(key),
    }
    return { values, scope: scope as any }
}

async function main(): Promise<void> {
    const fake = createFakeStorage()
    let notifications = 0
    const unsubscribe = subscribeHostApprovalGrants(() => { notifications += 1 })

    // Off by default.
    assert.equal(isHostApprovalGranted('conv-default'), false)

    await setHostApprovalGrant('conv-on', true, fake.scope)
    assert.equal(isHostApprovalGranted('conv-on'), true)
    const stored = fake.values.get(hostApprovalGrantKey('conv-on')) as any
    assert.equal(stored.allowed, true)
    assert.equal(typeof stored.updatedAt, 'number')
    assert.ok(notifications > 0, 'a toggle notifies subscribers (other surfaces)')

    // Persisted value is loaded for a conversation seen for the first time.
    fake.values.set(hostApprovalGrantKey('conv-persisted'), { allowed: true })
    assert.equal(await loadHostApprovalGrant('conv-persisted', fake.scope), true)
    assert.equal(isHostApprovalGranted('conv-persisted'), true)

    // A slow load must not undo a newer explicit toggle in another surface.
    fake.values.set(hostApprovalGrantKey('conv-race'), { allowed: false })
    const slowGet = fake.scope.get
    let release: () => void = () => undefined
    const gate = new Promise<void>(resolve => { release = resolve })
    fake.scope.get = async (key: string) => {
        await gate
        return slowGet(key)
    }
    const loading = loadHostApprovalGrant('conv-race', fake.scope)
    await setHostApprovalGrant('conv-race', true, fake.scope)
    release()
    await loading
    assert.equal(isHostApprovalGranted('conv-race'), true,
        'a stale load must not overwrite the explicit in-memory grant')
    fake.scope.get = slowGet

    // Turning it off persists the off state too.
    await setHostApprovalGrant('conv-on', false, fake.scope)
    assert.equal(isHostApprovalGranted('conv-on'), false)
    assert.equal((fake.values.get(hostApprovalGrantKey('conv-on')) as any).allowed, false)

    // No storage service: still works in memory.
    await setHostApprovalGrant('conv-memory', true)
    assert.equal(isHostApprovalGranted('conv-memory'), true)

    unsubscribe()
    console.log('session-approval checks passed')
}

void main()
