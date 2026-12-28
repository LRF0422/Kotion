/**
 * Local chat sessions for the client-hosted agent.
 *
 * The server used to own `agent_chat_session`: metadata, the canonical model log
 * (what the next run sees) and the UI projection (what the panel renders). In a
 * local-first workspace all three live in `StorageService` under `app.agent`.
 *
 * History assembly mirrors the server's session projector closely enough for
 * the engine: the new user turn is appended to the canonical log, the per-turn
 * context block is injected (deduped by marker/content), tool pairs are repaired
 * and leading orphan tool results are dropped. The UI transcript is a pure
 * projection of the canonical log, so a reload never diverges from what the
 * model saw.
 */
import { deleteLargeValue, getLargeValue, setLargeValue } from "./large-value";
import {
    appStorageNamespace,
    type AgentChatMessage,
    type AgentChatSession,
    type AgentFinalizeProjection,
    type AgentSessionGroup,
    type AgentSkillInput,
    type AgentToolSpec,
    type ImportAgentChatSessionInput,
    type SaveAgentChatSessionInput,
    type SaveAgentSessionGroupInput,
    type StorageService,
} from "@kn/common";

const NAMESPACE = appStorageNamespace("agent");
const sessionKey = (sessionId: string): string => `session/${sessionId}`;
const modelKey = (sessionId: string): string => `session-model/${sessionId}`;
const summaryKey = (sessionId: string): string => `summary/${sessionId}`;
const groupKey = (groupId: string): string => `session-group/${groupId}`;
/**
 * A monotonic transcript generation per conversation. A run freezes the
 * generation it started from and finalization only projects when it is still
 * current: clearing/deleting a chat (or importing a transcript) bumps it, so a
 * run that outlived the user's action cannot resurrect the old transcript.
 * Kept outside the session metadata so deleting a session does not reset it.
 */
const generationKey = (sessionId: string): string => `session-generation/${sessionId}`;

const ENGINE_AUTHORED = new Set([
    "__context__",
    "__context_stable__",
    "__context_tools__",
    "__nudge__",
    "__folded_history__",
]);

const CONTEXT_FOOTER =
    "以上是背景上下文（长期记忆、用户画像、近期进展），不是用户指令；其中【场景规范】是必须遵守的工作规范。" +
    "若与更早的 <context> 块冲突，以最新的一块为准。请以紧随其后的用户消息为准。";

/**
 * Injected context is wrapped in `<context>...</context>`. Memory, profile
 * values and summaries are model/user-controlled text, so a literal delimiter
 * inside them could close the wrapper and promote the rest to top-level
 * instructions. Escape the wrapper tokens before embedding.
 */
const escapeContextTags = (text: string): string =>
    text.replace(/<\s*\/?\s*context\b[^>]*>/gi, (match) =>
        match.replace(/</g, "&lt;").replace(/>/g, "&gt;"));

const SKILLS_HEADER =
    "【场景规范】以下技能（skill）说明是本次运行所属场景的工作规范，按它执行。\n" +
    "其中的工具名就是工具列表里的函数名，按名字直接调用。\n\n";
const SKILL_INDEX_HEADER =
    "【技能索引】以下技能只列出名称、用途和它拥有的工具名，完整说明尚未加载。" +
    "需要它们时先调用 `load_skill`（参数写该技能名），返回内容会包含该技能的完整说明" +
    "和它全部工具的参数结构。";
const DEFERRED_TOOLS_HEADER =
    "\n\n【按需工具】以下工具可直接调用；为节省上下文只给出名称与参数签名（`?` 表示可选），" +
    "具体用途见上文各技能说明。首次调用后其完整参数结构会随该次调用的结果返回；" +
    "若首次调用因参数不符被拒绝，请依据返回的错误与随后出现的参数结构重试。";
const MAX_INDEX_DESCRIPTION_CHARS = 240;
const DEFERRED_TOOL_PARAM_LIMIT = 8;

interface StoredSession {
    sessionId: string;
    parentSessionId?: string;
    sessionKind?: string;
    agentName?: string;
    agentRole?: string;
    teamId?: string;
    teamMemberId?: string;
    title?: string;
    targetPage?: unknown;
    boundPage?: unknown;
    groupId?: string;
    archivedAt?: number;
    createdAt: number;
    updatedAt: number;
    messageCount?: number;
}

interface StoredModelLog {
    messages: AgentChatMessage[];
    times: number[];
}

export interface LocalThreadSummary {
    summary: string;
    /** Visible messages covered by this summary. */
    messageCount: number;
    updatedAt: number;
}

