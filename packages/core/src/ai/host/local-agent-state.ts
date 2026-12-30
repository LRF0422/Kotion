/**
 * Local `AgentHostStateApi` — the run ledger lives in the desktop database.
 *
 * Previously every run, event, lease and checkpoint was POSTed to the agent
 * service. With the client as the product, the same contract is implemented on
 * the device through the durable `StorageService` (SQLite on Electron): one
 * namespace (`app.agent`) holds run metadata and one entry per event, keyed by
 * a zero-padded sequence so replay order is lexicographic.
 *
 * The semantics match the server contract the engine was written against:
 * leases/fences, baseSeq CAS, idempotent event batches, terminal absorption and
 * monotonic checkpoints. The browser is the only host in a local workspace, so
 * one write queue per run serialises state mutations inside the process.
 */
import type { LocalAgentSessions } from "./local-agent-sessions";
import { getLargeValue, setLargeValue } from "./large-value";
import type { LocalAgentMemory } from "./local-agent-memory";
import {
    AGENT_HOST_ERRORS,
    AgentStateError,
    appStorageNamespace,
    type AgentActiveRun,
    type AgentEvent,
    type AgentEventAppendRequest,
    type AgentEventAppendResult,
    type AgentFence,
    type AgentFinalizeProjection,
    type AgentFinalizeResult,
    type AgentHeartbeatResult,
    type AgentHostStateApi,
    type AgentRunCheckpoint,
    type AgentRunClaimRequest,
    type AgentRunClaimResult,
    type AgentRunCreateRequest,
    type AgentRunCreateResult,
    type AgentRunEnvelope,
    type AgentRunInput,
    type AgentRunInputRecord,
    type AgentRunLease,
    type AgentRunStateSnapshot,
    type AgentTodoItem,
    type RunStatus,
    type RunView,
    type StorageService,
    LEASE_CLAIM_COOLDOWN_MS,
    LEASE_CLOCK_SKEW_MS,
} from "@kn/common";

const NAMESPACE = appStorageNamespace("agent");
const runKey = (runId: string): string => `run/${runId}`;
const activeRunKey = (runId: string): string => `active-run/${runId}`;
/**
 * Marker for the one-time backfill of the active-run index. Rows written
 * before the index existed are only discoverable by reading the whole run
 * (which may be tens of MB of chunks), so that scan must happen once and
 * never on the hot `listActiveRuns` path.
 */
const ACTIVE_INDEX_MARKER = "meta/active-run-index";
const createKey = (clientRequestId: string): string => `create/${clientRequestId}`;
const eventPrefix = (runId: string): string => `event/${runId}/`;
const eventKey = (runId: string, seq: number): string => `${eventPrefix(runId)}${String(seq).padStart(10, "0")}`;

interface StoredRun {
    runId: string;
    conversationId: string;
    status: RunStatus;
    envelope: AgentRunEnvelope;
    lastSeq: number;
    lease: AgentRunLease | null;
    checkpoint: AgentRunCheckpoint | null;
    inputs: AgentRunInputRecord[];
    batches: Record<string, { firstSeq: number; lastSeq: number }>;
    cancelRequested: boolean;
    finalized: boolean;
    /** Transcript generation at the time this run froze its history. */
    transcriptGeneration?: number;
    finishReason?: string;
    errorCode?: string;
    errorMessage?: string;
    suspendReason?: "plan_approval" | "budget" | "children";
    todos: AgentTodoItem[];
    createdAt: number;
    updatedAt: number;
}

const TERMINAL: ReadonlySet<RunStatus> = new Set(["COMPLETED", "FAILED", "CANCELLED"]);
const isTerminal = (status: RunStatus): boolean => TERMINAL.has(status);

/** Events that mean the host is actively working on the run again. */
const RUNNING_EVENTS: ReadonlySet<string> = new Set([
    "run.created",
    "step.started",
    "text.delta",
    "reasoning.delta",
    "tool.requested",
    "sub.spawned",
    "sub.completed",
    "sub.failed",
    "plan.proposed",
    "todo.updated",
    "user.message",
]);

