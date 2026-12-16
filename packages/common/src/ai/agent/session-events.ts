/**
 * Cross-surface notification that a chat session row changed outside the chat
 * UI (e.g. a plugin task created its own conversation). The chat session list
 * owns its state; this event lets it reload the authoritative list without
 * polling and without coupling the producer to plugin-ai.
 */

export const AGENT_SESSION_UPSERTED_EVENT = 'kn:agent-session-upserted'

export interface AgentSessionUpsertedDetail {
    sessionId: string
}

/** Fire-and-forget; a host without `window` is a no-op (tests/SSR). */
export function notifyAgentSessionUpserted(sessionId: string): void {
    if (typeof window === 'undefined' || !sessionId) return
    window.dispatchEvent(new CustomEvent<AgentSessionUpsertedDetail>(
        AGENT_SESSION_UPSERTED_EVENT,
        { detail: { sessionId } },
    ))
}
