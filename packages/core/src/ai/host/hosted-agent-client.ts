/**
 * Client-hosted `AgentClient` — the drop-in replacement that makes the existing
 * hooks run against a local `RunEngine` instead of the server's SSE stream.
 *
 * The heavy lifting lives in `AgentRunManager` (`@kn/common`), which is
 * transport-agnostic and tested without a browser. This class only:
 * - keeps the `AgentClient` surface the UI already consumes;
 * - supplies the product-specific ports (memory/web/team fetch, host identity);
 * - drives the client-side goal/team ticks and orphan adoption.
 */

import {
    AgentClient,
    AgentRunManager,
    AgentStateError,
    defaultAgentPromptBuilder,
    notifyAgentGoalsChanged,
    notifyAgentSessionsChanged,
    type AgentActiveRun,
    type AgentGoalCreateInput,
    type AgentGoalDetail,
    type AgentGoalEventInput,
    type AgentGoalEventResult,
    type AgentGoalView,
    type AgentChatSession,
    type AgentEvent,
    type AgentHostStateApi,
    type AgentLlmClient,
    type AgentProfile,
    type AgentProfileEvidence,
    type AgentProfileTrait,
    type AgentPromptBuilder,
    type AgentSessionGroup,
    type AgentTeamBootstrap,
    type AgentTeamConnectorInput,
    type AgentTeamConnectorView,
    type AgentTeamIngestInput,
    type AgentTeamIngestResult,
    type AgentTeamTimeline,
    type AgentTeamView,
    type AgentActiveRunView,
    type AgentToolApprovalInput,
    type AgentToolCallCompleteInput,
    type AgentToolCallStartInput,
    type AgentToolCallView,
    type AgentToolDecisionInput,
    type ThreadView,
    type CreateMemoryInput,
    type ListMemoryParams,
    type MemoryItem,
    type MemoryListPage,
    type ImportAgentChatSessionInput,
    type SaveAgentChatSessionInput,
    type SaveAgentSessionGroupInput,
    type AgentStreamOptions,
    type CreateRunInput,
    type ResumePayload,
    type RunView,
    type StorageService,
} from '@kn/common'
import { createAgentWebPort } from './api-transport'
import type { LocalAgentSessions } from './local-agent-sessions'
import type { LocalAgentMemory } from './local-agent-memory'
import type { LocalAgentToolCalls } from './local-agent-tool-calls'
import { LocalProfileExtractor } from './local-profile-extractor'
import { LocalThreadSummarizer } from './local-thread-summary'
import {
    LocalAgentGoals,
    type LocalGoalRunStartInput,
    type LocalGoalRunner,
} from './local-agent-goals'
import {
    LocalAgentTeams,
    type LocalTeamSpawnInput,
    type LocalTeamSpawnResult,
} from './local-agent-team'

export interface HostedAgentClientOptions {
    state: AgentHostStateApi
    llm: AgentLlmClient
    prompts?: AgentPromptBuilder
    hostId?: string
    deviceId?: string
    availableTools?: string[]
    heartbeatMs?: number
    /** Local chat/session storage; when present the server session API is not used. */
    sessions?: LocalAgentSessions
    /** Local long-term memory and profile store. */
    memory?: LocalAgentMemory
    /** Local frontend tool-call ledger. */
    toolCalls?: LocalAgentToolCalls
    /** Enable post-run local profile extraction (needs sessions + memory). */
    profileExtraction?: boolean
    /** Enable rolling local conversation memory (needs sessions). */
    threadSummary?: boolean
    /** Threshold used by the rolling summary; mostly for tests. */
    threadSummaryMinMessages?: number
    /** Durable storage for the local resident team (needs sessions). */
    storage?: StorageService
    /** Automatic prompt compaction; on by default. Set false to send the full transcript. */
    compactContext?: boolean
}

