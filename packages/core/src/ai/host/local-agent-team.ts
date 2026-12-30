/**
 * Local resident agent team.
 *
 * Ports the team bindings the desktop still needs onto `StorageService`: one
 * team per local workspace, members with their own sessions, a durable event
 * bus, run bindings and a client-driven tick. The server originally keeps this
 * state per tenant/user; in the local-first app the owner is this installation.
 *
 * Runs are created through an injected spawner so this module stays free of
 * the run manager. `HostedAgentClient` wires the spawner and the chunk of the
 * engine's `teamCall` port that executes `team_spawn/publish/inbox`.
 */
import {
    appStorageNamespace,
    type AgentChatMessage,
    type AgentTeamBootstrap,
    type AgentTeamEventView,
    type AgentTeamIngestInput,
    type AgentTeamIngestResult,
    type AgentTeamMemberView,
    type AgentTeamRunView,
    type AgentTeamTimeline,
    type AgentTeamView,
    type AgentSkillInput,
    type AgentToolSpec,
    type RunView,
    type StorageService,
} from "@kn/common";
import type { LocalAgentSessions } from "./local-agent-sessions";
import {
    coordinatorChatNote,
    coordinatorInstructions,
    isCoordinator,
    memberInstructions,
    memberNote,
    normalizeTeamRole,
    wakePrompt,
    type TeamPromptEvent,
    type TeamPromptMember,
    type TeamPromptTeam,
} from "./local-agent-team-prompts";

const NAMESPACE = appStorageNamespace("team");
const TEAM_KEY = "current";
const EVENT_SEQ_KEY = "event-seq";
const MEMBER_PREFIX = "member/";
const EVENT_PREFIX = "event/";
const RUN_PREFIX = "run/";

const TEAM_ACTIVE = "active";
const MEMBER_ACTIVE = "active";
const EVENT_PENDING = "pending";
const EVENT_PROCESSING = "processing";
const EVENT_DONE = "done";
const EVENT_FAILED = "failed";
const RUN_RUNNING = "running";
const RUN_COMPLETED = "completed";
const RUN_FAILED = "failed";
const RUN_CANCELLED = "cancelled";

const MAX_MEMBERS = 50;
const MAX_PENDING_EVENTS = 500;
const MAX_EVENT_PAYLOAD_CHARS = 16_000;
const MAX_EVENTS_PER_WAKE = 10;
const COORDINATOR_MAX_STEPS = 60;
const MEMBER_MAX_STEPS = 50;

