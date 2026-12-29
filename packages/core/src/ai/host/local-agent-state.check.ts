/**
 * Runtime checks for the local agent state ledger.
 *
 * Run with: pnpm --filter @kn/core check:agent-state
 */
import { LocalAgentState } from "./local-agent-state";
import type { StorageService } from "@kn/common";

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

function checkEqual(name: string, actual: unknown, expected: unknown): void {
    const ok = JSON.stringify(actual) === JSON.stringify(expected);
    check(name + (ok ? "" : ` (got ${JSON.stringify(actual)}, want ${JSON.stringify(expected)})`), ok);
}

/** Minimal in-memory StorageService with the semantics the ledger relies on. */
class MemoryStorage {
    readonly entries = new Map<string, unknown>();
    readonly reads: string[] = [];

    async get(namespace: string, key: string) {
        const keyAll = `${namespace}/${key}`;
        this.reads.push(keyAll);
        return this.entries.has(keyAll) ? { value: this.entries.get(keyAll) } : null;
    }

    async set(namespace: string, key: string, value: unknown) {
        this.entries.set(`${namespace}/${key}`, value);
        return { value };
    }

    async list(options: { namespace: string; prefix?: string; limit?: number }) {
        const prefix = `${options.namespace}/${options.prefix ?? ""}`;
        const keys = [...this.entries.keys()].filter((key) => key.startsWith(prefix)).sort();
        const limit = options.limit ?? 500;
        const page = keys.slice(0, limit);
        return {
            entries: page.map((key) => ({
                key: key.slice(options.namespace.length + 1),
                value: this.entries.get(key),
            })),
            cursor: keys.length > limit ? "next" : null,
        };
    }

    async batch(
        operations: Array<{ type?: string; key?: string; value?: unknown }>,
    ): Promise<{ written: number; deleted: number }> {
        let written = 0;
        let deleted = 0;
        for (const op of operations) {
            if (!op.key) continue;
            if (op.type === "delete") {
                this.entries.delete(`app.agent/${op.key}`);
                deleted += 1;
            } else {
                this.entries.set(`app.agent/${op.key}`, op.value);
                written += 1;
            }
        }
        return { written, deleted };
    }

    async delete(namespace: string, key: string): Promise<boolean> {
        return this.entries.delete(`${namespace}/${key}`);
    }
}