export class HostedAgentClient extends AgentClient {
    private readonly manager: AgentRunManager
    private readonly state: AgentHostStateApi
    private readonly sessions?: LocalAgentSessions
    private readonly memory?: LocalAgentMemory
    private readonly toolCalls?: LocalAgentToolCalls
    private readonly profileExtractor?: LocalProfileExtractor
    private readonly summaryService?: LocalThreadSummarizer
    private readonly teamService?: LocalAgentTeams
    private readonly goalService?: LocalAgentGoals

    constructor(options: HostedAgentClientOptions) {
        super()
        this.state = options.state
        this.sessions = options.sessions
        this.memory = options.memory
        this.toolCalls = options.toolCalls
        this.profileExtractor =
            options.profileExtraction && options.memory
                ? new LocalProfileExtractor(options.memory, options.llm)
                : undefined
        this.summaryService =
            options.threadSummary && options.sessions
                ? new LocalThreadSummarizer(options.sessions, options.llm, {
                      ...(options.threadSummaryMinMessages === undefined
                          ? {}
                          : { minNewMessages: options.threadSummaryMinMessages }),
                  })
                : undefined
        this.teamService =
            options.storage && options.sessions
                ? new LocalAgentTeams(
                      options.storage,
                      options.sessions,
                      async (input) => this.spawnTeamRun(input),
                      {
                          onSessionsChanged: () => notifyAgentSessionsChanged(),
                          resolveRun: (runId) => this.getRun(runId),
                      },
                  )
                : undefined
        const hostId = options.hostId ?? resolveHostId()
        const deviceId = options.deviceId ?? resolveDeviceId()
        this.manager = new AgentRunManager({
            state: options.state,
            llm: options.llm,
            prompts: options.prompts ?? defaultAgentPromptBuilder,
            hostId,
            deviceId,
            availableTools: options.availableTools,
            heartbeatMs: options.heartbeatMs,
            compactContext: options.compactContext,
            // Surface finalize/lease/input-ack failures instead of letting the
            // engine's bounded retry warn into the void. Without this a lost
            // assistant turn left no trace on the client at all.
            onWarning: (message, meta) => console.warn('[agent]', message, meta),
            onEvent: (runId, event) => {
                // The terminal event is published only after finalize, so the
                // session projection is already durable when this fires.
                if (event.type === 'run.completed' || event.type === 'run.failed' || event.type === 'run.cancelled') {
                    const view = this.manager?.getView(runId)
                    if (view && this.teamService) {
                        void this.teamService.onRunTerminal(runId, view).catch((error) => {
                            console.warn('[agent] team settlement failed', error)
                        })
                    }
                    if (this.goalService) {
                        const goals = this.goalService
                        void this.resolveGoalRun(runId)
                            .then((resolved) => resolved ? goals.onRunTerminal(runId, resolved) : undefined)
                            .catch((error) => {
                                console.warn('[agent] goal settlement failed', error)
                            })
                    }
                }
                if (event.type !== 'run.completed') return
                void this.maybeSummarizeSession(runId).catch((error) => {
                    console.warn('[agent] thread summary failed', error)
                })
                void this.maybeExtractProfile(runId).catch((error) => {
                    console.warn('[agent] profile extraction failed', error)
                })
            },
            web: createAgentWebPort(),
            teamCall: async (runId, tool, args) => {
                if (!this.teamService) {
                    throw new Error('LOCAL_TEAM_UNAVAILABLE: 本地团队需要可用的本地存储')
                }
                return this.teamService.teamCall(runId, tool, args)
            },
            memory: {
                remember: input => this.createMemory(input),
                recall: async query => {
                    const items = await this.listMemory({
                        scope: '*',
                        query: query.query,
                        limit: query.limit ?? 5,
                    })
                    const tags = query.tags?.filter(Boolean)
                    return tags && tags.length > 0
                        ? { items: items.filter(item => (item.tags ?? []).some(tag => tags.includes(tag))) }
                        : { items }
                },
                forget: memoryId => this.deleteMemory(memoryId),
            },
        })
        const goalRunner: LocalGoalRunner = {
            start: (input) => this.startGoalRun(input),
            resolve: (runId) => this.resolveGoalRun(runId),
            cancel: (runId) => this.cancelRun(runId),
            isBusy: async (conversationId) => (await this.listActiveRuns(conversationId, 1)).length > 0,
        }
        this.goalService =
            options.storage && options.sessions
                ? new LocalAgentGoals(options.storage, goalRunner, {
                      llm: options.llm,
                      onChanged: () => notifyAgentGoalsChanged(),
                  })
                : undefined
    }

