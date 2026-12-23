import { i18n } from '@kn/common'
import type { AgentArtifact } from '@kn/common'
import type { Message } from './chat-types'

/**
 * LOCAL INDEX + pre-migration transcript cache for the AI side-panel chat
 * sessions.
 *
 * The durable source of truth is the backend (`/api/agent/v1/sessions`, see
 * chat-session-api.ts). This module keeps a synchronous localStorage copy of
 * session METADATA so the panel can render its session list instantly on boot.
 * The transcript itself is engine-owned and never written here; the legacy
 * `kn-ai-chat-session:*` blobs (if any survive from the pre-engine era) are
 * read once as an import source and dropped after a successful import.
 */
// ─── Storage keys ───────────────────────────────────────────────────
const INDEX_KEY = 'kn-ai-chat-sessions-index'
const ACTIVE_KEY = 'kn-ai-chat-active-session'
const OPEN_TABS_KEY = 'kn-ai-chat-open-tabs'
const SESSION_MSG_PREFIX = 'kn-ai-chat-session:'
/** User-created conversation folders (the sidebar's grouped view). */
const GROUPS_KEY = 'kn-ai-chat-session-groups'
/** Folded group ids — a per-device view preference, never synced. */
const COLLAPSED_GROUPS_KEY = 'kn-ai-chat-session-group-collapsed'
/** Folded "archived" section — same kind of view preference. */
const ARCHIVED_COLLAPSED_KEY = 'kn-ai-chat-session-archived-collapsed'
/** Folded parent conversations in the session tree — per-device view state. */
const COLLAPSED_SESSIONS_KEY = 'kn-ai-chat-session-tree-collapsed'

// Legacy keys (single-session era) — migrated on first load.
const LEGACY_MESSAGES_KEY = 'kn-ai-chat-messages'
const LEGACY_SESSION_KEY = 'agent-session-id'
const LEGACY_SESSION_TS_KEY = 'agent-session-timestamp'
const LEGACY_CONVERSATION_KEY = 'agent-conversation-id'

/**
 * One-shot composer prompts for conversations that were just created by an
 * action (for example "audit this conversation"). Kept in memory only: it is
 * UI intent, not transcript data, and is consumed by the panel's first mount.
 */
const pendingSessionPrompts = new Map<string, string>()

export function stashSessionPrompt(sessionId: string, prompt: string): void {
    if (!sessionId || !prompt) return
    pendingSessionPrompts.set(sessionId, prompt)
}

export function takeSessionPrompt(sessionId: string): string | null {
    const prompt = pendingSessionPrompts.get(sessionId)
    if (prompt === undefined) return null
    pendingSessionPrompts.delete(sessionId)
    return prompt
}

// ─── Limits ────────────────────────────────────────────────────────
/** Cap applied only when seeding the pre-migration import copy. */
export const MAX_MESSAGES_PER_SESSION = 100
/**
 * Cap on ACTIVE conversations kept in the boot cache. The remote index is now
 * paginated, so this only bounds the synchronous boot snapshot; it must not
 * become the visible-history ceiling of a long-lived account.
 */
export const MAX_SESSIONS = 200
/**
 * Cap on ARCHIVED conversations kept in the boot cache. Archived rows are out
 * of the way but must survive an offline reload (and a restore), so they get
 * their own budget instead of competing with the active list.
 */
export const MAX_ARCHIVED_SESSIONS = 200
/**
 * Ceiling on OPEN tabs. Every open tab keeps its own live agent run, so this is
 * also a ceiling on concurrent streams the panel will drive. Kept at the
 * engine's off-screen editor session cap (6) so a strip of tabs cannot thrash
 * the shared page-session pool; a queued stream is replayed from the engine log,
 * so running past the stream budget is a delay, never a loss.
 */
export const MAX_OPEN_TABS = 6
/**
 * Hard ceiling on PERSISTED tabs. The soft ceiling above is the point where an
 * idle tab is evicted; when every open tab is running we deliberately exceed
 * it instead of dropping a run, so persistence must be able to store that.
 */
export const MAX_PERSISTED_TABS = 12
/** Upper bound on user-created conversation groups. */
export const MAX_GROUPS = 100
/** A group name is a single sidebar row, so it is deliberately short. */
export const MAX_GROUP_NAME_LENGTH = 64