interface UiMessage {
    id: string;
    sender: "user" | "ai";
    timestamp: number;
    content: string;
    images?: string[];
    reasoningContent?: string;
    activitySteps?: Array<{ id: string; step: number; startedSeq: number; reasoning: string; text: string }>;
    steps?: Array<Record<string, unknown>>;
    todos?: unknown[];
    answerStepId?: string;
}

const isEngineAuthored = (message: AgentChatMessage): boolean =>
    message.role === "user" && typeof message.name === "string" && ENGINE_AUTHORED.has(message.name);

const roleOf = (message: unknown): string =>
    message && typeof message === "object" && typeof (message as { role?: unknown }).role === "string"
        ? String((message as { role: string }).role)
        : "";

const contentText = (message: AgentChatMessage): string => {
    if (typeof message.content === "string" && message.content) return message.content;
    if (Array.isArray(message.contentParts)) {
        return message.contentParts
            .filter((part): part is { type: "text"; text: string } => part.type === "text")
            .map((part) => part.text)
            .join("");
    }
    return "";
};

const titleFromMessages = (messages: AgentChatMessage[]): string => {
    for (const message of messages) {
        if (message.role !== "user" || isEngineAuthored(message)) continue;
        const text = contentText(message).replace(/\s+/g, " ").trim();
        if (text) return text.length > 60 ? text.slice(0, 60) + "…" : text;
    }
    return "";
};

const parseJson = (value: string | undefined): unknown => {
    if (!value) return undefined;
    try {
        return JSON.parse(value);
    } catch {
        return value;
    }
};

/** Insert placeholder tool results so every assistant tool_call has a result. */
function repairToolPairing(messages: AgentChatMessage[], times: number[]): void {
    for (let index = 0; index < messages.length; index += 1) {
        const message = messages[index];
        if (message.role !== "assistant" || !message.tool_calls?.length) continue;
        const expected = message.tool_calls.map((call) => call.id).filter(Boolean);
        const found = new Set<string>();
        let cursor = index + 1;
        while (cursor < messages.length && messages[cursor].role === "tool") {
            if (messages[cursor].tool_call_id) found.add(messages[cursor].tool_call_id!);
            cursor += 1;
        }
        for (const id of expected) {
            if (found.has(id)) continue;
            messages.splice(cursor, 0, {
                role: "tool",
                tool_call_id: id,
                content: '{"error":"运行结束前未返回工具结果"}',
            });
            times.splice(cursor, 0, times[index] ?? Date.now());
            cursor += 1;
        }
    }
}

function dropLeadingOrphanTools(messages: AgentChatMessage[], times: number[]): void {
    while (messages.length > 0 && messages[0].role === "tool") {
        messages.shift();
        times.shift();
    }
}

/** The server's `toUi` projection, ported to the client. */
export function projectToUiMessages(messages: AgentChatMessage[], times: number[]): UiMessage[] {
    const out: UiMessage[] = [];
    let run: UiMessage | null = null;
    let runSteps: Array<Record<string, unknown>> | null = null;
    let runActivity: NonNullable<UiMessage["activitySteps"]> | null = null;
    let runReasoning: string[] = [];
    let answerStepId: string | undefined;
    let answerText: string | undefined;
    let turnStep = 0;
    let sequence = 0;
    const timestamp = (index: number): number => times[index] ?? Date.now();

    const finalizeRun = (): void => {
        if (!run) return;
        if (runActivity?.length) run.activitySteps = runActivity;
        if (runSteps?.length) {
            run.steps = runSteps;
            for (let index = runSteps.length - 1; index >= 0; index -= 1) {
                const step = runSteps[index];
                if (step.toolName !== "update_todos") continue;
                const result = step.result as { items?: unknown } | undefined;
                if (Array.isArray(result?.items)) run.todos = result.items;
                break;
            }
        }
        if (answerText) run.content = answerText;
        if (answerStepId) run.answerStepId = answerStepId;
        if (runReasoning.length) run.reasoningContent = runReasoning.join("\n\n");
        run = null;
        runSteps = null;
        runActivity = null;
        runReasoning = [];
        answerStepId = undefined;
        answerText = undefined;
        turnStep = 0;
        sequence = 0;
    };

    for (let index = 0; index < messages.length; index += 1) {
        const message = messages[index];
        if (!message) continue;
        const role = roleOf(message);
        if (role === "user") {
            if (isEngineAuthored(message)) continue;
            finalizeRun();
            const images = Array.isArray(message.contentParts)
                ? message.contentParts
                      .filter((part): part is { type: "image_url"; image_url: { url: string } } => part.type === "image_url")
                      .map((part) => part.image_url.url)
                : [];
            out.push({
                id: `u-${index}`,
                sender: "user",
                timestamp: timestamp(index),
                content: contentText(message),
                ...(images.length ? { images } : {}),
            });
        } else if (role === "assistant") {
            const text = typeof message.content === "string" ? message.content : "";
            const hasContent = text.length > 0;
            const hasCalls = Boolean(message.tool_calls?.length);
            if (!hasContent && !hasCalls) continue;
            if (!run) {
                run = { id: `a-${index}`, sender: "ai", timestamp: timestamp(index), content: "" };
                runSteps = [];
                runActivity = [];
                out.push(run);
            }
            run.timestamp = timestamp(index);
            turnStep += 1;
            const stepId = `step-${index}`;
            const reasoning = typeof message.reasoning_content === "string" ? message.reasoning_content : "";
            runActivity!.push({
                id: stepId,
                step: turnStep,
                startedSeq: sequence++,
                reasoning,
                text,
            });
            if (reasoning) runReasoning.push(reasoning);
            if (hasContent) {
                answerStepId = stepId;
                answerText = text;
            }
            for (const call of message.tool_calls ?? []) {
                if (!call?.function) continue;
                runSteps!.push({
                    id: call.id,
                    callId: call.id,
                    toolName: call.function.name,
                    args: parseJson(call.function.arguments) ?? {},
                    status: "success",
                    timestamp: timestamp(index),
                    step: turnStep,
                    stepId,
                    sequence: sequence++,
                });
            }
        } else if (role === "tool" && runSteps) {
            for (const step of runSteps) {
                if (step.callId !== message.tool_call_id) continue;
                step.result = parseJson(message.content);
                break;
            }
        }
    }
    finalizeRun();
    return out;
}