    /** Start one local goal attempt in its own chat session. */
    private async startGoalRun(input: LocalGoalRunStartInput): Promise<{ runId: string; conversationId: string }> {
        if (!this.sessions) {
            throw new Error('LOCAL_GOAL_UNAVAILABLE: 本地目标需要可用的本地会话存储')
        }
        const existing = await this.sessions.getChatSessionMeta(input.conversationId)
        if (!existing || !existing.title || !existing.title.trim()) {
            await this.sessions.saveChatSession(input.conversationId, { title: input.title })
        }
        const view = await this.manager.createRun({
            conversationId: input.conversationId,
            clientRequestId: `goal-${input.goal.goalId}-${input.attempt}-${Date.now().toString(36)}`,
            messages: [{ role: 'user', content: input.prompt }],
            tools: [],
            skills: [],
            contextNote: input.contextNote,
            ...(input.model ? { model: input.model } : {}),
            maxSteps: input.maxSteps,
            skipTeamBinding: true,
        })
        try {
            await this.manager.attach(view.runId)
        } catch (error) {
            console.warn('[agent] goal run attach failed', error)
        }
        notifyAgentSessionsChanged()
        return {
            runId: view.runId,
            conversationId: view.conversationId ?? input.conversationId,
        }
    }

    /**
     * Read a goal run from the live manager or the durable local state, and
     * recover the final answer from the projected session when the terminal
     * RunView no longer carries `assistantText`.
     */
    private async resolveGoalRun(runId: string): Promise<RunView | null> {
        try {
            const view = await this.getRun(runId)
            if (!view) return null
            if (view.status === 'COMPLETED' && !(view.assistantText ?? '').trim() && this.sessions) {
                const messages = await this.sessions.getProfileMessages(view.conversationId)
                const lastAssistant = [...messages].reverse().find((message) => message.role === 'assistant')
                if (lastAssistant?.content) {
                    return { ...view, assistantText: lastAssistant.content }
                }
            }
            return view
        } catch {
            return null
        }
    }

    /** Best-effort rolling summary from the completed root chat session. */
    private async maybeSummarizeSession(runId: string): Promise<void> {
        if (!this.summaryService || !this.sessions) return
        const view = this.manager.getView(runId)
        if (!view || view.parentRunId) return
        const session = await this.sessions.getChatSessionMeta(view.conversationId)
        if (!session || session.sessionKind === 'subagent') return
        await this.summaryService.maybeSummarize(view.conversationId, {
            ...(view.model ? { model: view.model } : {}),
        })
    }

    /** Best-effort profile extraction from the completed root chat session. */
    private async maybeExtractProfile(runId: string): Promise<void> {
        if (!this.profileExtractor || !this.sessions) return
        const view = this.manager.getView(runId)
        if (!view || view.parentRunId) return
        const session = await this.sessions.getChatSessionMeta(view.conversationId)
        if (!session || session.sessionKind === 'subagent' || session.sessionKind === 'team_member') return
        const messages = await this.sessions.getProfileMessages(view.conversationId)
        await this.profileExtractor.maybeExtract(view.conversationId, messages, {
            ...(view.model ? { model: view.model } : {}),
        })
    }

    // ------------------------------------------------------------------
    // resident team (local-first when storage is available)
    // ------------------------------------------------------------------

