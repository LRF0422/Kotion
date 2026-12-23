import React, { useCallback, useEffect, useRef } from 'react'
import { useTranslation } from '@kn/common'
import { Archive, ArchiveRestore, AtSign, Bot, ChevronDown, Plus, ScanSearch, Users, X, Check } from '@kn/icon'
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuSeparator,
    DropdownMenuTrigger,
} from '@kn/ui'
import type { ChatSessionMeta } from '../chat-sessions'
import {
    buildSessionTree,
    flattenSessionTree,
    isAgentSession,
    isTeamSession,
    sessionPageTitle,
    splitArchivedSessions,
} from './session-list'

interface SessionSwitcherProps {
    sessions: ChatSessionMeta[]
    activeSessionId: string
    onSwitch: (id: string) => void
    onNewSession: () => void
    onDelete: (id: string) => void
    /** Hide a conversation under the archived section (nothing is deleted). */
    onArchive: (id: string) => void
    /** Bring an archived conversation back into the main list. */
    onRestore: (id: string) => void
    /** Open a new audit conversation aimed at this one. */
    onAudit: (id: string) => void
    /**
     * `title` (default) shows the active conversation as the trigger — the
     * switcher IS the header. `icon` is for headers that already show the
     * active conversation (the tab strip): the trigger shrinks to a chevron so
     * the dropdown becomes a "all conversations" history menu.
     */
    variant?: 'title' | 'icon'
}

/**
 * Compact session switcher: a dropdown over every conversation.
 *
 * It used to be the whole header. With tabs it plays the other half of the
 * model — the tab strip holds the OPEN conversations, this list holds every
 * conversation (including the ones whose tab was closed), so closing a tab
 * never loses a chat. Archived conversations are listed under their own
 * separator at the bottom, with a restore action instead of archive.
 */
