/**
 * Checks for local rolling conversation memory: thresholding, persistence,
 * per-turn context injection, rolling updates and transcript cleanup.
 *
 * Run with: `pnpm --filter @kn/core check:agent-summary`
 */
import { LocalAgentSessions } from "./local-agent-sessions";
import { LocalThreadSummarizer } from "./local-thread-summary";
import type { AgentLlmClient, LlmStreamRequest, StorageService } from "@kn/common";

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

const messages = [
    { role: "user" as const, content: "我想做一个本地笔记应用" },
    { role: "assistant" as const, content: "好的，先明确需求。" },
    { role: "user" as const, content: "需要离线可用" },
    { role: "assistant" as const, content: "可以存在 SQLite。" },
    { role: "user" as const, content: "先做页面和搜索" },
    { role: "assistant" as const, content: "已完成页面和搜索设计。" },
];

async function main(): Promise<void> {
    const storage = new MemoryStorage() as unknown as StorageService;
    const sessions = new LocalAgentSessions(storage);
    const requests: LlmStreamRequest[] = [];
    let calls = 0;
    const llm: AgentLlmClient = {
        async *stream(request) {
            requests.push(request);
            calls += 1;
            yield { type: "start", requestId: "summary", model: "fake" };
            yield { type: "text.delta", content: calls === 1 ? "首次摘要" : "滚动摘要" };
            yield { type: "finish", reason: "stop" };
        },
    };
    const summarizer = new LocalThreadSummarizer(sessions, llm, { minNewMessages: 6 });

    await sessions.prepareHistory("short", messages.slice(0, 2));
    const tooShort = await summarizer.maybeSummarize("short");
    check(
        "a short conversation is not summarized",
        !tooShort.ok && tooShort.skipped === "too-short" && calls === 0,
        tooShort,
    );

    await sessions.prepareHistory("s1", messages);
    const first = await summarizer.maybeSummarize("s1");
    const stored = await sessions.getThreadSummary("s1");
    check(
        "the first summary is generated and stored after the threshold",
        first.ok && first.summary === "首次摘要" && calls === 1 && stored?.summary === "首次摘要"
            && stored.messageCount === 6,
        { first, stored, calls },
    );
    check(
        "the summary request uses the direct model client with a side-channel purpose",
        requests[0]?.meta?.purpose === "other" && requests[0]?.messages[0]?.role === "system",
        requests[0],
    );

    const unchanged = await summarizer.maybeSummarize("s1");
    check(
        "unchanged history is not summarized twice",
        !unchanged.ok && unchanged.skipped === "not-enough-new" && calls === 1,
        { unchanged, calls },
    );

    const history = await sessions.prepareHistory("s1", [{ role: "user", content: "下一步做什么？" }]);
    check(
        "the stored summary is injected into the next run's per-turn context",
        history.some((message) => message.name === "__context__"
            && message.content?.includes("【本次会话的近期进展（会话记忆）】")
            && message.content?.includes("首次摘要")),
        history.filter((message) => message.name === "__context__"),
    );

    const rollingSummarizer = new LocalThreadSummarizer(sessions, llm, { minNewMessages: 1 });
    const rolling = await rollingSummarizer.maybeSummarize("s1");
    const rollingRequest = requests[1];
    const rollingUser = rollingRequest?.messages.find((message) => message.role === "user")?.content ?? "";
    check(
        "a rolling update merges the previous summary with the new turn",
        rolling.ok && rolling.summary === "滚动摘要" && calls === 2
            && rollingUser.includes("【已有摘要】") && rollingUser.includes("首次摘要"),
        { rolling, calls, rollingUser },
    );

    await sessions.clearChatSessionTranscript("s1");
    check(
        "clearing a transcript drops its summary too",
        (await sessions.getThreadSummary("s1")) === null,
    );

    await sessions.prepareHistory("subagent", messages);
    await sessions.markChildSession("subagent", { parentSessionId: "parent" });
    const subagent = await summarizer.maybeSummarize("subagent");
    check(
        "a delegated subagent session is not summarized",
        !subagent.ok && subagent.skipped === "subagent",
        subagent,
    );

    console.log("\n" + pass + " passed, " + fail + " failed");
    if (fail > 0) process.exit(1);
}

main().catch((error) => {
    console.error(error);
    process.exit(1);
});