    private async spawnTeamRun(input: LocalTeamSpawnInput): Promise<LocalTeamSpawnResult> {
        const view = await this.manager.createRun({
            conversationId: input.conversationId,
            messages: input.messages,
            ...(input.contextNote ? { contextNote: input.contextNote } : {}),
            clientRequestId: input.clientRequestId,
            teamRun: true,
            ...(input.untrustedContext ? { untrustedContext: true } : {}),
            ...(input.maxSteps ? { maxSteps: input.maxSteps } : {}),
            ...(input.agentName ? { agentName: input.agentName } : {}),
            tools: input.tools ?? [],
            skills: input.skills ?? [],
        })
        return {
            view,
            start: () => {
                void this.manager.attach(view.runId).catch((error) => {
                    console.warn('[agent] team run attach failed', error)
                })
            },
        }
    }

    private localTeam(): LocalAgentTeams {
        if (!this.teamService) {
            throw new Error('LOCAL_TEAM_UNAVAILABLE: 本地团队需要可用的本地存储')
        }
        return this.teamService
    }

    async ensureTeam(name?: string): Promise<AgentTeamBootstrap> {
        return this.localTeam().ensureTeam(name)
    }

    async getTeam(teamId: string): Promise<AgentTeamView> {
        return this.localTeam().getTeam(teamId)
    }

    async getTeamTimeline(teamId: string, sinceId = 0, limit = 100): Promise<AgentTeamTimeline> {
        return this.localTeam().getTeamTimeline(teamId, sinceId, limit)
    }

    async pauseTeam(teamId: string): Promise<AgentTeamView> {
        return this.localTeam().pauseTeam(teamId)
    }

    async resumeTeam(teamId: string): Promise<AgentTeamView> {
        return this.localTeam().resumeTeam(teamId)
    }

    async rotateTeamToken(teamId: string): Promise<string> {
        await this.localTeam().getTeam(teamId)
        throw new Error('LOCAL_TEAM_TOKEN_UNSUPPORTED: 本地团队不需要接入令牌')
    }

    async getTeamConnectors(teamId: string): Promise<AgentTeamConnectorView[]> {
        if (!this.teamService) return []
        await this.teamService.getTeam(teamId)
        return []
    }

    async registerTeamConnector(teamId: string, input: AgentTeamConnectorInput): Promise<AgentTeamConnectorView> {
        await this.localTeam().getTeam(teamId)
        throw new Error('LOCAL_TEAM_CONNECTORS_UNSUPPORTED: 本地团队暂不支持连接器')
    }

    async setTeamConnectorEnabled(
        teamId: string,
        connectorKey: string,
        enabled: boolean,
    ): Promise<AgentTeamConnectorView> {
        await this.localTeam().getTeam(teamId)
        throw new Error('LOCAL_TEAM_CONNECTORS_UNSUPPORTED: 本地团队暂不支持连接器')
    }

    async ingestTeamEvent(teamId: string, input: AgentTeamIngestInput): Promise<AgentTeamIngestResult> {
        return this.localTeam().ingestTeamEvent(teamId, input)
    }

    // ------------------------------------------------------------------
    // chat sessions (local-first: the store below replaces /sessions)
    // ------------------------------------------------------------------

    async listChatSessions(limit = 100, offset = 0): Promise<AgentChatSession[]> {
        if (!this.sessions) return super.listChatSessions(limit, offset)
        return this.sessions.listChatSessions(limit, offset)
    }

    async getChatSession(sessionId: string, _strict = false): Promise<AgentChatSession | null> {
        if (!this.sessions) return super.getChatSession(sessionId, _strict)
        return this.sessions.getChatSession(sessionId)
    }

    async saveChatSession(sessionId: string, input: SaveAgentChatSessionInput): Promise<void> {
        if (!this.sessions) return super.saveChatSession(sessionId, input)
        await this.sessions.saveChatSession(sessionId, input)
    }

