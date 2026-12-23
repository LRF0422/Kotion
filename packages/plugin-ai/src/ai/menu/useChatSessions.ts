import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import { AGENT_SESSIONS_CHANGED_EVENT, AGENT_SESSION_UPSERTED_EVENT, i18n } from '@kn/common'

import type { Message } from './chat-types'
import {
    ChatSessionGroup,
    ChatSessionMeta,
    ChatTargetPage,
    MAX_GROUPS,
    MAX_GROUP_NAME_LENGTH,
    MAX_OPEN_TABS,
    deleteSessionMessages,
    deriveTitle,
    generateGroupId,
    generateSessionId,
    getActiveId,
    loadGroups,
    loadIndex,
    loadOpenTabs,
    migrateLegacy,
    saveGroups,
    saveIndex,
    saveOpenTabs,
    setActiveId,
    sortGroups,
    stashSessionPrompt,
} from './chat-sessions'
import { mergeGroupMeta, mergeSessionMeta, sameSessionClientFields } from './chat-session-merge'
import { planOpenTab } from './chat/tab-eviction'
import { isSessionArchived } from './chat/session-list'
import {
    clearRemoteSession,
    deleteRemoteSession,
    deleteRemoteSessionGroup,
    isSessionApiAvailable,
    isSessionGroupApiAvailable,
    listRemoteSessionGroups,
    listRemoteSessions,
    markSessionApiUnavailable,
    markSessionGroupApiUnavailable,
    upsertRemoteSession,
    upsertRemoteSessionGroup,
} from './chat-session-api'

export interface UseChatSessionsOptions {
    /**
     * Whether a conversation currently has a live run. The open-tab ceiling
     * skips these: unmounting a running conversation aborts its stream and can
     * strand a backend run that is waiting for a frontend tool result. The
     * predicate is read through a ref, so an identity-unstable callback does
     * not rebuild `openTab`.
     */
    isSessionRunning?: (id: string) => boolean
}

export interface UseChatSessionsResult {
    /** All known chat sessions, sorted by most-recent first. */
    sessions: ChatSessionMeta[]
    /** Metadata of the currently focused session (null before initialization). */
    activeSession: ChatSessionMeta | null
    /** Local id of the focused chat session. */
    activeSessionId: string
    /**
     * Ids of the conversations with an OPEN TAB, in display order. Every open
     * tab keeps its own mounted conversation (and therefore its own live run):
     * switching tabs never cancels anything.
     */
    openSessionIds: string[]
    /** Open a conversation as a tab (when closed) and focus it. */
    activateSession: (id: string) => void
    /** Close a tab. The conversation itself is kept — it stays in history. */
    closeTab: (id: string) => void
    /**
     * Create a brand-new conversation, open it as a tab and focus it.
     * Pass `groupId` to start it inside one of the user's folders.
     */
    createSession: (boundPage?: ChatTargetPage, groupId?: string, title?: string) => string
    /**
     * Create a new conversation aimed at auditing another one: opens/focuses
     * it and leaves a ready-to-send audit prompt in its composer. The user can
     * edit the prompt before sending; the audit itself is a normal agent turn.
     */
    auditSession: (target: ChatSessionMeta) => string
    /** Delete a conversation and close its tab. */
    deleteSession: (id: string) => void
    /**
     * Archive a conversation: hide it from the main list (and close its tab)
     * without deleting anything. Its transcript/metadata stay, and it can be
     * restored from the sidebar's archived section.
     */
    archiveSession: (id: string) => void
    /** Restore an archived conversation and focus it (opening its tab). */
    restoreSession: (id: string) => void
    /** Manually rename a session. */
    renameSession: (id: string, title: string) => void
    /** Auto-title / touch one session from its own transcript activity. */
    noteSessionMessages: (id: string, messages: Message[]) => void
    /** Reset one session's transcript (engine copy, local cache, title). */
    clearSessionMessages: (id: string) => void
    /** Patch one session's metadata (bound page, working target). */
    patchSession: (id: string, patch: Partial<ChatSessionMeta>) => void
    /** User-created conversation folders, in display order. */
    groups: ChatSessionGroup[]
    /** Create a group at the end of the list; returns its id (null when blank). */
    createGroup: (name: string) => string | null
    /** Rename one group (position is unchanged). */
    renameGroup: (id: string, name: string) => void
    /** Delete a group; its conversations go back to the ungrouped buckets. */
    deleteGroup: (id: string) => void
    /** Move one conversation into a group, or `null` to ungroup it. */
    moveSessionToGroup: (sessionId: string, groupId: string | null) => void
}

