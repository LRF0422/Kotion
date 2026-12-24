import { i18n } from '@kn/common'
import type { AgentArtifact } from '@kn/common'
import type { Message } from './chat-types'

/**
 * View-only preferences for the AI side-panel chat sessions.
 *
 * Session metadata, folders and transcripts are owned by the local agent
 * sessions store (`LocalAgentSessions`, SQLite). This module only keeps the
 * per-device view state that does not belong in the conversation store:
 * the active conversation id, open tabs and folder-collapse preferences.
 */
// ─── Storage keys ───────────────────────────────────────────────────
const ACTIVE_KEY = 'kn-ai-chat-active-session'
const OPEN_TABS_KEY = 'kn-ai-chat-open-tabs'
/** Folded group ids — a per-device view preference, never synced. */
const COLLAPSED_GROUPS_KEY = 'kn-ai-chat-session-group-collapsed'
/** Folded "archived" section — same kind of view preference. */
const ARCHIVED_COLLAPSED_KEY = 'kn-ai-chat-session-archived-collapsed'
/** Folded parent conversations in the session tree — per-device view state. */
const COLLAPSED_SESSIONS_KEY = 'kn-ai-chat-session-tree-collapsed'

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
/** Display order: explicit position first, creation order as the tie-break. */
export function sortGroups<T extends { sortIndex: number; createdAt: number; id: string }>(groups: T[]): T[] {
    return [...groups].sort((a, b) =>
        a.sortIndex - b.sortIndex || a.createdAt - b.createdAt || a.id.localeCompare(b.id))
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

// ─── Active session (view state) ───────────────────────────────────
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