    async deleteChatSession(sessionId: string): Promise<void> {
        if (!this.sessions) return super.deleteChatSession(sessionId)
        await this.sessions.deleteChatSession(sessionId)
        await this.memory?.clearProfileExtractionCount(sessionId).catch(() => undefined)
    }

    async importChatSession(sessionId: string, input: ImportAgentChatSessionInput): Promise<boolean> {
        if (!this.sessions) return super.importChatSession(sessionId, input)
        const imported = await this.sessions.importChatSession(sessionId, input)
        if (imported) await this.memory?.clearProfileExtractionCount(sessionId).catch(() => undefined)
        return imported
    }

    async clearChatSessionTranscript(sessionId: string): Promise<void> {
        if (!this.sessions) return super.clearChatSessionTranscript(sessionId)
        await this.sessions.clearChatSessionTranscript(sessionId)
        await this.memory?.clearProfileExtractionCount(sessionId).catch(() => undefined)
    }

    async listSessionGroups(limit = 200): Promise<AgentSessionGroup[]> {
        if (!this.sessions) return super.listSessionGroups(limit)
        return this.sessions.listSessionGroups(limit)
    }

    async saveSessionGroup(groupId: string, input: SaveAgentSessionGroupInput): Promise<void> {
        if (!this.sessions) return super.saveSessionGroup(groupId, input)
        await this.sessions.saveSessionGroup(groupId, input)
    }

    async deleteSessionGroup(groupId: string): Promise<void> {
        if (!this.sessions) return super.deleteSessionGroup(groupId)
        await this.sessions.deleteSessionGroup(groupId)
    }

    // ------------------------------------------------------------------
    // long-term memory / profile (local-first: replaces /memory and /profile)
    // ------------------------------------------------------------------

    async listMemoryPage(params: ListMemoryParams = {}): Promise<MemoryListPage> {
        if (!this.memory) return super.listMemoryPage(params)
        return this.memory.listMemoryPage(params)
    }

    async createMemory(input: CreateMemoryInput): Promise<MemoryItem> {
        if (!this.memory) return super.createMemory(input)
        return this.memory.createMemory(input)
    }

    async purgeMemory(): Promise<number> {
        if (!this.memory) return super.purgeMemory()
        return this.memory.purgeMemory()
    }

    async deleteMemory(memoryId: string): Promise<void> {
        if (!this.memory) return super.deleteMemory(memoryId)
        await this.memory.deleteMemory(memoryId)
    }

    async getProfile(): Promise<AgentProfile> {
        if (!this.memory) return super.getProfile()
        return this.memory.getProfile()
    }

    async listProfileEvidence(traitId: string): Promise<AgentProfileEvidence[]> {
        if (!this.memory) return super.listProfileEvidence(traitId)
        return this.memory.listProfileEvidence(traitId)
    }

    async addProfileTrait(dimension: string, value: string): Promise<AgentProfileTrait> {
        if (!this.memory) return super.addProfileTrait(dimension, value)
        return this.memory.addProfileTrait(dimension, value)
    }

    async updateProfileTrait(traitId: string, dimension: string, value: string): Promise<AgentProfileTrait> {
        if (!this.memory) return super.updateProfileTrait(traitId, dimension, value)
        return this.memory.updateProfileTrait(traitId, dimension, value)
    }

    async deleteProfileTrait(traitId: string): Promise<void> {
        if (!this.memory) return super.deleteProfileTrait(traitId)
        await this.memory.deleteProfileTrait(traitId)
    }

    async resetProfile(): Promise<void> {
        if (!this.memory) return super.resetProfile()
        await this.memory.resetProfile()
    }

    async getProfileConsent(): Promise<boolean> {
        if (!this.memory) return super.getProfileConsent()
        return this.memory.getProfileConsent()
    }

    async setProfileConsent(enabled: boolean): Promise<void> {
        if (!this.memory) return super.setProfileConsent(enabled)
        await this.memory.setProfileConsent(enabled)
    }

    // ------------------------------------------------------------------
    // frontend tool-call ledger (local-first: replaces /tool-calls)
    // ------------------------------------------------------------------