/** Upper bound on sessions fetched from the backend. */
const SESSION_LIST_LIMIT = 200

/** One session's metadata with its group membership removed. */
function withoutGroup<T extends { groupId?: string }>(session: T): T {
    if (!session.groupId) return session
    const next = { ...session }
    delete next.groupId
    return next
}

function createMeta(id: string, boundPage?: ChatTargetPage, groupId?: string): ChatSessionMeta {
    const now = Date.now()
    return { id, title: 'New chat', createdAt: now, updatedAt: now, boundPage, groupId }
}

/**
 * Which conversation should be focused after a (re)load.
 *
 * Only an ACTIVE conversation can be the opening focus: an archived chat that
 * the server reports as last-used (archived on another device) must not leave
 * the user staring at a hidden conversation with an empty main list. When the
 * current id is archived (or gone), the most recently updated active chat wins;
 * an empty result means the caller should create a fresh conversation.
 */
function pickActiveSessionId(sessions: ChatSessionMeta[], current: string): string {
    const active = sessions.filter(session => !isSessionArchived(session))
    if (current && active.some(session => session.id === current)) return current
    return active[0]?.id ?? ''
}

/**
 * Union of backend and local-cache metadata. The tie-breaks (a group move is a
 * metadata-only write, a local-only group is offline work) live in
 * `chat-session-merge.ts` and are pinned by its own check.
 */
function mergeSessions(remote: ChatSessionMeta[], local: ChatSessionMeta[]): ChatSessionMeta[] {
    return mergeSessionMeta(remote, local).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
}

/**
 * The AI chat's session + TAB index, shared by the side dock and the kernel
 * home page.
 *
 * It owns three things and nothing else:
 *  - the conversation index (metadata: title, page bindings, working target);
 *  - which conversations have an open tab, and which one is focused;
 *  - persistence of both (a localStorage index for boot, the engine for the
 *    authoritative list).
 *
 * The TRANSCRIPT is deliberately not here any more: with tabs, every open
 * conversation stays mounted, so each of them owns its own transcript through
 * {@link useSessionTranscript}. This hook therefore never swaps or resets
 * message state — only the panel that owns a conversation can cancel it.
 */