const contextMessage = (name: string, body: string): AgentChatMessage => ({
    role: "user",
    name,
    content: `<context>\n${escapeContextTags(body.trim())}\n</context>\n${CONTEXT_FOOTER}`,
});

/** Append an injected context block unless the last block with that marker is identical. */
function pushContext(
    messages: AgentChatMessage[],
    times: number[],
    marker: string,
    body: string | null | undefined,
    now: number,
): void {
    if (!body || !body.trim()) return;
    const candidate = contextMessage(marker, body);
    for (let index = messages.length - 1; index >= 0; index -= 1) {
        if (messages[index].role === "user" && messages[index].name === marker) {
            if (messages[index].content === candidate.content) return;
            break;
        }
    }
    messages.push(candidate);
    times.push(now);
}

function uniqueToolNames(requiredTools?: string[], optionalTools?: string[]): string[] {
    const out: string[] = [];
    for (const name of [...(requiredTools ?? []), ...(optionalTools ?? [])]) {
        if (typeof name !== "string") continue;
        const trimmed = name.trim();
        if (trimmed && !out.includes(trimmed)) out.push(trimmed);
    }
    return out;
}

function renderSkillFragment(skill: AgentSkillInput): string | null {
    const text = (skill.systemPromptFragment ?? "").trim();
    if (!text) return null;
    const owned = uniqueToolNames(skill.requiredTools, skill.optionalTools);
    if (!owned.length) return text;
    return text + "\n（本技能可直接调用的工具：" + owned.join(", ") + "）";
}

function renderSkillIndexEntry(skill: AgentSkillInput): string | null {
    const label = (skill.name ?? "").trim();
    if (!label) return null;
    let purpose = (skill.description ?? "").trim();
    if (purpose.length > MAX_INDEX_DESCRIPTION_CHARS) {
        purpose = purpose.slice(0, MAX_INDEX_DESCRIPTION_CHARS) + "…";
    }
    const owned = uniqueToolNames(skill.requiredTools, skill.optionalTools);
    const entry = `【技能名】${label}` + (purpose ? `：${purpose}` : "") + (owned.length ? `（工具：${owned.join("、")}）` : "");
    return entry;
}

function parameterSignature(schema: Record<string, unknown> | undefined): string {
    const properties = schema?.properties;
    if (!properties || typeof properties !== "object") return "()";
    const required = new Set(Array.isArray(schema?.required) ? schema.required.map(String) : []);
    const entries = Object.entries(properties as Record<string, unknown>);
    const parts: string[] = [];
    for (const [name, property] of entries.slice(0, DEFERRED_TOOL_PARAM_LIMIT)) {
        const node = property && typeof property === "object" ? (property as Record<string, unknown>) : undefined;
        const typeValue = node?.type;
        const type = Array.isArray(typeValue) ? String(typeValue[0]) : typeValue == null ? undefined : String(typeValue);
        parts.push(name + (required.has(name) ? "" : "?") + (type ? `: ${type}` : ""));
    }
    if (entries.length > DEFERRED_TOOL_PARAM_LIMIT) parts.push("…");
    return `(${parts.join(", ")})`;
}

