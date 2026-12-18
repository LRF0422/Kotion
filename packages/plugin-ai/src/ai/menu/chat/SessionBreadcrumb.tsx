import React from 'react'
import { useTranslation } from '@kn/common'
import { Bot, ChevronRight, Users } from '@kn/icon'
import type { ChatSessionMeta } from '../chat-sessions'
import { isAgentSession, isTeamSession, sessionPath } from './session-list'

interface SessionBreadcrumbProps {
    sessions: ChatSessionMeta[]
    activeSessionId: string
    /** Navigate to an ancestor conversation. */
    onSelect: (id: string) => void
    className?: string
}

/**
 * Conversation path (root -> ... -> current) in the chat header.
 *
 * Team member sessions are children in the conversation tree; opening one used
 * to lose any way back except the flat session list. Every ancestor is a
 * clickable crumb, mirroring the hierarchy the sidebar renders.
 */
export const SessionBreadcrumb: React.FC<SessionBreadcrumbProps> = ({
    sessions,
    activeSessionId,
    onSelect,
    className,
}) => {
    const { t } = useTranslation()
    const path = sessionPath(sessions, activeSessionId)
    if (path.length === 0) return null
    return (
        <nav
            aria-label={t('ai.chat.sessions.breadcrumb', { defaultValue: 'Conversation path' })}
            className={`flex min-w-0 items-center gap-0.5 ${className ?? ''}`}
        >
            {path.map((session, index) => {
                const last = index === path.length - 1
                const title = session.title || t('ai.chat.newChat')
                const isAgent = isAgentSession(session)
                const isTeamMember = isTeamSession(session)
                const label = (
                    <>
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
                    </>
                )
                return (
                    <React.Fragment key={session.id}>
                        {index > 0 && (
                            <ChevronRight
                                className="h-3 w-3 shrink-0 text-muted-foreground/50"
                                aria-hidden
                            />
                        )}
                        {last ? (
                            <span
                                className="min-w-0 truncate text-xs font-medium text-foreground"
                                title={title}
                                aria-current="page"
                            >
                                {label}
                            </span>
                        ) : (
                            <button
                                type="button"
                                onClick={() => onSelect(session.id)}
                                className="min-w-0 max-w-[140px] truncate text-xs text-muted-foreground transition-colors hover:text-foreground"
                                title={title}
                            >
                                {label}
                            </button>
                        )}
                    </React.Fragment>
                )
            })}
        </nav>
    )
}
