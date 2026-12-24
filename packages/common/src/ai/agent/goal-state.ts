/**
 * Durable goal contract (docs/AGENT_GOALS.md).
 *
 * A goal is the durable unit; a run is one attempt at it. The legacy server
 * path drove goals through `POST /goals/tick`; the local-first desktop now
 * stores and drives them with `LocalAgentGoals`. These wide shapes stay for
 * both paths: external input is tolerated, Java `long` may arrive as a string,
 * and a partial row must render instead of crashing the settings panel.
 */

/** Epoch millis from the wire: Java longs may be serialized as strings. */
export type AgentGoalWireNumber = number | string | null

/** `POST /goals` create input. `conversationId` is required by the server; the
 * local Goal store can allocate a dedicated session when it is omitted. */
export interface AgentGoalCreateInput {
    conversationId?: string | null
    title?: string | null
    objective: string
    criteriaJson?: string | null
    host?: string | null
    scheduleKind?: string | null
    scheduleExpr?: string | null
    eventSource?: string | null
    eventType?: string | null
    eventFilterJson?: string | null
    nextRunAt?: number | null
    deadlineAt?: number | null
    maxAttempts?: number | null
    maxSteps?: number | null
    model?: string | null
}

/** `POST /goals/events`: one external event that may trigger event goals. */
export interface AgentGoalEventInput {
    source: string
    type: string
    key?: string | null
    payload?: Record<string, unknown> | null
    dedupeKey?: string | null
    goalId?: string | null
}

export interface AgentGoalEventResult {
    matchedGoalIds?: string[]
    queued?: number
    coalesced?: number
    ignored?: number
    backlog?: number
}

export interface AgentGoalView {
    goalId: string
    conversationId?: string | null
    title?: string | null
    objective?: string | null
    /** Raw criteria JSON, kept for diagnostics; prefer `criteria`. */
    criteriaJson?: string | null
    criteria?: string[] | null
    /** `client` for client-hosted goals; absent/`server` is legacy. */
    host?: string | null
    scheduleKind?: string | null
    scheduleExpr?: string | null
    eventSource?: string | null
    eventType?: string | null
    eventFilterJson?: string | null
    nextRunAt?: AgentGoalWireNumber
    deadlineAt?: AgentGoalWireNumber
    /** active | dispatching | running | settling | blocked | done | failed | cancelled */
    status?: string | null
    paused?: boolean | null
    attempt?: number | null
    maxAttempts?: number | null
    maxSteps?: number | null
    model?: string | null
    lastRunId?: string | null
    lastError?: string | null
    createTime?: AgentGoalWireNumber
    updateTime?: AgentGoalWireNumber
}

export interface AgentGoalRunView {
    runId: string
    attempt?: number | null
    status?: string | null
    verdictJson?: string | null
    error?: string | null
    promptTokens?: number | string | null
    completionTokens?: number | string | null
    startedAt?: AgentGoalWireNumber
    endedAt?: AgentGoalWireNumber
}

/** `GET /goals/{goalId}`: the goal plus its attempt history. */
export interface AgentGoalDetail {
    goal: AgentGoalView
    runs: AgentGoalRunView[]
}