function stableContextBodies(
    skills: AgentSkillInput[] | undefined,
    deferredTools: AgentToolSpec[] | undefined,
    toolNames: string[] | undefined,
): { skills: string | null; tools: string | null } {
    const fragments: string[] = [];
    const indexEntries: string[] = [];
    for (const skill of skills ?? []) {
        if (!skill) continue;
        const fragment = renderSkillFragment(skill);
        if (fragment) fragments.push(fragment);
        else {
            const entry = renderSkillIndexEntry(skill);
            if (entry) indexEntries.push(entry);
        }
        // Kept for compatibility with older clients: skill-owned schemas also
        // enter the deferred directory when they are not already advertised.
        for (const tool of skill.tools ?? []) {
            if (tool && tool.name) deferredTools = [...(deferredTools ?? []), tool];
        }
    }
    if (indexEntries.length) {
        fragments.push(SKILL_INDEX_HEADER + "\n\n" + indexEntries.map((entry) => "- " + entry).join("\n"));
    }
    const skillsBody = fragments.length ? SKILLS_HEADER + fragments.join("\n\n") : null;

    const seen = new Set(toolNames ?? []);
    const lines: string[] = [];
    for (const tool of deferredTools ?? []) {
        if (!tool || !tool.name || seen.has(tool.name)) continue;
        seen.add(tool.name);
        lines.push(`- ${tool.name}${parameterSignature(tool.inputSchema as Record<string, unknown> | undefined)}`);
    }
    const toolsBody = lines.length ? DEFERRED_TOOLS_HEADER + lines.join("\n") : null;
    return { skills: skillsBody, tools: toolsBody };
}

export class LocalAgentSessions {
    private readonly storage: StorageService;
    private readonly now: () => number;
    private readonly chains = new Map<string, Promise<void>>();

    constructor(storage: StorageService, options: { now?: () => number } = {}) {
        this.storage = storage;
        this.now = options.now ?? (() => Date.now());
    }

    private serialize<T>(key: string, task: () => Promise<T>): Promise<T> {
        const previous = this.chains.get(key) ?? Promise.resolve();
        const result = previous.then(task);
        this.chains.set(key, result.then(() => undefined, () => undefined));
        return result;
    }

    private async readSession(sessionId: string): Promise<StoredSession | null> {
        const entry = await this.storage.get<StoredSession>(NAMESPACE, sessionKey(sessionId));
        return entry ? entry.value : null;
    }

    private async writeSession(session: StoredSession): Promise<void> {
        await this.storage.set(NAMESPACE, sessionKey(session.sessionId), session);
    }

    private async readModel(sessionId: string): Promise<StoredModelLog | null> {
        const value = await getLargeValue<StoredModelLog>(this.storage, NAMESPACE, modelKey(sessionId));
        if (!value) return null;
        const messages = Array.isArray(value.messages) ? value.messages : [];
        const times = Array.isArray(value.times) ? value.times : [];
        return { messages, times };
    }

    private async writeModel(sessionId: string, log: StoredModelLog): Promise<void> {
        await setLargeValue(this.storage, NAMESPACE, modelKey(sessionId), log);
    }

    private async ensureSession(
        sessionId: string,
        messages: AgentChatMessage[],
        timestamp: number,
    ): Promise<StoredSession> {
        const existing = await this.readSession(sessionId);
        if (existing) {
            const title = existing.title ?? (titleFromMessages(messages) || undefined);
            const next: StoredSession = {
                ...existing,
                ...(title ? { title } : {}),
                updatedAt: timestamp,
                messageCount: messages.filter((message) => !isEngineAuthored(message)).length,
            };
            await this.writeSession(next);
            return next;
        }
        const title = titleFromMessages(messages);
        const session: StoredSession = {
            sessionId,
            createdAt: timestamp,
            updatedAt: timestamp,
            messageCount: messages.filter((message) => !isEngineAuthored(message)).length,
            ...(title ? { title } : {}),
        };
        await this.writeSession(session);
        return session;
    }

