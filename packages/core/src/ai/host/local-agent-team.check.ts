/**
 * Checks for the local resident team: membership, session tree metadata,
 * team_spawn/publish/inbox, terminal events and the client-driven tick.
 *
 * Run with: `pnpm --filter @kn/core check:agent-team`
 */
import { LocalAgentSessions } from "./local-agent-sessions";
import { LocalAgentTeams, type LocalTeamSpawner } from "./local-agent-team";
import type { RunView, StorageService } from "@kn/common";

let pass = 0;
let fail = 0;
function check(name: string, condition: boolean, actual?: unknown): void {
    if (condition) {
        pass += 1;
        console.log("  ok   " + name);
    } else {
        fail += 1;
        console.log("  FAIL " + name + (actual === undefined ? "" : "  -> " + JSON.stringify(actual)));
    }
}

class MemoryStorage {
    readonly entries = new Map<string, unknown>();
    async get(namespace: string, key: string) {
        const value = this.entries.get(`${namespace}/${key}`);
        return value === undefined ? null : { value };
    }
    async set(namespace: string, key: string, value: unknown) {
        this.entries.set(`${namespace}/${key}`, value);
        return { value };
    }
    async delete(namespace: string, key: string) {
        return this.entries.delete(`${namespace}/${key}`);
    }
    async list(options: { namespace: string; prefix?: string; limit?: number; cursor?: string | null }) {
        const prefix = `${options.namespace}/${options.prefix ?? ""}`;
        const keys = [...this.entries.keys()].filter((key) => key.startsWith(prefix)).sort();
        const limit = options.limit ?? 500;
        const start = options.cursor ? Number(options.cursor) : 0;
        const page = keys.slice(start, start + limit);
        return {
            entries: page.map((key) => ({
                key: key.slice(options.namespace.length + 1),
                value: this.entries.get(key),
            })),
            cursor: start + limit < keys.length ? String(start + limit) : null,
        };
    }
}

function view(runId: string, conversationId: string, status: RunView["status"], assistantText?: string): RunView {
    return {
        runId,
        conversationId,
        mode: "execute",
        status,
        lastSeq: 0,
        replayThroughSeq: 0,
        promptTokens: 0,
        completionTokens: 0,
        cachedPromptTokens: 0,
        pendingTools: [],
        createTime: 0,
        updateTime: 0,
        ...(assistantText ? { assistantText } : {}),
    };
}

function makeSpawn() {
    const calls: Array<any> = [];
    const started: string[] = [];
    let counter = 0;
    const spawn: LocalTeamSpawner = async (input) => {
        calls.push(input);
        counter += 1;
        const runId = `run-${counter}`;
        return {
            view: view(runId, input.conversationId, "RUNNING"),
            start: () => {
                started.push(runId);
            },
        };
    };
    return { spawn, calls, started };
}

