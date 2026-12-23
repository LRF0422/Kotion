import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from '@kn/common'
import {
    Archive,
    ArchiveRestore,
    AtSign,
    Bot,
    Check,
    ChevronRight,
    FolderClosed,
    FolderInput,
    FolderPlus,
    MoreHorizontal,
    Pencil,
    Plus,
    ScanSearch,
    Trash2,
    Users,
    X,
} from '@kn/icon'
import {
    Button,
    ConfirmDialog,
    Dialog,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle,
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuLabel,
    DropdownMenuSeparator,
    DropdownMenuTrigger,
    Input,
    Sheet,
    SheetContent,
    SheetTitle,
    cn,
} from '@kn/ui'
import type { ChatSessionGroup, ChatSessionMeta } from '../chat-sessions'
import {
    loadArchivedCollapsed,
    loadCollapsedGroups,
    loadCollapsedSessions,
    saveArchivedCollapsed,
    saveCollapsedGroups,
    saveCollapsedSessions,
} from '../chat-sessions'
import type { ChatTabStatus } from './ChatTabs'
import { ChatTabStatusLight } from './ChatTabs'
import {
    buildSessionTree,
    isAgentSession,
    isSubagentSession,
    isTeamSession,
    isSessionArchived,
    partitionSessionsByGroup,
    sessionAncestorIds,
    sessionPageTitle,
    splitArchivedSessions,
    type SessionTreeNode,
} from './session-list'

export interface SessionSidebarProps {
    /** Every known conversation, any order (the list sorts by recency itself). */
    sessions: ChatSessionMeta[]
    activeSessionId: string
    /** Per-conversation run status, reported by the mounted panels. */
    runStatus: Record<string, ChatTabStatus>
    /** Focus a conversation (mounting its panel when it is not mounted yet). */
    onSelect: (id: string) => void
    onNewSession: () => void
    /** Start a new conversation INSIDE one of the folders below. */
    onNewSessionInGroup: (groupId: string) => void
    /** Delete one conversation for good. */
    onDelete: (id: string) => void
    /** Hide a conversation under the archived section (nothing is deleted). */
    onArchive: (id: string) => void
    /** Bring an archived conversation back into the main list. */
    onRestore: (id: string) => void
    /** Open a new audit conversation aimed at this one. */
    onAudit: (id: string) => void
    /** User-created conversation folders, already in display order. */
    groups: ChatSessionGroup[]
    /** Create a folder; returns its id (null when the name is blank / capped). */
    onCreateGroup: (name: string) => string | null
    onRenameGroup: (id: string, name: string) => void
    /** Delete a folder; its conversations return to the recency buckets. */
    onDeleteGroup: (id: string) => void
    /**
     * Move one conversation into a folder, or out of every folder with `null`.
     * Conversation ids only — the group id `null` is the "ungroup" verb.
     */
    onMoveSession: (sessionId: string, groupId: string | null) => void
    /**
     * Called after a navigation command (select / new). The desktop column
     * ignores it; the mobile sheet uses it to close itself.
     */
    onNavigate?: () => void
    /**
     * Render a close affordance in the header. Only the mobile sheet passes it —
     * an inline column is closed from the chat header's toggle.
     */
    onClose?: () => void
    className?: string
}

/** Tooltip-ish labels for the status light; the visual language matches the tabs. */
const STATUS_LABEL_KEY: Record<ChatTabStatus, string> = {
    idle: '',
    running: 'ai.chat.sessions.status.running',
    attention: 'ai.chat.sessions.status.attention',
    done: 'ai.chat.sessions.status.done',
    failed: 'ai.chat.sessions.status.failed',
}