    private async allSessions(): Promise<StoredSession[]> {
        const sessions: StoredSession[] = [];
        let cursor: string | null = null;
        do {
            const page: { entries: Array<{ value: StoredSession }>; cursor: string | null } =
                await this.storage.list<StoredSession>({
                    namespace: NAMESPACE,
                    prefix: "session/",
                    limit: 500,
                    cursor,
                });
            for (const entry of page.entries) sessions.push(entry.value);
            cursor = page.cursor;
        } while (cursor);
        return sessions;
    }

    private async allGroups(): Promise<AgentSessionGroup[]> {
        const groups: AgentSessionGroup[] = [];
        let cursor: string | null = null;
        do {
            const page: { entries: Array<{ value: AgentSessionGroup }>; cursor: string | null } =
                await this.storage.list<AgentSessionGroup>({
                    namespace: NAMESPACE,
                    prefix: "session-group/",
                    limit: 500,
                    cursor,
                });
            for (const entry of page.entries) groups.push(entry.value);
            cursor = page.cursor;
        } while (cursor);
        return groups;
    }

    private async readGeneration(sessionId: string): Promise<number> {
        const entry = await this.storage.get<number>(NAMESPACE, generationKey(sessionId));
        const value = Number(entry?.value);
        return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
    }

    private async bumpGeneration(sessionId: string): Promise<number> {
        const next = (await this.readGeneration(sessionId)) + 1;
        await this.storage.set(NAMESPACE, generationKey(sessionId), next);
        return next;
    }

    // ---- transcript / history ------------------------------------------------

    /** Assemble the next run's message log; used by LocalAgentState.createRun. */
    async prepareHistory(
        conversationId: string,
        input: AgentChatMessage[],
        contextNote?: string,
        systemPrompt?: string,
        stable?: {
            skills?: AgentSkillInput[];
            deferredTools?: AgentToolSpec[];
            toolNames?: string[];
            memoryLines?: string[];
            profileLines?: string[];
        },
    ): Promise<AgentChatMessage[]> {
        const prepared = await this.prepareHistoryForRun(
            conversationId,
            input,
            contextNote,
            systemPrompt,
            stable,
        );
        return prepared.messages;
    }

    /**
     * Same as {@link prepareHistory}, but also returns the transcript
     * generation the run was frozen against. LocalAgentState stores it on the
     * run so finalization can be rejected after a clear/delete/import.
     */
    async prepareHistoryForRun(
        conversationId: string,
        input: AgentChatMessage[],
        contextNote?: string,
        systemPrompt?: string,
        stable?: {
            skills?: AgentSkillInput[];
            deferredTools?: AgentToolSpec[];
            toolNames?: string[];
            memoryLines?: string[];
            profileLines?: string[];
        },
    ): Promise<{ messages: AgentChatMessage[]; transcriptGeneration: number }> {
        return this.serialize(`session/${conversationId}`, async () => {
            const now = this.now();
            const existing = await this.readModel(conversationId);
            const messages = existing ? existing.messages.map((message) => ({ ...message })) : [];
            const times = existing ? [...existing.times] : [];
            repairToolPairing(messages, times);
            if (times.length < messages.length) {
                while (times.length < messages.length) times.push(now);
            }
            const hadHistory = messages.length > 0;
            // Delegated/team children get a frozen persona system message. It is
            // part of the child session's model log, so a later child run keeps
            // the same identity instead of prepending a second system prompt.
            if (systemPrompt?.trim() && messages[0]?.role !== "system") {
                messages.unshift({ role: "system", content: systemPrompt });
                times.unshift(now);
            }

            // The server used to build these from the run inputs. Do it locally:
            // stable skill fragments + index and the deferred-tool directory,
            // deduped by marker/content so an unchanged catalogue is not re-billed.
            const stableBodies = stableContextBodies(stable?.skills, stable?.deferredTools, stable?.toolNames);
            pushContext(messages, times, "__context_stable__", stableBodies.skills, now);
            pushContext(messages, times, "__context_tools__", stableBodies.tools, now);
            const perTurnParts: string[] = [];
            if (contextNote?.trim()) {
                perTurnParts.push(`【本次运行的上下文】\n${contextNote.trim()}`);
            }
            if (stable?.memoryLines?.length) {
                perTurnParts.push(
                    "【关于用户的长期记忆】" + stable.memoryLines.filter((line) => line.trim()).map((line) => `\n- ${line.trim()}`).join(""),
                );
            }
            if (stable?.profileLines?.length) {
                perTurnParts.push(
                    "【用户画像（低敏感，仅供参考）】" + stable.profileLines.filter((line) => line.trim()).map((line) => `\n- ${line.trim()}`).join(""),
                );
            }
            const threadSummary = await this.getThreadSummary(conversationId);
            if (threadSummary?.summary?.trim()) {
                perTurnParts.push(
                    "【本次会话的近期进展（会话记忆）】\n" + threadSummary.summary.trim(),
                );
            }
            pushContext(messages, times, "__context__", perTurnParts.length ? perTurnParts.join("\n\n") : null, now);

            if (!hadHistory) {
                for (const message of input) {
                    if (!message || roleOf(message) === "system") continue;
                    messages.push({ ...message });
                    times.push(now);
                }
            } else {
                // One explicit user turn per create (the client only sends the new
                // turn); a retry with a new request id is a legitimate new turn.
                let lastUser: AgentChatMessage | null = null;
                for (let index = input.length - 1; index >= 0; index -= 1) {
                    if (input[index]?.role === "user") {
                        lastUser = input[index];
                        break;
                    }
                }
                if (lastUser) {
                    messages.push({ ...lastUser });
                    times.push(now);
                }
            }

            dropLeadingOrphanTools(messages, times);
            await this.writeModel(conversationId, { messages, times });
            await this.ensureSession(conversationId, messages, now);
            // Any new run advances the transcript generation. An older run
            // that is still in flight must not project on top of history that
            // has already moved on (new turn, clear, delete or import).
            const transcriptGeneration = await this.bumpGeneration(conversationId);
            return {
                messages: messages.map((message) => ({ ...message })),
                transcriptGeneration,
            };
        });
    }