const newId = (prefix: string): string =>
    `${prefix}-${globalThis.crypto?.randomUUID?.() ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`}`;

/** The compact projection stored under `active-run/` for discovery. */
const activeRunView = (run: StoredRun): AgentActiveRun => ({
    runId: run.runId,
    conversationId: run.conversationId,
    ...(run.envelope.parentRunId ? { parentRunId: run.envelope.parentRunId } : {}),
    status: run.status,
    host: run.envelope.host,
    lastSeq: run.lastSeq,
    updateTime: run.updatedAt,
});

export class LocalAgentState implements AgentHostStateApi {
    private readonly storage: StorageService;
    private readonly now: () => number;
    private readonly sessions?: LocalAgentSessions;
    private readonly memory?: LocalAgentMemory;
    private readonly chains = new Map<string, Promise<void>>();
    private activeIndexReady = false;

    constructor(
        storage: StorageService,
        options: { now?: () => number; sessions?: LocalAgentSessions; memory?: LocalAgentMemory } = {},
    ) {
        this.storage = storage;
        this.now = options.now ?? (() => Date.now());
        this.sessions = options.sessions;
        this.memory = options.memory;
    }

    /** Serialise mutations for one run (and the create-idempotency keys). */
    private serialize<T>(key: string, task: () => Promise<T>): Promise<T> {
        const previous = this.chains.get(key) ?? Promise.resolve();
        const result = previous.then(task);
        this.chains.set(key, result.then(() => undefined, () => undefined));
        return result;
    }

    private async readRun(runId: string): Promise<StoredRun | null> {
        return getLargeValue<StoredRun>(this.storage, NAMESPACE, runKey(runId));
    }

    private async mustRun(runId: string): Promise<StoredRun> {
        const run = await this.readRun(runId);
        if (!run) throw new AgentStateError("RUN_NOT_FOUND", "no such run: " + runId, { status: 404 });
        return run;
    }

    private async writeRun(run: StoredRun): Promise<void> {
        run.updatedAt = this.now();
        // Keep the small active-run index in lockstep with the run record:
        // readers of the index must never see a terminal run as active (or an
        // active run as missing) after a crash between two separate writes.
        await setLargeValue(
            this.storage,
            NAMESPACE,
            runKey(run.runId),
            run,
            isTerminal(run.status)
                ? { delete: [activeRunKey(run.runId)] }
                : { set: [{ key: activeRunKey(run.runId), value: activeRunView(run) }] },
        );
    }

    /**
     * The state contract says every successful fenced write renews the lease:
     * a hidden/backgrounded window throttles timers, and a run that is actively
     * writing events/checkpoints must not fence itself out.
     */
    private renewLease(run: StoredRun): void {
        if (!run.lease) return;
        run.lease = {
            ...run.lease,
            expiresAt: this.now() + run.lease.ttlMs,
        };
    }

    private applyEventStatus(run: StoredRun, event: AgentEvent): void {
        if (event.type === "run.completed") {
            run.status = "COMPLETED";
            run.finishReason = typeof event.finishReason === "string" ? event.finishReason : undefined;
            run.errorCode = undefined;
            run.errorMessage = undefined;
            run.suspendReason = undefined;
            return;
        }
        if (event.type === "run.failed") {
            run.status = "FAILED";
            run.errorCode = typeof event.code === "string" ? event.code : undefined;
            run.errorMessage = typeof event.error === "string" ? event.error : undefined;
            run.finishReason = undefined;
            run.suspendReason = undefined;
            return;
        }
        if (event.type === "run.cancelled") {
            run.status = "CANCELLED";
            run.finishReason = undefined;
            run.errorCode = undefined;
            run.errorMessage = undefined;
            run.suspendReason = undefined;
            return;
        }
        if (event.type === "run.suspended") {
            run.status = event.reason === "waiting_tools" ? "WAITING_TOOLS" : "SUSPENDED";
            run.suspendReason =
                event.reason === "plan_approval" || event.reason === "budget" || event.reason === "children"
                    ? event.reason
                    : undefined;
            return;
        }
        if (isTerminal(run.status)) return;
        // `tool.completed` may still leave other calls outstanding, so the next
        // `run.suspended`/`step.started` event is authoritative for that case.
        if (event.type !== "tool.completed" && RUNNING_EVENTS.has(event.type)) {
            run.status = "RUNNING";
            run.suspendReason = undefined;
        }
    }

    private assertFence(run: StoredRun, fence: AgentFence, requireLive: boolean): void {
        const lease = run.lease;
        if (!lease || lease.fencingToken !== fence.fencingToken || lease.hostId !== fence.hostId) {
            throw new AgentStateError(AGENT_HOST_ERRORS.LEASE_LOST, "lease lost");
        }
        if (requireLive && this.now() >= lease.expiresAt) {
            throw new AgentStateError(AGENT_HOST_ERRORS.LEASE_LOST, "lease expired");
        }
    }

    private async readAllRuns(): Promise<StoredRun[]> {
        const runs: StoredRun[] = [];
        let cursor: string | null = null;
        do {
            const page: { entries: Array<{ key: string; value: StoredRun }>; cursor: string | null } =
                await this.storage.list<StoredRun>({
                    namespace: NAMESPACE,
                    prefix: "run/",
                    limit: 200,
                    cursor,
                });
            for (const entry of page.entries) {
                // Large run records are chunk manifests at the primary key; read
                // them through the chunk-aware helper so recovery sees the run.
                const run = await getLargeValue<StoredRun>(this.storage, NAMESPACE, entry.key);
                if (run) runs.push(run);
            }
            cursor = page.cursor;
        } while (cursor);
        return runs;
    }

    async createRun(request: AgentRunCreateRequest): Promise<AgentRunCreateResult> {
        return this.serialize("create/" + request.clientRequestId, async () => {
            const existing = await this.storage.get<string>(NAMESPACE, createKey(request.clientRequestId));
            if (existing) {
                const run = await this.readRun(existing.value);
                if (run) {
                    return {
                        runId: run.runId,
                        conversationId: run.conversationId,
                        status: run.status,
                        host: run.envelope.host,
                    };
                }
                // A previous attempt stored the idempotency key but died before
                // the run record was durable. Heal the dangling pointer instead
                // of making this user action permanently unretryable.
                await this.storage.delete(NAMESPACE, createKey(request.clientRequestId));
            }
            const runId = newId("run");
            const now = this.now();
            // The client only sends the new user turn. Assemble the conversation
            // history (and the per-turn context block) before freezing it into
            // the envelope, exactly as the server's session projector used to.
            // Pure-text (`noTools`) runs are inline helper calls (translate,
            // polish, …), not chat turns. Keep their run durable, but do not
            // create a chat session or inject root memory/profile context.
            const persistSession = Boolean(this.sessions && !request.noTools);
            // Delegated children belong to their parent's session tree; mark the
            // child session so the local sidebar can render it under the parent.
            if (request.parentRunId && persistSession && this.sessions) {
                const parent = await this.readRun(request.parentRunId);
                if (parent) {
                    await this.sessions.markChildSession(request.conversationId, {
                        parentSessionId: parent.conversationId,
                        agentName: request.agentName,
                    });
                }
            }
            const rootRun = !request.parentRunId;
            // Memory/profile injection is a root-run context, like the server's
            // MemoryInjector/ProfileInjector. A retrieval failure must never block
            // chat, so it fails open to no lines.
            let memoryLines: string[] = [];
            let profileLines: string[] = [];
            if (rootRun && persistSession && this.memory) {
                try {
                    const injection = await this.memory.buildInjection({
                        spaceId: request.spaceId,
                        pageId: request.pageId,
                    });
                    memoryLines = injection.memoryLines;
                    profileLines = injection.profileLines;
                } catch (error) {
                    console.warn("[agent] memory injection failed", error);
                }
            }
            let messages = request.messages;
            let transcriptGeneration = 0;
            if (persistSession && this.sessions) {
                const prepared = await this.sessions.prepareHistoryForRun(
                    request.conversationId,
                    request.messages,
                    request.contextNote,
                    request.parentRunId ? request.systemPrompt : undefined,
                    {
                        skills: request.skills,
                        deferredTools: request.deferredTools,
                        toolNames: (request.tools ?? []).map((tool) => tool.name),
                        memoryLines,
                        profileLines,
                    },
                );
                messages = prepared.messages;
                transcriptGeneration = prepared.transcriptGeneration;
            }
            const envelope: AgentRunEnvelope = {
                runId,
                conversationId: request.conversationId,
                ...(request.parentRunId ? { parentRunId: request.parentRunId } : {}),
                host: request.host,
                ...(request.model === undefined ? {} : { model: request.model }),
                mode: request.mode ?? "execute",
                ...(request.spaceId === undefined ? {} : { spaceId: request.spaceId }),
                ...(request.pageId === undefined ? {} : { pageId: request.pageId }),
                messages,
                toolCatalog: request.tools ?? [],
                ...(request.deferredTools === undefined ? {} : { deferredTools: request.deferredTools }),
                ...(request.skills === undefined ? {} : { skills: request.skills }),
                ...(request.contextNote === undefined ? {} : { contextNote: request.contextNote }),
                ...(request.instruction === undefined ? {} : { instruction: request.instruction }),
                ...(request.temperature === undefined ? {} : { temperature: request.temperature }),
                ...(request.maxTokens === undefined ? {} : { maxTokens: request.maxTokens }),
                ...(request.maxSteps === undefined ? {} : { maxSteps: request.maxSteps }),
                ...(request.noTools === undefined ? {} : { noTools: request.noTools }),
                ...(request.teamRun ? { teamRun: true } : {}),
                ...(request.untrustedContext ? { untrustedContext: true } : {}),
                ...(request.nativeToolPolicy === undefined ? {} : { nativeToolPolicy: request.nativeToolPolicy }),
                createdAt: now,
            };
            const run: StoredRun = {
                runId,
                conversationId: request.conversationId,
                status: "QUEUED",
                envelope,
                lastSeq: 0,
                lease: null,
                checkpoint: null,
                inputs: [],
                batches: {},
                cancelRequested: false,
                finalized: false,
                transcriptGeneration,
                todos: [],
                createdAt: now,
                updatedAt: now,
            };
            await this.storage.set(NAMESPACE, createKey(request.clientRequestId), runId);
            await this.writeRun(run);
            return { runId, conversationId: run.conversationId, status: run.status, host: envelope.host };
        });
    }

    async claimRun(runId: string, request: AgentRunClaimRequest): Promise<AgentRunClaimResult> {
        return this.serialize(runId, async () => {
            const run = await this.mustRun(runId);
            if (isTerminal(run.status)) {
                throw new AgentStateError(AGENT_HOST_ERRORS.RUN_TERMINAL, "run is terminal", { status: 409 });
            }
            const now = this.now();
            const lease = run.lease;
            const sameOwner = Boolean(
                lease
                && lease.hostId === request.hostId
                && (lease.deviceId ?? "") === (request.deviceId ?? ""),
            );
            // Same tab reloading may replace its own still-live lease. A
            // different tab/process must wait for expiry + the claim cooldown
            // so the old host cannot still be starting a side effect.
            const takeoverOwn = Boolean(request.takeover && sameOwner);
            const live = Boolean(lease && now < lease.expiresAt + LEASE_CLOCK_SKEW_MS);
            const cooling = Boolean(lease && now < lease.expiresAt + LEASE_CLAIM_COOLDOWN_MS);
            if (lease && !takeoverOwn && (live || cooling)) {
                throw new AgentStateError(AGENT_HOST_ERRORS.LEASE_HELD, "lease held", {
                    lease: {
                        hostId: lease.hostId,
                        expiresAt: lease.expiresAt,
                        fencingToken: lease.fencingToken,
                    },
                });
            }
            const ttlMs = request.ttlMs ?? 30_000;
            run.lease = {
                runId,
                hostId: request.hostId,
                ...(request.deviceId ? { deviceId: request.deviceId } : {}),
                fencingToken: (run.lease?.fencingToken ?? 0) + 1,
                ttlMs,
                acquiredAt: now,
                expiresAt: now + ttlMs,
            };
            await this.writeRun(run);
            return {
                protocolVersion: 1,
                lease: run.lease,
                envelope: run.envelope,
                status: run.status,
                lastSeq: run.lastSeq,
                checkpoint: run.checkpoint,
                pendingInputs: run.inputs.filter((input) => input.status === "pending"),
            };
        });
    }

    async heartbeat(runId: string, fence: AgentFence, ttlMs?: number): Promise<AgentHeartbeatResult> {
        return this.serialize(runId, async () => {
            const run = await this.mustRun(runId);
            this.assertFence(run, fence, true);
            const now = this.now();
            const ttl = ttlMs ?? run.lease!.ttlMs;
            run.lease = { ...run.lease!, expiresAt: now + ttl, ttlMs: ttl };
            await this.writeRun(run);
            return {
                lease: run.lease,
                cancelRequested: run.cancelRequested,
                pendingInputCount: run.inputs.filter((input) => input.status === "pending").length,
                terminal: isTerminal(run.status),
            };
        });
    }

    async releaseRun(runId: string, fence: AgentFence): Promise<void> {
        await this.serialize(runId, async () => {
            const run = await this.mustRun(runId);
            this.assertFence(run, fence, false);
            run.lease = null;
            await this.writeRun(run);
        });
    }

    async appendEvents(runId: string, request: AgentEventAppendRequest): Promise<AgentEventAppendResult> {
        return this.serialize(runId, async () => {
            const run = await this.mustRun(runId);
            this.assertFence(run, request, true);
            if (isTerminal(run.status)) {
                throw new AgentStateError(AGENT_HOST_ERRORS.RUN_TERMINAL, "run is terminal");
            }
            const existing = run.batches[request.batchId];
            if (existing) {
                return {
                    firstSeq: existing.firstSeq,
                    lastSeq: existing.lastSeq,
                    accepted: request.events.length,
                    replayed: true,
                };
            }
            if (request.baseSeq !== run.lastSeq) {
                throw new AgentStateError(AGENT_HOST_ERRORS.SEQ_CONFLICT, "seq conflict", {
                    lastSeq: run.lastSeq,
                });
            }
            const firstSeq = run.lastSeq + 1;
            const events: AgentEvent[] = request.events.map((event, index) => ({
                ...event,
                seq: firstSeq + index,
            })) as AgentEvent[];
            // Write the events before advancing lastSeq: a crash can leave extra
            // event rows (ignored because they exceed run.lastSeq), never a hole.
            await this.storage.batch(
                events.map((event) => ({
                    type: "set" as const,
                    namespace: NAMESPACE,
                    key: eventKey(runId, event.seq),
                    value: event,
                })),
            );
            run.lastSeq = firstSeq + events.length - 1;
            run.batches[request.batchId] = { firstSeq, lastSeq: run.lastSeq };
            for (const event of events) {
                this.applyEventStatus(run, event);
            }
            this.renewLease(run);
            await this.writeRun(run);
            return { firstSeq, lastSeq: run.lastSeq, accepted: events.length };
        });
    }

    async putCheckpoint(
        runId: string,
        fence: AgentFence,
        checkpoint: Omit<AgentRunCheckpoint, "runId" | "updatedAt">,
    ): Promise<void> {
        await this.serialize(runId, async () => {
            const run = await this.mustRun(runId);
            this.assertFence(run, fence, true);
            if (run.checkpoint && checkpoint.seq < run.checkpoint.seq) {
                throw new AgentStateError(AGENT_HOST_ERRORS.SEQ_CONFLICT, "checkpoint went backwards", {
                    lastSeq: run.checkpoint.seq,
                });
            }
            run.checkpoint = { ...checkpoint, runId, updatedAt: this.now() };
            this.renewLease(run);
            await this.writeRun(run);
        });
    }

    async finalizeRun(
        runId: string,
        fence: AgentFence,
        projection?: AgentFinalizeProjection,
    ): Promise<AgentFinalizeResult> {
        return this.serialize(runId, async () => {
            const run = await this.mustRun(runId);
            this.assertFence(run, fence, false);
            if (run.finalized) {
                return {
                    finalized: true,
                    projected: true,
                    reason: "already_finalized",
                    status: run.status,
                };
            }
            let projected = true;
            let reason: string | undefined;
            if (projection && this.sessions && !run.envelope.noTools) {
                // Project the run's model log into the local chat session
                // before finalizing; a failure here retries the whole finalize.
                // The generation check makes clear/delete/import win over a run
                // that was still in flight when the user acted.
                projected = await this.sessions.recordProjectionIfCurrent(
                    run.conversationId,
                    projection,
                    run.transcriptGeneration ?? 0,
                );
                if (!projected) reason = "session_changed";
            }
            run.finalized = true;
            await this.writeRun(run);
            return {
                finalized: true,
                projected,
                ...(reason ? { reason } : {}),
                status: run.status,
            };
        });
    }

    async getRunState(runId: string): Promise<AgentRunStateSnapshot> {
        return this.serialize(runId, async () => {
            const run = await this.mustRun(runId);
            return {
                run: this.toRunView(run),
                status: run.status,
                checkpoint: run.checkpoint,
                pendingInputs: run.inputs.filter((input) => input.status === "pending"),
                lease: run.lease,
            };
        });
    }

    private toRunView(run: StoredRun): RunView {
        const state = (run.checkpoint?.state ?? {}) as {
            usage?: { promptTokens?: number; completionTokens?: number; cachedPromptTokens?: number };
            assistantText?: string;
            pendingToolCalls?: RunView["pendingTools"];
            pendingPlanCallId?: string;
            pendingPlan?: string;
        };
        const usage = state.usage;
        return {
            runId: run.runId,
            conversationId: run.conversationId,
            ...(run.envelope.parentRunId ? { parentRunId: run.envelope.parentRunId } : {}),
            ...(run.envelope.model === undefined ? {} : { model: run.envelope.model }),
            mode: run.envelope.mode,
            status: run.status,
            lastSeq: run.lastSeq,
            replayThroughSeq: run.lastSeq,
            ...(run.finishReason ? { finishReason: run.finishReason } : {}),
            ...(run.errorCode ? { errorCode: run.errorCode } : {}),
            ...(run.errorMessage ? { errorMessage: run.errorMessage } : {}),
            ...(run.suspendReason ? { suspendReason: run.suspendReason } : {}),
            promptTokens: usage?.promptTokens ?? 0,
            completionTokens: usage?.completionTokens ?? 0,
            cachedPromptTokens: usage?.cachedPromptTokens ?? 0,
            ...(typeof state.assistantText === "string" ? { assistantText: state.assistantText } : {}),
            pendingTools: Array.isArray(state.pendingToolCalls) ? state.pendingToolCalls : [],
            ...(typeof state.pendingPlanCallId === "string" ? { pendingPlanCallId: state.pendingPlanCallId } : {}),
            ...(typeof state.pendingPlan === "string" ? { pendingPlan: state.pendingPlan } : {}),
            createTime: run.createdAt,
            updateTime: run.updatedAt,
        };
    }

    async readEvents(runId: string, afterSeq: number, limit = 500): Promise<AgentEvent[]> {
        const run = await this.mustRun(runId);
        const events: AgentEvent[] = [];
        let cursor: string | null = null;
        do {
            const page: { entries: Array<{ value: AgentEvent }>; cursor: string | null } =
                await this.storage.list<AgentEvent>({
                    namespace: NAMESPACE,
                    prefix: eventPrefix(runId),
                    limit: 500,
                    cursor,
                });
            for (const entry of page.entries) {
                const event = entry.value;
                if (event.seq <= afterSeq || event.seq > run.lastSeq) continue;
                events.push(event);
                if (events.length >= limit) return events;
            }
            cursor = page.cursor;
        } while (cursor);
        return events;
    }

    async listPendingInputs(runId: string): Promise<AgentRunInputRecord[]> {
        const run = await this.mustRun(runId);
        return run.inputs.filter((input) => input.status === "pending");
    }

    async ackInputs(runId: string, fence: AgentFence, inputIds: string[]): Promise<void> {
        await this.serialize(runId, async () => {
            const run = await this.mustRun(runId);
            this.assertFence(run, fence, false);
            for (const input of run.inputs) {
                if (inputIds.includes(input.id)) {
                    input.status = "consumed";
                    input.consumedAt = this.now();
                }
            }
            this.renewLease(run);
            await this.writeRun(run);
        });
    }

    async appendInput(runId: string, input: AgentRunInput, idempotencyKey: string): Promise<AgentRunInputRecord> {
        return this.serialize(runId, async () => {
            const run = await this.mustRun(runId);
            const existing = run.inputs.find((item) => item.idempotencyKey === idempotencyKey);
            if (existing) return existing;
            const record: AgentRunInputRecord = {
                id: newId("input"),
                runId,
                input,
                idempotencyKey,
                status: "pending",
                createdAt: this.now(),
            };
            run.inputs.push(record);
            await this.writeRun(run);
            return record;
        });
    }

    async cancelRun(runId: string, _reason?: string): Promise<void> {
        await this.serialize(runId, async () => {
            const run = await this.mustRun(runId);
            run.cancelRequested = true;
            await this.writeRun(run);
        });
    }

    async syncTodos(runId: string, fence: AgentFence, items: AgentTodoItem[]): Promise<void> {
        await this.serialize(runId, async () => {
            const run = await this.mustRun(runId);
            this.assertFence(run, fence, false);
            run.todos = items;
            this.renewLease(run);
            await this.writeRun(run);
        });
    }

    async listActiveRuns(): Promise<AgentActiveRun[]> {
        await this.ensureActiveIndex();
        // Only the compact index rows are read: terminal runs keep their full
        // records for transcript/debugging but never take part in discovery.
        const runs: AgentActiveRun[] = [];
        let cursor: string | null = null;
        do {
            const page: { entries: Array<{ value: AgentActiveRun }>; cursor: string | null } =
                await this.storage.list<AgentActiveRun>({
                    namespace: NAMESPACE,
                    prefix: "active-run/",
                    limit: 500,
                    cursor,
                });
            for (const entry of page.entries) runs.push(entry.value);
            cursor = page.cursor;
        } while (cursor);
        return runs;
    }

    /**
     * Backfill the active-run index once for data written before it existed.
     * A candidate is re-read and reconciled after the initial pass so a run
     * that won the terminal race during the migration cannot leave a stale
     * "active" entry behind.
     */
    private async ensureActiveIndex(): Promise<void> {
        if (this.activeIndexReady) return;
        await this.serialize("active-run-index", async () => {
            if (this.activeIndexReady) return;
            const marker = await this.storage.get<number>(NAMESPACE, ACTIVE_INDEX_MARKER);
            if (marker?.value !== 1) {
                const runs = await this.readAllRuns();
                const candidates = runs.filter((run) => !isTerminal(run.status));
                for (const run of candidates) {
                    await this.storage.set(NAMESPACE, activeRunKey(run.runId), activeRunView(run));
                }
                for (const candidate of candidates) {
                    const fresh = await this.readRun(candidate.runId);
                    if (!fresh || isTerminal(fresh.status)) {
                        await this.storage.delete(NAMESPACE, activeRunKey(candidate.runId));
                    } else if (
                        fresh.lastSeq !== candidate.lastSeq ||
                        fresh.updatedAt !== candidate.updatedAt ||
                        fresh.status !== candidate.status
                    ) {
                        await this.storage.set(NAMESPACE, activeRunKey(fresh.runId), activeRunView(fresh));
                    }
                }
                await this.storage.set(NAMESPACE, ACTIVE_INDEX_MARKER, 1);
            }
            this.activeIndexReady = true;
        });
    }
}
