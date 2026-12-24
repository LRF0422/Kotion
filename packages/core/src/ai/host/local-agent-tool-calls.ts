/**
 * Local frontend tool-call ledger (the `agent_tool_call` analogue).
 *
 * The server owned this table so an attach after a crash could tell a never-
 * started call from one whose outcome is unknown, and could restore a pending
 * approval card. In the local-first workspace the same rows live in
 * StorageService under `app.agent`; metadata is small and payloads keep the
 * server's caps so one call can never grow without bound.
 */
import {
    appStorageNamespace,
    type AgentToolApprovalInput,
    type AgentToolCallCompleteInput,
    type AgentToolCallStartInput,
    type AgentToolCallStatus,
    type AgentToolCallView,
    type AgentToolDecisionInput,
    type StorageService,
} from "@kn/common";

const NAMESPACE = appStorageNamespace("agent");
const PREFIX = "tool-call/";
const MAX_ARGS_BYTES = 32 * 1024;
const MAX_RESULT_BYTES = 16 * 1024;
const MAX_APPROVAL_BYTES = 16 * 1024;
const MAX_ERROR_CHARS = 4000;

const keyFor = (runId: string, callId: string): string =>
    `${PREFIX}${encodeURIComponent(runId)}/${encodeURIComponent(callId)}`;
const prefixFor = (runId: string): string => `${PREFIX}${encodeURIComponent(runId)}/`;

const finished = (status: AgentToolCallStatus | undefined): boolean =>
    status === "completed" || status === "failed" || status === "cancelled" || status === "rejected";

const encoder = new TextEncoder();

const bytesOf = (json: string): number => encoder.encode(json).length;

/** FNV-1a; only used for local idempotency/args identifiers, not security. */
function hashString(text: string): string {
    let hash = 0x811c9dc5;
    for (const byte of encoder.encode(text)) {
        hash ^= byte;
        hash = Math.imul(hash, 0x01000193) >>> 0;
    }
    return hash.toString(16).padStart(8, "0");
}

function serialize(value: unknown): { json: string } | null {
    if (value === undefined) return null;
    try {
        const json = JSON.stringify(value);
        return typeof json === "string" ? { json } : null;
    } catch {
        return null;
    }
}

function truncateText(value: string | undefined, max: number): string | undefined {
    if (value == null) return value;
    return value.length > max ? value.slice(0, max) + "…[truncated]" : value;
}

function capPayload(
    value: unknown,
    maxBytes: number,
): { value: unknown; truncated: boolean; bytes: number } {
    if (value === undefined) return { value: undefined, truncated: false, bytes: 0 };
    const serialized = serialize(value);
    if (!serialized) {
        return { value: { truncated: true, unserializable: true }, truncated: true, bytes: 0 };
    }
    const bytes = bytesOf(serialized.json);
    if (bytes > maxBytes) {
        return { value: { truncated: true, bytes }, truncated: true, bytes };
    }
    return { value, truncated: false, bytes };
}

function sanitizedArgs(args: unknown): unknown {
    return capPayload(args, MAX_ARGS_BYTES).value;
}

function argsHashOf(args: unknown): string {
    const serialized = serialize(args);
    return serialized ? hashString(serialized.json) : hashString("unserializable");
}

function withDefaults(
    runId: string,
    callId: string,
    existing: AgentToolCallView | null,
    now: number,
): AgentToolCallView {
    return existing ?? {
        callId,
        runId,
        toolName: "unknown",
        status: "pending",
        createdAt: now,
    };
}

export class LocalAgentToolCalls {
    private readonly storage: StorageService;
    private readonly now: () => number;
    private readonly chains = new Map<string, Promise<void>>();

    constructor(storage: StorageService, options: { now?: () => number } = {}) {
        this.storage = storage;
        this.now = options.now ?? (() => Date.now());
    }

    private serialize<T>(runId: string, task: () => Promise<T>): Promise<T> {
        const previous = this.chains.get(runId) ?? Promise.resolve();
        const result = previous.then(task);
        this.chains.set(runId, result.then(() => undefined, () => undefined));
        return result;
    }

    private async read(runId: string, callId: string): Promise<AgentToolCallView | null> {
        const entry = await this.storage.get<AgentToolCallView>(NAMESPACE, keyFor(runId, callId));
        return entry ? entry.value : null;
    }

    private async write(row: AgentToolCallView): Promise<AgentToolCallView> {
        await this.storage.set(NAMESPACE, keyFor(row.runId, row.callId), row);
        return row;
    }