// ─── Types ─────────────────────────────────────────────────────────
/** A page bound to a chat session via the @-mention picker. */
export interface ChatTargetPage {
    pageId: string
    title: string
    spaceId?: string
}

export interface ChatSessionMeta {
    /** Local UUID identifying this chat session in the UI. */
    id: string
    /**
     * Parent conversation in the session tree (server-owned). Absent on root
     * chats and on legacy rows; team member sessions point at the session that
     * spawned them.
     */
    parentSessionId?: string
    /** Server-owned kind: `chat`, `team_member` or `subagent`. */
    sessionKind?: string
    /** Agent identity of a team member session (server-owned). */
    agentName?: string
    agentRole?: string
    teamId?: string
    teamMemberId?: string
    /** Display title (auto-derived from first user message, or user-renamed). */
    title: string
    createdAt: number
    updatedAt: number
    /** Page this session's agent edits (off-screen) instead of the open document. */
    targetPage?: ChatTargetPage
    /**
     * Page this conversation belongs to. Bound automatically the first time the
     * conversation is used on a page; drives auto-switching when the user moves
     * between pages. While a chat is still empty its binding is provisional and
     * follows whatever page the user is browsing.
     */
    boundPage?: ChatTargetPage
    /**
     * The conversation's working target (kernel spec: one artifact per
     * conversation). Persisted with the session metadata so a refresh restores
     * the same target — the agent is still working on the same object, and the
     * user should not have to re-open it. Absent = no target.
     */
    targetArtifact?: AgentArtifact
    /**
     * User-created conversation group (a sidebar folder). Absent = ungrouped:
     * such a conversation keeps falling into the recency buckets, so nothing
     * disappears from the list when no groups exist.
     */
    groupId?: string
    /**
     * Epoch millis when the user archived the conversation; absent = active.
     *
     * Archiving is a *view* state, not a delete: the transcript, title, group
     * membership and working target all stay, and the chat is listed under the
     * sidebar's "Archived" section where it can be restored or deleted.
     * Deliberately does NOT advance `updatedAt` — hiding a chat must not move
     * it to the top of the list when it comes back.
     */
    archivedAt?: number
}

/**
 * One user-created conversation folder.
 *
 * The id is generated locally (like a session id) so a group can be created
 * offline and merged with the backend copy later; `sortIndex` is the sidebar
 * position and is the only cross-device ordering signal.
 */
export interface ChatSessionGroup {
    id: string
    name: string
    sortIndex: number
    createdAt: number
    updatedAt: number
}

// ─── Helpers ───────────────────────────────────────────────────────
function safeParse<T>(raw: string | null, fallback: T): T {
    if (!raw) return fallback
    try {
        const v = JSON.parse(raw)
        return v as T
    } catch {
        return fallback
    }
}

function safeWrite(key: string, value: string): void {
    try { localStorage.setItem(key, value) } catch { /* quota / unavailable — ignore */ }
}

function safeRemove(key: string): void {
    try { localStorage.removeItem(key) } catch { /* ignore */ }
}

export function generateSessionId(): string {
    return `s-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
}

export function generateGroupId(): string {
    return `g-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
}

/** Coerce a stored number (the cache may hold strings from older builds). */
function toNumber(value: unknown, fallback: number): number {
    if (typeof value === 'number' && Number.isFinite(value)) return value
    if (typeof value === 'string') {
        const parsed = Number(value)
        if (Number.isFinite(parsed)) return parsed
    }
    return fallback
}

/**
 * Normalise a group list so a corrupt / hand-edited cache cannot break the
 * sidebar: ids are unique, names are trimmed and non-empty, positions are
 * numbers, and the result is in display order.
 */
export function normalizeGroups(groups: unknown): ChatSessionGroup[] {
    if (!Array.isArray(groups)) return []
    const seen = new Set<string>()
    const out: ChatSessionGroup[] = []
    for (const raw of groups) {
        if (!raw || typeof raw !== 'object') continue
        const item = raw as Record<string, unknown>
        const id = typeof item.id === 'string' ? item.id.trim() : ''
        if (!id || seen.has(id)) continue
        const name = typeof item.name === 'string' ? item.name.trim() : ''
        if (!name) continue
        seen.add(id)
        out.push({
            id,
            name: name.slice(0, MAX_GROUP_NAME_LENGTH),
            sortIndex: toNumber(item.sortIndex, out.length),
            createdAt: toNumber(item.createdAt, 0),
            updatedAt: toNumber(item.updatedAt, 0),
        })
    }
    return sortGroups(out).slice(0, MAX_GROUPS)
}

