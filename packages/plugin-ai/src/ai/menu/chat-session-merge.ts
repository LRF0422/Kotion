/**
 * Merge rules between the backend session index and the browser's local cache.
 *
 * These live outside the React hook because the tie-breaks decide whether the
 * user's own action survives a reload, and that is worth pinning with a plain
 * node check (`chat-session-merge.check.ts`) instead of a browser test.
 *
 * Structural input types only: `ChatSessionMeta` / `ChatSessionGroup` match them
 * and the check runs without the app's module graph.
 */

/** The slice of session metadata the merge cares about. */
export interface MergeSessionMeta {
    id: string
    updatedAt?: number
    /** Server-owned conversation-tree/agent metadata (never client-authored). */
    parentSessionId?: string
    sessionKind?: string
    agentName?: string
    agentRole?: string
    teamId?: string
    teamMemberId?: string
    /**
     * Conversation group. A group MOVE is a metadata-only write that must not
     * advance `updatedAt` (that column orders the recency list), so the merge
     * needs its own tie-break for it — see {@link mergeSessionMeta}.
     */
    groupId?: string
    /**
     * Archive state, another metadata-only write that does not advance
     * `updatedAt` — same tie-break requirement as `groupId`.
     */
    archivedAt?: number
}

/**
 * The session tree and agent identity are written by the server. A local copy
 * can be newer for title/recency yet stale for these fields (e.g. a member
 * session was just materialized on the server), so keep the remote values
 * whenever the server speaks the upgraded contract.
 */
function withRemoteAgentFields<T extends MergeSessionMeta>(chosen: T, remote: T | undefined): T {
    if (!remote) return chosen
    const upgraded = remote.sessionKind !== undefined
        || remote.parentSessionId !== undefined
        || remote.agentName !== undefined
        || remote.agentRole !== undefined
        || remote.teamId !== undefined
        || remote.teamMemberId !== undefined
    if (!upgraded) return chosen
    const merged = { ...chosen }
    merged.parentSessionId = remote.parentSessionId
    merged.sessionKind = remote.sessionKind
    merged.agentName = remote.agentName
    merged.agentRole = remote.agentRole
    merged.teamId = remote.teamId
    merged.teamMemberId = remote.teamMemberId
    return merged
}

/** The slice of group metadata the merge cares about. */
export interface MergeGroupMeta {
    id: string
    sortIndex: number
    createdAt: number
    updatedAt?: number
}

/** Display order shared by the hook and the sidebar: position, then age, then id. */
export function compareGroups(a: MergeGroupMeta, b: MergeGroupMeta): number {
    return a.sortIndex - b.sortIndex
        || a.createdAt - b.createdAt
        || a.id.localeCompare(b.id)
}

/**
 * Whether two copies agree on the CLIENT-OWNED, timestamp-neutral fields.
 *
 * These fields do not advance `updatedAt`, so "equal timestamps" alone is not
 * proof that the two copies agree — and a hydrate must re-upload a local copy
 * whose archive/group change never reached the server (offline, failed PUT).
 */
export function sameSessionClientFields(a: MergeSessionMeta, b: MergeSessionMeta): boolean {
    return (a.groupId ?? '') === (b.groupId ?? '')
        && (a.archivedAt ?? 0) === (b.archivedAt ?? 0)
}

/**
 * Union of remote and local SESSION metadata.
 *
 * The backend list is authoritative on recency, but the local copy still wins
 * two cases:
 *  - it is strictly newer (a metadata PUT that has not been observed yet);
 *  - the timestamps are EQUAL and a client-owned, timestamp-neutral field
 *    differs (`groupId`, `archivedAt`). Moving a chat into a folder and
 *    archiving it are metadata-only writes that never bump `updatedAt`, so an
 *    equal-timestamp remote row would otherwise undo an action the client had
 *    just saved (and a reload before the server list refreshed would too).
 */
export function mergeSessionMeta<T extends MergeSessionMeta>(remote: T[], local: T[]): T[] {
    const byId = new Map<string, T>()
    for (const session of remote) byId.set(session.id, session)
    for (const session of local) {
        const existing = byId.get(session.id)
        if (!existing) {
            byId.set(session.id, session)
            continue
        }
        const localTime = session.updatedAt || 0
        const remoteTime = existing.updatedAt || 0
        if (localTime > remoteTime) {
            byId.set(session.id, withRemoteAgentFields(session, existing))
            continue
        }
        // Only an EXACT tie falls back to the client-owned tie-breaks: a newer
        // remote row (changed on another device) must keep its state.
        if (localTime === remoteTime
            && ((session.groupId ?? '') !== (existing.groupId ?? '')
                || (session.archivedAt ?? 0) !== (existing.archivedAt ?? 0))) {
            byId.set(session.id, {
                ...existing,
                groupId: session.groupId,
                archivedAt: session.archivedAt,
            })
        }
    }
    return [...byId.values()]
}

/**
 * Union of remote and local GROUP metadata, in display order.
 *
 * Groups are created offline first, so a local-only group must survive the merge
 * (the hook uploads it afterwards). For the same id the newer write wins, and an
 * exact tie keeps the backend copy — unlike sessions there is no client-only
 * field to protect.
 */
export function mergeGroupMeta<T extends MergeGroupMeta>(remote: T[], local: T[]): T[] {
    const byId = new Map<string, T>()
    for (const group of remote) byId.set(group.id, group)
    for (const group of local) {
        const existing = byId.get(group.id)
        if (!existing || (group.updatedAt || 0) > (existing.updatedAt || 0)) {
            byId.set(group.id, group)
        }
    }
    return [...byId.values()].sort(compareGroups)
}