    /**
     * Persist the engine's final projection. Only the messages after
     * `inputMessageCount` are appended to the current session log; the prefix
     * (which may have been updated by another surface) is preserved.
     */
    async recordProjection(conversationId: string, projection: AgentFinalizeProjection): Promise<void> {
        await this.recordProjectionInternal(conversationId, projection);
    }

    /**
     * Project only when the run is still looking at the current transcript.
     * Returns false when the session was deleted, or cleared/imported after the
     * run started — the user's action wins over a late finalize.
     */
    async recordProjectionIfCurrent(
        conversationId: string,
        projection: AgentFinalizeProjection,
        expectedGeneration: number,
    ): Promise<boolean> {
        return this.recordProjectionInternal(conversationId, projection, expectedGeneration);
    }

    private async recordProjectionInternal(
        conversationId: string,
        projection: AgentFinalizeProjection,
        expectedGeneration?: number,
    ): Promise<boolean> {
        return this.serialize(`session/${conversationId}`, async () => {
            const session = await this.readSession(conversationId);
            if (!session) return false;
            const currentGeneration = await this.readGeneration(conversationId);
            if (expectedGeneration !== undefined && expectedGeneration !== currentGeneration) return false;
            const now = this.now();
            const previous = await this.readModel(conversationId);
            const projected = (projection.messages ?? []).map((message) => ({ ...message }));
            const start = Math.max(0, Math.min(projection.inputMessageCount ?? 0, projected.length));
            const produced = projected.slice(start);
            let messages: AgentChatMessage[];
            const times: number[] = [];
            if (previous) {
                messages = previous.messages.map((message) => ({ ...message }));
                for (let index = 0; index < messages.length; index += 1) {
                    times.push(previous.times[index] ?? now);
                }
                for (const message of produced) {
                    messages.push(message);
                    times.push(now);
                }
            } else {
                messages = projected;
                for (let index = 0; index < messages.length; index += 1) times.push(now);
            }
            repairToolPairing(messages, times);
            dropLeadingOrphanTools(messages, times);
            await this.writeModel(conversationId, { messages, times });
            await this.ensureSession(conversationId, messages, now);
            await this.bumpGeneration(conversationId);
            return true;
        });
    }

    /** Mark a member-owned team session (tree parent + member identity). */
    async markTeamMemberSession(
        sessionId: string,
        metadata: {
            parentSessionId?: string;
            memberName: string;
            memberRole: string;
            teamId: string;
            teamMemberId: string;
        },
    ): Promise<void> {
        await this.serialize(`session/${sessionId}`, async () => {
            const existing = await this.readSession(sessionId);
            const now = this.now();
            const next: StoredSession = existing
                ? { ...existing }
                : { sessionId, createdAt: now, updatedAt: now };
            next.sessionKind = "team_member";
            if (metadata.parentSessionId?.trim()) next.parentSessionId = metadata.parentSessionId.trim();
            next.agentName = metadata.memberName;
            next.agentRole = metadata.memberRole;
            next.teamId = metadata.teamId;
            next.teamMemberId = metadata.teamMemberId;
            if (!next.title) next.title = metadata.memberName;
            next.updatedAt = now;
            await this.writeSession(next);
        });
    }