async function main(): Promise<void> {
    let clock = 1_000_000;
    const now = () => (clock += 1000);
    const storage = new MemoryStorage();
    const state = new LocalAgentState(storage as unknown as StorageService, { now });
    const hostId = "host-a";

    console.log("\nCreate and claim");
    const created = await state.createRun({
        clientRequestId: "req-1",
        conversationId: "conv-1",
        host: "client",
        mode: "execute",
        messages: [{ role: "user", content: "hello" }],
    } as any);
    check("createRun returns a local id", created.runId.startsWith("run-"));
    checkEqual("createRun starts queued", created.status, "QUEUED");
    const replay = await state.createRun({
        clientRequestId: "req-1",
        conversationId: "conv-1",
        host: "client",
        mode: "execute",
        messages: [{ role: "user", content: "hello" }],
    } as any);
    checkEqual("a repeated idempotency key returns the same run", replay.runId, created.runId);

    const claimed = await state.claimRun(created.runId, { hostId, ttlMs: 10_000 } as any);
    checkEqual("the claim carries a lease", claimed.lease.hostId, hostId);
    checkEqual("the claim carries the envelope", claimed.envelope.conversationId, "conv-1");

    console.log("\nEvents, CAS and replay");
    const fence = { runId: created.runId, hostId, fencingToken: claimed.lease.fencingToken };
    const appended = await state.appendEvents(created.runId, {
        ...fence,
        batchId: "batch-1",
        baseSeq: 0,
        events: [
            { type: "run.created", runId: created.runId, conversationId: "conv-1" },
            { type: "user.message", content: "hello" },
        ],
    } as any);
    checkEqual("events get sequential numbers", appended.firstSeq, 1);
    checkEqual("and the last seq is reported", appended.lastSeq, 2);
    const runningSnapshot = await state.getRunState(created.runId);
    checkEqual("a progress event marks a claimed run RUNNING", runningSnapshot.status, "RUNNING");
    check(
        "a fenced write renews the lease",
        (runningSnapshot.lease?.expiresAt ?? 0) > claimed.lease.expiresAt,
        { before: claimed.lease.expiresAt, after: runningSnapshot.lease?.expiresAt },
    );
    const replayBatch = await state.appendEvents(created.runId, {
        ...fence,
        batchId: "batch-1",
        baseSeq: 0,
        events: [],
    } as any);
    check("a repeated batch is idempotent", replayBatch.replayed === true);
    const reread = await state.readEvents(created.runId, 0);
    checkEqual("stored events read back in order", reread.map((event) => event.seq), [1, 2]);
    let conflict: any;
    try {
        await state.appendEvents(created.runId, {
            ...fence,
            batchId: "batch-2",
            baseSeq: 0,
            events: [{ type: "text.delta", content: "x" }],
        } as any);
    } catch (error) {
        conflict = error;
    }
    checkEqual("a stale baseSeq is refused with the current seq", conflict?.lastSeq, 2);

    console.log("\nCheckpoint and terminal event");
    await state.putCheckpoint(created.runId, fence, { seq: 2, schemaVersion: 1, state: { nextStep: 2 } } as any);
    await state.appendEvents(created.runId, {
        ...fence,
        batchId: "batch-3",
        baseSeq: 2,
        events: [{ type: "run.completed" }],
    } as any);
    const snapshot = await state.getRunState(created.runId);
    checkEqual("a terminal event marks the run complete", snapshot.status, "COMPLETED");
    checkEqual("the checkpoint is retained", snapshot.checkpoint?.seq, 2);
    checkEqual("active runs exclude the terminal run", (await state.listActiveRuns()).length, 0);

    console.log("\nInputs and cancellation");
    const created2 = await state.createRun({
        clientRequestId: "req-2",
        conversationId: "conv-2",
        host: "client",
        mode: "execute",
        messages: [],
    } as any);
    const claimed2 = await state.claimRun(created2.runId, { hostId } as any);
    const input = await state.appendInput(created2.runId, { kind: "user", content: "again" } as any, "idem-1");
    checkEqual("an input is pending", input.status, "pending");
    checkEqual("pending inputs are listed", (await state.listPendingInputs(created2.runId)).length, 1);
    await state.ackInputs(created2.runId, {
        runId: created2.runId,
        hostId,
        fencingToken: claimed2.lease.fencingToken,
    } as any, [input.id]);
    checkEqual("acked inputs leave the pending list", (await state.listPendingInputs(created2.runId)).length, 0);
    await state.cancelRun(created2.runId);
    const beat = await state.heartbeat(
        created2.runId,
        { runId: created2.runId, hostId, fencingToken: claimed2.lease.fencingToken } as any,
    );
    check("cancel is visible on the heartbeat", beat.cancelRequested === true);

    console.log("\nPersistence across a new state instance");
    const second = new LocalAgentState(storage as unknown as StorageService, { now });
    const restored = await second.readEvents(created.runId, 0);
    checkEqual("events survive a reload", restored.map((event) => event.seq), [1, 2, 3]);
    checkEqual("terminal status survives a reload", (await second.getRunState(created.runId)).status, "COMPLETED");

    console.log("\nFailure details and terminal claims");
    const failing = await second.createRun({
        clientRequestId: "req-fail",
        conversationId: "conv-fail",
        host: "client",
        mode: "execute",
        messages: [],
    } as any);
    const failingClaim = await second.claimRun(failing.runId, { hostId } as any);
    const failingFence = {
        runId: failing.runId,
        hostId,
        fencingToken: failingClaim.lease.fencingToken,
    };
    await second.appendEvents(failing.runId, {
        ...failingFence,
        batchId: "fail-batch",
        baseSeq: 0,
        events: [{ type: "run.failed", code: "BOOM", error: "provider exploded" }],
    } as any);
    const failedView = (await second.getRunState(failing.runId)).run;
    check(
        "a failed run keeps its code and message after reload",
        failedView.status === "FAILED"
            && failedView.errorCode === "BOOM"
            && failedView.errorMessage === "provider exploded",
        failedView,
    );
    let terminalClaim: any;
    try {
        await second.claimRun(failing.runId, { hostId } as any);
    } catch (error) {
        terminalClaim = error;
    }
    check(
        "a terminal run cannot be claimed again",
        terminalClaim?.code === "AGENT_RUN_TERMINAL",
        terminalClaim?.code,
    );

    console.log("\nChunked run discovery");
    const big = await second.createRun({
        clientRequestId: "req-big",
        conversationId: "conv-big",
        host: "client",
        mode: "execute",
        messages: [{ role: "user", content: "x".repeat(1_200_000) }],
    } as any);
    const active = await second.listActiveRuns();
    check(
        "a large chunked run is still found by the active-run scan",
        active.some((run) => run.runId === big.runId),
        active.map((run) => run.runId),
    );

    console.log("\nActive-run index");
    check(
        "an active run has a compact index row",
        storage.entries.has(`app.agent/active-run/${big.runId}`),
        [...storage.entries.keys()].filter((key) => key.startsWith("app.agent/active-run/")),
    );
    // Simulate data written before the index existed: drop both the index row
    // and the backfill marker, then a fresh instance must rebuild it without
    // needing an active run to be re-written.
    storage.entries.delete(`app.agent/active-run/${big.runId}`);
    storage.entries.delete("app.agent/meta/active-run-index");
    const legacy = new LocalAgentState(storage as unknown as StorageService, { now });
    const legacyActive = await legacy.listActiveRuns();
    check(
        "a pre-index active run is backfilled exactly once",
        legacyActive.some((run) => run.runId === big.runId),
        legacyActive.map((run) => run.runId),
    );
    check(
        "the backfill is marked complete",
        storage.entries.get("app.agent/meta/active-run-index") === 1,
        storage.entries.get("app.agent/meta/active-run-index"),
    );
    // The big run was never claimed, so use the normal claim path before
    // terminating it; the index must disappear with the terminal status.
    const bigClaim = await legacy.claimRun(big.runId, { hostId } as any);
    await legacy.appendEvents(big.runId, {
        runId: big.runId,
        hostId,
        fencingToken: bigClaim.lease.fencingToken,
        batchId: "big-batch-2",
        baseSeq: 0,
        events: [{ type: "run.cancelled" }],
    } as any);
    check(
        "a terminal run is removed from the index",
        !storage.entries.has(`app.agent/active-run/${big.runId}`),
        [...storage.entries.keys()].filter((key) => key.startsWith("app.agent/active-run/")),
    );
    const afterTerminal = await legacy.listActiveRuns();
    check(
        "terminal runs are not rediscovered",
        !afterTerminal.some((run) => run.runId === big.runId),
        afterTerminal.map((run) => run.runId),
    );
    storage.reads.length = 0;
    await new LocalAgentState(storage as unknown as StorageService, { now }).listActiveRuns();
    check(
        "active-run discovery never reads a full run record after the backfill",
        !storage.reads.some((key) => key.startsWith("app.agent/run/")),
        storage.reads.filter((key) => key.startsWith("app.agent/run/")),
    );

    console.log("\n" + pass + " passed, " + fail + " failed");
    if (fail > 0) process.exit(1);
}

void main();
