/**
 * Rolling conversation memory, computed locally with the same direct model
 * client as the chat. It is a session-level summary (user goal, completed
 * work, open items, constraints), not the deterministic context-compaction
 * digest used inside a single request.
 *
 * Generation is thresholded: a first summary is written once enough visible
 * turns exist, and later summaries only roll forward when enough new turns
 * arrived. The next run injects the stored summary as per-turn context.
 */
import type { AgentLlmClient } from "@kn/common";
import type { LocalAgentSessions } from "./local-agent-sessions";

const FIRST_SUMMARY_SYSTEM =
    "你负责为一段对话生成简短的会话记忆。用 1-2 句话概括：用户的目标、已完成的工作、" +
    "未完成的事项与重要约束。直接输出概括内容，不要任何前缀。";

const ROLLING_SUMMARY_SYSTEM =
    "你负责持续维护一段对话的“会话记忆”摘要。请把【最近一段对话】并入【已有摘要】，" +
    "输出更新后的完整摘要：用户目标、已完成工作、未完成事项、重要约束，共 2-4 句话。" +
    "保留仍然有效的信息，吸收新进展，删除已被推翻或已过时的内容。直接输出摘要，不要任何前缀。";

const DEFAULT_MIN_NEW_MESSAGES = 6;
const DEFAULT_TAIL_MESSAGES = 24;
const DEFAULT_MAX_TRANSCRIPT_CHARS = 12_000;
const MAX_MESSAGE_CHARS = 1200;
const DEFAULT_MAX_OUTPUT_TOKENS = 256;
const MAX_SUMMARY_CHARS = 2000;

export interface LocalThreadSummaryOptions {
    minNewMessages?: number;
    tailMessages?: number;
    maxTranscriptChars?: number;
    maxOutputTokens?: number;
}

export interface LocalThreadSummaryResult {
    ok: boolean;
    skipped?:
        | "no-session"
        | "subagent"
        | "too-short"
        | "not-enough-new"
        | "no-transcript"
        | "llm-failed"
        | "session-gone"
        | "session-changed";
    summary?: string;
    coveredMessages?: number;
}

function renderTranscript(messages: Array<{ role: string; content?: string }>, tailMessages: number, maxChars: number): string {
    const tail = messages.slice(-Math.max(1, tailMessages));
    const lines = tail
        .map((message) => {
            const content = (message.content ?? "").trim();
            if (!content) return "";
            const clipped = content.length > MAX_MESSAGE_CHARS ? content.slice(0, MAX_MESSAGE_CHARS) + "…" : content;
            return `[${message.role}] ${clipped}`;
        })
        .filter(Boolean);
    const limit = Math.max(1000, maxChars);
    const kept: string[] = [];
    let used = 0;
    for (let index = lines.length - 1; index >= 0; index -= 1) {
        const line = lines[index];
        const cost = line.length + (kept.length > 0 ? 1 : 0);
        if (kept.length > 0 && used + cost > limit) break;
        kept.unshift(line);
        used += cost;
    }
    return kept.join("\n");
}

export class LocalThreadSummarizer {
    private readonly minNewMessages: number;
    private readonly tailMessages: number;
    private readonly maxTranscriptChars: number;
    private readonly maxOutputTokens: number;
    private chains = new Map<string, Promise<void>>();

    constructor(
        private readonly sessions: LocalAgentSessions,
        private readonly llm: AgentLlmClient,
        options: LocalThreadSummaryOptions = {},
    ) {
        this.minNewMessages = Math.max(1, Math.round(options.minNewMessages ?? DEFAULT_MIN_NEW_MESSAGES));
        this.tailMessages = Math.max(2, Math.round(options.tailMessages ?? DEFAULT_TAIL_MESSAGES));
        this.maxTranscriptChars = Math.max(1000, Math.round(options.maxTranscriptChars ?? DEFAULT_MAX_TRANSCRIPT_CHARS));
        this.maxOutputTokens = Math.max(64, Math.round(options.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS));
    }

    private serialize<T>(sessionId: string, task: () => Promise<T>): Promise<T> {
        const previous = this.chains.get(sessionId) ?? Promise.resolve();
        const result = previous.then(task);
        this.chains.set(sessionId, result.then(() => undefined, () => undefined));
        return result;
    }

    async maybeSummarize(
        sessionId: string,
        options: { model?: string } = {},
    ): Promise<LocalThreadSummaryResult> {
        return this.serialize(sessionId, async () => {
            const session = await this.sessions.getChatSessionMeta(sessionId);
            if (!session) return { ok: false, skipped: "no-session" };
            if (session.sessionKind === "subagent") return { ok: false, skipped: "subagent" };

            const messages = await this.sessions.getProfileMessages(sessionId);
            const count = messages.length;
            if (count < this.minNewMessages) return { ok: false, skipped: "too-short" };

            const existing = await this.sessions.getThreadSummary(sessionId);
            if (existing && count === existing.messageCount) {
                return { ok: false, skipped: "not-enough-new" };
            }
            if (existing && count > existing.messageCount && count - existing.messageCount < this.minNewMessages) {
                return { ok: false, skipped: "not-enough-new" };
            }

            const rolling = Boolean(existing && count > existing.messageCount);
            const transcript = renderTranscript(messages, this.tailMessages, this.maxTranscriptChars);
            if (!transcript.trim()) return { ok: false, skipped: "no-transcript" };

            const userPrompt = [
                rolling && existing?.summary.trim()
                    ? `【已有摘要】\n${existing.summary.trim()}\n`
                    : "",
                `【最近一段对话】\n${transcript}`,
            ].join("");

            let text = "";
            try {
                for await (const event of this.llm.stream({
                    ...(options.model ? { model: options.model } : {}),
                    messages: [
                        { role: "system", content: rolling ? ROLLING_SUMMARY_SYSTEM : FIRST_SUMMARY_SYSTEM },
                        { role: "user", content: userPrompt },
                    ],
                    temperature: 0,
                    maxTokens: this.maxOutputTokens,
                    meta: { conversationId: sessionId, purpose: "other" },
                })) {
                    if (event.type === "text.delta") text += event.content;
                    else if (event.type === "error") return { ok: false, skipped: "llm-failed" };
                }
            } catch {
                return { ok: false, skipped: "llm-failed" };
            }
            const summary = text.trim().slice(0, MAX_SUMMARY_CHARS);
            if (!summary) return { ok: false, skipped: "llm-failed" };

            // Do not resurrect a cleared/deleted transcript with a late summary.
            const currentSession = await this.sessions.getChatSessionMeta(sessionId);
            if (!currentSession) return { ok: false, skipped: "session-gone" };
            const currentMessages = await this.sessions.getProfileMessages(sessionId);
            if (currentMessages.length < count) return { ok: false, skipped: "session-changed" };

            await this.sessions.setThreadSummary(sessionId, summary, count);
            return { ok: true, summary, coveredMessages: count };
        });
    }
}