const SessionRow: React.FC<{
    session: ChatSessionMeta
    isActive: boolean
    status: ChatTabStatus
    groups: ChatSessionGroup[]
    /** Rendered inside the archived section: dimmed, restore instead of archive. */
    archived?: boolean
    /** Depth in the conversation tree (0 = root). */
    depth?: number
    hasChildren?: boolean
    collapsed?: boolean
    onToggle?: () => void
    onSelect: () => void
    onDelete: () => void
    onArchive: () => void
    onRestore: () => void
    onAudit: () => void
    onMove: (groupId: string | null) => void
    rowRef?: React.Ref<HTMLDivElement>
}> = ({
    session,
    isActive,
    status,
    groups,
    archived = false,
    depth = 0,
    hasChildren = false,
    collapsed = false,
    onToggle,
    onSelect,
    onDelete,
    onArchive,
    onRestore,
    onAudit,
    onMove,
    rowRef,
}) => {
    const { t } = useTranslation()
    const title = session.title || t('ai.chat.newChat')
    const pageTitle = sessionPageTitle(session)
    const isAgent = isAgentSession(session)
    const isTeamMember = isTeamSession(session)
    const isSubagent = isSubagentSession(session)
    const agentSubtitle = isTeamMember
        ? (session.agentRole || t('ai.chat.sessions.teamMember', { defaultValue: 'Team member' }))
        : isSubagent
            ? (session.agentName || t('ai.chat.sessions.agent', { defaultValue: 'Sub-agent' }))
            : pageTitle
    const statusKey = STATUS_LABEL_KEY[status]
    const deleteLabel = t('ai.chat.deleteChat', { title })
    const moveLabel = t('ai.chat.sessions.groups.moveTo')
    const archiveLabel = t('ai.chat.sessions.archiveChat', { title })
    const restoreLabel = t('ai.chat.sessions.restoreChat', { title })
    const auditLabel = t('ai.chat.sessions.auditChat', {
        title,
        defaultValue: '审计会话',
    })
    // Row actions stay out of the way on a mouse, but a touch screen has no
    // hover: there they are always visible (max-md = the mobile sheet).
    const actionVisibility = cn(
        'opacity-0 group-hover/session:opacity-100 group-focus-within/session:opacity-100 focus-visible:opacity-100 max-md:opacity-100',
        isActive && 'opacity-60 hover:opacity-100',
    )
    const actionClass = cn(
        'flex h-5 w-5 shrink-0 items-center justify-center rounded-md text-muted-foreground/60 transition-colors hover:bg-muted hover:text-foreground',
        actionVisibility,
    )

    return (
        <div
            ref={rowRef}
            style={{ paddingLeft: 8 + depth * 14 }}
            className={cn(
                'group/session relative flex items-start gap-1 rounded-lg py-1.5 pr-1 transition-colors',
                isActive
                    ? 'bg-muted/80 text-foreground'
                    : 'text-muted-foreground hover:bg-muted/50 hover:text-foreground',
                // Archived rows stay readable but recede: they are history, not
                // part of the working set.
                archived && !isActive && 'opacity-70 hover:opacity-100',
            )}
        >
            {/* Active marker: a quiet accent rather than a heavier fill, so the
                list keeps a single visual rhythm. */}
            {isActive && (
                <span
                    aria-hidden
                    className="absolute inset-y-1.5 left-0 w-0.5 rounded-full bg-primary"
                />
            )}
            <span className="mt-[3px] flex h-4 w-3 shrink-0 items-center justify-center">
                {hasChildren ? (
                    <button
                        type="button"
                        onClick={(event) => {
                            event.stopPropagation()
                            event.preventDefault()
                            onToggle?.()
                        }}
                        aria-label={collapsed
                            ? t('ai.chat.sessions.expandChildren', { defaultValue: 'Expand child chats' })
                            : t('ai.chat.sessions.collapseChildren', { defaultValue: 'Collapse child chats' })}
                        aria-expanded={!collapsed}
                        title={collapsed
                            ? t('ai.chat.sessions.expandChildren', { defaultValue: 'Expand child chats' })
                            : t('ai.chat.sessions.collapseChildren', { defaultValue: 'Collapse child chats' })}
                        className="flex h-4 w-3 items-center justify-center rounded text-muted-foreground/60 transition-colors hover:bg-muted hover:text-foreground"
                    >
                        <ChevronRight
                            className={cn(
                                'h-3 w-3 transition-transform',
                                !collapsed && 'rotate-90',
                            )}
                        />
                    </button>
                ) : null}
            </span>
            <button
                type="button"
                onClick={onSelect}
                aria-current={isActive ? 'true' : undefined}
                title={pageTitle ? `${title} — @${pageTitle}` : title}
                className="flex min-w-0 flex-1 items-start gap-1.5 py-0.5 text-left"
            >
                <span
                    className="mt-[3px] flex h-3 w-3 shrink-0 items-center justify-center"
                    title={statusKey ? t(statusKey, { defaultValue: status }) : undefined}
                    aria-hidden={!statusKey}
                >
                    <ChatTabStatusLight status={status} />
                </span>
                <span className="min-w-0 flex-1">
                    <span className={cn('line-clamp-2 break-words text-[12px] leading-4', isActive && 'font-medium')}>
                        {isTeamMember ? (
                            <Users
                                className="mr-1 inline-block h-3 w-3 shrink-0 align-[-2px] text-muted-foreground/70"
                                aria-hidden
                            />
                        ) : isAgent && (
                            <Bot
                                className="mr-1 inline-block h-3 w-3 shrink-0 align-[-2px] text-muted-foreground/70"
                                aria-hidden
                            />
                        )}
                        {title}
                    </span>
                    {agentSubtitle && (
                        <span className="mt-0.5 flex min-w-0 items-center gap-1 text-[10px] leading-3 text-muted-foreground/80">
                            {isTeamMember
                                ? <Users className="h-2.5 w-2.5 shrink-0" aria-hidden />
                                : isSubagent
                                    ? <Bot className="h-2.5 w-2.5 shrink-0" aria-hidden />
                                : <AtSign className="h-2.5 w-2.5 shrink-0" />}
                            <span className="truncate">{agentSubtitle}</span>
                        </span>
                    )}
                </span>
            </button>
            <div className="flex shrink-0 items-center gap-0.5 pt-0.5">
                {/* Folder membership is a main-list concern: an archived row
                    keeps its `groupId` untouched but is not moved from here. */}
                {!archived && !isAgent && (
                    <DropdownMenu>
                        <DropdownMenuTrigger asChild>
                            <button
                                type="button"
                                aria-label={moveLabel}
                                title={moveLabel}
                                className={actionClass}
                            >
                                <FolderInput className="h-3 w-3" />
                            </button>
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align="end" className="w-44">
                            <DropdownMenuLabel className="text-[10px] font-medium uppercase tracking-wider text-muted-foreground/70">
                                {moveLabel}
                            </DropdownMenuLabel>
                            <DropdownMenuItem
                                disabled={!session.groupId}
                                onSelect={() => onMove(null)}
                                className="text-xs"
                            >
                                <X className="mr-1.5 h-3 w-3 opacity-60" />
                                {t('ai.chat.sessions.groups.ungroup')}
                            </DropdownMenuItem>
                            <DropdownMenuSeparator />
                            {groups.length === 0 ? (
                                <div className="px-2 py-1.5 text-[11px] leading-4 text-muted-foreground/70">
                                    {t('ai.chat.sessions.groups.noGroups')}
                                </div>
                            ) : (
                                groups.map(group => (
                                    <DropdownMenuItem
                                        key={group.id}
                                        onSelect={() => onMove(group.id)}
                                        className="text-xs"
                                    >
                                        {session.groupId === group.id ? (
                                            <Check className="mr-1.5 h-3 w-3 shrink-0" />
                                        ) : (
                                            <FolderClosed className="mr-1.5 h-3 w-3 shrink-0 opacity-60" />
                                        )}
                                        <span className="min-w-0 flex-1 truncate">{group.name}</span>
                                    </DropdownMenuItem>
                                ))
                            )}
                        </DropdownMenuContent>
                    </DropdownMenu>
                )}
                <button
                    type="button"
                    aria-label={auditLabel}
                    title={auditLabel}
                    onClick={(event) => {
                        event.stopPropagation()
                        event.preventDefault()
                        onAudit()
                    }}
                    className={actionClass}
                >
                    <ScanSearch className="h-3 w-3" />
                </button>
                <button
                    type="button"
                    aria-label={archived ? restoreLabel : archiveLabel}
                    title={archived ? restoreLabel : archiveLabel}
                    onClick={(event) => {
                        event.stopPropagation()
                        event.preventDefault()
                        if (archived) onRestore()
                        else onArchive()
                    }}
                    className={actionClass}
                >
                    {archived ? <ArchiveRestore className="h-3 w-3" /> : <Archive className="h-3 w-3" />}
                </button>
                <button
                    type="button"
                    aria-label={deleteLabel}
                    title={deleteLabel}
                    onClick={(event) => {
                        event.stopPropagation()
                        event.preventDefault()
                        onDelete()
                    }}
                    className={cn(
                        'flex h-5 w-5 shrink-0 items-center justify-center rounded-md text-muted-foreground/60 transition-colors hover:bg-destructive/15 hover:text-destructive',
                        actionVisibility,
                    )}
                >
                    <X className="h-3 w-3" />
                </button>
            </div>
        </div>
    )
}

