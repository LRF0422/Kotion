/**
 * Pure helpers for the conversation list (the `/ai` page's left session column).
 *
 * The list groups conversations by recency the way every chat app does —
 * today / yesterday / the previous week / everything older — so the user finds
 * "the chat I had this morning" without reading timestamps. Keeping the bucket
 * arithmetic here (instead of in the component) means it can be pinned by a
 * plain node check: `session-list.check.ts`.
 *
 * Deliberately dependency-free (structural input types, no imports): the UI
 * supplies the localised labels by bucket key, and the check runs without the
 * app's module graph.
 */

/** The slice of a conversation this module needs; `ChatSessionMeta` matches it. */
export interface SessionListMeta {
    id: string
    updatedAt: number
    /** Creation time; children in a tree are listed in creation order. */
    createdAt?: number
    /** Parent conversation for the session tree (server-owned). */
    parentSessionId?: string
    /** `chat`, `team_member` or `subagent` (server-owned). */
    sessionKind?: string
    teamId?: string
    teamMemberId?: string
    /** Team member identity for the tree row/breadcrumb. */
    agentName?: string
    agentRole?: string
    boundPage?: { title?: string }
    targetPage?: { title?: string }
    /** User-created group; absent = falls into the recency buckets. */
    groupId?: string
    /** Epoch millis of the archive action; absent = active. */
    archivedAt?: number
}

/** One rendered node of the conversation tree. */
export interface SessionTreeNode<T extends SessionListMeta = SessionListMeta> {
    session: T
    children: SessionTreeNode<T>[]
}

/** A flattened tree row, used by the history dropdown / breadcrumb menus. */
export interface FlatSessionTreeRow<T extends SessionListMeta = SessionListMeta> {
    session: T
    depth: number
    hasChildren: boolean
}

function sessionCreatedKey(session: SessionListMeta): number {
    const created = toEpochMs(session.createdAt)
    return Number.isFinite(created) ? created : toEpochMs(session.updatedAt)
}

/**
 * Build the parent/child forest from session metadata.
 *
 * Rules:
 *  - a parent that is missing from the given slice (deleted, archived, or not
 *    loaded) turns the row into a root instead of hiding it;
 *  - children are listed in creation order (id as a stable tie-break);
 *  - self-parents and cycles are broken deterministically so the sidebar can
 *    never recurse forever or drop rows.
 */
export function buildSessionTree<T extends SessionListMeta>(sessions: T[]): SessionTreeNode<T>[] {
    const byId = new Map<string, T>()
    for (const session of sessions) byId.set(session.id, session)
    const parentOf = new Map<string, string | null>()
    const children = new Map<string, T[]>()
    const roots: T[] = []
    for (const session of sessions) {
        const parentId = session.parentSessionId
            && session.parentSessionId !== session.id
            && byId.has(session.parentSessionId)
            ? session.parentSessionId
            : null
        parentOf.set(session.id, parentId)
        if (!parentId) {
            roots.push(session)
            continue
        }
        const list = children.get(parentId)
        if (list) list.push(session)
        else children.set(parentId, [session])
    }
    for (const list of children.values()) {
        list.sort((a, b) => sessionCreatedKey(a) - sessionCreatedKey(b)
            || a.id.localeCompare(b.id))
    }
    const nodes = new Map<string, SessionTreeNode<T>>()
    const visited = new Set<string>()
    const makeNode = (session: T): SessionTreeNode<T> => {
        const existing = nodes.get(session.id)
        if (existing) return existing
        const node: SessionTreeNode<T> = { session, children: [] }
        nodes.set(session.id, node)
        visited.add(session.id)
        for (const child of children.get(session.id) ?? []) {
            if (visited.has(child.id)) continue
            node.children.push(makeNode(child))
        }
        return node
    }
    const forest = roots.map(makeNode)
    // Anything unreachable from a real root sits in a cycle: break the first
    // edge we hit and promote that session to a root.
    for (const session of sessions) {
        if (visited.has(session.id)) continue
        const parentId = parentOf.get(session.id)
        if (parentId) {
            const siblings = children.get(parentId)
            if (siblings) {
                const index = siblings.findIndex(item => item.id === session.id)
                if (index >= 0) siblings.splice(index, 1)
            }
        }
        forest.push(makeNode(session))
    }
    return forest
}

/** Root -> ... -> session path; empty when the id is unknown. */
export function sessionPath<T extends SessionListMeta>(sessions: T[], id: string): T[] {
    const byId = new Map<string, T>()
    for (const session of sessions) byId.set(session.id, session)
    const path: T[] = []
    const seen = new Set<string>()
    let current = byId.get(id)
    while (current && !seen.has(current.id)) {
        seen.add(current.id)
        path.unshift(current)
        current = current.parentSessionId ? byId.get(current.parentSessionId) : undefined
    }
    return path
}

