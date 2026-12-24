import { strict as assert } from 'node:assert'
import {
    mergeGroupMeta,
    mergeSessionMeta,
    sameSessionClientFields,
    type MergeGroupMeta,
    type MergeSessionMeta,
} from './chat-session-merge'

/**
 * The merge decides whether the user's own action survives a reload. Pinned:
 *  - the newer metadata write wins (either side);
 *  - a GROUP MOVE never advances `updatedAt`, so on equal timestamps the local
 *    group assignment wins — otherwise reloading would undo the move;
 *  - a session/group that only exists in memory (a just-created action) survives;
 *  - groups come back in display order.
 */

const session = (
    id: string,
    updatedAt: number,
    groupId?: string,
    archivedAt?: number,
): MergeSessionMeta => ({ id, updatedAt, groupId, archivedAt })

const group = (
    id: string,
    sortIndex: number,
    createdAt: number,
    updatedAt = 0,
): MergeGroupMeta => ({ id, sortIndex, createdAt, updatedAt })

// 1. The newer write wins on both sides.
assert.deepEqual(
    mergeSessionMeta([session('lead', 10, 'g1')], [session('lead', 20, 'g2')]).find(item => item.id === 'lead'),
    session('lead', 20, 'g2'),
)
assert.deepEqual(
    mergeSessionMeta([session('remote', 30, 'g1')], [session('remote', 20)]).find(item => item.id === 'remote'),
    session('remote', 30, 'g1'),
)

// 2. Equal timestamps + differing group: the LOCAL assignment is the newer
//    user action (a move does not bump updatedAt).
const moved = mergeSessionMeta([session('moved', 50)], [session('moved', 50, 'work')])
assert.equal(moved.find(item => item.id === 'moved')?.groupId, 'work')

const ungroupedLocally = mergeSessionMeta([session('moved', 50, 'work')], [session('moved', 50)])
assert.equal(ungroupedLocally.find(item => item.id === 'moved')?.groupId, undefined)

// 3. In-memory-only rows survive (a session / group created before hydrate).
const union = mergeSessionMeta([session('remote', 1)], [session('local', 2, 'g1')])
assert.deepEqual(union.map(item => item.id).sort(), ['local', 'remote'])

// 3b. Archiving is also a timestamp-neutral metadata write: on an exact tie the
//     local archive (or restore) is the action the user just performed.
assert.equal(
    mergeSessionMeta([session('chat', 50)], [session('chat', 50, undefined, 99)])
        .find(item => item.id === 'chat')?.archivedAt,
    99,
)
assert.equal(
    mergeSessionMeta([session('chat', 50, undefined, 99)], [session('chat', 50)])
        .find(item => item.id === 'chat')?.archivedAt,
    undefined,
)
// A NEWER remote row still wins, including its archive state.
assert.equal(
    mergeSessionMeta([session('chat', 60, undefined, 99)], [session('chat', 50)])
        .find(item => item.id === 'chat')?.archivedAt,
    99,
)
// Group and archive are independent client-owned fields on the same tie.
const both = mergeSessionMeta(
    [session('chat', 50, 'old', 10)],
    [session('chat', 50, 'new', 20)],
).find(item => item.id === 'chat')
assert.equal(both?.groupId, 'new')
assert.equal(both?.archivedAt, 20)

// 3d. Engine-owned tree/agent fields must not be wiped by newer in-memory metadata
//     (e.g. a local rename while the server just materialized a member session).
const newerLocal = mergeSessionMeta(
    [{
        id: 'member',
        updatedAt: 10,
        parentSessionId: 'root',
        sessionKind: 'team_member',
        agentName: 'researcher',
        agentRole: 'researcher',
        teamId: 't_1',
        teamMemberId: 'm_1',
    }],
    [{ id: 'member', updatedAt: 20, title: 'local rename' } as MergeSessionMeta],
).find(item => item.id === 'member')
assert.equal(newerLocal?.parentSessionId, 'root')
assert.equal(newerLocal?.sessionKind, 'team_member')
assert.equal(newerLocal?.agentName, 'researcher')
// An old backend that does not know the fields keeps whatever the client had.
const oldBackend = mergeSessionMeta(
    [{ id: 'member', updatedAt: 10 }],
    [{ id: 'member', updatedAt: 20, parentSessionId: 'cached' } as MergeSessionMeta],
).find(item => item.id === 'member')
assert.equal(oldBackend?.parentSessionId, 'cached')

// 3c. Client-owned fields drive whether a hydrate must re-upload: equal
//     timestamps with a differing archive/group state means the local change
//     never reached the server.
assert.equal(sameSessionClientFields(session('a', 1, 'g1'), session('b', 2, 'g1')), true)
assert.equal(sameSessionClientFields(session('a', 1, 'g1'), session('a', 1)), false)
assert.equal(sameSessionClientFields(session('a', 1, undefined, 9), session('a', 1, undefined, 9)), true)
assert.equal(sameSessionClientFields(session('a', 1, undefined, 9), session('a', 1)), false)

// 4. Groups: engine order, in-memory-only kept, newer in-memory rename wins.
const groups = mergeGroupMeta(
    [group('b', 1, 10, 100), group('a', 0, 5, 50)],
    [group('c', 2, 20, 5), group('a', 0, 5, 60)],
)
assert.deepEqual(groups.map(item => item.id), ['a', 'b', 'c'])

// 5. Tie on a group: the backend copy is kept (no client-only field to protect).
const tied = mergeGroupMeta([group('x', 0, 1, 10)], [group('x', 0, 1, 10)])
assert.deepEqual(tied, [group('x', 0, 1, 10)])

// 6. Ordering is position → creation → id, even if the backend sends it unsorted.
const ordered = mergeGroupMeta(
    [group('z', 3, 1), group('y', 1, 20), group('x', 1, 10)],
    [],
)
assert.deepEqual(ordered.map(item => item.id), ['x', 'y', 'z'])

// 7. Empty inputs are fine.
assert.deepEqual(mergeSessionMeta([], []), [])
assert.deepEqual(mergeGroupMeta([], []), [])

console.log('chat-session-merge.check: ok')