/** Display order: explicit position first, creation order as the tie-break. */
export function sortGroups<T extends { sortIndex: number; createdAt: number; id: string }>(groups: T[]): T[] {
    return [...groups].sort((a, b) =>
        a.sortIndex - b.sortIndex || a.createdAt - b.createdAt || a.id.localeCompare(b.id))
}

export function loadGroups(): ChatSessionGroup[] {
    return normalizeGroups(safeParse<unknown>(localStorage.getItem(GROUPS_KEY), []))
}

export function saveGroups(groups: ChatSessionGroup[]): void {
    safeWrite(GROUPS_KEY, JSON.stringify(normalizeGroups(groups)))
}

/** Folded group ids (view state; a group id that no longer exists is ignored). */
export function loadCollapsedGroups(): string[] {
    const arr = safeParse<unknown>(localStorage.getItem(COLLAPSED_GROUPS_KEY), [])
    if (!Array.isArray(arr)) return []
    const out: string[] = []
    for (const value of arr) {
        if (typeof value === 'string' && value && !out.includes(value)) out.push(value)
    }
    return out
}

export function saveCollapsedGroups(ids: string[]): void {
    safeWrite(COLLAPSED_GROUPS_KEY, JSON.stringify([...new Set(ids.filter(Boolean))]))
}

/** Folded parent session ids in the conversation tree. */
export function loadCollapsedSessions(): string[] {
    const arr = safeParse<unknown>(localStorage.getItem(COLLAPSED_SESSIONS_KEY), [])
    if (!Array.isArray(arr)) return []
    const out: string[] = []
    for (const value of arr) {
        if (typeof value === 'string' && value && !out.includes(value)) out.push(value)
    }
    return out
}

export function saveCollapsedSessions(ids: string[]): void {
    safeWrite(COLLAPSED_SESSIONS_KEY, JSON.stringify([...new Set(ids.filter(Boolean))]))
}

/**
 * Whether the sidebar's "Archived" section is folded (per-device view state).
 * Folded by default: archives are out of the way until the user looks for them.
 */
export function loadArchivedCollapsed(): boolean {
    try {
        const stored = localStorage.getItem(ARCHIVED_COLLAPSED_KEY)
        return stored === null ? true : stored === '1'
    } catch {
        return true
    }
}

export function saveArchivedCollapsed(collapsed: boolean): void {
    safeWrite(ARCHIVED_COLLAPSED_KEY, collapsed ? '1' : '0')
}

export function deriveTitle(messages: Message[]): string {
    const firstUser = messages.find(m => m.sender === 'user')
    if (!firstUser) return 'New chat'
    const trimmed = firstUser.content.trim().replace(/\s+/g, ' ')
    if (!trimmed) return 'New chat'
    return trimmed.length > 30 ? `${trimmed.slice(0, 30)}…` : trimmed
}

// ─── Index / active session ────────────────────────────────────────
export function loadIndex(): ChatSessionMeta[] {
    const arr = safeParse<ChatSessionMeta[]>(localStorage.getItem(INDEX_KEY), [])
    if (!Array.isArray(arr)) return []
    // Keep most recently updated first.
    return [...arr].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
}

export function saveIndex(list: ChatSessionMeta[]): void {
    const sorted = [...list].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
    // Active and archived rows have separate budgets: archiving a chat must not
    // push an active conversation out of the boot cache (and vice versa).
    const active = sorted.filter(session => !session.archivedAt).slice(0, MAX_SESSIONS)
    const archived = sorted.filter(session => !!session.archivedAt).slice(0, MAX_ARCHIVED_SESSIONS)
    safeWrite(INDEX_KEY, JSON.stringify([...active, ...archived]))
}

export function getActiveId(): string | null {
    try { return localStorage.getItem(ACTIVE_KEY) } catch { return null }
}

export function setActiveId(id: string | null): void {
    if (id) safeWrite(ACTIVE_KEY, id)
    else safeRemove(ACTIVE_KEY)
}