/** The create / rename dialog both verbs share: one input, one confirm. */
type GroupDialogState = { mode: 'create' } | { mode: 'rename'; groupId: string; initial: string }

const GroupNameDialog: React.FC<{
    state: GroupDialogState | null
    onClose: () => void
    onSubmit: (name: string) => void
}> = ({ state, onClose, onSubmit }) => {
    const { t } = useTranslation()
    const [value, setValue] = useState('')

    useEffect(() => {
        if (!state) return
        setValue(state.mode === 'rename' ? state.initial : '')
    }, [state])

    const submit = () => {
        const trimmed = value.trim()
        if (!trimmed) return
        onSubmit(trimmed)
        onClose()
    }

    const title = state?.mode === 'rename'
        ? t('ai.chat.sessions.groups.renameTitle')
        : t('ai.chat.sessions.groups.newTitle')

    return (
        <Dialog open={!!state} onOpenChange={(open) => { if (!open) onClose() }}>
            <DialogContent className="max-w-[calc(100vw-2rem)] sm:max-w-sm">
                <DialogHeader>
                    <DialogTitle className="text-sm">{title}</DialogTitle>
                    <DialogDescription className="sr-only">{title}</DialogDescription>
                </DialogHeader>
                <Input
                    autoFocus
                    value={value}
                    maxLength={64}
                    placeholder={t('ai.chat.sessions.groups.namePlaceholder')}
                    onChange={(event) => setValue(event.target.value)}
                    onKeyDown={(event) => {
                        if (event.key === 'Enter') {
                            event.preventDefault()
                            submit()
                        }
                    }}
                    className="h-9 text-sm"
                />
                <DialogFooter className="gap-2 sm:gap-2">
                    <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={onClose}
                        className="h-9 sm:h-8"
                    >
                        {t('ai.chat.sessions.groups.cancel')}
                    </Button>
                    <Button
                        type="button"
                        size="sm"
                        onClick={submit}
                        disabled={!value.trim()}
                        className="h-9 sm:h-8"
                    >
                        {state?.mode === 'rename'
                            ? t('ai.chat.sessions.groups.save')
                            : t('ai.chat.sessions.groups.create')}
                    </Button>
                </DialogFooter>
            </DialogContent>
        </Dialog>
    )
}