    async startToolCall(runId: string, callId: string, input: AgentToolCallStartInput): Promise<AgentToolCallView> {
        if (!this.toolCalls) return super.startToolCall(runId, callId, input)
        return this.toolCalls.startToolCall(runId, callId, input)
    }

    async completeToolCall(runId: string, callId: string, input: AgentToolCallCompleteInput): Promise<AgentToolCallView> {
        if (!this.toolCalls) return super.completeToolCall(runId, callId, input)
        return this.toolCalls.completeToolCall(runId, callId, input)
    }

    async markToolCallUncertain(runId: string, callId: string): Promise<AgentToolCallView> {
        if (!this.toolCalls) return super.markToolCallUncertain(runId, callId)
        return this.toolCalls.markToolCallUncertain(runId, callId)
    }

    async getToolCall(runId: string, callId: string): Promise<AgentToolCallView> {
        if (!this.toolCalls) return super.getToolCall(runId, callId)
        return this.toolCalls.getToolCall(runId, callId)
    }

    async listToolCalls(runId: string, status?: string): Promise<AgentToolCallView[]> {
        if (!this.toolCalls) return super.listToolCalls(runId, status)
        return this.toolCalls.listToolCalls(runId, status)
    }

    async requestToolApproval(runId: string, callId: string, input: AgentToolApprovalInput): Promise<AgentToolCallView> {
        if (!this.toolCalls) return super.requestToolApproval(runId, callId, input)
        return this.toolCalls.requestToolApproval(runId, callId, input)
    }

    async decideToolApproval(runId: string, callId: string, input: AgentToolDecisionInput): Promise<AgentToolCallView> {
        if (!this.toolCalls) return super.decideToolApproval(runId, callId, input)
        return this.toolCalls.decideToolApproval(runId, callId, input)
    }

    // ------------------------------------------------------------------
    // local run discovery / thread pointer
    // ------------------------------------------------------------------

    async listActiveRuns(conversationId?: string | null, limit = 20): Promise<AgentActiveRunView[]> {
        const local = (this.state as AgentHostStateApi & { listActiveRuns?: () => Promise<AgentActiveRun[]> }).listActiveRuns;
        if (!local) return super.listActiveRuns(conversationId, limit);
        const runs = await local.call(this.state);
        return runs
            .filter((run) => !conversationId || run.conversationId === conversationId)
            .sort((a, b) => (b.updateTime ?? 0) - (a.updateTime ?? 0))
            .slice(0, Math.max(1, limit))
            .map((run) => ({
                runId: run.runId,
                conversationId: run.conversationId,
                status: run.status,
                lastSeq: run.lastSeq,
                updatedAt: run.updateTime,
            }));
    }

    async getThread(conversationId: string, strict = false): Promise<ThreadView | null> {
        if (!this.sessions) return super.getThread(conversationId, strict);
        try {
            const [session, active, summary] = await Promise.all([
                this.sessions.getChatSessionMeta(conversationId),
                this.listActiveRuns(conversationId, 1),
                this.sessions.getThreadSummary(conversationId),
            ]);
            if (!session && !active.length) return null;
            const lastUpdate = Math.max(
                session?.updatedAt ?? 0,
                active[0]?.updatedAt ?? 0,
                session?.createdAt ?? 0,
            );
            return {
                threadId: conversationId,
                ...(session?.title ? { title: session.title } : {}),
                ...(summary?.summary ? { summary: summary.summary } : {}),
                ...(active[0]?.runId ? { activeRunId: active[0].runId } : {}),
                ...(session?.createdAt ? { createTime: session.createdAt } : {}),
                ...(lastUpdate ? { updateTime: lastUpdate } : {}),
            };
        } catch (error) {
            if (strict) throw error;
            return null;
        }
    }

    // ------------------------------------------------------------------
    // run lifecycle
    // ------------------------------------------------------------------