/** Ids of every ancestor of `id`, nearest last (root first). */
export function sessionAncestorIds<T extends SessionListMeta>(sessions: T[], id: string): string[] {
    return sessionPath(sessions, id).slice(0, -1).map(session => session.id)
}

/** Pre-order flatten of a forest (used by flat dropdown menus). */
export function flattenSessionTree<T extends SessionListMeta>(
    nodes: SessionTreeNode<T>[],
    depth = 0,
    out: FlatSessionTreeRow<T>[] = [],
): FlatSessionTreeRow<T>[] {
    for (const node of nodes) {
        out.push({
            session: node.session,
            depth,
            hasChildren: node.children.length > 0,
        })
        flattenSessionTree(node.children, depth + 1, out)
    }
    return out
}

/** The slice of a group this module needs; `ChatSessionGroup` matches it. */
export interface SessionGroupMeta {
    id: string
    name: string
    sortIndex: number
    createdAt: number
}

/** One rendered folder: the group plus every conversation inside it. */
export interface SessionGroupSection<G extends SessionGroupMeta, T extends SessionListMeta> {
    group: G
    sessions: T[]
}

export type SessionDateBucket = 'today' | 'yesterday' | 'previous7' | 'earlier'

export interface SessionDateGroup<T extends SessionListMeta = SessionListMeta> {
    bucket: SessionDateBucket
    sessions: T[]
}

/** Fixed display order; a bucket with no conversations is never rendered. */
export const SESSION_DATE_BUCKET_ORDER: SessionDateBucket[] = [
    'today',
    'yesterday',
    'previous7',
    'earlier',
]

const DAY_MS = 24 * 60 * 60 * 1000

/**
 * Coerce a stored timestamp to epoch milliseconds.
 *
 * The index is a merge of the backend list and a local cache, and the local
 * cache still carries rows migrated from the pre-engine era whose timestamps
 * were persisted as STRINGS. A string would make the bucket return "earlier"
 * for a conversation from this morning, so numbers are normalised here rather
 * than trusting the declared type.
 */
export function toEpochMs(value: unknown): number {
    if (typeof value === 'number') return value
    if (typeof value === 'string') {
        const parsed = Number(value)
        return Number.isFinite(parsed) ? parsed : Number.NaN
    }
    return Number.NaN
}

/** Local midnight of `timestamp` — the boundary every bucket is measured from. */
function startOfLocalDay(timestamp: number): number {
    const date = new Date(timestamp)
    date.setHours(0, 0, 0, 0)
    return date.getTime()
}

/**
 * Bucket a conversation timestamp against local midnight.
 *
 * `previous7` covers the seven local days before yesterday (days −8 … −2), so
 * the bucket label is honest. Anything older — or a broken/missing timestamp —
 * falls into `earlier` rather than being dropped, so a conversation can never
 * vanish from the list because of a bad clock.
 */
export function sessionDateBucket(updatedAt: unknown, now: number = Date.now()): SessionDateBucket {
    const ts = toEpochMs(updatedAt)
    const todayStart = startOfLocalDay(now)
    if (!Number.isFinite(ts) || ts < todayStart - 8 * DAY_MS) return 'earlier'
    if (ts >= todayStart) return 'today'
    if (ts >= todayStart - DAY_MS) return 'yesterday'
    return 'previous7'
}

/**
 * Group conversations by recency, newest first inside each bucket.
 *
 * Input order is not trusted: the caller merges a backend list with a local
 * cache, and a metadata write (title, bound page) does not re-sort that merge.
 * Timestamps are compared once here so the rendered order always agrees with
 * the bucket a row lands in.
 */
export function groupSessionsByDate<T extends SessionListMeta>(
    sessions: T[],
    now: number = Date.now(),
): SessionDateGroup<T>[] {
    const buckets = new Map<SessionDateBucket, T[]>()
    const sorted = [...sessions].sort((a, b) => toEpochMs(b.updatedAt) - toEpochMs(a.updatedAt))
    for (const session of sorted) {
        const bucket = sessionDateBucket(session.updatedAt, now)
        const list = buckets.get(bucket)
        if (list) list.push(session)
        else buckets.set(bucket, [session])
    }
    return SESSION_DATE_BUCKET_ORDER
        .filter(bucket => (buckets.get(bucket)?.length ?? 0) > 0)
        .map(bucket => ({ bucket, sessions: buckets.get(bucket) as T[] }))
}

/**
 * Whether a conversation is archived.
 *
 * The field is a nullable epoch millis: `undefined`/`0` mean active. A corrupt
 * value (a broken timestamp is still `NaN`, not absent) counts as ARCHIVED so a
 * hand-edited/corrupt cache cannot silently bring a hidden chat back into the
 * working list; the row still renders (in the archived section) either way.
 */
export function isSessionArchived(session: Pick<SessionListMeta, 'archivedAt'>): boolean {
    const value = session.archivedAt
    return value !== undefined && value !== null && value !== 0
}

