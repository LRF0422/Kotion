/**
 * Resident agent team contract (see docs/AGENT_TEAM.md).
 *
 * The team is the durable "always on" identity; members are roles; each piece
 * of work is one of their runs. The timeline is the control surface: events in,
 * runs out.
 */

export interface AgentTeamMemberView {
    memberId: string
    role: string
    name: string
    /** The member's own conversation (created on first spawn). */
    sessionId?: string
    status: string
    instructions?: string | null
}

export interface AgentTeamView {
    teamId: string
    name: string
    status: string
    paused: boolean
    conversationId: string
    coordinatorMemberId: string
    hasIngestToken: boolean
    pendingEvents: number
    runningRuns: number
    memberCount: number
    createTime?: number
    updateTime?: number
    members: AgentTeamMemberView[]
}

export interface AgentTeamEventView {
    id: number
    eventId: string
    fromMember: string
    fromName: string
    toMember: string
    toName: string
    type: string
    status: string
    payloadJson?: string | null
    runId?: string | null
    error?: string | null
    attempts: number
    createdAt?: number
}

export interface AgentTeamRunView {
    runId: string
    memberId: string
    memberName: string
    role?: string | null
    status: string
    summary?: string | null
    announced: boolean
    createTime?: number
    updateTime?: number
}

export interface AgentTeamTimeline {
    team: AgentTeamView
    members: AgentTeamMemberView[]
    events: AgentTeamEventView[]
    runs: AgentTeamRunView[]
    nextSinceId: number
}

export interface AgentTeamBootstrap {
    team: AgentTeamView
    created: boolean
    /** Raw ingest token, present only when the team was just created. */
    ingestToken?: string | null
}

export interface AgentTeamConnectorView {
    connectorKey: string
    pluginKey: string
    name: string
    enabled: boolean
    configJson?: string | null
    lastEventAt?: number | null
    createTime?: number
    updateTime?: number
}

export interface AgentTeamConnectorInput {
    connectorKey: string
    pluginKey: string
    name?: string
    config?: unknown
}

export interface AgentTeamIngestResult {
    eventId: string
    queued: boolean
}

export interface AgentTeamIngestInput {
    source: string
    type: string
    key?: string
    payload?: unknown
    dedupeKey?: string
}
