/**
 * Lightweight renderer-side notifications for the local durable-goal store.
 *
 * The local goal ticker can dispatch or settle a goal in the background; the
 * settings panel should reflect that without polling every idle minute. Same
 * window-event shape as session-events.ts, so other surfaces can subscribe too.
 */
export const AGENT_GOALS_CHANGED_EVENT = 'kn:agent-goals-changed'

/** Tell subscribers (the local Goals panel) that goal state may have changed. */
export function notifyAgentGoalsChanged(): void {
    if (typeof window === 'undefined') return
    window.dispatchEvent(new CustomEvent(AGENT_GOALS_CHANGED_EVENT))
}