// ─── Open tabs ─────────────────────────────────────────────────────
/**
 * Ids of the conversations with an open tab, in display order. Tab membership
 * is a VIEW concern (the conversation itself lives in the index above): closing
 * a tab keeps the chat, it only takes it out of the strip.
 */
export function loadOpenTabs(): string[] {
    const arr = safeParse<unknown>(localStorage.getItem(OPEN_TABS_KEY), [])
    if (!Array.isArray(arr)) return []
    const seen = new Set<string>()
    const out: string[] = []
    for (const value of arr) {
        if (typeof value !== 'string' || !value || seen.has(value)) continue
        seen.add(value)
        out.push(value)
        if (out.length >= MAX_PERSISTED_TABS) break
    }
    return out
}

export function saveOpenTabs(ids: string[]): void {
    const seen = new Set<string>()
    const out: string[] = []
    for (const id of ids) {
        if (!id || seen.has(id)) continue
        seen.add(id)
        out.push(id)
        if (out.length >= MAX_PERSISTED_TABS) break
    }
    safeWrite(OPEN_TABS_KEY, JSON.stringify(out))
}

// ─── Legacy transcript cleanup ─────────────────────────────────────
/**
 * Drop the legacy bound-page notice the client used to prepend to the user turn.
 *
 * It was baked into the message content, so the engine persisted it and a reload
 * rendered it inside the bubble. New turns carry it as this run's system prompt
 * instead; this only cleans transcripts written before that change.
 */
export function stripLegacyBoundPagePrefix(messages: Message[], title?: string): Message[] {
    if (!title || messages.length === 0) return messages
    const template = i18n.t('ai.chat.boundPagePrefix', { title })
    if (!template || template === 'ai.chat.boundPagePrefix') return messages
    const needle = template + '\n'
    let changed = false
    const next = messages.map(message => {
        if (message.sender !== 'user' || typeof message.content !== 'string') return message
        if (!message.content.startsWith(needle)) return message
        changed = true
        return { ...message, content: message.content.slice(needle.length) }
    })
    return changed ? next : messages
}

// ─── Per-session messages ──────────────────────────────────────────
export function loadSessionMessages(sessionId: string): Message[] {
    if (!sessionId) return []
    const arr = safeParse<Message[]>(
        localStorage.getItem(SESSION_MSG_PREFIX + sessionId),
        [],
    )
    return Array.isArray(arr) ? arr : []
}

/** Seed the one-time pre-migration copy (never called for live messages). */
export function saveSessionMessages(sessionId: string, messages: Message[]): void {
    if (!sessionId) return
    const toSave = messages.slice(-MAX_MESSAGES_PER_SESSION)
    safeWrite(SESSION_MSG_PREFIX + sessionId, JSON.stringify(toSave))
}

export function deleteSessionMessages(sessionId: string): void {
    if (!sessionId) return
    safeRemove(SESSION_MSG_PREFIX + sessionId)
}

// ─── Legacy migration ──────────────────────────────────────────────
/**
 * One-time migration from the single-session era.
 * If a multi-session index already exists, this is a no-op.
 */
export function migrateLegacy(): void {
    // If the new index is already populated, migration already happened.
    const existing = safeParse<ChatSessionMeta[]>(localStorage.getItem(INDEX_KEY), [])
    if (Array.isArray(existing) && existing.length > 0) return

    const legacyRaw = localStorage.getItem(LEGACY_MESSAGES_KEY)
    if (!legacyRaw) return

    const legacyMsgs = safeParse<Message[]>(legacyRaw, [])

    // Clean legacy keys regardless so we don't re-run migration.
    safeRemove(LEGACY_MESSAGES_KEY)
    safeRemove(LEGACY_SESSION_KEY)
    safeRemove(LEGACY_SESSION_TS_KEY)
    safeRemove(LEGACY_CONVERSATION_KEY)

    if (!Array.isArray(legacyMsgs) || legacyMsgs.length === 0) return

    const id = generateSessionId()
    const now = Date.now()
    const meta: ChatSessionMeta = {
        id,
        title: deriveTitle(legacyMsgs),
        createdAt: now,
        updatedAt: now,
    }
    saveSessionMessages(id, legacyMsgs)
    saveIndex([meta])
    setActiveId(id)
}
