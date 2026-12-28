/**
 * Checks for local long-term memory, profile, and their per-turn injection.
 *
 * Run with: pnpm --filter @kn/core check:agent-memory
 */
import { LocalAgentMemory } from "./local-agent-memory";
import { LocalAgentSessions } from "./local-agent-sessions";
import { LocalAgentState } from "./local-agent-state";
import { LocalProfileExtractor, parseProfileDrafts } from "./local-profile-extractor";
import type { AgentLlmClient } from "@kn/common";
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

    console.log("\nExtracted profile");
    const parsed = parseProfileDrafts(
        "```json\n" +
        JSON.stringify({
            traits: [
                { dimension: "occupation", value: "前端工程师", confidence: 80, evidence: "我是一名前端工程师" },
                { dimension: "gender", value: "女", confidence: 90, evidence: "性别女" },
                { dimension: "expertise", value: "TypeScript", confidence: 60, evidence: "" },
                { dimension: "tech_stack", value: "React", confidence: "75", evidence: "平时使用 React" },
                { dimension: "industry", value: "互联网", confidence: 50, evidence: "我在互联网行业" },
                { dimension: "content_topic", value: "女性成长", confidence: 50, evidence: "关注女性成长主题" },
            ],
        }) + "\n```",
    );
    check(
        "the extractor keeps only allowlisted, evidenced, low-sensitivity drafts",
        parsed.length === 3 &&
            parsed.some((d) => d.dimension === "occupation" && d.confidence === 80) &&
            parsed.some((d) => d.dimension === "tech_stack" && d.confidence === 75) &&
            parsed.some((d) => d.dimension === "industry"),
        parsed,
    );
    check(
        "sensitive values and unknown dimensions are dropped",
        !parsed.some((d) => d.dimension === "gender" || d.dimension === "content_topic") &&
            !parsed.some((d) => d.value.includes("女性")),
        parsed,
    );
    const redacted = parseProfileDrafts(
        JSON.stringify({
            traits: [
                {
                    dimension: "expertise",
                    value: "TypeScript",
                    confidence: 80,
                    evidence: "我的 key 是 sk-abcdefghijklmnopqrstuvwxyz123456 请记住",
                },
            ],
        }),
    );
    check(
        "credential-looking evidence is redacted and capped before storage",
        redacted.length === 1 &&
            !redacted[0].evidence.includes("sk-") &&
            redacted[0].evidence.includes("[已脱敏]") &&
            redacted[0].evidence.length <= 50,
        redacted,
    );
    await memory.setProfileExtractionCount("watermark-test", 10);
    await memory.advanceProfileExtractionCount("watermark-test", 4);
    check("the extraction watermark never moves backwards",
        (await memory.getProfileExtractionCount("watermark-test")) === 10);
    await memory.clearProfileExtractionCount("watermark-test");
    check("clearing a transcript resets its extraction watermark",
        (await memory.getProfileExtractionCount("watermark-test")) === 0);

    let extractionCalls = 0;
    const extractionLlm = {
        async *stream() {
            extractionCalls += 1;
            yield {
                type: "text.delta" as const,
                content: JSON.stringify({
                    traits: [
                        { dimension: "occupation", value: "软件工程师", confidence: 70, evidence: "我做软件开发" },
                        { dimension: "tech_stack", value: "TypeScript", confidence: 80, evidence: "平时用 TypeScript" },
                    ],
                }),
            };
        },
    } as unknown as AgentLlmClient;

    const extractionStorage = new MemoryStorage();
    const extractionMemory = new LocalAgentMemory(extractionStorage as unknown as StorageService, { now });
    const extractor = new LocalProfileExtractor(extractionMemory, extractionLlm, { minNewMessages: 1 });
    const extractionMessages = [
        { role: "user" as const, content: "我是一名软件工程师，平时写 TypeScript" },
        { role: "assistant" as const, content: "好的，需要我帮你做什么？" },
    ];
    const noConsent = await extractor.maybeExtract("profile-session", extractionMessages);
    check(
        "extraction requires profile consent and does not call the model",
        !noConsent.ok && noConsent.skipped === "consent" && extractionCalls === 0,
        noConsent,
    );
    await extractionMemory.setProfileConsent(true);
    const extracted = await extractor.maybeExtract("profile-session", extractionMessages);
    const extractedProfile = await extractionMemory.getProfile();
    check(
        "a complete turn yields inferred traits with evidence",
        extracted.ok &&
            extracted.drafts === 2 &&
            extractedProfile.traits.length === 2 &&
            extractedProfile.traits.every((trait) => trait.source === "inferred" && !trait.locked && trait.evidenceCount === 1),
        { extracted, traits: extractedProfile.traits },
    );
    const firstInferred = extractedProfile.traits.find((trait) => trait.dimension === "occupation");
    check(
        "extracted traits keep their supporting excerpt",
        Boolean(firstInferred) &&
            (await extractionMemory.listProfileEvidence(firstInferred!.traitId)).length === 1,
    );
    const skipped = await extractor.maybeExtract("profile-session", extractionMessages);
    check(
        "the same turns are not extracted twice",
        !skipped.ok && skipped.skipped === "not-enough-new" && extractionCalls === 1,
        { skipped, extractionCalls },
    );

    const lockedMemory = new LocalAgentMemory(new MemoryStorage() as unknown as StorageService, { now });
    await lockedMemory.setProfileConsent(true);
    await lockedMemory.addProfileTrait("occupation", "后端工程师");
    let lockedCalls = 0;
    const lockedLlm = {
        async *stream() {
            lockedCalls += 1;
            yield {
                type: "text.delta" as const,
                content: JSON.stringify({
                    traits: [
                        { dimension: "occupation", value: "后端工程师", confidence: 40, evidence: "做后端开发" },
                    ],
                }),
            };
        },
    } as unknown as AgentLlmClient;
    const lockedExtractor = new LocalProfileExtractor(lockedMemory, lockedLlm, { minNewMessages: 1 });
    const lockedResult = await lockedExtractor.maybeExtract("locked-session", extractionMessages);
    const lockedProfile = await lockedMemory.getProfile();
    check(
        "a user-owned trait is never overwritten by extraction",
        lockedResult.ok &&
            lockedCalls === 1 &&
            lockedProfile.traits.length === 1 &&
            lockedProfile.traits[0].source === "user" &&
            lockedProfile.traits[0].locked &&
            lockedProfile.traits[0].confidence === 100,
        { lockedResult, traits: lockedProfile.traits },
    );

    await extractionMemory.deleteProfileTrait(firstInferred!.traitId);
    let suppressedCalls = 0;
    const suppressedLlm = {
        async *stream() {
            suppressedCalls += 1;
            yield {
                type: "text.delta" as const,
                content: JSON.stringify({
                    traits: [
                        { dimension: "occupation", value: "软件工程师", confidence: 70, evidence: "我做软件开发" },
                    ],
                }),
            };
        },
    } as unknown as AgentLlmClient;
    const suppressedExtractor = new LocalProfileExtractor(extractionMemory, suppressedLlm, { minNewMessages: 1 });
    await suppressedExtractor.maybeExtract("suppressed-session", extractionMessages);
    const afterSuppressed = await extractionMemory.getProfile();
    check(
        "a deleted trait is tombstoned and not re-extracted",
        suppressedCalls === 1 &&
            !afterSuppressed.traits.some(
                (trait) => trait.dimension === "occupation" && trait.value === "软件工程师",
            ),
        afterSuppressed.traits,
    );
    await extractionMemory.addProfileTrait("occupation", "软件工程师");
    const reAdded = await extractionMemory.getProfile();
    check(
        "a user can deliberately re-add a tombstoned value",
        reAdded.traits.some(
            (trait) => trait.dimension === "occupation" && trait.value === "软件工程师" && trait.locked,
        ),
        reAdded.traits,
    );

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
