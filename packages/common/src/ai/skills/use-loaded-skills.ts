/**
 * React binding for the session-scoped loaded-skill memory.
 *
 * `buildAgentRunInputs` is called inside a `useMemo`, so a skill loaded mid-run
 * must invalidate that memo: the NEXT turn's request is built from the render
 * that follows, and `useEditorAgent.start` captures the tool arrays from that
 * render. Without a subscription the arrays would stay as they were on mount and
 * every turn would re-ship the skill as "learn it yourself".
 *
 * Opening a conversation also REHYDRATES the memory from durable storage. The
 * tools a previous session loaded are only routable through the deferred channel
 * this conversation re-sends, so a fresh client that skipped this step would
 * advertise tools in the transcript that the loop cannot run.
 */

import { useEffect, useMemo, useSyncExternalStore } from 'react'

import { useOptionalService } from '../../hooks/use-service'
import {
    hydrateLoadedSkills,
    loadedSkillsFor,
    loadedSkillsVersion,
    subscribeLoadedSkills,
} from './loaded-skill-cache'

/**
 * The skills this conversation has already loaded. The returned array is a fresh
 * snapshot per version (safe as a `useMemo` dependency), and changes only when a
 * skill is loaded/forgotten on this conversation.
 */
export function useLoadedSkills(conversationId?: string | null): string[] {
    const version = useSyncExternalStore(
        subscribeLoadedSkills,
        loadedSkillsVersion,
        loadedSkillsVersion,
    )
    // The host's storage service registers during boot, so it can be missing on
    // the first render and arrive a moment later: subscribing (rather than
    // reading it once) is what makes the merge run at all on a cold start.
    const storage = useOptionalService('storage')
    useEffect(() => {
        if (!storage) return
        // Hand the handle over explicitly: the imperative resolver behind the
        // cache is bound in an effect, and on a cold mount this effect can run
        // first. A skipped read is not retried on its own.
        void hydrateLoadedSkills(conversationId, storage)
    }, [conversationId, storage])
    return useMemo(
        () => loadedSkillsFor(conversationId),
        [conversationId, version],
    )
}