    async createRun(input: CreateRunInput): Promise<RunView> {
        if (!this.teamService) return this.manager.createRun(input)
        const prepared = await this.teamService.prepareRootRun({
            conversationId: input.conversationId,
            noTools: input.noTools,
            skipTeamBinding: input.skipTeamBinding,
        })
        if (!prepared) return this.manager.createRun(input)
        const contextNote = [input.contextNote?.trim(), prepared.contextNote.trim()]
            .filter(Boolean)
            .join('\n\n')
        const view = await this.manager.createRun({
            ...input,
            teamRun: true,
            ...(contextNote ? { contextNote } : {}),
        })
        try {
            const latest = this.manager.getView(view.runId) ?? view
            await this.teamService.bindRootRun(view.runId, input.conversationId, latest.status)
            if (latest.status === 'COMPLETED' || latest.status === 'FAILED' || latest.status === 'CANCELLED') {
                await this.teamService.onRunTerminal(view.runId, latest).catch((error) => {
                    console.warn('[agent] team settlement after bind failed', error)
                })
            }
        } catch (error) {
            console.warn('[agent] team binding failed', error)
        }
        return view
    }

    async getRun(runId: string): Promise<RunView> {
        const local = this.manager.getView(runId)
        if (local) return local
        // Read-only on purpose: getRun is called by watchdogs and other surfaces,
        // and claiming/attaching here could steal the lease or run a second
        // engine. Adoption belongs to streamEvents()/recoverOrphanedRuns().
        try {
            const snapshot = await this.state.getRunState(runId)
            if (snapshot?.run) return snapshot.run
        } catch {
            // Fall through to the transport's own read path.
        }
        return super.getRun(runId)
    }

    async *streamEvents(
        runId: string,
        afterSeq = 0,
        signal?: AbortSignal,
        options?: AgentStreamOptions
    ): AsyncGenerator<AgentEvent> {
        yield* this.manager.streamEvents(runId, afterSeq, signal, options)
    }

    resume(
        runId: string,
        payload: ResumePayload,
        afterSeq = 0,
        signal?: AbortSignal,
        options?: AgentStreamOptions
    ): Promise<AsyncGenerator<AgentEvent>> {
        return this.manager.resume(runId, payload, afterSeq, signal, options)
    }

    cancelRun(runId: string): Promise<void> {
        return this.manager.cancel(runId)
    }

    sendRunMessage(runId: string, input: { content?: string; contentParts?: unknown[] }): Promise<boolean> {
        return this.manager.sendMessage(runId, input)
    }

    // ------------------------------------------------------------------
    // client-side scheduling
    // ------------------------------------------------------------------

    /** One local goal round: dispatch due goals and settle finished attempts. */
    async tickGoals(): Promise<{ dispatched: number; settled: number; startedRuns: string[] }> {
        if (!this.goalService) return { dispatched: 0, settled: 0, startedRuns: [] }
        const result = await this.goalService.tick()
        if (result.startedRuns.length > 0) notifyAgentSessionsChanged()
        return result
    }

    // ------------------------------------------------------------------
    // durable goals (local-first when storage is available)
    // ------------------------------------------------------------------

    async createGoal(input: AgentGoalCreateInput): Promise<AgentGoalView> {
        if (!this.goalService) {
            throw new Error('LOCAL_GOAL_UNAVAILABLE: 本地目标需要可用的本地存储')
        }
        return this.goalService.createGoal(input)
    }

    async publishGoalEvent(input: AgentGoalEventInput): Promise<AgentGoalEventResult> {
        if (!this.goalService) {
            throw new Error('LOCAL_GOAL_UNAVAILABLE: 本地目标需要可用的本地存储')
        }
        const result = await this.goalService.ingestEvent(input)
        if ((result.queued ?? 0) > 0 || (result.coalesced ?? 0) > 0) {
            void this.goalService.tick().catch((error) => {
                console.warn('[agent] goal event tick failed', error)
            })
        }
        return result
    }