/**
 * Split the conversation index into the main list and the sidebar's
 * "Archived" section.
 *
 * Archiving only hides a chat: it is not a group, it does not change the
 * conversation's `updatedAt`, and an archived chat that also belongs to a
 * folder keeps that membership (restoring it returns it to the folder). The
 * archived section is ordered by when the user archived each chat, newest
 * first, so "the one I just put away" is at the top; a broken/missing
 * archiving timestamp sorts last rather than making a row jump around.
 */
export function splitArchivedSessions<T extends SessionListMeta>(sessions: T[]): {
    active: T[]
    archived: T[]
} {
    const active: T[] = []
    const archived: T[] = []
    for (const session of sessions) {
        if (isSessionArchived(session)) archived.push(session)
        else active.push(session)
    }
    archived.sort((a, b) => {
        const left = toEpochMs(a.archivedAt)
        const right = toEpochMs(b.archivedAt)
        const leftKey = Number.isFinite(left) ? left : Number.NEGATIVE_INFINITY
        const rightKey = Number.isFinite(right) ? right : Number.NEGATIVE_INFINITY
        return rightKey - leftKey || a.id.localeCompare(b.id)
    })
    return { active, archived }
}

/** A durable team member conversation (team_spawn), NOT a delegated sub-agent. */
export function isTeamSession(session: Pick<SessionListMeta, 'sessionKind' | 'teamMemberId'> | undefined): boolean {
    return !!session && (session.sessionKind === 'team_member' || !!session.teamMemberId)
}

/** A one-shot delegated sub-agent conversation (delegate), NOT a team member. */
export function isSubagentSession(session: Pick<SessionListMeta, 'sessionKind'> | undefined): boolean {
    return !!session && session.sessionKind === 'subagent'
}

/** Either kind renders as an indented agent conversation in the tree. */
export function isAgentSession(session: Pick<SessionListMeta, 'sessionKind' | 'agentName' | 'teamMemberId'> | undefined): boolean {
    return isTeamSession(session) || isSubagentSession(session) || !!session?.agentName
}

/**
 * Order groups the way the sidebar renders them: explicit position, then
 * creation order, then id as a stable tie-break.
 */
export function sortSessionGroups<G extends SessionGroupMeta>(groups: G[]): G[] {
    return [...groups].sort((a, b) =>
        a.sortIndex - b.sortIndex
        || a.createdAt - b.createdAt
        || a.id.localeCompare(b.id))
}

/**
 * Split the conversation list into user-created folders and the recency buckets
 * that remain for everything ungrouped.
 *
 * Rules that matter to the UI:
 *  - a folder is rendered even while EMPTY — that is how a freshly created group
 *    is visible (and how a row can be moved into it);
 *  - a conversation whose `groupId` no longer exists (deleted group, older cache)
 *    is treated as ungrouped instead of vanishing;
 *  - newest-first inside a folder, and the ungrouped remainder keeps the exact
 *    today / yesterday / previous7 / earlier behaviour of
 *    {@link groupSessionsByDate}.
 */
export function partitionSessionsByGroup<
    G extends SessionGroupMeta,
    T extends SessionListMeta,
>(sessions: T[], groups: G[], now: number = Date.now()): {
    groups: SessionGroupSection<G, T>[]
    ungrouped: SessionDateGroup<T>[]
} {
    const ordered = sortSessionGroups(groups)
    const known = new Set(ordered.map(group => group.id))
    const buckets = new Map<string, T[]>()
    for (const group of ordered) buckets.set(group.id, [])
    const rest: T[] = []
    for (const session of sessions) {
        const bucket = session.groupId && known.has(session.groupId)
            ? buckets.get(session.groupId)
            : undefined
        if (bucket) bucket.push(session)
        else rest.push(session)
    }
    const sections = ordered.map(group => ({
        group,
        sessions: (buckets.get(group.id) ?? []).sort((a, b) => {
            // A broken timestamp sorts last (never first, never dropped), with the
            // id as a stable tie-break so the order does not flicker.
            const left = toEpochMs(a.updatedAt)
            const right = toEpochMs(b.updatedAt)
            const leftKey = Number.isFinite(left) ? left : Number.NEGATIVE_INFINITY
            const rightKey = Number.isFinite(right) ? right : Number.NEGATIVE_INFINITY
            return rightKey - leftKey || a.id.localeCompare(b.id)
        }),
    }))
    return { groups: sections, ungrouped: groupSessionsByDate(rest, now) }
}

/**
 * Page a conversation belongs to: the page it was bound to on first use wins,
 * else the off-screen target it was pointed at. Mirrors the tab strip / history
 * dropdown so a conversation is named the same way everywhere.
 */
export function sessionPageTitle(session?: SessionListMeta | null): string | undefined {
    return session?.boundPage?.title || session?.targetPage?.title
}
