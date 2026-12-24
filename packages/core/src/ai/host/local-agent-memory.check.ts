/**
 * Checks for local long-term memory, profile, and their per-turn injection.
 *
 * Run with: pnpm --filter @kn/core check:agent-memory
 */
import { LocalAgentMemory } from "./local-agent-memory";
import { LocalAgentSessions } from "./local-agent-sessions";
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
    const memory = new LocalAgentMemory(storage as unknown as StorageService, { now });

    console.log("\nMemory CRUD and filtering");
    const userItem = await memory.createMemory({
        content: "用户偏好中文回复",
        type: "preference",
        importance: 80,
        tags: ["语言"],
        scope: "user",
    });
    await memory.createMemory({
        content: "空间 A 的目标：发布 SDK",
        type: "fact",
        importance: 60,
        scope: "space",
        spaceId: "s1",
    });
    await memory.createMemory({
        content: "页面 P1 记录了 API 设计",
        type: "note",
        importance: 70,
        scope: "page",
        spaceId: "s1",
        pageId: "p1",
    });
    await memory.createMemory({
        content: "另一个空间不应该出现",
        type: "fact",
        importance: 90,
        scope: "space",
        spaceId: "s2",
    });
    const all = await memory.listMemoryPage({ scope: "*" });
    check("all scopes are listed", all.total === 4 && all.count === 4, all);
    check("the user scope is resolvable", userItem.scope === "u:local", userItem.scope);
    const userOnly = await memory.listMemoryPage({ scope: "user" });
    check("a scope filter narrows the result", userOnly.total === 1 && userOnly.items[0].memoryId === userItem.memoryId, userOnly);
    const typeOnly = await memory.listMemoryPage({ scope: "*", type: "preference" });
    check("a type filter narrows the result", typeOnly.total === 1 && typeOnly.items[0].type === "preference", typeOnly);
    const queried = await memory.listMemoryPage({ scope: "*", query: "API" });
    check("a keyword query finds matching memory", queried.total === 1 && queried.items[0].content.includes("API"), queried);
    const paged = await memory.listMemoryPage({ scope: "*", limit: 2, offset: 1 });
    check("paging reports the total and a page", paged.total === 4 && paged.count === 2, paged);
    let scopeError = false;
    try {
        await memory.createMemory({ content: "bad", scope: "space" });
    } catch {
        scopeError = true;
    }
    check("a space memory without spaceId is rejected", scopeError);
    await memory.deleteMemory(userItem.memoryId);
    check("deleting one memory works", (await memory.listMemoryPage({ scope: "*" })).total === 3);
    await memory.createMemory({
        content: "用户偏好中文回复",
        type: "preference",
        importance: 80,
        scope: "user",
    });

    console.log("\nProfile");
    const initial = await memory.getProfile();
    check("profile consent defaults off", initial.consent === false && initial.traits.length === 0, initial);
    check("profile dimensions keep the default dropdown", initial.dimensions.includes("occupation"), initial.dimensions);
    let consentError = false;
    try {
        await memory.addProfileTrait("occupation", "后端工程师");
    } catch {
        consentError = true;
    }
    check("adding a trait requires consent", consentError);
    await memory.setProfileConsent(true);
    const trait = await memory.addProfileTrait("occupation", "后端工程师");
    check("a user trait is created locked and active", trait.source === "user" && trait.locked && trait.confidence === 100, trait);
    const updatedTrait = await memory.updateProfileTrait(trait.traitId, "occupation", "架构师");
    check("a trait can be edited", updatedTrait.value === "架构师");
    check("evidence is empty for user-declared traits", (await memory.listProfileEvidence(trait.traitId)).length === 0);
    const profile = await memory.getProfile();
    check("the profile lists the active trait", profile.count === 1 && profile.traits[0].value === "架构师", profile);
    await memory.setProfileConsent(false);
    const purged = await memory.getProfile();
    check("opting out purges derived data", purged.consent === false && purged.traits.length === 0, purged);

    console.log("\nPer-turn injection");
    await memory.setProfileConsent(true);
    await memory.addProfileTrait("occupation", "后端工程师");
    const injection = await memory.buildInjection({ spaceId: "s1", pageId: "p1" });
    check(
        "user, space and page memories are injected",
        ["用户偏好中文回复", "空间 A 的目标：发布 SDK", "页面 P1 记录了 API 设计"].every((text) =>
            injection.memoryLines.some((line) => line.includes(text)),
        ),
        injection.memoryLines,
    );
    check("another space's memory is not injected", !injection.memoryLines.some((line) => line.includes("另一个空间")));
    check("memory lines keep the server's format", injection.memoryLines.some((line) => line === "[preference] 用户偏好中文回复 (重要性 80)"), injection.memoryLines);
    check(
        "the profile line is injected only after consent",
        injection.profileLines.some((line) => line === "职业: 后端工程师 (100)"),
        injection.profileLines,
    );
    await memory.setProfileConsent(false);
    const noProfile = await memory.buildInjection({ spaceId: "s1", pageId: "p1" });
    check("consent off removes profile lines", noProfile.profileLines.length === 0);

    console.log("\nRun integration");
    await memory.setProfileConsent(true);
    await memory.addProfileTrait("occupation", "后端工程师");
    const sessions = new LocalAgentSessions(storage as unknown as StorageService, { now });
    const state = new LocalAgentState(storage as unknown as StorageService, { now, sessions, memory });
    const run = await state.createRun({
        clientRequestId: "req-memory-1",
        conversationId: "chat-memory",
        host: "client",
        mode: "execute",
        messages: [{ role: "user", content: "hello" }],
        spaceId: "s1",
        pageId: "p1",
    } as any);
    const claim = await state.claimRun(run.runId, { hostId: "h" } as any);
    const context = claim.envelope.messages.find((message) => message.name === "__context__");
    check(
        "createRun injects user memory and profile context",
        Boolean(context?.content?.includes("【关于用户的长期记忆】")) &&
            Boolean(context?.content?.includes("【用户画像（低敏感，仅供参考）】")),
        context,
    );
    const childRun = await state.createRun({
        clientRequestId: "req-memory-child",
        conversationId: "chat-memory-child",
        host: "client",
        mode: "execute",
        parentRunId: run.runId,
        messages: [{ role: "user", content: "child task" }],
    } as any);
    const childClaim = await state.claimRun(childRun.runId, { hostId: "h" } as any);
    check(
        "a delegated child run does not get root memory context",
        !childClaim.envelope.messages.some((message) => message.content?.includes("【关于用户的长期记忆】")),
    );

    console.log("\n" + pass + " passed, " + fail + " failed");
    if (fail > 0) process.exit(1);
}

void main();