async function main(): Promise<void> {
    const storage = new MemoryStorage() as unknown as StorageService;
    const sessions = new LocalAgentSessions(storage);
    const mock = makeSpawn();
    const teams = new LocalAgentTeams(storage, sessions, mock.spawn);

    check("no team means root runs stay unbound", (await teams.prepareRootRun({ conversationId: "chat-1" })) === null);
    const boot = await teams.ensureTeam("Test Team");
    check(
        "ensureTeam creates one team with a coordinator",
        boot.created && boot.team.name === "Test Team" && boot.team.members.length === 1
            && boot.team.members[0].role === "coordinator",
        boot,
    );
    const teamId = boot.team.teamId;
    check(
        "inline and plugin-skip runs never bind to the team",
        (await teams.prepareRootRun({ conversationId: "chat-inline", noTools: true })) === null
            && (await teams.prepareRootRun({ conversationId: "chat-task", skipTeamBinding: true })) === null,
    );
    await sessions.markChildSession("subagent-session", { parentSessionId: "chat-1" });
    check(
        "a delegated subagent session is not team-bound",
        (await teams.prepareRootRun({ conversationId: "subagent-session" })) === null,
    );
    const prepared = await teams.prepareRootRun({ conversationId: "chat-1" });
    check(
        "the first ordinary chat becomes the coordinator conversation",
        prepared?.memberId === boot.team.coordinatorMemberId
            && prepared.contextNote.includes("常驻主 Agent"),
        prepared,
    );
    await teams.bindRootRun("run-coord", "chat-1");
    let team = await teams.getTeam(teamId);
    check("the coordinator run is tracked", team.runningRuns === 1 && team.conversationId === "chat-1", team);

    const spawned = (await teams.teamCall("run-coord", "team_spawn", {
        role: "coder",
        name: "Coder",
        task: "write the code",
    })) as { subRunId: string; memberId: string; memberName: string; role: string };
    const memberSessionId = mock.calls[0].conversationId as string;
    check(
        "team_spawn creates a member run and returns its identifiers",
        typeof spawned.subRunId === "string" && spawned.subRunId.startsWith("run-")
            && spawned.memberName === "Coder" && spawned.role === "coder",
        spawned,
    );
    check(
        "a spawned member gets a team-marked session under the spawning chat",
        mock.calls[0].teamRun === true && mock.calls[0].tools?.length === 0 && mock.calls[0].skills?.length === 0
            && mock.calls[0].maxSteps === 50 && memberSessionId.startsWith("team_member_"),
        mock.calls[0],
    );
    const memberMeta = await sessions.getChatSessionMeta(memberSessionId);
    check(
        "the member session carries the team tree metadata",
        memberMeta?.sessionKind === "team_member" && memberMeta.parentSessionId === "chat-1"
            && memberMeta.agentName === "Coder" && memberMeta.agentRole === "coder"
            && memberMeta.teamId === teamId && memberMeta.teamMemberId === spawned.memberId,
        memberMeta,
    );
    const memberPrepared = await teams.prepareRootRun({ conversationId: memberSessionId });
    check(
        "continuing a member session stays that member",
        memberPrepared?.memberId === spawned.memberId && memberPrepared.contextNote.includes("团队成员"),
        memberPrepared,
    );
    team = await teams.getTeam(teamId);
    check("both runs are running and the member is listed", team.runningRuns === 2 && team.members.length === 2, team);

    await teams.onRunTerminal(spawned.subRunId, view(spawned.subRunId, memberSessionId, "COMPLETED", "member done"));
    team = await teams.getTeam(teamId);
    check(
        "a completed member run reports a terminal event to the coordinator",
        team.runningRuns === 1 && team.pendingEvents === 1,
        team,
    );
    const timeline = await teams.getTeamTimeline(teamId);
    check(
        "the team timeline exposes the completed member event",
        timeline.events.some((event) => event.type === "agent.run.completed" && event.toMember === "coordinator"),
        timeline.events,
    );

    await teams.onRunTerminal("run-coord", view("run-coord", "chat-1", "COMPLETED", "coordinator done"));
    team = await teams.getTeam(teamId);
    check("the coordinator run settles too", team.runningRuns === 0, team);
    const tick = await teams.tick();
    check("the next tick wakes the idle coordinator", tick.woken === 1 && tick.startedRuns.length === 1, tick);
    const wake = mock.calls[1];
    check(
        "the wake run is a team coordinator run with the pending event prompt",
        wake.conversationId === "chat-1" && wake.teamRun === true && wake.maxSteps === 60
            && wake.contextNote.includes("常驻主 Agent")
            && wake.messages[0].content.includes("【本轮事件】")
            && wake.messages[0].content.includes("agent.run.completed"),
        wake,
    );
    team = await teams.getTeam(teamId);
    check("the wake event is claimed and a run is running", team.pendingEvents === 0 && team.runningRuns === 1, team);

    const paused = await teams.pauseTeam(teamId);
    const resumed = await teams.resumeTeam(teamId);
    check("pause/resume toggles the team flag", paused.paused && !resumed.paused, { paused, resumed });

    // Publishing/inbox/dedupe/broadcast/external ingestion in a fresh store.
    const eventStorage = new MemoryStorage() as unknown as StorageService;
    const eventSessions = new LocalAgentSessions(eventStorage);
    const eventMock = makeSpawn();
    const eventTeams = new LocalAgentTeams(eventStorage, eventSessions, eventMock.spawn);
    const eventBoot = await eventTeams.ensureTeam("Events");
    await eventTeams.prepareRootRun({ conversationId: "chat-events" });
    await eventTeams.bindRootRun("run-coord-events", "chat-events");
    const eventSpawn = (await eventTeams.teamCall("run-coord-events", "team_spawn", {
        role: "researcher",
        name: "Researcher",
        task: "find sources",
    })) as { subRunId: string; memberId: string };
    const published = (await eventTeams.teamCall("run-coord-events", "team_publish", {
        to: "Researcher",
        type: "agent.note",
        payload: { note: 1 },
        key: "k1",
    })) as { eventId: string; queued: boolean };
    check("team_publish queues an event", published.queued && Boolean(published.eventId), published);
    const duplicate = (await eventTeams.teamCall("run-coord-events", "team_publish", {
        to: "Researcher",
        type: "agent.note",
        payload: { note: 1 },
        key: "k1",
    })) as { queued: boolean };
    check("a repeated publish key is deduped", duplicate.queued === false, duplicate);
    const memberInbox = (await eventTeams.teamCall(eventSpawn.subRunId, "team_inbox", { sinceId: 0, limit: 20 })) as {
        events: Array<{ type: string; fromMember: string }>;
        count: number;
    };
    check(
        "a member can read its inbox",
        memberInbox.count === 1 && memberInbox.events[0].type === "agent.note"
            && memberInbox.events[0].fromMember === eventBoot.team.coordinatorMemberId,
        memberInbox,
    );
    const memberResult = (await eventTeams.teamCall(eventSpawn.subRunId, "team_publish", {
        to: "coordinator",
        type: "agent.result",
        payload: { ok: true },
    })) as { queued: boolean };
    check("a member can publish back to the coordinator", memberResult.queued, memberResult);
    const broadcast = (await eventTeams.teamCall(eventSpawn.subRunId, "team_publish", {
        to: "*",
        type: "agent.note",
        payload: { broadcast: true },
    })) as { queued: boolean };
    check("a member can broadcast", broadcast.queued, broadcast);
    const coordInbox = (await eventTeams.teamCall("run-coord-events", "team_inbox", { sinceId: 0, limit: 20 })) as {
        events: Array<{ type: string; fromMember: string; toMember: string }>;
    };
    check(
        "the coordinator sees member results and broadcasts but not its own message",
        coordInbox.events.some((event) => event.type === "agent.result" && event.fromMember === eventSpawn.memberId)
            && coordInbox.events.some((event) => event.toMember === "*" && event.fromMember === eventSpawn.memberId)
            && !coordInbox.events.some((event) => event.fromMember === eventBoot.team.coordinatorMemberId),
        coordInbox.events,
    );
    const memberInbox2 = (await eventTeams.teamCall(eventSpawn.subRunId, "team_inbox", { sinceId: 0, limit: 20 })) as {
        events: Array<{ type: string; fromMember: string }>;
    };
    check(
        "a member does not see its own published events",
        !memberInbox2.events.some((event) => event.fromMember === eventSpawn.memberId),
        memberInbox2.events,
    );
    const ingested = await eventTeams.ingestTeamEvent(eventBoot.team.teamId, {
        source: "test-source",
        type: "external.note",
        payload: { external: true },
    });
    check("an external event is ingested for the coordinator", ingested.queued, ingested);
    const coordInbox2 = (await eventTeams.teamCall("run-coord-events", "team_inbox", { sinceId: 0, limit: 20 })) as {
        events: Array<{ type: string; fromMember: string }>;
    };
    check(
        "the coordinator sees an external event",
        coordInbox2.events.some((event) => event.type === "external.note" && event.fromMember === "external:test-source"),
        coordInbox2.events,
    );

    // --- tick reconciliation / late terminal binding ---
    const reconcileStorage = new MemoryStorage() as unknown as StorageService;
    const reconcileSessions = new LocalAgentSessions(reconcileStorage);
    const reconcileMock = makeSpawn();
    const resolvedViews = new Map<string, RunView>();
    const reconcileTeams = new LocalAgentTeams(reconcileStorage, reconcileSessions, reconcileMock.spawn, {
        resolveRun: async (runId) => resolvedViews.get(runId) ?? null,
    });
    const recBoot = await reconcileTeams.ensureTeam("Reconcile");
    const recTeamId = recBoot.team.teamId;
    await reconcileTeams.prepareRootRun({ conversationId: "chat-rec" });
    await reconcileTeams.bindRootRun("run-rec-running", "chat-rec");
    resolvedViews.set("run-rec-running", view("run-rec-running", "chat-rec", "COMPLETED", "done"));
    const recTick = await reconcileTeams.tick();
    let recTeam = await reconcileTeams.getTeam(recTeamId);
    check(
        "tick settles a stored running run whose resolved view is terminal",
        recTick.settled === 1 && recTeam.runningRuns === 0,
        { tick: recTick, team: recTeam },
    );

    const recSpawn = (await reconcileTeams.teamCall("run-rec-running", "team_spawn", {
        role: "coder",
        name: "RecCoder",
        task: "reconcile work",
    })) as { subRunId: string };
    const recMemberSession = reconcileMock.calls[0].conversationId as string;
    resolvedViews.set(recSpawn.subRunId, view(recSpawn.subRunId, recMemberSession, "COMPLETED", "member finished"));
    await reconcileTeams.pauseTeam(recTeamId);
    const recMemberTick = await reconcileTeams.tick();
    recTeam = await reconcileTeams.getTeam(recTeamId);
    const recTimeline = await reconcileTeams.getTeamTimeline(recTeamId);
    check(
        "tick settles a running member run and announces it to the coordinator",
        recMemberTick.settled === 1 && recTeam.runningRuns === 0 && recTeam.pendingEvents === 1
            && recTimeline.events.some((event) => event.type === "agent.run.completed"
                && (event.payloadJson ?? "").includes(recSpawn.subRunId)),
        { tick: recMemberTick, team: recTeam, events: recTimeline.events },
    );

    await reconcileTeams.bindRootRun("run-rec-unannounced", recMemberSession, "COMPLETED");
    const afterBind = await reconcileTeams.getTeam(recTeamId);
    check(
        "bindRootRun stores an already-terminal status without announcing",
        afterBind.runningRuns === 0 && afterBind.pendingEvents === 1,
        afterBind,
    );
    const announceTick = await reconcileTeams.tick();
    recTeam = await reconcileTeams.getTeam(recTeamId);
    const announceTimeline = await reconcileTeams.getTeamTimeline(recTeamId);
    check(
        "tick retries announcing a terminal member run that was not announced",
        announceTick.settled === 1 && recTeam.pendingEvents === 2
            && announceTimeline.events.some((event) => event.type === "agent.run.completed"
                && (event.payloadJson ?? "").includes("run-rec-unannounced")),
        { tick: announceTick, team: recTeam, events: announceTimeline.events },
    );
    const repeatTick = await reconcileTeams.tick();
    const repeatTeam = await reconcileTeams.getTeam(recTeamId);
    const repeatTimeline = await reconcileTeams.getTeamTimeline(recTeamId);
    check(
        "repeated tick does not duplicate a member completion announcement",
        repeatTick.settled === 0 && repeatTeam.pendingEvents === 2
            && repeatTimeline.events.filter((event) => event.type === "agent.run.completed"
                && (event.payloadJson ?? "").includes("run-rec-unannounced")).length === 1,
        { tick: repeatTick, team: repeatTeam, events: repeatTimeline.events },
    );
    await reconcileTeams.resumeTeam(recTeamId);

    console.log("\n" + pass + " passed, " + fail + " failed");
    if (fail > 0) process.exit(1);
}

main().catch((error) => {
    console.error(error);
    process.exit(1);
});