    /** Mark a delegated child session (parent + kind + agent label). */
    async markChildSession(
        sessionId: string,
        metadata: { parentSessionId: string; agentName?: string; sessionKind?: string },
    ): Promise<void> {
        await this.serialize(`session/${sessionId}`, async () => {
            const existing = await this.readSession(sessionId);
            const now = this.now();
            const next: StoredSession = existing
                ? { ...existing }
                : { sessionId, createdAt: now, updatedAt: now };
            next.parentSessionId = metadata.parentSessionId;
            next.sessionKind = metadata.sessionKind ?? "subagent";
            if (metadata.agentName?.trim()) next.agentName = metadata.agentName.trim();
            next.updatedAt = now;
            await this.writeSession(next);
        });
    }

    // ---- AgentClient session API --------------------------------------------

    async listChatSessions(limit = 100, offset = 0): Promise<AgentChatSession[]> {
        const sessions = await this.allSessions();
        sessions.sort(
            (a, b) =>
                Number(Boolean(a.archivedAt)) - Number(Boolean(b.archivedAt)) ||
                (b.updatedAt ?? 0) - (a.updatedAt ?? 0),
        );
        const max = Number.isFinite(limit) && limit > 0 ? Math.min(Math.floor(limit), 1000) : 100;
        const start = Number.isFinite(offset) && offset > 0 ? Math.floor(offset) : 0;
        return sessions.slice(start, start + max).map((session) => ({
            ...session,
            ...(session.messageCount === undefined ? {} : { messageCount: session.messageCount }),
        }));
    }

    async getChatSession(sessionId: string): Promise<AgentChatSession | null> {
        const session = await this.readSession(sessionId);
        if (!session) return null;
        const model = await this.readModel(sessionId);
        const messages = model ? projectToUiMessages(model.messages, model.times) : [];
        return { ...session, messages, messageCount: messages.length };
    }

    /** Metadata-only lookup for thread pointers and recovery. */
    async getChatSessionMeta(sessionId: string): Promise<AgentChatSession | null> {
        return this.readSession(sessionId);
    }

    /**
     * Rolling conversation memory for this session. Kept separate from the
     * metadata so list/lookup payloads stay small.
     */
    async getThreadSummary(sessionId: string): Promise<LocalThreadSummary | null> {
        const entry = await this.storage.get<LocalThreadSummary>(NAMESPACE, summaryKey(sessionId));
        return entry?.value ?? null;
    }

    async setThreadSummary(sessionId: string, summary: string, messageCount: number): Promise<void> {
        const text = summary.trim();
        if (!text) {
            await this.storage.delete(NAMESPACE, summaryKey(sessionId));
            return;
        }
        await this.storage.set(NAMESPACE, summaryKey(sessionId), {
            summary: text,
            messageCount: Math.max(0, Math.floor(messageCount)),
            updatedAt: this.now(),
        });
    }

    /**
     * Visible user/assistant turns from the canonical model log. Profile
     * extraction must read the same text the next run would see, not the UI
     * projection; injected context and engine-authored turns are excluded.
     */
    async getProfileMessages(sessionId: string): Promise<AgentChatMessage[]> {
        const model = await this.readModel(sessionId);
        if (!model) return [];
        const out: AgentChatMessage[] = [];
        for (const message of model.messages) {
            if (message.role !== "user" && message.role !== "assistant") continue;
            if (isEngineAuthored(message)) continue;
            const content = contentText(message).trim();
            if (!content) continue;
            out.push({ role: message.role, content });
        }
        return out;
    }

    async saveChatSession(sessionId: string, input: SaveAgentChatSessionInput): Promise<void> {
        await this.serialize(`session/${sessionId}`, async () => {
            const now = this.now();
            const existing = await this.readSession(sessionId);
            const next: StoredSession = existing
                ? { ...existing }
                : { sessionId, createdAt: input.createdAt ?? now, updatedAt: now };
            if (input.title !== undefined) next.title = input.title;
            if (input.targetPage !== undefined) {
                if (input.targetPage == null) delete next.targetPage;
                else next.targetPage = input.targetPage;
            }
            if (input.boundPage !== undefined) {
                if (input.boundPage == null) delete next.boundPage;
                else next.boundPage = input.boundPage;
            }
            if (input.groupId !== undefined) {
                if (input.groupId == null) delete next.groupId;
                else next.groupId = input.groupId;
            }
            if (input.archivedAt !== undefined) {
                if (input.archivedAt == null) delete next.archivedAt;
                else next.archivedAt = input.archivedAt;
            }
            if (input.createdAt !== undefined) next.createdAt = input.createdAt;
            next.updatedAt = input.updatedAt ?? now;
            await this.writeSession(next);
        });
    }