export function useChatSessions(options: UseChatSessionsOptions = {}): UseChatSessionsResult {
    // Read through a ref: the container re-renders on every run-status change,
    // but `openTab` must keep its identity (it is a dependency of the session
    // actions and the tab strip).
    const isSessionRunningRef = useRef(options.isSessionRunning)
    isSessionRunningRef.current = options.isSessionRunning

    // ── Lazy one-shot local seed (migration + ensure one session + one tab) ──
    const initial = useRef<{ sessions: ChatSessionMeta[]; activeId: string; tabs: string[] } | null>(null)
    if (initial.current === null) {
        migrateLegacy()
        let index = loadIndex()
        let activeId = pickActiveSessionId(index, getActiveId() || '')
        if (!activeId) {
            activeId = generateSessionId()
            index = [createMeta(activeId), ...index]
            saveIndex(index)
        }
        setActiveId(activeId)
        const tabs = loadOpenTabs().filter(id => index.some(s => s.id === id))
        if (!tabs.includes(activeId)) tabs.unshift(activeId)
        initial.current = { sessions: index, activeId, tabs }
    }

    const [sessions, setSessions] = useState<ChatSessionMeta[]>(initial.current.sessions)
    const [activeSessionId, setActiveSessionIdState] = useState<string>(initial.current.activeId)
    const [openSessionIds, setOpenSessionIds] = useState<string[]>(initial.current.tabs)
    const [groups, setGroups] = useState<ChatSessionGroup[]>(() => loadGroups())

    const sessionsRef = useRef(sessions)
    sessionsRef.current = sessions
    const groupsRef = useRef(groups)
    groupsRef.current = groups
    const activeIdRef = useRef(activeSessionId)
    activeIdRef.current = activeSessionId
    const tabsRef = useRef(openSessionIds)
    tabsRef.current = openSessionIds
    /**
     * Last transcript length observed per conversation. The first observation
     * after mount is the transcript LOAD (not activity); a change after that is
     * a real turn and moves the conversation to "today" in the recency list.
     */
    const transcriptCountRef = useRef<Map<string, number>>(new Map())

    const commitTabs = useCallback((next: string[]) => {
        tabsRef.current = next
        saveOpenTabs(next)
        setOpenSessionIds(next)
    }, [])

    const focus = useCallback((id: string) => {
        activeIdRef.current = id
        setActiveId(id)
        setActiveSessionIdState(id)
    }, [])

    /**
     * Open `id` as a tab. At the ceiling the oldest IDLE tab is dropped; a tab
     * with a live run is never the victim (see `tab-eviction.ts`). If every
     * other tab is running, the soft ceiling is exceeded on purpose — dropping
     * a run is worse than one extra mounted conversation.
     */
    const openTab = useCallback((id: string) => {
        const plan = planOpenTab(
            tabsRef.current,
            id,
            activeIdRef.current,
            MAX_OPEN_TABS,
            tabId => isSessionRunningRef.current?.(tabId) === true,
        )
        if (plan.evicted) {
            console.warn('[agent] open-tab ceiling: evicted idle conversation', plan.evicted)
        }
        commitTabs(plan.tabs)
    }, [commitTabs])

    const activateSession = useCallback((id: string) => {
        if (!id) return
        openTab(id)
        focus(id)
    }, [focus, openTab])

    // ── Engine metadata sync (session list) ─────────────────────────
    /**
     * Rewrite one session's metadata.
     *
     * `syncRemote: false` keeps a change LOCAL — used for recency bumps only.
     * The engine already advances the server's `updateTime` on every transcript
     * write, so pushing our clock back would add a metadata PUT per turn and
     * could overwrite a newer server-side title/binding with the local copy.
     */
    const updateMeta = useCallback(
        (id: string, patch: (session: ChatSessionMeta) => ChatSessionMeta, options?: { syncRemote?: boolean }) => {
            const prev = sessionsRef.current
            const next = prev.map(session => (session.id === id ? patch(session) : session))
            sessionsRef.current = next
            saveIndex(next)
            setSessions(next)
            if (options?.syncRemote === false) return
            const updated = next.find(session => session.id === id)
            if (updated && isSessionApiAvailable()) {
                void upsertRemoteSession(updated).catch(() => markSessionApiUnavailable())
            }
        },
        [],
    )

    useEffect(() => {
        const hydrate = async () => {
            let remote: ChatSessionMeta[] = []
            try {
                remote = await listRemoteSessions(SESSION_LIST_LIMIT)
            } catch {
                // Keep the local index: the transcript read is a different
                // endpoint and may succeed even when the list call failed.
                markSessionApiUnavailable()
            }
            const merged = mergeSessions(remote, loadIndex())
            let nextActive = pickActiveSessionId(merged, getActiveId() || '')
            if (!nextActive) {
                const fresh = createMeta(generateSessionId())
                merged.push(fresh)
                nextActive = fresh.id
            }
            sessionsRef.current = merged
            setSessions(merged)
            focus(nextActive)
            saveIndex(merged)

            // Restore the open tabs against the merged list: a tab whose
            // conversation no longer exists anywhere is dropped rather than
            // reopening an empty ghost.
            const restored = tabsRef.current.filter(id => merged.some(s => s.id === id))
            if (!restored.includes(nextActive)) restored.unshift(nextActive)
            commitTabs(restored)

            // Push local-only / newer metadata so the server list matches.
            const remoteById = new Map(remote.map(s => [s.id, s]))
            for (const meta of merged) {
                const known = remoteById.get(meta.id)
                if (known) {
                    const remoteIsNewer = (meta.updatedAt || 0) < (known.updatedAt || 0)
                    // Client-owned fields do not advance `updatedAt`, so an
                    // equal-timestamp row can still be a local change that has
                    // never reached the server (a failed PUT, an offline move or
                    // archive). Compare them too — otherwise that change keeps
                    // winning locally and never syncs.
                    const sameClientFields = sameSessionClientFields(meta, known)
                    if (remoteIsNewer || ((meta.updatedAt || 0) === (known.updatedAt || 0) && sameClientFields)) {
                        continue
                    }
                }
                void upsertRemoteSession(meta).catch(() => markSessionApiUnavailable())
            }

            // Groups sync independently: an older backend without the endpoint
            // must not disable the session index above.
            let remoteGroups: ChatSessionGroup[] = []
            try {
                remoteGroups = await listRemoteSessionGroups()
            } catch {
                markSessionGroupApiUnavailable()
            }
            const mergedGroups = mergeGroupMeta(remoteGroups, loadGroups())
            groupsRef.current = mergedGroups
            setGroups(mergedGroups)
            saveGroups(mergedGroups)

            // Upload groups this device created while offline / before the
            // endpoint existed. Names and positions are client-owned, so the
            // local copy is authoritative for a group the server never saw.
            const remoteGroupIds = new Set(remoteGroups.map(group => group.id))
            for (const group of mergedGroups) {
                if (remoteGroupIds.has(group.id)) continue
                if (!isSessionGroupApiAvailable()) break
                void upsertRemoteSessionGroup(group).catch(() => markSessionGroupApiUnavailable())
            }
        }
        void hydrate()
        return () => {
            /* no-op */
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [])

    // A plugin task or another surface can create a chat session outside this
    // hook. Re-read the authoritative list instead of waiting for a reload; do
    // not steal focus or open a tab (the task inbox is the attention surface).
    useEffect(() => {
        if (typeof window === 'undefined') return
        const reloadSessions = () => {
            void listRemoteSessions(SESSION_LIST_LIMIT)
                .then(remote => {
                    const merged = mergeSessions(remote, loadIndex())
                    sessionsRef.current = merged
                    setSessions(merged)
                    saveIndex(merged)
                })
                .catch(() => markSessionApiUnavailable())
        }
        // The producer may also have created the group (e.g. the task
        // session's 「外部任务」 folder). Refresh it so the new session is not
        // stranded under an unknown group id.
        const reloadGroups = () => {
            void listRemoteSessionGroups()
                .then(remoteGroups => {
                    const mergedGroups = mergeGroupMeta(remoteGroups, loadGroups())
                    groupsRef.current = mergedGroups
                    setGroups(mergedGroups)
                    saveGroups(mergedGroups)
                })
                .catch(() => markSessionGroupApiUnavailable())
        }
        const onUpserted = () => {
            reloadSessions()
            reloadGroups()
        }
        // Team member sessions are created by the backend when a team run
        // spawns/wakes a member; this event makes the sidebar pick them up
        // without waiting for a page reload.
        const onSessionsChanged = () => reloadSessions()
        window.addEventListener(AGENT_SESSION_UPSERTED_EVENT, onUpserted)
        window.addEventListener(AGENT_SESSIONS_CHANGED_EVENT, onSessionsChanged)
        return () => {
            window.removeEventListener(AGENT_SESSION_UPSERTED_EVENT, onUpserted)
            window.removeEventListener(AGENT_SESSIONS_CHANGED_EVENT, onSessionsChanged)
        }
    }, [])

    const activeSession = useMemo(
        () => sessions.find(session => session.id === activeSessionId) || null,
        [sessions, activeSessionId],
    )

    const createSession = useCallback((
        boundPage?: ChatTargetPage,
        groupId?: string,
        title?: string,
    ): string => {
        const id = generateSessionId()
        // Only a folder that still exists can own the new conversation; a stale
        // id would otherwise park the chat in "ungrouped" without telling anyone.
        const targetGroup = groupId && groupsRef.current.some(group => group.id === groupId)
            ? groupId
            : undefined
        const meta = createMeta(id, boundPage, targetGroup)
        if (title && title.trim()) meta.title = title.trim()
        const next = [meta, ...sessionsRef.current]
        sessionsRef.current = next
        saveIndex(next)
        setSessions(next)
        openTab(id)
        focus(id)
        if (isSessionApiAvailable()) {
            void upsertRemoteSession(meta).catch(() => markSessionApiUnavailable())
        }
        return id
    }, [focus, openTab])

    /**
     * "Audit this conversation": a fresh conversation with the target id/title
     * baked into a prefilled prompt. Nothing is sent until the user submits,
     * so they can narrow the audit scope (security / completion / tools …).
     */
    const auditSession = useCallback((target: ChatSessionMeta): string => {
        const targetTitle = target.title || i18n.t('ai.chat.newChat')
        const shortTitle = targetTitle.length > 60 ? targetTitle.slice(0, 60) + '…' : targetTitle
        const title = i18n.t('ai.chat.auditSessionTitle', {
            title: shortTitle,
            defaultValue: `审计：${shortTitle}`,
        })
        const id = createSession(undefined, undefined, title)
        stashSessionPrompt(id, i18n.t('ai.chat.auditPrompt', {
            title: targetTitle,
            id: target.id,
            defaultValue: `请审计 Agent 会话「${targetTitle}」（会话 ID：${target.id}）。\n\n`
                + '请先加载 Agent Session Audit 技能，然后用会话审计工具读取该会话，从任务完成度、证据与可靠性、工具使用、过程质量、风险与改进建议等方面给出审计结论。\n'
                + '只读审计，不要修改被审计会话。先给我一个简短结论，再列出关键证据和改进建议。',
        }))
        return id
    }, [createSession])

    const closeTab = useCallback((id: string) => {
        if (!id) return
        const tabs = tabsRef.current
        const index = tabs.indexOf(id)
        if (index < 0) return
        const next = tabs.filter(tabId => tabId !== id)
        if (next.length === 0) {
            // The strip is never empty: closing the last tab starts a fresh
            // conversation instead (the closed one stays in history).
            const fresh = createMeta(generateSessionId())
            const merged = [fresh, ...sessionsRef.current]
            sessionsRef.current = merged
            saveIndex(merged)
            setSessions(merged)
            focus(fresh.id)
            commitTabs([fresh.id])
            if (isSessionApiAvailable()) {
                void upsertRemoteSession(fresh).catch(() => markSessionApiUnavailable())
            }
            return
        }
        commitTabs(next)
        if (id === activeIdRef.current) {
            const neighbour = next[Math.min(index, next.length - 1)]
            focus(neighbour)
        }
    }, [commitTabs, focus])

    const deleteSession = useCallback((id: string) => {
        if (!id) return
        deleteSessionMessages(id)
        // Destructive ops are never pre-empted by a stale availability flag.
        void deleteRemoteSession(id).catch(() => markSessionApiUnavailable())

        const remaining = sessionsRef.current.filter(session => session.id !== id)
        sessionsRef.current = remaining
        saveIndex(remaining)
        setSessions(remaining)

        const tabs = tabsRef.current
        const index = tabs.indexOf(id)
        const nextTabs = tabs.filter(tabId => tabId !== id)
        if (id === activeIdRef.current) {
            if (nextTabs.length > 0) {
                focus(nextTabs[Math.min(index < 0 ? 0 : index, nextTabs.length - 1)])
                commitTabs(nextTabs)
            } else {
                const fresh = createMeta(generateSessionId())
                const merged = [fresh, ...remaining]
                sessionsRef.current = merged
                saveIndex(merged)
                setSessions(merged)
                focus(fresh.id)
                commitTabs([fresh.id])
                if (isSessionApiAvailable()) {
                    void upsertRemoteSession(fresh).catch(() => markSessionApiUnavailable())
                }
            }
        } else {
            commitTabs(nextTabs)
        }
    }, [commitTabs, focus])

    const renameSession = useCallback((id: string, title: string) => {
        const trimmed = title.trim()
        if (!trimmed) return
        updateMeta(id, session => ({ ...session, title: trimmed, updatedAt: Date.now() }))
    }, [updateMeta])

    /**
     * Hide one conversation under the sidebar's "Archived" section.
     *
     * Archiving is explicitly NOT a delete: only `archivedAt` is written, and
     * the column is deliberately not part of `updatedAt`, so a later restore
     * puts the chat back at its old place in the recency list instead of at the
     * top. The tab is closed because an archived conversation is out of the
     * working set; `closeTab` already moves focus to a neighbour (or starts a
     * fresh chat when this was the last tab).
     */
    const archiveSession = useCallback((id: string) => {
        if (!id) return
        const target = sessionsRef.current.find(session => session.id === id)
        if (!target || isSessionArchived(target)) return
        updateMeta(id, session => ({ ...session, archivedAt: Date.now() }))
        closeTab(id)
    }, [closeTab, updateMeta])

    /**
     * Bring an archived conversation back into the main list and focus it.
     * A chat that was archived while a tab was open (or opened from the
     * archived section) must not end up with two tabs, so activation is the
     * shared `activateSession`.
     */
    const restoreSession = useCallback((id: string) => {
        if (!id) return
        const target = sessionsRef.current.find(session => session.id === id)
        if (!target) return
        if (isSessionArchived(target)) {
            updateMeta(id, session => ({ ...session, archivedAt: undefined }))
        }
        activateSession(id)
    }, [activateSession, updateMeta])

    /**
     * Reflect a conversation's transcript activity: derive the auto title on the
     * first user turn and keep "most recent" ordering honest. Called by the tab
     * panel that owns the transcript, so a busy background conversation also
     * promotes itself in the recency list without stealing focus.
     *
     * `updatedAt` advances on every APPENDED turn, not only when the title is
     * derived: the left conversation column buckets by `updatedAt`, and a chat
     * continued today must move from "Yesterday" to "Today" immediately. The
     * first observation after mount is the transcript LOAD and is deliberately
     * not counted — merely opening an old chat must not restamp it.
     */
    const noteSessionMessages = useCallback((id: string, messages: Message[]) => {
        const current = sessionsRef.current.find(session => session.id === id)
        if (!current) return
        const observed = transcriptCountRef.current.get(id)
        transcriptCountRef.current.set(id, messages.length)
        const isActivity = observed !== undefined && observed !== messages.length
        const shouldAutoTitle = !current.title || current.title === 'New chat'
        const title = shouldAutoTitle ? deriveTitle(messages) : current.title
        const titleChanged = title !== current.title
        // Continuing an archived conversation un-archives it: otherwise the
        // chat the user just wrote into would stay hidden from the main list.
        const wasArchived = isSessionArchived(current)
        const unarchived = isActivity && wasArchived
        if (!isActivity && !titleChanged) return
        updateMeta(
            id,
            // Only an APPENDED turn advances the clock: a title derived while
            // LOADING an imported/foreign transcript is a metadata fix, not
            // activity, and must not move the chat to "today".
            session => ({
                ...session,
                title,
                archivedAt: isActivity ? undefined : session.archivedAt,
                updatedAt: isActivity ? Date.now() : session.updatedAt,
            }),
            // A derived title and the auto-restore are real metadata changes and
            // are synced; a pure recency bump stays local (the engine owns the
            // server timestamp).
            { syncRemote: titleChanged || unarchived },
        )
    }, [updateMeta])

    const clearSessionMessages = useCallback((id: string) => {
        deleteSessionMessages(id)
        void clearRemoteSession(id).catch(() => markSessionApiUnavailable())
        updateMeta(id, session => ({
            ...session,
            title: 'New chat',
            targetPage: undefined,
            updatedAt: Date.now(),
        }))
    }, [updateMeta])

    const patchSession = useCallback((id: string, patch: Partial<ChatSessionMeta>) => {
        updateMeta(id, session => ({ ...session, ...patch }))
    }, [updateMeta])

    // ── Conversation groups (client-owned folders) ───────────────────
    const commitGroups = useCallback((next: ChatSessionGroup[]) => {
        const ordered = sortGroups(next).slice(0, MAX_GROUPS)
        groupsRef.current = ordered
        saveGroups(ordered)
        setGroups(ordered)
    }, [])

    const pushGroup = useCallback((group: ChatSessionGroup) => {
        if (!isSessionGroupApiAvailable()) return
        void upsertRemoteSessionGroup(group).catch(() => markSessionGroupApiUnavailable())
    }, [])

    const createGroup = useCallback((name: string): string | null => {
        const trimmed = name.trim().slice(0, MAX_GROUP_NAME_LENGTH)
        if (!trimmed) return null
        const current = groupsRef.current
        if (current.length >= MAX_GROUPS) return null
        // Append at the end: a new folder starts empty, and the list is a
        // stable sequence rather than "most recently touched first".
        const last = current.reduce((max, group) => Math.max(max, group.sortIndex), -1)
        const now = Date.now()
        const group: ChatSessionGroup = {
            id: generateGroupId(),
            name: trimmed,
            sortIndex: last + 1,
            createdAt: now,
            updatedAt: now,
        }
        commitGroups([...current, group])
        pushGroup(group)
        return group.id
    }, [commitGroups, pushGroup])

    const renameGroup = useCallback((id: string, name: string) => {
        const trimmed = name.trim().slice(0, MAX_GROUP_NAME_LENGTH)
        if (!id || !trimmed) return
        const current = groupsRef.current
        const target = current.find(group => group.id === id)
        if (!target || target.name === trimmed) return
        const updated: ChatSessionGroup = { ...target, name: trimmed, updatedAt: Date.now() }
        commitGroups(current.map(group => (group.id === id ? updated : group)))
        pushGroup(updated)
    }, [commitGroups, pushGroup])

    const deleteGroup = useCallback((id: string) => {
        if (!id) return
        const current = groupsRef.current
        if (!current.some(group => group.id === id)) return
        commitGroups(current.filter(group => group.id !== id))
        // Ungroup the members LOCALLY only: the backend clears group_id for the
        // whole group in the same request, so a per-session PUT per row would be
        // redundant traffic.
        const members = sessionsRef.current.filter(session => session.groupId === id)
        if (members.length > 0) {
            const next = sessionsRef.current.map(session =>
                session.groupId === id ? withoutGroup(session) : session)
            sessionsRef.current = next
            saveIndex(next)
            setSessions(next)
        }
        void deleteRemoteSessionGroup(id).catch(() => markSessionGroupApiUnavailable())
    }, [commitGroups])

    const moveSessionToGroup = useCallback((sessionId: string, groupId: string | null) => {
        if (!sessionId) return
        updateMeta(sessionId, session => {
            if (!groupId) return withoutGroup(session)
            if (session.groupId === groupId) return session
            return { ...session, groupId }
        })
    }, [updateMeta])

    return {
        sessions,
        activeSession,
        activeSessionId,
        openSessionIds,
        activateSession,
        closeTab,
        createSession,
        auditSession,
        deleteSession,
        archiveSession,
        restoreSession,
        renameSession,
        noteSessionMessages,
        clearSessionMessages,
        patchSession,
        groups,
        createGroup,
        renameGroup,
        deleteGroup,
        moveSessionToGroup,
    }
}