const newId = (prefix: string): string =>
    `${prefix}_${globalThis.crypto?.randomUUID?.() ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`}`;

function isTerminalRunStatus(status: string): boolean {
    return status === RUN_COMPLETED || status === RUN_FAILED || status === RUN_CANCELLED;
}

function storedRunStatusForView(status: RunView["status"] | string | null | undefined): string | undefined {
    if (status === "COMPLETED") return RUN_COMPLETED;
    if (status === "FAILED") return RUN_FAILED;
    if (status === "CANCELLED") return RUN_CANCELLED;
    return undefined;
}

interface StoredTeam {
    teamId: string;
    name: string;
    conversationId: string;
    coordinatorMemberId: string;
    status: string;
    paused: boolean;
    createdAt: number;
    updatedAt: number;
}

interface StoredMember {
    memberId: string;
    teamId: string;
    role: string;
    name: string;
    sessionId?: string;
    status: string;
    instructions?: string;
    createdAt: number;
    updatedAt: number;
}

type EventStatus = typeof EVENT_PENDING | typeof EVENT_PROCESSING | typeof EVENT_DONE | typeof EVENT_FAILED;

interface StoredEvent {
    id: number;
    eventId: string;
    teamId: string;
    fromMember: string;
    fromName: string;
    toMember: string;
    toName: string;
    type: string;
    status: EventStatus;
    eventKey?: string;
    dedupeKey: string;
    payloadJson?: string;
    runId?: string;
    error?: string;
    attempts: number;
    nextAttemptAt?: number;
    createdAt: number;
    updatedAt: number;
}

interface StoredRun {
    runId: string;
    teamId: string;
    memberId: string;
    status: string;
    summary?: string;
    announced: boolean;
    conversationId?: string;
    parentRunId?: string;
    triggerEventIds: string[];
    createdAt: number;
    updatedAt: number;
}

export interface LocalTeamSpawnInput {
    conversationId: string;
    messages: AgentChatMessage[];
    contextNote?: string;
    clientRequestId: string;
    teamRun: true;
    /** Woken by events/other agents: start with the untrusted-content gate. */
    untrustedContext?: boolean;
    maxSteps?: number;
    agentName?: string;
    tools?: AgentToolSpec[];
    skills?: AgentSkillInput[];
}

export interface LocalTeamSpawnResult {
    view: RunView;
    start: () => void;
}

export type LocalTeamSpawner = (input: LocalTeamSpawnInput) => Promise<LocalTeamSpawnResult>;

export interface LocalAgentTeamOptions {
    now?: () => number;
    onSessionsChanged?: () => void;
    /**
     * Read the current durable/live status of a run so `tick` can settle team
     * runs whose terminal event was missed (crash, restart, failed settle).
     * Optional so tests and no-resolver hosts still work; without it tick only
     * retries announcements for runs already known to be terminal.
     */
    resolveRun?: (runId: string) => Promise<RunView | null>;
}

export interface PreparedRootRun {
    teamId: string;
    memberId: string;
    contextNote: string;
}

export interface LocalTeamTickResult {
    settled: number;
    woken: number;
    startedRuns: string[];
}

export class LocalAgentTeams {
    private readonly now: () => number;
    private readonly resolveRun?: (runId: string) => Promise<RunView | null>;
    private chain: Promise<void> = Promise.resolve();

    constructor(
        private readonly storage: StorageService,
        private readonly sessions: LocalAgentSessions,
        private readonly spawn: LocalTeamSpawner,
        private readonly options: LocalAgentTeamOptions = {},
    ) {
        this.now = options.now ?? (() => Date.now());
        this.resolveRun = options.resolveRun;
    }

    private serialize<T>(task: () => Promise<T>): Promise<T> {
        const previous = this.chain;
        const result = previous.then(task);
        this.chain = result.then(() => undefined, () => undefined);
        return result;
    }

    private async listAll<T>(prefix: string): Promise<Array<{ key: string; value: T }>> {
        const out: Array<{ key: string; value: T }> = [];
        let cursor: string | null = null;
        do {
            const page: { entries: Array<{ key: string; value: T }>; cursor: string | null } =
                await this.storage.list<T>({ namespace: NAMESPACE, prefix, limit: 500, cursor });
            out.push(...page.entries);
            cursor = page.cursor;
        } while (cursor);
        return out;
    }

    private async readTeam(): Promise<StoredTeam | null> {
        const entry = await this.storage.get<StoredTeam>(NAMESPACE, TEAM_KEY);
        return entry?.value ?? null;
    }

    private async writeTeam(team: StoredTeam): Promise<void> {
        await this.storage.set(NAMESPACE, TEAM_KEY, team);
    }

    private async readMember(memberId: string | null | undefined): Promise<StoredMember | null> {
        if (!memberId) return null;
        const entry = await this.storage.get<StoredMember>(NAMESPACE, `${MEMBER_PREFIX}${memberId}`);
        return entry?.value ?? null;
    }

    private async writeMember(member: StoredMember): Promise<void> {
        await this.storage.set(NAMESPACE, `${MEMBER_PREFIX}${member.memberId}`, member);
    }

    private async listMembers(teamId: string): Promise<StoredMember[]> {
        const entries = await this.listAll<StoredMember>(MEMBER_PREFIX);
        return entries.map((entry) => entry.value).filter((member) => member.teamId === teamId);
    }

    private async listEvents(teamId: string): Promise<StoredEvent[]> {
        const entries = await this.listAll<StoredEvent>(EVENT_PREFIX);
        return entries
            .map((entry) => entry.value)
            .filter((event) => event.teamId === teamId)
            .sort((a, b) => a.id - b.id);
    }

    private async writeEvent(event: StoredEvent): Promise<void> {
        await this.storage.set(NAMESPACE, `${EVENT_PREFIX}${event.eventId}`, event);
    }

    private async listRuns(teamId: string): Promise<StoredRun[]> {
        const entries = await this.listAll<StoredRun>(RUN_PREFIX);
        return entries
            .map((entry) => entry.value)
            .filter((run) => run.teamId === teamId)
            .sort((a, b) => b.updatedAt - a.updatedAt);
    }

    private async readRun(runId: string): Promise<StoredRun | null> {
        const entry = await this.storage.get<StoredRun>(NAMESPACE, `${RUN_PREFIX}${runId}`);
        return entry?.value ?? null;
    }

    private async writeRun(run: StoredRun): Promise<void> {
        await this.storage.set(NAMESPACE, `${RUN_PREFIX}${run.runId}`, run);
    }

    private async nextEventId(): Promise<number> {
        const entry = await this.storage.get<number>(NAMESPACE, EVENT_SEQ_KEY);
        const next = (typeof entry?.value === "number" ? entry.value : 0) + 1;
        await this.storage.set(NAMESPACE, EVENT_SEQ_KEY, next);
        return next;
    }

    private teamPromptTeam(team: StoredTeam): TeamPromptTeam {
        return { teamId: team.teamId, name: team.name };
    }

    private memberPrompt(member: StoredMember): TeamPromptMember {
        return { memberId: member.memberId, role: member.role, name: member.name };
    }

    private toMemberView(member: StoredMember): AgentTeamMemberView {
        return {
            memberId: member.memberId,
            role: member.role,
            name: member.name,
            ...(member.sessionId ? { sessionId: member.sessionId } : {}),
            status: member.status,
            ...(member.instructions ? { instructions: member.instructions } : {}),
        };
    }

    private toEventView(event: StoredEvent): AgentTeamEventView {
        return {
            id: event.id,
            eventId: event.eventId,
            fromMember: event.fromMember,
            fromName: event.fromName,
            toMember: event.toMember,
            toName: event.toName,
            type: event.type,
            status: event.status,
            ...(event.payloadJson ? { payloadJson: event.payloadJson } : {}),
            ...(event.runId ? { runId: event.runId } : {}),
            ...(event.error ? { error: event.error } : {}),
            attempts: event.attempts,
            createdAt: event.createdAt,
        };
    }

    private async toTeamView(team: StoredTeam): Promise<AgentTeamView> {
        const [members, events, runs] = await Promise.all([
            this.listMembers(team.teamId),
            this.listEvents(team.teamId),
            this.listRuns(team.teamId),
        ]);
        return {
            teamId: team.teamId,
            name: team.name,
            status: team.status,
            paused: team.paused,
            conversationId: team.conversationId,
            coordinatorMemberId: team.coordinatorMemberId,
            hasIngestToken: false,
            pendingEvents: events.filter((event) => event.status === EVENT_PENDING).length,
            runningRuns: runs.filter((run) => run.status === RUN_RUNNING).length,
            memberCount: members.length,
            createTime: team.createdAt,
            updateTime: team.updatedAt,
            members: members.sort((a, b) => a.createdAt - b.createdAt).map((member) => this.toMemberView(member)),
        };
    }

    private async toRunView(run: StoredRun, members: StoredMember[]): Promise<AgentTeamRunView> {
        const member = members.find((candidate) => candidate.memberId === run.memberId);
        return {
            runId: run.runId,
            memberId: run.memberId,
            memberName: member?.name ?? run.memberId,
            ...(member ? { role: member.role } : {}),
            status: run.status,
            ...(run.summary ? { summary: run.summary } : {}),
            announced: run.announced,
            createTime: run.createdAt,
            updateTime: run.updatedAt,
        };
    }

    async ensureTeam(requestedName?: string): Promise<AgentTeamBootstrap> {
        return this.serialize(async () => {
            const existing = await this.readTeam();
            if (existing) {
                return { team: await this.toTeamView(existing), created: false };
            }
            const now = this.now();
            const teamId = newId("t");
            const coordinatorId = newId("m");
            const name = (requestedName ?? "").trim() || "主 Agent";
            const team: StoredTeam = {
                teamId,
                name,
                conversationId: `team_${teamId}`,
                coordinatorMemberId: coordinatorId,
                status: TEAM_ACTIVE,
                paused: false,
                createdAt: now,
                updatedAt: now,
            };
            const coordinator: StoredMember = {
                memberId: coordinatorId,
                teamId,
                role: "coordinator",
                name: "主 Agent",
                status: MEMBER_ACTIVE,
                instructions: coordinatorInstructions(this.teamPromptTeam(team), []),
                createdAt: now,
                updatedAt: now,
            };
            await this.writeMember(coordinator);
            await this.writeTeam(team);
            return { team: await this.toTeamView(team), created: true };
        });
    }

    async getTeam(teamId: string): Promise<AgentTeamView> {
        return this.serialize(async () => {
            const team = await this.readTeam();
            if (!team || (teamId && team.teamId !== teamId)) {
                throw new Error("TEAM_NOT_FOUND: 团队不存在");
            }
            return this.toTeamView(team);
        });
    }

    async getTeamTimeline(teamId: string, sinceId = 0, limit = 100): Promise<AgentTeamTimeline> {
        return this.serialize(async () => {
            const team = await this.readTeam();
            if (!team || (teamId && team.teamId !== teamId)) {
                throw new Error("TEAM_NOT_FOUND: 团队不存在");
            }
            const members = await this.listMembers(team.teamId);
            const events = (await this.listEvents(team.teamId))
                .filter((event) => event.id > sinceId)
                .slice(0, Math.max(1, Math.min(500, Math.floor(limit))));
            const runs = (await this.listRuns(team.teamId)).slice(0, 50);
            return {
                team: await this.toTeamView(team),
                members: members.map((member) => this.toMemberView(member)),
                events: events.map((event) => this.toEventView(event)),
                runs: await Promise.all(runs.map((run) => this.toRunView(run, members))),
                nextSinceId: events.length ? events[events.length - 1].id : sinceId,
            };
        });
    }

    async pauseTeam(teamId: string): Promise<AgentTeamView> {
        return this.setPaused(teamId, true);
    }

    async resumeTeam(teamId: string): Promise<AgentTeamView> {
        return this.setPaused(teamId, false);
    }

    private async setPaused(teamId: string, paused: boolean): Promise<AgentTeamView> {
        return this.serialize(async () => {
            const team = await this.readTeam();
            if (!team || (teamId && team.teamId !== teamId)) {
                throw new Error("TEAM_NOT_FOUND: 团队不存在");
            }
            team.paused = paused;
            team.updatedAt = this.now();
            await this.writeTeam(team);
            return this.toTeamView(team);
        });
    }

    /**
     * Prepare a root chat run for the resident team: a member session speaks
     * as that member, every other chat speaks as the coordinator and becomes
     * the team's output conversation. Returns null when no team exists (the
     * feature is opt-in) or the run must not bind (inline/subagent/plugin).
     */
    async prepareRootRun(input: {
        conversationId: string;
        noTools?: boolean;
        parentRunId?: string;
        skipTeamBinding?: boolean;
    }): Promise<PreparedRootRun | null> {
        return this.serialize(async () => {
            if (input.noTools || input.parentRunId || input.skipTeamBinding) return null;
            const team = await this.readTeam();
            if (!team) return null;
            const session = await this.sessions.getChatSessionMeta(input.conversationId);
            if (session?.sessionKind === "subagent") return null;
            const members = await this.listMembers(team.teamId);
            const member = members.find((candidate) => candidate.sessionId === input.conversationId);
            if (member) {
                return {
                    teamId: team.teamId,
                    memberId: member.memberId,
                    contextNote: memberNote(this.teamPromptTeam(team), this.memberPrompt(member), members.map((item) => this.memberPrompt(item))),
                };
            }
            if (team.conversationId !== input.conversationId) {
                team.conversationId = input.conversationId;
                team.updatedAt = this.now();
                await this.writeTeam(team);
            }
            return {
                teamId: team.teamId,
                memberId: team.coordinatorMemberId,
                contextNote: coordinatorChatNote(this.teamPromptTeam(team), members.map((item) => this.memberPrompt(item))),
            };
        });
    }

    /**
     * Bind a root run to the team. Pass `status` when the run already reached
     * a terminal state before the binding was persisted (the run can finish
     * between create and bind); the stored row is created terminal so tick can
     * still announce a member run, but this method never announces itself.
     */
    async bindRootRun(runId: string, conversationId: string, status?: RunView["status"] | null): Promise<void> {
        await this.serialize(async () => {
            const team = await this.readTeam();
            if (!team) return;
            if (await this.readRun(runId)) return;
            const members = await this.listMembers(team.teamId);
            const member = members.find((candidate) => candidate.sessionId === conversationId)
                ?? members.find((candidate) => candidate.memberId === team.coordinatorMemberId);
            if (!member) return;
            const now = this.now();
            const terminal = storedRunStatusForView(status);
            await this.writeRun({
                runId,
                teamId: team.teamId,
                memberId: member.memberId,
                status: terminal ?? RUN_RUNNING,
                announced: false,
                conversationId,
                triggerEventIds: [],
                createdAt: now,
                updatedAt: now,
            });
        });
    }

    private async ensureMember(
        team: StoredTeam,
        roleInput: string | null | undefined,
        nameInput: string | null | undefined,
        parentSessionId?: string,
    ): Promise<StoredMember> {
        const role = normalizeTeamRole(roleInput);
        const name = (nameInput ?? "").trim() || `member-${this.now()}`;
        const members = await this.listMembers(team.teamId);
        const existing = members.find((member) => member.name === name);
        if (existing) {
            if (!isCoordinator(existing)) await this.ensureMemberSession(team, existing, parentSessionId);
            return existing;
        }
        if (members.length >= MAX_MEMBERS) {
            throw new Error("TEAM_MEMBER_LIMIT: 团队成员数量已达上限");
        }
        const now = this.now();
        const member: StoredMember = {
            memberId: newId("m"),
            teamId: team.teamId,
            role,
            name,
            status: MEMBER_ACTIVE,
            instructions: memberInstructions(role, name),
            createdAt: now,
            updatedAt: now,
        };
        await this.writeMember(member);
        if (!isCoordinator(member)) await this.ensureMemberSession(team, member, parentSessionId);
        return member;
    }

    private async ensureMemberSession(
        team: StoredTeam,
        member: StoredMember,
        parentSessionId?: string,
    ): Promise<string> {
        if (isCoordinator(member)) return team.conversationId;
        let sessionId = member.sessionId;
        if (!sessionId) {
            sessionId = `team_member_${member.memberId}`;
            member.sessionId = sessionId;
            member.updatedAt = this.now();
            await this.writeMember(member);
        }
        const parent = (parentSessionId ?? "").trim() || team.conversationId;
        await this.sessions.markTeamMemberSession(sessionId, {
            parentSessionId: parent,
            teamId: team.teamId,
            teamMemberId: member.memberId,
            memberName: member.name,
            memberRole: member.role,
        });
        this.options.onSessionsChanged?.();
        return sessionId;
    }

    private async startRun(
        team: StoredTeam,
        member: StoredMember,
        prompt: string,
        triggerEvents: StoredEvent[],
        maxSteps: number,
        parentRunId?: string,
        parentSessionId?: string,
    ): Promise<RunView> {
        const members = await this.listMembers(team.teamId);
        const conversationId = isCoordinator(member)
            ? team.conversationId
            : await this.ensureMemberSession(team, member, parentSessionId);
        const spawned = await this.spawn({
            conversationId,
            messages: [{ role: "user", content: prompt }],
            contextNote: memberNote(this.teamPromptTeam(team), this.memberPrompt(member), members.map((item) => this.memberPrompt(item))),
            clientRequestId: `team-${newId("run")}`,
            teamRun: true,
            // Team runs are woken by events/other agents, never by a fresh
            // user turn. Start them tainted so injected task/event text cannot
            // silently write long-term memory or other persistent state.
            untrustedContext: true,
            maxSteps,
            agentName: member.name,
            tools: [],
            skills: [],
        });
        const now = this.now();
        const runId = spawned.view.runId;
        await this.writeRun({
            runId,
            teamId: team.teamId,
            memberId: member.memberId,
            status: RUN_RUNNING,
            announced: false,
            conversationId,
            ...(parentRunId ? { parentRunId } : {}),
            triggerEventIds: triggerEvents.map((event) => event.eventId),
            createdAt: now,
            updatedAt: now,
        });
        for (const event of triggerEvents) {
            await this.writeEvent({
                ...event,
                status: EVENT_PROCESSING,
                runId,
                updatedAt: now,
            });
        }
        spawned.start();
        return spawned.view;
    }

    /** Resolve a team-bus address (`coordinator`, `*`, member id or name). */
    private async resolveTarget(team: StoredTeam, members: StoredMember[], to: string | null | undefined): Promise<string> {
        const value = (to ?? "").trim();
        if (!value || value.toLowerCase() === "coordinator") return "coordinator";
        if (value === "*" || value.toLowerCase() === "broadcast" || value.toLowerCase() === "all") return "*";
        const member = members.find((candidate) => candidate.memberId === value)
            ?? members.find((candidate) => candidate.name === value);
        if (!member) throw new Error(`TEAM_MEMBER_NOT_FOUND: 找不到成员：${value}`);
        return member.memberId;
    }

    private targetName(team: StoredTeam, members: StoredMember[], target: string): string {
        if (target === "*") return "广播";
        if (target === "coordinator") {
            return members.find((member) => member.memberId === team.coordinatorMemberId)?.name ?? "coordinator";
        }
        return members.find((member) => member.memberId === target)?.name ?? target;
    }

    private toJson(payload: unknown): string | undefined {
        if (payload === null || payload === undefined) return undefined;
        if (typeof payload === "string") {
            const text = payload.trim();
            if (!text) return undefined;
            if (text.length > MAX_EVENT_PAYLOAD_CHARS) throw new Error("TEAM_EVENT_INVALID: 事件 payload 过大");
            return text;
        }
        let json: string;
        try {
            json = JSON.stringify(payload);
        } catch {
            throw new Error("TEAM_EVENT_INVALID: 事件 payload 无法序列化");
        }
        if (!json || json.length > MAX_EVENT_PAYLOAD_CHARS) {
            throw new Error("TEAM_EVENT_INVALID: 事件 payload 过大");
        }
        return json;
    }

    private async addEvent(
        team: StoredTeam,
        members: StoredMember[],
        fromMember: string,
        fromName: string,
        to: string,
        typeInput: string | null | undefined,
        payload: unknown,
        key?: string,
        explicitDedupe?: string,
    ): Promise<{ event: StoredEvent; queued: boolean }> {
        const type = (typeInput ?? "").trim() || "agent.note";
        if (type.length > 48) throw new Error("TEAM_EVENT_INVALID: 事件 type 过长");
        const payloadJson = this.toJson(payload);
        const dedupeKey = explicitDedupe
            ?? (key && key.trim()
                ? `${fromMember}|${to}|${type}|${key.trim()}`
                : `id:${newId("ev")}`);
        const existing = (await this.listEvents(team.teamId)).find((event) => event.dedupeKey === dedupeKey);
        if (existing) return { event: existing, queued: false };
        const pending = (await this.listEvents(team.teamId)).filter((event) => event.status === EVENT_PENDING).length;
        if (pending >= MAX_PENDING_EVENTS) throw new Error("TEAM_EVENT_BACKLOG: 团队事件队列已满，稍后再试");
        const now = this.now();
        const event: StoredEvent = {
            id: await this.nextEventId(),
            eventId: newId("ev"),
            teamId: team.teamId,
            fromMember,
            fromName,
            toMember: to,
            toName: this.targetName(team, members, to),
            type,
            status: EVENT_PENDING,
            dedupeKey,
            ...(payloadJson ? { payloadJson } : {}),
            ...(key?.trim() ? { eventKey: key.trim() } : {}),
            attempts: 0,
            createdAt: now,
            updatedAt: now,
        };
        await this.writeEvent(event);
        return { event, queued: true };
    }

    async teamCall(runId: string, tool: string, args: Record<string, unknown>): Promise<unknown> {
        return this.serialize(async () => {
            const team = await this.readTeam();
            const run = await this.readRun(runId);
            if (!team || !run) throw new Error("TEAM_RUN_NOT_FOUND: 当前 run 不属于任何团队");
            const members = await this.listMembers(team.teamId);
            const from = members.find((member) => member.memberId === run.memberId);
            if (!from) throw new Error("TEAM_MEMBER_NOT_FOUND: 成员不存在");
            if (tool === "team_spawn") {
                const task = typeof args.task === "string" ? args.task.trim() : "";
                if (!task) throw new Error("TEAM_TASK_REQUIRED: team_spawn 需要 task");
                const maxSteps = typeof args.maxSteps === "number" && Number.isFinite(args.maxSteps)
                    ? Math.max(1, Math.min(500, Math.floor(args.maxSteps)))
                    : undefined;
                const member = await this.ensureMember(
                    team,
                    typeof args.role === "string" ? args.role : "custom",
                    typeof args.name === "string" ? args.name : "",
                    run.conversationId,
                );
                const view = await this.startRun(
                    team,
                    member,
                    `【主 Agent 委派的任务】\n\n${task}`,
                    [],
                    maxSteps ?? (isCoordinator(member) ? COORDINATOR_MAX_STEPS : MEMBER_MAX_STEPS),
                    run.runId,
                    run.conversationId,
                );
                return {
                    subRunId: view.runId,
                    memberId: member.memberId,
                    memberName: member.name,
                    role: member.role,
                };
            }
            if (tool === "team_publish") {
                const target = await this.resolveTarget(team, members, typeof args.to === "string" ? args.to : "coordinator");
                const result = await this.addEvent(
                    team,
                    members,
                    from.memberId,
                    from.name,
                    target,
                    typeof args.type === "string" ? args.type : "agent.note",
                    args.payload,
                    typeof args.key === "string" ? args.key : undefined,
                );
                return { eventId: result.event.eventId, queued: result.queued };
            }
            if (tool === "team_inbox") {
                const sinceId = typeof args.sinceId === "number" && Number.isFinite(args.sinceId) ? Math.max(0, Math.floor(args.sinceId)) : 0;
                const limit = typeof args.limit === "number" && Number.isFinite(args.limit)
                    ? Math.max(1, Math.min(50, Math.floor(args.limit)))
                    : 20;
                const events = (await this.listEvents(team.teamId))
                    .filter((event) => event.id > sinceId)
                    .filter((event) => event.fromMember !== from.memberId)
                    .filter((event) => event.toMember === "*" || event.toMember === from.memberId
                        || (isCoordinator(from) && event.toMember === "coordinator"))
                    .slice(0, limit)
                    .map((event) => ({
                        eventId: event.eventId,
                        id: event.id,
                        fromMember: event.fromMember,
                        toMember: event.toMember,
                        type: event.type,
                        payloadJson: event.payloadJson ?? null,
                        status: event.status,
                        createdAt: event.createdAt,
                    }));
                return { events, count: events.length };
            }
            throw new Error(`TEAM_TOOL_UNKNOWN: ${tool}`);
        });
    }

    private async pendingFor(team: StoredTeam, member: StoredMember): Promise<StoredEvent[]> {
        const events = await this.listEvents(team.teamId);
        return events
            .filter((event) => event.status === EVENT_PENDING)
            .filter((event) => (event.nextAttemptAt ?? 0) <= this.now())
            .filter((event) => event.fromMember !== member.memberId)
            .filter((event) => event.toMember === "*"
                || (isCoordinator(member) ? event.toMember === "coordinator" || event.toMember === member.memberId : event.toMember === member.memberId))
            .slice(0, MAX_EVENTS_PER_WAKE);
    }

    async tick(): Promise<LocalTeamTickResult> {
        return this.serialize(async () => {
            const team = await this.readTeam();
            if (!team) return { settled: 0, woken: 0, startedRuns: [] };
            const members = await this.listMembers(team.teamId);
            // Settlement is not dispatch: a paused team still reconciles runs
            // whose terminal event was missed while the app was away.
            const settled = await this.reconcileRuns(team, members);
            if (team.paused) return { settled, woken: 0, startedRuns: [] };
            const coordinator = members.find((member) => member.memberId === team.coordinatorMemberId);
            if (!coordinator) return { settled, woken: 0, startedRuns: [] };
            const startedRuns: string[] = [];
            let woken = 0;
            const ordered = [coordinator, ...members.filter((member) => member.memberId !== coordinator.memberId)];
            for (const member of ordered) {
                const runs = await this.listRuns(team.teamId);
                if (runs.some((run) => run.memberId === member.memberId && run.status === RUN_RUNNING)) continue;
                const events = await this.pendingFor(team, member);
                if (events.length === 0) continue;
                try {
                    const view = await this.startRun(
                        team,
                        member,
                        wakePrompt(
                            this.teamPromptTeam(team),
                            this.memberPrompt(member),
                            events.map((event): TeamPromptEvent => ({
                                eventId: event.eventId,
                                type: event.type,
                                fromMember: event.fromMember,
                                ...(event.eventKey ? { eventKey: event.eventKey } : {}),
                                ...(event.payloadJson ? { payloadJson: event.payloadJson } : {}),
                            })),
                        ),
                        events,
                        isCoordinator(member) ? COORDINATOR_MAX_STEPS : MEMBER_MAX_STEPS,
                    );
                    startedRuns.push(view.runId);
                    woken += 1;
                } catch (error) {
                    const now = this.now();
                    const message = error instanceof Error ? error.message : String(error);
                    for (const event of events) {
                        const attempts = event.attempts + 1;
                        await this.writeEvent({
                            ...event,
                            attempts,
                            nextAttemptAt: now + 15_000 * attempts,
                            ...(attempts >= 5 ? { status: EVENT_FAILED, error: message } : {}),
                            updatedAt: now,
                        });
                    }
                }
            }
            return { settled, woken, startedRuns };
        });
    }

    async onRunTerminal(runId: string, view: RunView): Promise<void> {
        await this.serialize(async () => {
            if (!storedRunStatusForView(view.status)) return;
            const run = await this.readRun(runId);
            if (!run) return;
            const team = await this.readTeam();
            if (!team || team.teamId !== run.teamId) return;
            const members = await this.listMembers(team.teamId);
            const now = this.now();
            await this.settleRun(team, members, run, view, now);
        });
    }

    /**
     * Reconcile persisted runs that no live terminal event reached: settle
     * RUNNING runs whose durable status is terminal, and retry announcements
     * for member runs that are terminal but not yet announced.
     */
    private async reconcileRuns(team: StoredTeam, members: StoredMember[]): Promise<number> {
        const now = this.now();
        let settled = 0;
        for (const run of await this.listRuns(team.teamId)) {
            const member = members.find((candidate) => candidate.memberId === run.memberId);
            const needsStatus = run.status === RUN_RUNNING && Boolean(this.resolveRun);
            const needsAnnounce = isTerminalRunStatus(run.status)
                && !run.announced
                && Boolean(member)
                && !isCoordinator(member);
            if (!needsStatus && !needsAnnounce) continue;
            let view: RunView | null = null;
            if (needsStatus) {
                try {
                    view = await this.resolveRun!(run.runId);
                } catch (error) {
                    console.warn("[team] run resolution failed", error);
                    continue;
                }
                if (!view || !storedRunStatusForView(view.status)) continue;
            }
            try {
                if (await this.settleRun(team, members, run, view, now)) settled += 1;
            } catch (error) {
                // A full event queue is the common failure here; the run stays
                // unannounced and the next tick retries.
                console.warn("[team] run settlement failed", error);
            }
        }
        return settled;
    }

    /**
     * Idempotent settlement shared by the live terminal callback and tick.
     * Persists the terminal row, closes the run's trigger events and, for
     * member runs, announces the completion to the coordinator once.
     */
    private async settleRun(
        team: StoredTeam,
        members: StoredMember[],
        run: StoredRun,
        view: RunView | null,
        now: number,
    ): Promise<boolean> {
        const terminalStatus = view
            ? storedRunStatusForView(view.status)
            : isTerminalRunStatus(run.status) ? run.status : undefined;
        if (!terminalStatus) return false;
        const finalStatus = run.status === RUN_RUNNING ? terminalStatus : run.status;
        const completed = finalStatus === RUN_COMPLETED;
        let nextRun = run;
        let changed = false;
        if (run.status === RUN_RUNNING) {
            const summary = view ? await this.summarizeRun(view) : (run.summary ?? finalStatus);
            nextRun = { ...run, status: finalStatus, summary, updatedAt: now };
            await this.writeRun(nextRun);
            changed = true;
        }
        const events = await this.listEvents(team.teamId);
        for (const event of events) {
            if (event.runId !== run.runId) continue;
            if (event.status === EVENT_DONE || event.status === EVENT_FAILED) continue;
            await this.writeEvent({
                ...event,
                status: completed ? EVENT_DONE : EVENT_FAILED,
                ...(completed ? {} : { error: nextRun.summary ?? finalStatus }),
                updatedAt: now,
            });
            changed = true;
        }
        const member = members.find((candidate) => candidate.memberId === run.memberId);
        if (!member || isCoordinator(member) || nextRun.announced) return changed;
        const payload = {
            runId: run.runId,
            memberId: member.memberId,
            member: member.name,
            role: member.role,
            status: finalStatus,
            summary: nextRun.summary ?? "",
            ...(view?.errorMessage ? { error: view.errorMessage } : {}),
        };
        await this.addEvent(
            team,
            members,
            member.memberId,
            member.name,
            "coordinator",
            completed ? "agent.run.completed" : "agent.run.failed",
            payload,
            undefined,
            `run:${run.runId}:terminal`,
        );
        await this.writeRun({ ...nextRun, announced: true, updatedAt: now });
        return true;
    }

    private async summarizeRun(view: RunView): Promise<string> {
        let summary = (view.assistantText ?? "").trim();
        if (!summary) {
            const messages = await this.sessions.getProfileMessages(view.conversationId);
            const lastAssistant = [...messages].reverse().find((message) => message.role === "assistant");
            summary = (lastAssistant?.content ?? "").trim();
        }
        if (!summary) summary = (view.errorMessage ?? view.status).trim();
        return summary.length <= 2000 ? summary : summary.slice(0, 2000) + "…";
    }

    async ingestTeamEvent(teamId: string, input: AgentTeamIngestInput): Promise<AgentTeamIngestResult> {
        return this.serialize(async () => {
            const team = await this.readTeam();
            if (!team || (teamId && team.teamId !== teamId)) throw new Error("TEAM_NOT_FOUND: 团队不存在");
            const members = await this.listMembers(team.teamId);
            const result = await this.addEvent(
                team,
                members,
                `external:${input.source}`,
                input.source,
                "coordinator",
                input.type,
                input.payload,
                input.key,
                input.dedupeKey,
            );
            return { eventId: result.event.eventId, queued: result.queued };
        });
    }
}