    async startToolCall(runId: string, callId: string, input: AgentToolCallStartInput): Promise<AgentToolCallView> {
        return this.serialize(runId, async () => {
            const now = this.now();
            const existing = await this.read(runId, callId);
            if (existing && finished(existing.status)) return existing;
            const toolName = (input.toolName ?? "").trim();
            if (!toolName) throw new Error("toolName 不能为空");
            const args = input.args === undefined ? existing?.args : sanitizedArgs(input.args);
            const argsHash = input.argsHash ?? (args === undefined ? existing?.argsHash ?? "" : argsHashOf(args));
            const row: AgentToolCallView = {
                ...withDefaults(runId, callId, existing, now),
                toolName,
                status: "started",
                ...(args === undefined ? {} : { args }),
                argsHash,
                ...(input.idempotencyKey ?? existing?.idempotencyKey
                    ? { idempotencyKey: input.idempotencyKey ?? existing?.idempotencyKey }
                    : { idempotencyKey: hashString(`${runId}\n${callId}\n${argsHash}`) }),
                attempt: (existing?.attempt ?? 1) + (existing ? 1 : 0),
                startedAt: now,
                ...(existing?.approval === undefined ? {} : { approval: existing.approval }),
            };
            delete row.finishedAt;
            delete row.error;
            delete row.result;
            delete row.resultTruncated;
            return this.write(row);
        });
    }

    async completeToolCall(runId: string, callId: string, input: AgentToolCallCompleteInput): Promise<AgentToolCallView> {
        return this.serialize(runId, async () => {
            const now = this.now();
            const existing = await this.read(runId, callId);
            if (existing && finished(existing.status)) return existing;
            const ok = input.ok !== false;
            const base = withDefaults(runId, callId, existing, now);
            const capped = ok && input.result !== undefined
                ? capPayload(input.result, MAX_RESULT_BYTES)
                : { value: undefined, truncated: false, bytes: 0 };
            const row: AgentToolCallView = {
                ...base,
                status: ok ? "completed" : "failed",
                finishedAt: now,
                ...(ok && capped.value !== undefined ? { result: capped.value, resultTruncated: capped.truncated } : {}),
                ...(!ok ? { error: truncateText(input.error || "工具执行失败（未提供原因）", MAX_ERROR_CHARS) } : {}),
                ...(base.attempt === undefined ? { attempt: 1 } : {}),
            };
            return this.write(row);
        });
    }

    async markToolCallUncertain(runId: string, callId: string): Promise<AgentToolCallView> {
        return this.serialize(runId, async () => {
            const now = this.now();
            const existing = await this.read(runId, callId);
            if (existing && finished(existing.status)) return existing;
            return this.write({
                ...withDefaults(runId, callId, existing, now),
                status: "uncertain",
            });
        });
    }

    async getToolCall(runId: string, callId: string): Promise<AgentToolCallView> {
        return this.serialize(runId, async () => {
            const row = await this.read(runId, callId);
            if (!row) throw new Error("工具调用记录不存在");
            return row;
        });
    }

    async listToolCalls(runId: string, status?: string): Promise<AgentToolCallView[]> {
        return this.serialize(runId, async () => {
            const rows: AgentToolCallView[] = [];
            let cursor: string | null = null;
            do {
                const page: { entries: Array<{ value: AgentToolCallView }>; cursor: string | null } =
                    await this.storage.list<AgentToolCallView>({
                        namespace: NAMESPACE,
                        prefix: prefixFor(runId),
                        limit: 200,
                        cursor,
                    });
                for (const entry of page.entries) {
                    if (!status || entry.value.status === status) rows.push(entry.value);
                }
                cursor = page.cursor;
            } while (cursor);
            rows.sort((a, b) => (a.createdAt ?? a.startedAt ?? 0) - (b.createdAt ?? b.startedAt ?? 0));
            return rows.slice(0, 200);
        });
    }

    async requestToolApproval(
        runId: string,
        callId: string,
        input: AgentToolApprovalInput,
    ): Promise<AgentToolCallView> {
        return this.serialize(runId, async () => {
            const now = this.now();
            const existing = await this.read(runId, callId);
            if (existing && finished(existing.status)) return existing;
            if (input.request == null) throw new Error("APPROVAL_REQUIRED: approval request is required");
            const base = withDefaults(runId, callId, existing, now);
            const approval = capPayload(input.request, MAX_APPROVAL_BYTES);
            const argsHash = input.argsHash ?? existing?.argsHash ?? "";
            const idempotencyKey =
                existing?.idempotencyKey ?? hashString(`${runId}\n${callId}\n${argsHash}`);
            return this.write({
                ...base,
                toolName: input.toolName?.trim() || base.toolName,
                status: "awaiting_approval",
                approval: approval.value,
                approvalExpiresAt:
                    typeof input.timeoutMs === "number" && input.timeoutMs > 0 ? now + input.timeoutMs : null,
                argsHash,
                idempotencyKey,
                attempt: base.attempt ?? 1,
                ...(base.approvalNote === undefined ? {} : { approvalNote: base.approvalNote }),
            });
        });
    }

    async decideToolApproval(
        runId: string,
        callId: string,
        input: AgentToolDecisionInput,
    ): Promise<AgentToolCallView> {
        return this.serialize(runId, async () => {
            const existing = await this.read(runId, callId);
            if (!existing) throw new Error("工具调用记录不存在");
            if (finished(existing.status) || existing.status !== "awaiting_approval") return existing;
            return this.write({
                ...existing,
                status: input.allowed ? "approved" : "rejected",
                approvalNote: truncateText(input.note, MAX_ERROR_CHARS),
            });
        });
    }
}
