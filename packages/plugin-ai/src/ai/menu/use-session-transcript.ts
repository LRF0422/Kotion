import { useCallback, useEffect, useRef, useState } from 'react'
import type { Dispatch, SetStateAction } from 'react'

import { rememberLoadedSkillsFromTranscript } from '@kn/common'

import type { Message } from './chat-types'
import { isRenderableMessage } from './message-visibility'
import { stripLegacyBoundPagePrefix } from './chat-sessions'
import { getRemoteMessages, markSessionApiUnavailable } from './chat-session-api'

export interface UseSessionTranscriptOptions {
    /** Conversation whose transcript this instance owns (one per open tab). */
    sessionId: string
    /** Bound page title, used to strip the pre-engine in-content notice. */
    boundPageTitle?: string
}

export interface SessionTranscript {
    messages: Message[]
    /** Append/update messages (marks the transcript as user-touched). */
    setMessages: Dispatch<SetStateAction<Message[]>>
    /** True while this session's engine transcript is being fetched. */
    loadingTranscript: boolean
    /** Drop the in-memory transcript without echoing it as user activity. */
    resetTranscript: () => void
    /**
     * Re-read the durable engine transcript. Used when a surface takes over a
     * finished run (the run is not replayed as live output; the transcript is
     * the authoritative record) and after an attachment finds no live run.
     */
    reloadTranscript: () => Promise<void>
}

/**
 * Owns ONE conversation's transcript.
 *
 * Sessions used to share a single hook that swapped the active transcript on
 * every switch. Tabs keep every open conversation mounted at once, so the
 * transcript is now per session: each tab loads (and re-loads) only its own
 * history, and a slow fetch can never land on the conversation the user has
 * since switched to.
 *
 * The engine owns the transcript; this hook only owns the in-memory view for
 * one mounted conversation.
 */
export function useSessionTranscript({
    sessionId,
    boundPageTitle,
}: UseSessionTranscriptOptions): SessionTranscript {
    const [messages, setMessagesState] = useState<Message[]>([])
    const [loadingTranscript, setLoadingTranscript] = useState(true)

    const boundPageTitleRef = useRef(boundPageTitle)
    boundPageTitleRef.current = boundPageTitle

    const messagesRef = useRef(messages)
    messagesRef.current = messages

    const applyTranscript = useCallback((next: Message[]) => {
        const cleaned = stripLegacyBoundPagePrefix(next, boundPageTitleRef.current)
            .filter(isRenderableMessage)
        // The engine transcript is the surviving record of which skills this
        // conversation loaded. Re-learn it BEFORE the panel can send a turn:
        // without it the `load_skill` results in the log stay visible to the
        // model while their tools are no longer routable.
        rememberLoadedSkillsFromTranscript(sessionId, cleaned)
        messagesRef.current = cleaned
        setMessagesState(cleaned)
    }, [sessionId])

    const setMessages = useCallback<Dispatch<SetStateAction<Message[]>>>(updater => {
        setMessagesState(prev => {
            const next = typeof updater === 'function'
                ? (updater as (previous: Message[]) => Message[])(prev)
                : updater
            messagesRef.current = next
            return next
        })
    }, [])

    const resetTranscript = useCallback(() => {
        applyTranscript([])
    }, [applyTranscript])

    const reloadTranscript = useCallback(async () => {
        const baseline = messagesRef.current
        try {
            const remote = await getRemoteMessages(sessionId)
            // Do not overwrite a turn the user added while this read was in
            // flight. A missing session keeps the current in-memory history.
            if (remote && remote.length > 0 && messagesRef.current === baseline) {
                applyTranscript(remote)
            }
        } catch {
            markSessionApiUnavailable()
        }
    }, [sessionId, applyTranscript])

    // One load per session: the panel is keyed by sessionId, so this is mount.
    useEffect(() => {
        let cancelled = false
        const baseline = messagesRef.current
        setLoadingTranscript(true)

        /** Apply the engine transcript unless the user typed meanwhile. */
        const settle = (transcript: Message[]) => {
            if (cancelled) return
            if (messagesRef.current !== baseline) return
            applyTranscript(transcript)
        }

        void (async () => {
            try {
                const remote = await getRemoteMessages(sessionId)
                if (cancelled) return
                if (remote && remote.length > 0) {
                    settle(remote)
                }
            } catch {
                markSessionApiUnavailable()
            } finally {
                if (!cancelled) setLoadingTranscript(false)
            }
        })()

        return () => { cancelled = true }
    }, [sessionId, applyTranscript])

    return { messages, setMessages, loadingTranscript, resetTranscript, reloadTranscript }
}