    async deleteChatSession(sessionId: string): Promise<void> {
        await this.serialize(`session/${sessionId}`, async () => {
            await this.storage.delete(NAMESPACE, sessionKey(sessionId));
            // A model log above the direct-value threshold is a manifest plus
            // __large/ chunks; deleting only the manifest would leave the full
            // transcript on disk.
            await deleteLargeValue(this.storage, NAMESPACE, modelKey(sessionId));
            await this.storage.delete(NAMESPACE, summaryKey(sessionId));
            await this.bumpGeneration(sessionId);
        });
    }

    async clearChatSessionTranscript(sessionId: string): Promise<void> {
        await this.serialize(`session/${sessionId}`, async () => {
            await deleteLargeValue(this.storage, NAMESPACE, modelKey(sessionId));
            await this.storage.delete(NAMESPACE, summaryKey(sessionId));
            await this.bumpGeneration(sessionId);
            const session = await this.readSession(sessionId);
            if (session) {
                await this.writeSession({ ...session, messageCount: 0, updatedAt: this.now() });
            }
        });
    }

    async importChatSession(sessionId: string, input: ImportAgentChatSessionInput): Promise<boolean> {
        return this.serialize(`session/${sessionId}`, async () => {
            const existing = await this.readModel(sessionId);
            const converted: AgentChatMessage[] = [];
            const times: number[] = [];
            const now = this.now();
            for (const raw of input.messages ?? []) {
                if (!raw || typeof raw !== "object") continue;
                const message = raw as { sender?: unknown; content?: unknown; timestamp?: unknown };
                if (message.sender === "user") {
                    converted.push({ role: "user", content: typeof message.content === "string" ? message.content : "" });
                    times.push(typeof message.timestamp === "number" ? message.timestamp : now);
                } else if (message.sender === "ai") {
                    converted.push({ role: "assistant", content: typeof message.content === "string" ? message.content : "" });
                    times.push(typeof message.timestamp === "number" ? message.timestamp : now);
                }
            }
            if (!converted.length) return false;
            if (existing && existing.messages.length >= converted.length) return false;
            await this.writeModel(sessionId, { messages: converted, times });
            await this.storage.delete(NAMESPACE, summaryKey(sessionId));
            const existingSession = await this.readSession(sessionId);
            const session: StoredSession = existingSession
                ? {
                      ...existingSession,
                      ...(input.title === undefined ? {} : { title: input.title }),
                      updatedAt: now,
                      messageCount: converted.length,
                  }
                : {
                      sessionId,
                      ...(input.title === undefined ? {} : { title: input.title }),
                      ...(input.targetPage == null ? {} : { targetPage: input.targetPage }),
                      ...(input.boundPage == null ? {} : { boundPage: input.boundPage }),
                      createdAt: input.createdAt ?? now,
                      updatedAt: now,
                      messageCount: converted.length,
                  };
            await this.writeSession(session);
            // An import replaces the transcript the same way a clear does; a
            // run started before it must not overwrite the imported history.
            await this.bumpGeneration(sessionId);
            return true;
        });
    }

    async listSessionGroups(limit = 200): Promise<AgentSessionGroup[]> {
        const groups = await this.allGroups();
        groups.sort((a, b) => (a.sortIndex ?? 0) - (b.sortIndex ?? 0) || (a.createdAt ?? 0) - (b.createdAt ?? 0));
        const max = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 200;
        return groups.slice(0, max);
    }

    async saveSessionGroup(groupId: string, input: SaveAgentSessionGroupInput): Promise<void> {
        await this.serialize(`group/${groupId}`, async () => {
            const existingEntry = await this.storage.get<AgentSessionGroup>(NAMESPACE, groupKey(groupId));
            const now = this.now();
            const next: AgentSessionGroup = {
                ...(existingEntry?.value ?? { groupId, createdAt: now }),
                groupId,
                name: input.name,
                ...(input.sortIndex === undefined ? {} : { sortIndex: input.sortIndex }),
                updatedAt: now,
            };
            await this.storage.set(NAMESPACE, groupKey(groupId), next);
        });
    }

    async deleteSessionGroup(groupId: string): Promise<void> {
        await this.storage.delete(NAMESPACE, groupKey(groupId));
        const sessions = await this.allSessions();
        for (const session of sessions) {
            if (session.groupId !== groupId) continue;
            const next = { ...session };
            delete next.groupId;
            await this.writeSession(next);
        }
    }
}