export const SessionSwitcher: React.FC<SessionSwitcherProps> = ({
    sessions,
    activeSessionId,
    onSwitch,
    onNewSession,
    onDelete,
    onArchive,
    onRestore,
    onAudit,
    variant = 'title',
}) => {
    const { t } = useTranslation()
    const activeItemRef = useRef<HTMLDivElement | null>(null)
    const { active: activeSessions, archived } = splitArchivedSessions(sessions)
    const activeSession = sessions.find((s) => s.id === activeSessionId)
    const activeTitle = activeSession?.title || t('ai.chat.newChat')
    const activePageTitle = sessionPageTitle(activeSession)
    const activeRows = React.useMemo(
        () => flattenSessionTree(buildSessionTree(activeSessions)),
        [activeSessions],
    )
    const archivedRows = React.useMemo(
        () => flattenSessionTree(buildSessionTree(archived)),
        [archived],
    )

    // Keep the active item visible when the menu is opened after several
    // sessions have accumulated.
    useEffect(() => {
        activeItemRef.current?.scrollIntoView({ block: 'nearest' })
    }, [activeSessionId])

    const handleDelete = useCallback((e: React.MouseEvent, id: string) => {
        e.stopPropagation()
        e.preventDefault()
        onDelete(id)
    }, [onDelete])

    const handleArchive = useCallback((e: React.MouseEvent, id: string) => {
        e.stopPropagation()
        e.preventDefault()
        onArchive(id)
    }, [onArchive])

    const handleRestore = useCallback((e: React.MouseEvent, id: string) => {
        e.stopPropagation()
        e.preventDefault()
        onRestore(id)
    }, [onRestore])

    const handleAudit = useCallback((e: React.MouseEvent, id: string) => {
        e.stopPropagation()
        e.preventDefault()
        onAudit(id)
    }, [onAudit])

    /**
     * One history row. Archived rows keep the same shape (so their title/status
     * stays recognisable) but offer RESTORE instead of archive and recede
     * visually — they are history, not part of the working set.
     */
    const renderRow = (s: ChatSessionMeta, archived: boolean, depth = 0) => {
        const isActive = s.id === activeSessionId
        const title = s.title || t('ai.chat.newChat')
        const pageTitle = sessionPageTitle(s)
        const isAgent = isAgentSession(s)
        const isTeamMember = isTeamSession(s)
        const actionLabel = archived
            ? t('ai.chat.sessions.restoreChat', { title })
            : t('ai.chat.sessions.archiveChat', { title })
        const auditLabel = t('ai.chat.sessions.auditChat', {
            title,
            defaultValue: '审计会话',
        })
        return (
            <DropdownMenuItem
                key={s.id}
                ref={isActive ? activeItemRef : undefined}
                onSelect={() => { if (!isActive) onSwitch(s.id) }}
                style={{ paddingLeft: 8 + depth * 14 }}
                className={
                    'group flex items-center gap-1.5 px-2 py-1.5 rounded-sm cursor-pointer select-none ' +
                    (isActive
                        ? 'bg-muted text-foreground'
                        : archived
                            ? 'text-muted-foreground/70 hover:bg-muted/50 hover:text-foreground'
                            : 'text-muted-foreground hover:bg-muted/50 hover:text-foreground')
                }
            >
                <Check
                    className={
                        'h-3 w-3 shrink-0 ' +
                        (isActive ? 'opacity-100' : 'opacity-0')
                    }
                />
                <span
                    className={
                        'flex-1 truncate text-xs ' +
                        (isActive ? 'font-medium' : '')
                    }
                    title={pageTitle ? `${title} — @${pageTitle}` : title}
                >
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
                {pageTitle && (
                    <span className="flex items-center gap-0.5 min-w-0 max-w-[45%] shrink-0 text-[10px] text-muted-foreground">
                        <AtSign className="h-2.5 w-2.5 shrink-0" />
                        <span className="truncate">{pageTitle}</span>
                    </span>
                )}
                <button
                    type="button"
                    onClick={(e) => handleAudit(e, s.id)}
                    aria-label={auditLabel}
                    title={auditLabel}
                    className={
                        'flex items-center justify-center h-4 w-4 rounded-sm text-muted-foreground/70 hover:bg-muted hover:text-foreground transition-colors ' +
                        (isActive
                            ? 'opacity-70 hover:opacity-100'
                            : 'opacity-0 group-hover:opacity-100')
                    }
                >
                    <ScanSearch className="h-3 w-3" />
                </button>
                <button
                    type="button"
                    onClick={(e) => (archived ? handleRestore(e, s.id) : handleArchive(e, s.id))}
                    aria-label={actionLabel}
                    title={actionLabel}
                    className={
                        'flex items-center justify-center h-4 w-4 rounded-sm text-muted-foreground/70 hover:bg-muted hover:text-foreground transition-colors ' +
                        (isActive
                            ? 'opacity-70 hover:opacity-100'
                            : 'opacity-0 group-hover:opacity-100')
                    }
                >
                    {archived ? <ArchiveRestore className="h-3 w-3" /> : <Archive className="h-3 w-3" />}
                </button>
                <button
                    type="button"
                    onClick={(e) => handleDelete(e, s.id)}
                    aria-label={t('ai.chat.deleteChat', { title })}
                    className={
                        'flex items-center justify-center h-4 w-4 rounded-sm text-muted-foreground/70 hover:bg-destructive/15 hover:text-destructive transition-colors ' +
                        (isActive
                            ? 'opacity-70 hover:opacity-100'
                            : 'opacity-0 group-hover:opacity-100')
                    }
                >
                    <X className="h-3 w-3" />
                </button>
            </DropdownMenuItem>
        )
    }

    return (
        <DropdownMenu>
            <DropdownMenuTrigger asChild>
                {variant === 'icon' ? (
                    <button
                        type="button"
                        aria-label={t('ai.chat.tabs.history', { defaultValue: '全部对话' })}
                        title={t('ai.chat.tabs.history', { defaultValue: '全部对话' })}
                        className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground"
                    >
                        <ChevronDown className="h-3.5 w-3.5" />
                    </button>
                ) : (
                    <button
                        type="button"
                        className="group flex items-center gap-1 min-w-0 max-w-[220px] h-6 px-1.5 -ml-1 rounded-md text-foreground hover:bg-muted/60 transition-colors"
                        title={activePageTitle ? `${activeTitle} — @${activePageTitle}` : activeTitle}
                    >
                        <span className="truncate text-xs font-medium">{activeTitle}</span>
                        {activePageTitle && (
                            <span className="flex items-center gap-0.5 min-w-0 shrink text-[10px] text-muted-foreground">
                                <AtSign className="h-2.5 w-2.5 shrink-0" />
                                <span className="truncate">{activePageTitle}</span>
                            </span>
                        )}
                        <ChevronDown className="h-3 w-3 text-muted-foreground shrink-0 opacity-60 group-hover:opacity-100 transition-opacity" />
                    </button>
                )}
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" className="w-[260px] p-1">
                <DropdownMenuItem
                    onClick={onNewSession}
                    className="flex items-center gap-2 text-xs font-medium cursor-pointer"
                >
                    <Plus className="h-3.5 w-3.5" />
                    <span>{t('ai.chat.newChat')}</span>
                </DropdownMenuItem>
                {sessions.length > 0 && <DropdownMenuSeparator />}
                <div className="max-h-[280px] overflow-y-auto -mx-1 px-1 py-0.5">
                    {activeRows.map((row) => renderRow(row.session, false, row.depth))}
                    {archived.length > 0 && (
                        <>
                            <div className="mt-1 flex items-center gap-1.5 border-t border-border/60 px-2 pb-0.5 pt-1.5 text-[10px] font-medium uppercase tracking-wider text-muted-foreground/60">
                                <Archive className="h-3 w-3 shrink-0" />
                                <span className="truncate">{t('ai.chat.sessions.archived')}</span>
                                <span className="tabular-nums">· {archived.length}</span>
                            </div>
                            {archivedRows.map((row) => renderRow(row.session, true, row.depth))}
                        </>
                    )}
                </div>
            </DropdownMenuContent>
        </DropdownMenu>
    )
}
