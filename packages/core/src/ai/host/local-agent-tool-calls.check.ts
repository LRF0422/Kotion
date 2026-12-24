/**
 * Checks for the local frontend tool-call ledger.
 *
 * Run with: pnpm --filter @kn/core check:agent-tool-calls
 */
import { LocalAgentToolCalls } from "./local-agent-tool-calls";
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

async function main(): Promise<void> {
    let clock = 1_000_000;
    const now = () => (clock += 1000);
    const storage = new MemoryStorage();
    const ledger = new LocalAgentToolCalls(storage as unknown as StorageService, { now });

    console.log("\nStart / retry / complete");
    const started = await ledger.startToolCall("run-1", "call-1", {
        toolName: "updatePage",
        args: { pageId: "p1" },
    });
    check("a started call is recorded", started.status === "started" && started.toolName === "updatePage", started);
    check("the first attempt is 1", started.attempt === 1, started.attempt);
    const retried = await ledger.startToolCall("run-1", "call-1", {
        toolName: "updatePage",
        args: { pageId: "p1" },
    });
    check("a repeated start increments the attempt", retried.attempt === 2 && retried.status === "started", retried);
    const completed = await ledger.completeToolCall("run-1", "call-1", { ok: true, result: { title: "ok" } });
    check("a completed call records its result", completed.status === "completed" && (completed.result as any)?.title === "ok", completed);
    const completedAgain = await ledger.completeToolCall("run-1", "call-1", { ok: true, result: { title: "other" } });
    check("the first terminal row wins", (completedAgain.result as any)?.title === "ok", completedAgain);
    const startedAfterDone = await ledger.startToolCall("run-1", "call-1", { toolName: "updatePage" });
    check("a finished call is not restarted", startedAfterDone.status === "completed", startedAfterDone);

    console.log("\nUncertain / failed / large payloads");
    await ledger.startToolCall("run-1", "call-2", { toolName: "edit" });
    const uncertain = await ledger.markToolCallUncertain("run-1", "call-2");
    check("a started call can become uncertain", uncertain.status === "uncertain");
    const failed = await ledger.completeToolCall("run-1", "call-2", { ok: false });
    check("a failed completion gets an error", failed.status === "failed" && Boolean(failed.error), failed);
    await ledger.startToolCall("run-1", "call-3", { toolName: "edit" });
    const huge = await ledger.completeToolCall("run-1", "call-3", { ok: true, result: { text: "x".repeat(20_000) } });
    check("an oversized result is truncated", huge.resultTruncated === true && (huge.result as any)?.truncated === true, huge);
    const hugeArgs = await ledger.startToolCall("run-1", "call-4", {
        toolName: "edit",
        args: { text: "x".repeat(40_000) },
    });
    check("oversized args are capped", (hugeArgs.args as any)?.truncated === true, hugeArgs.args);

    console.log("\nApprovals");
    await ledger.startToolCall("run-1", "call-5", { toolName: "publish" });
    const requested = await ledger.requestToolApproval("run-1", "call-5", {
        request: { id: "approval-1", kind: "tool" },
        timeoutMs: 5000,
    });
    check("an approval request is persisted", requested.status === "awaiting_approval" && Boolean(requested.approval), requested);
    check("the approval deadline is stored", typeof requested.approvalExpiresAt === "number" && requested.approvalExpiresAt > 0, requested.approvalExpiresAt);
    const awaiting = await ledger.listToolCalls("run-1", "awaiting_approval");
    check("awaiting approvals can be listed", awaiting.length === 1 && awaiting[0].callId === "call-5", awaiting);
    const approved = await ledger.decideToolApproval("run-1", "call-5", { allowed: true, note: "ok" });
    check("an allowed decision becomes approved", approved.status === "approved" && approved.approvalNote === "ok", approved);
    const stayed = await ledger.decideToolApproval("run-1", "call-5", { allowed: false });
    check("a second decision is a no-op", stayed.status === "approved" && stayed.approvalNote === "ok", stayed);
    await ledger.startToolCall("run-1", "call-6", { toolName: "publish" });
    await ledger.requestToolApproval("run-1", "call-6", { request: { id: "approval-2" } });
    const rejected = await ledger.decideToolApproval("run-1", "call-6", { allowed: false, note: "no" });
    check("a denied decision becomes rejected", rejected.status === "rejected" && rejected.approvalNote === "no", rejected);

    console.log("\nLookup");
    const call = await ledger.getToolCall("run-1", "call-1");
    check("a call can be read back", call.callId === "call-1");
    let missing = false;
    try {
        await ledger.getToolCall("run-1", "unknown");
    } catch {
        missing = true;
    }
    check("an unknown call throws (the offline fallback handles it)", missing);

    console.log("\n" + pass + " passed, " + fail + " failed");
    if (fail > 0) process.exit(1);
}

void main();