    async listGoals(status?: string, limit = 50): Promise<AgentGoalView[]> {
        if (!this.goalService) return []
        return this.goalService.listGoals(status, limit)
    }

    async getGoal(goalId: string): Promise<AgentGoalDetail> {
        if (!this.goalService) {
            throw new Error('LOCAL_GOAL_UNAVAILABLE: 本地目标需要可用的本地存储')
        }
        return this.goalService.getGoal(goalId)
    }

    async runGoalNow(goalId: string): Promise<AgentGoalView> {
        if (!this.goalService) {
            throw new Error('LOCAL_GOAL_UNAVAILABLE: 本地目标需要可用的本地存储')
        }
        const goal = await this.goalService.runGoalNow(goalId)
        if (goal.status === 'running' && goal.lastRunId) {
            await this.manager.attach(goal.lastRunId).catch(() => undefined)
        }
        return goal
    }

    async pauseGoal(goalId: string): Promise<AgentGoalView> {
        if (!this.goalService) {
            throw new Error('LOCAL_GOAL_UNAVAILABLE: 本地目标需要可用的本地存储')
        }
        return this.goalService.pauseGoal(goalId)
    }

    async resumeGoal(goalId: string): Promise<AgentGoalView> {
        if (!this.goalService) {
            throw new Error('LOCAL_GOAL_UNAVAILABLE: 本地目标需要可用的本地存储')
        }
        return this.goalService.resumeGoal(goalId)
    }

    async cancelGoal(goalId: string): Promise<AgentGoalView> {
        if (!this.goalService) {
            throw new Error('LOCAL_GOAL_UNAVAILABLE: 本地目标需要可用的本地存储')
        }
        return this.goalService.cancelGoal(goalId)
    }

    /** One team round; any run it creates is claimed and driven immediately. */
    async tickTeam(): Promise<{ settled: number; woken: number; startedRuns: string[] }> {
        if (!this.teamService) return { settled: 0, woken: 0, startedRuns: [] }
        const result = await this.teamService.tick()
        if (result.settled > 0 || result.woken > 0 || result.startedRuns.length > 0) {
            notifyAgentSessionsChanged()
        }
        return result
    }

    /**
     * Pick up client-hosted runs nobody is executing: after a crash, a restart,
     * or a goal/team run created while this client was offline. A live lease on
     * another device makes the claim fail, which is the intended outcome.
     */
    async recoverOrphanedRuns(limit = 20): Promise<string[]> {
        let active: Awaited<ReturnType<HostedAgentClient['listActiveRuns']>> = []
        try {
            active = await this.listActiveRuns(undefined, limit)
        } catch (error) {
            console.warn('[agent-host] active run discovery failed', error)
            return []
        }
        return this.manager.recoverOrphanedRuns(limit, active)
    }

    async shutdown(): Promise<void> {
        await this.manager.shutdown()
    }
}

const HOST_ID_KEY = 'agentcore:host-id'
const DEVICE_ID_KEY = 'agentcore:device-id'

function resolveHostId(): string {
    return persistentId(HOST_ID_KEY)
}

function resolveDeviceId(): string {
    try {
        const existing = sessionStorage.getItem(DEVICE_ID_KEY)
        if (existing) return existing
        const id = randomId()
        sessionStorage.setItem(DEVICE_ID_KEY, id)
        return id
    } catch {
        return randomId()
    }
}

function persistentId(key: string): string {
    try {
        const existing = localStorage.getItem(key)
        if (existing) return existing
        const id = randomId()
        localStorage.setItem(key, id)
        return id
    } catch {
        return randomId()
    }
}

function randomId(): string {
    const cryptoObject = typeof globalThis !== 'undefined' ? (globalThis as any).crypto : undefined
    if (cryptoObject && typeof cryptoObject.randomUUID === 'function') return cryptoObject.randomUUID()
    return 'id-' + Math.random().toString(36).slice(2) + '-' + Date.now().toString(36)
}