/**
 * The conversation column of the full-page `/ai` surface.
 *
 * This is the session-management surface the tab strip used to be: "new chat"
 * up top and EVERY conversation below it. Conversations the user put into a
 * folder are listed under that folder (ordered by the folder's own position, and
 * shown even while empty so a new folder is visible); everything else keeps the
 * recency buckets — today / yesterday / previous 7 days / earlier — with the
 * same status light as the dock's tabs (running / waiting on you / finished in
 * the background / failed). Selecting a conversation focuses it; conversations
 * that were opened before stay mounted, so a background run keeps going.
 *
 * Archived conversations are NOT in those lists: they sit in a foldable
 * "Archived" section at the bottom (hidden by default), where they can be
 * opened, restored or deleted. Archiving is a view state — nothing is lost.
 *
 * It is intentionally the same component in two containers:
 *  - inline column on desktop/tablet (`w-[232px]`, see `KernelHomePage`);
 *  - the content of a left sheet on mobile, where a column would eat the chat.
 */
export const SessionSidebar: React.FC<SessionSidebarProps> = ({
    sessions,
    activeSessionId,
    runStatus,
    onSelect,
    onNewSession,
    onNewSessionInGroup,
    onDelete,
    onArchive,
    onRestore,
    onAudit,
    groups,
    onCreateGroup,
    onRenameGroup,
    onDeleteGroup,
    onMoveSession,
    onNavigate,
    onClose,
    className,
}) => {
    const { t } = useTranslation()
    // Archived conversations are listed separately: archiving takes a chat out
    // of the main list (folders + recency buckets) without touching its data.
    const { active: activeSessions, archived } = useMemo(
        () => splitArchivedSessions(sessions),
        [sessions],
    )
    // Build the conversation tree inside each list. Only tree ROOTS take part
    // in folders / recency buckets; children always render under their parent.
    const activeForest = useMemo(() => buildSessionTree(activeSessions), [activeSessions])
    const archivedForest = useMemo(() => buildSessionTree(archived), [archived])
    const indexForest = useCallback((forest: SessionTreeNode<ChatSessionMeta>[]) => {
        const map = new Map<string, SessionTreeNode<ChatSessionMeta>>()
        const walk = (nodes: SessionTreeNode<ChatSessionMeta>[]) => {
            for (const node of nodes) {
                map.set(node.session.id, node)
                walk(node.children)
            }
        }
        walk(forest)
        return map
    }, [])
    const activeNodeById = useMemo(() => indexForest(activeForest), [activeForest, indexForest])
    const archivedNodeById = useMemo(() => indexForest(archivedForest), [archivedForest, indexForest])
    const activeRoots = useMemo(() => activeForest.map(node => node.session), [activeForest])
    const { groups: folderSections, ungrouped } = useMemo(
        () => partitionSessionsByGroup(activeRoots, groups),
        [activeRoots, groups],
    )
    const activeRowRef = useRef<HTMLDivElement | null>(null)
    const [collapsedGroups, setCollapsedGroups] = useState<string[]>(() => loadCollapsedGroups())
    const [collapsedSessions, setCollapsedSessions] = useState<string[]>(() => loadCollapsedSessions())
    const [archivedCollapsed, setArchivedCollapsed] = useState<boolean>(() => loadArchivedCollapsed())
    const [dialog, setDialog] = useState<GroupDialogState | null>(null)
    const [deleteTarget, setDeleteTarget] = useState<ChatSessionGroup | null>(null)

    // The focused conversation must be visible in the list (its bucket can be
    // far down after a jump from a task / background task entry point).
    useEffect(() => {
        activeRowRef.current?.scrollIntoView({ block: 'nearest' })
    }, [activeSessionId, collapsedSessions])

    // Navigating to a child conversation must reveal it: expand every ancestor
    // in the tree (and persist the view preference for this device).
    useEffect(() => {
        const ancestors = sessionAncestorIds(sessions, activeSessionId)
        if (ancestors.length === 0) return
        setCollapsedSessions(prev => {
            const next = prev.filter(id => !ancestors.includes(id))
            if (next.length === prev.length) return prev
            saveCollapsedSessions(next)
            return next
        })
    }, [activeSessionId, sessions])

    // Focusing a conversation inside a folded folder opens that folder — a
    // navigation from elsewhere must never land on an invisible row.
    const activeGroupId = useMemo(
        () => sessions.find(session => session.id === activeSessionId)?.groupId,
        [sessions, activeSessionId],
    )
    useEffect(() => {
        if (!activeGroupId) return
        setCollapsedGroups(prev => {
            if (!prev.includes(activeGroupId)) return prev
            const next = prev.filter(id => id !== activeGroupId)
            saveCollapsedGroups(next)
            return next
        })
    }, [activeGroupId])

    // The focused conversation may be an ARCHIVED one (opened from the archived
    // section, or restored/continued elsewhere): expand that section so the
    // row it highlights is actually visible.
    const activeIsArchived = useMemo(
        () => {
            const session = sessions.find(item => item.id === activeSessionId)
            return session ? isSessionArchived(session) : false
        },
        [sessions, activeSessionId],
    )
    useEffect(() => {
        if (!activeIsArchived || !archivedCollapsed) return
        setArchivedCollapsed(false)
        saveArchivedCollapsed(false)
    }, [activeIsArchived, archivedCollapsed])

    const toggleArchived = () => {
        setArchivedCollapsed(prev => {
            const next = !prev
            saveArchivedCollapsed(next)
            return next
        })
    }

    const toggleGroup = (id: string) => {
        setCollapsedGroups(prev => {
            const next = prev.includes(id) ? prev.filter(item => item !== id) : [...prev, id]
            saveCollapsedGroups(next)
            return next
        })
    }

    const toggleSession = (id: string) => {
        setCollapsedSessions(prev => {
            const next = prev.includes(id) ? prev.filter(item => item !== id) : [...prev, id]
            saveCollapsedSessions(next)
            return next
        })
    }

    /**
     * Render one node and its expanded descendants. `nodeById` supplies the
     * node for the root sessions emitted by the folder/recency partition.
     */
    const renderSessionNode = (
        node: SessionTreeNode<ChatSessionMeta>,
        depth: number,
        archived: boolean,
    ): React.ReactNode => {
        const session = node.session
        const collapsed = collapsedSessions.includes(session.id)
        const hasChildren = node.children.length > 0
        return (
            <React.Fragment key={session.id}>
                <SessionRow
                    rowRef={session.id === activeSessionId ? activeRowRef : undefined}
                    session={session}
                    isActive={session.id === activeSessionId}
                    status={runStatus[session.id] ?? 'idle'}
                    groups={groups}
                    archived={archived}
                    depth={depth}
                    hasChildren={hasChildren}
                    collapsed={collapsed}
                    onToggle={() => toggleSession(session.id)}
                    onSelect={() => handleSelect(session.id)}
                    onDelete={() => onDelete(session.id)}
                    onArchive={() => onArchive(session.id)}
                    onRestore={() => onRestore(session.id)}
                    onAudit={() => onAudit(session.id)}
                    onMove={groupId => onMoveSession(session.id, groupId)}
                />
                {hasChildren && !collapsed && (() => {
                    // Team members and delegated sub-agents are different
                    // concepts; never present them as one mixed child list.
                    const groups = [
                        {
                            key: 'team',
                            label: t('ai.chat.sessions.teamMembers', { defaultValue: 'Team members' }),
                            children: node.children.filter(child => isTeamSession(child.session)),
                        },
                        {
                            key: 'subagent',
                            label: t('ai.chat.sessions.subagents', { defaultValue: 'Sub-agents' }),
                            children: node.children.filter(child => isSubagentSession(child.session)),
                        },
                        {
                            key: 'other',
                            label: t('ai.chat.sessions.children', { defaultValue: 'Child chats' }),
                            children: node.children.filter(child =>
                                !isTeamSession(child.session) && !isSubagentSession(child.session)),
                        },
                    ].filter(group => group.children.length > 0)
                    return groups.map(group => (
                        <React.Fragment key={group.key}>
                            <div
                                style={{ paddingLeft: 8 + (depth + 1) * 14 }}
                                className="pb-0.5 pt-1 text-[10px] font-medium uppercase tracking-wider text-muted-foreground/50"
                            >
                                {group.label}
                            </div>
                            {group.children.map(child => renderSessionNode(child, depth + 1, archived))}
                        </React.Fragment>
                    ))
                })()}
            </React.Fragment>
        )
    }

    const handleSelect = (id: string) => {
        onSelect(id)
        onNavigate?.()
    }
    const handleNew = () => {
        onNewSession()
        onNavigate?.()
    }
    /**
     * "New chat" inside a folder: expand it first (the new row is focused and
     * must be visible straight away), then create. Creating on a folded folder
     * without expanding used to look like nothing happened.
     */
    const handleNewInGroup = (groupId: string) => {
        setCollapsedGroups(prev => {
            if (!prev.includes(groupId)) return prev
            const next = prev.filter(id => id !== groupId)
            saveCollapsedGroups(next)
            return next
        })
        onNewSessionInGroup(groupId)
        onNavigate?.()
    }
    const renderRoot = (session: ChatSessionMeta, archived = false) => {
        const node = (archived ? archivedNodeById : activeNodeById).get(session.id)
        return node ? renderSessionNode(node, 0, archived) : null
    }

    return (
        <div
            className={cn(
                // Surface colour is the container's call: a modern-style pane is
                // plain background, the flat classic column is tinted.
                'flex h-full min-h-0 w-full flex-col',
                className,
            )}
        >
            {/* Same height and divider as the chat header next to it, so the
                horizontal rule runs continuously across the whole surface. */}
            <div className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-border/60 px-3">
                <div className="flex min-w-0 items-center gap-1.5">
                    <span className="truncate text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                        {t('ai.chat.sessions.title')}
                    </span>
                    {activeSessions.length > 0 && (
                        <span className="shrink-0 rounded-full bg-muted px-1.5 text-[9px] font-medium leading-4 tabular-nums text-muted-foreground/70">
                            {activeSessions.length}
                        </span>
                    )}
                </div>
                <div className="flex shrink-0 items-center gap-0.5">
                    <button
                        type="button"
                        onClick={() => setDialog({ mode: 'create' })}
                        aria-label={t('ai.chat.sessions.groups.new')}
                        title={t('ai.chat.sessions.groups.new')}
                        className="flex h-6 w-6 items-center justify-center rounded-md text-muted-foreground/70 transition-colors hover:bg-muted hover:text-foreground"
                    >
                        <FolderPlus className="h-3.5 w-3.5" />
                    </button>
                    {onClose && (
                        <button
                            type="button"
                            onClick={onClose}
                            aria-label={t('ai.chat.close')}
                            title={t('ai.chat.close')}
                            className="flex h-6 w-6 items-center justify-center rounded-md text-muted-foreground/70 transition-colors hover:bg-muted hover:text-foreground"
                        >
                            <X className="h-3.5 w-3.5" />
                        </button>
                    )}
                </div>
            </div>
            <div className="shrink-0 px-2 pb-1 pt-2">
                <button
                    type="button"
                    onClick={handleNew}
                    title={t('ai.chat.newChat')}
                    className="group/new flex h-9 w-full items-center gap-2 rounded-xl border border-border/60 bg-background px-2 text-left text-xs font-medium text-foreground shadow-sm transition-colors hover:border-border hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
                >
                    <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-md bg-primary/10 text-primary transition-colors group-hover/new:bg-primary/15">
                        <Plus className="h-3.5 w-3.5" />
                    </span>
                    <span className="min-w-0 flex-1 truncate">{t('ai.chat.newChat')}</span>
                </button>
            </div>
            {/* Native scroll container on purpose: Radix ScrollArea puts a
                `display: table` box between the viewport and the content, which
                makes rows size to max-content — `truncate` then never gets a
                constrained width and titles were clipped mid-glyph instead of
                ending in an ellipsis. Global scrollbar styling (thin + auto-hide
                via `.scrollbar-auto-hide`) keeps the look identical. */}
            <div className="scrollbar-auto-hide min-h-0 flex-1 overflow-y-auto overflow-x-hidden">
                <div className="px-2 pb-3">
                    {groups.length === 0 && (
                        <button
                            type="button"
                            onClick={() => setDialog({ mode: 'create' })}
                            className="mb-1 mt-1 flex w-full items-center gap-1.5 rounded-lg border border-dashed border-border/60 px-2 py-2 text-[11px] text-muted-foreground/70 transition-colors hover:border-border hover:bg-muted/40 hover:text-foreground"
                        >
                            <FolderPlus className="h-3.5 w-3.5 shrink-0" />
                            <span className="truncate">{t('ai.chat.sessions.groups.new')}</span>
                        </button>
                    )}

                    {folderSections.map(({ group, sessions: rows }) => {
                        const collapsed = collapsedGroups.includes(group.id)
                        return (
                            <div key={group.id} className="pt-2 first:pt-0">
                                <div className="group/folder flex items-center gap-0.5 rounded-lg px-1 transition-colors hover:bg-muted/50">
                                    <button
                                        type="button"
                                        onClick={() => toggleGroup(group.id)}
                                        aria-expanded={!collapsed}
                                        title={group.name}
                                        className="flex min-w-0 flex-1 items-center gap-1.5 py-1.5 text-left"
                                    >
                                        <ChevronRight
                                            className={cn(
                                                'h-3 w-3 shrink-0 text-muted-foreground/60 transition-transform',
                                                !collapsed && 'rotate-90',
                                            )}
                                        />
                                        <FolderClosed className="h-3.5 w-3.5 shrink-0 text-muted-foreground/80" />
                                        <span className="min-w-0 flex-1 truncate text-[12px] font-medium text-foreground/80 transition-colors group-hover/folder:text-foreground">
                                            {group.name}
                                        </span>
                                        {rows.length > 0 && (
                                            <span className="shrink-0 rounded-full bg-muted px-1.5 text-[9px] font-medium leading-4 tabular-nums text-muted-foreground/70">
                                                {rows.length}
                                            </span>
                                        )}
                                    </button>
                                    <button
                                        type="button"
                                        onClick={() => handleNewInGroup(group.id)}
                                        aria-label={t('ai.chat.sessions.groups.newChat')}
                                        title={t('ai.chat.sessions.groups.newChat')}
                                        className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-muted-foreground/40 transition-colors hover:bg-muted hover:text-foreground group-hover/folder:text-muted-foreground/80"
                                    >
                                        <Plus className="h-3.5 w-3.5" />
                                    </button>
                                    <DropdownMenu>
                                        <DropdownMenuTrigger asChild>
                                            <button
                                                type="button"
                                                aria-label={t('ai.chat.sessions.groups.manage')}
                                                title={t('ai.chat.sessions.groups.manage')}
                                                className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-muted-foreground/60 opacity-0 transition-opacity hover:bg-muted hover:text-foreground group-hover/folder:opacity-100 group-focus-within/folder:opacity-100 focus-visible:opacity-100 data-[state=open]:opacity-100 max-md:opacity-100"
                                            >
                                                <MoreHorizontal className="h-3.5 w-3.5" />
                                            </button>
                                        </DropdownMenuTrigger>
                                        <DropdownMenuContent align="end" className="w-44">
                                            <DropdownMenuItem
                                                className="text-xs"
                                                onSelect={() => handleNewInGroup(group.id)}
                                            >
                                                <Plus className="mr-1.5 h-3 w-3 opacity-60" />
                                                {t('ai.chat.sessions.groups.newChat')}
                                            </DropdownMenuItem>
                                            <DropdownMenuSeparator />
                                            <DropdownMenuItem
                                                className="text-xs"
                                                onSelect={() => setDialog({
                                                    mode: 'rename',
                                                    groupId: group.id,
                                                    initial: group.name,
                                                })}
                                            >
                                                <Pencil className="mr-1.5 h-3 w-3 opacity-60" />
                                                {t('ai.chat.sessions.groups.rename')}
                                            </DropdownMenuItem>
                                            <DropdownMenuItem
                                                className="text-xs text-destructive focus:text-destructive"
                                                onSelect={() => setDeleteTarget(group)}
                                            >
                                                <Trash2 className="mr-1.5 h-3 w-3" />
                                                {t('ai.chat.sessions.groups.delete')}
                                            </DropdownMenuItem>
                                        </DropdownMenuContent>
                                    </DropdownMenu>
                                </div>
                                {!collapsed && (
                                    <div className="mt-0.5 flex flex-col gap-px">
                                        {rows.length === 0 ? (
                                            <button
                                                type="button"
                                                onClick={() => handleNewInGroup(group.id)}
                                                className="mx-1 flex items-center gap-1.5 rounded-lg border border-dashed border-border/60 px-2 py-1.5 text-[11px] text-muted-foreground/60 transition-colors hover:border-border hover:bg-muted/40 hover:text-foreground"
                                            >
                                                <Plus className="h-3 w-3 shrink-0" />
                                                <span className="truncate">
                                                    {t('ai.chat.sessions.groups.newChat')}
                                                </span>
                                            </button>
                                        ) : rows.map(session => renderRoot(session))}
                                    </div>
                                )}
                            </div>
                        )
                    })}

                    {groups.length > 0 && ungrouped.length > 0 && (
                        <div className="mt-3 flex items-center gap-2 px-2 pb-1">
                            <span className="shrink-0 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground/50">
                                {t('ai.chat.sessions.groups.ungrouped')}
                            </span>
                            <span aria-hidden className="h-px flex-1 bg-border/60" />
                        </div>
                    )}
                    {ungrouped.map(bucket => (
                        <div key={bucket.bucket} className="pt-2 first:pt-0">
                            <div className="px-2 pb-1 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground/60">
                                {t(`ai.chat.sessions.${bucket.bucket}`)}
                            </div>
                            <div className="flex flex-col gap-px">
                                {bucket.sessions.map(session => renderRoot(session))}
                            </div>
                        </div>
                    ))}

                    {/* Archived conversations: out of the working list, never
                        gone. The section is folded by default (a view
                        preference, per device) and expands automatically when
                        the focused conversation is an archived one. */}
                    {archived.length > 0 && (
                        <div className="mt-3 border-t border-border/40 pt-1">
                            <button
                                type="button"
                                onClick={toggleArchived}
                                aria-expanded={!archivedCollapsed}
                                aria-label={t('ai.chat.sessions.archived')}
                                title={t('ai.chat.sessions.archivedHint')}
                                className="group/archived flex w-full items-center gap-1.5 rounded-lg px-1 py-1.5 text-left transition-colors hover:bg-muted/50"
                            >
                                <ChevronRight
                                    className={cn(
                                        'h-3 w-3 shrink-0 text-muted-foreground/60 transition-transform',
                                        !archivedCollapsed && 'rotate-90',
                                    )}
                                />
                                <Archive className="h-3.5 w-3.5 shrink-0 text-muted-foreground/80" />
                                <span className="min-w-0 flex-1 truncate text-[12px] font-medium text-foreground/80 transition-colors group-hover/archived:text-foreground">
                                    {t('ai.chat.sessions.archived')}
                                </span>
                                <span className="shrink-0 rounded-full bg-muted px-1.5 text-[9px] font-medium leading-4 tabular-nums text-muted-foreground/70">
                                    {archived.length}
                                </span>
                            </button>
                            {!archivedCollapsed && (
                                <div className="mt-0.5 flex flex-col gap-px">
                                    {archived.map(session => renderRoot(session, true))}
                                </div>
                            )}
                        </div>
                    )}

                    {ungrouped.length === 0 && groups.length === 0 && archived.length === 0 && (
                        <div className="px-2 py-6 text-center text-[11px] text-muted-foreground/70">
                            {t('ai.chat.sessions.empty')}
                        </div>
                    )}
                </div>
            </div>

            <GroupNameDialog
                state={dialog}
                onClose={() => setDialog(null)}
                onSubmit={(name) => {
                    if (dialog?.mode === 'rename') onRenameGroup(dialog.groupId, name)
                    else onCreateGroup(name)
                }}
            />

            <ConfirmDialog
                open={!!deleteTarget}
                title={t('ai.chat.sessions.groups.deleteTitle')}
                description={t('ai.chat.sessions.groups.deleteConfirm', {
                    name: deleteTarget?.name ?? '',
                })}
                confirmLabel={t('ai.chat.sessions.groups.delete')}
                cancelLabel={t('ai.chat.sessions.groups.cancel')}
                variant="destructive"
                onOpenChange={(open) => { if (!open) setDeleteTarget(null) }}
                onConfirm={() => {
                    if (deleteTarget) onDeleteGroup(deleteTarget.id)
                    setDeleteTarget(null)
                }}
            />
        </div>
    )
}

/**
 * Mobile container for {@link SessionSidebar}: a sheet from the left, opened from
 * the chat header. A 232px column on a phone-width chat leaves no room for the
 * conversation, so the list arrives on demand instead of living inline.
 */
export const SessionSidebarSheet: React.FC<{
    open: boolean
    onOpenChange: (open: boolean) => void
    content: React.ReactNode
}> = ({ open, onOpenChange, content }) => {
    const { t } = useTranslation()
    return (
        <Sheet open={open} onOpenChange={onOpenChange}>
            <SheetContent side="left" hideClose className="w-[280px] max-w-[85vw] p-0">
                <SheetTitle className="sr-only">{t('ai.chat.sessions.title')}</SheetTitle>
                {content}
            </SheetContent>
        </Sheet>
    )
}
