/**
 * Local profile extraction. It runs after a root chat run completes (wired by
 * `HostedAgentClient` when local storage is available) and uses the same
 * direct model client as the chat. Its output is untrusted: parsing and the
 * privacy gate happen here, and `LocalAgentMemory` re-checks consent,
 * tombstones and caps before writing.
 */
import type { AgentChatMessage, AgentLlmClient } from "@kn/common";
import type { LocalAgentMemory } from "./local-agent-memory";
import {
    clampProfileConfidence,
    isStorableProfileDraft,
    normalizeProfileValue,
    profileDimensionLabel,
    type LocalProfileTraitDraft,
} from "./local-profile-policy";

const PROFILE_SYSTEM_PROMPT = [
    "你是用户画像抽取器。请从对话中只提取“有明确证据支持”的低敏感用户特征。",
    "允许的维度（只能用这些，值用简短中文短语）：",
    "occupation 职业/职能角色；industry 行业/领域；expertise 专业主题；",
    "tech_stack 工具与技术栈；content_topic 内容兴趣主题；content_format 内容形式偏好；",
    "interaction_pref 交互/表达偏好；active_hours 活跃时段（如 09-12）。",
    "",
    "严格规则：",
    "1. 禁止推断性别、年龄、精神状态、性格、健康、政治宗教、性取向、位置、财务等敏感属性；",
    "   即使对话中明确提到，也不要输出。",
    "2. 每个特征必须能在对话中找到证据；没有证据就不要输出。",
    "3. 不确定就用较低 confidence（0-100 整数），不要编造。",
    "4. 只输出 JSON，不要解释、不要 Markdown 代码块。",
    "5. 输出格式：{\"traits\":[{\"dimension\":\"...\",\"value\":\"...\",\"confidence\":0,",
    "   \"evidence\":\"不超过50字的原文依据\"}]}",
    "6. 没有任何可提取特征时输出 {\"traits\":[]}。",
].join("\n");

const MIN_TOTAL_VISIBLE_MESSAGES = 2;
const DEFAULT_MIN_NEW_MESSAGES = 8;
const DEFAULT_MAX_TRANSCRIPT_CHARS = 24_000;
const DEFAULT_MAX_OUTPUT_TOKENS = 800;

type JsonRecord = Record<string, unknown>;

const isRecord = (value: unknown): value is JsonRecord =>
    typeof value === "object" && value !== null && !Array.isArray(value);

const SECRET_PATTERNS: RegExp[] = [
    /\b(?:sk|pk|rk)-[A-Za-z0-9_-]{12,}\b/g,
    /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}\b/g,
    /\bAIza[0-9A-Za-z_-]{20,}\b/g,
    /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
    /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/gi,
    /(?:api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|secret|password|passwd|pwd|authorization)\s*[:=]\s*[^\s,;]{4,}/gi,
];

/** Never persist or send credential-looking fragments from a transcript. */
export function redactProfileSecrets(text: string): string {
    let redacted = text;
    for (const pattern of SECRET_PATTERNS) {
        pattern.lastIndex = 0;
        redacted = redacted.replace(pattern, "[已脱敏]");
    }
    return redacted;
}

/** Visible conversation turns (no tool rows, injected context or nudges). */
export function visibleProfileMessages(messages: AgentChatMessage[]): string[] {
    const out: string[] = [];
    for (const message of messages ?? []) {
        if (!message) continue;
        if (message.role !== "user" && message.role !== "assistant") continue;
        if (message.name?.startsWith("__")) continue;
        const content = (message.content ?? "").trim();
        if (!content) continue;
        out.push(`[${message.role}] ${redactProfileSecrets(content)}`);
    }
    return out;
}

function buildTranscript(lines: string[], maxChars: number): string {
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

function stripCodeFence(raw: string): string {
    const match = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
    return match ? match[1].trim() : raw.trim();
}

function parseJson(raw: string): unknown {
    const text = stripCodeFence(raw);
    const candidates = [text];
    const objectStart = text.indexOf("{");
    const objectEnd = text.lastIndexOf("}");
    if (objectStart >= 0 && objectEnd > objectStart) candidates.push(text.slice(objectStart, objectEnd + 1));
    const arrayStart = text.indexOf("[");
    const arrayEnd = text.lastIndexOf("]");
    if (arrayStart >= 0 && arrayEnd > arrayStart) candidates.push(text.slice(arrayStart, arrayEnd + 1));
    for (const candidate of candidates) {
        try {
            return JSON.parse(candidate);
        } catch {
            // try the next shape
        }
    }
    return null;
}

/** Parse and privacy-filter model output. Exported so tests can exercise it without a live model. */
export function parseProfileDrafts(raw: string | null | undefined): LocalProfileTraitDraft[] {
    if (!raw || !raw.trim()) return [];
    const root = parseJson(raw);
    if (root === null) return [];

    let rows: unknown[];
    if (Array.isArray(root)) {
        rows = root;
    } else if (isRecord(root) && Array.isArray(root.traits)) {
        rows = root.traits;
    } else if (isRecord(root) && typeof root.dimension === "string") {
        rows = [root];
    } else {
        rows = [];
    }

    const drafts: LocalProfileTraitDraft[] = [];
    for (const row of rows) {
        if (!isRecord(row)) continue;
        const dimension = typeof row.dimension === "string" ? row.dimension.trim().toLowerCase() : "";
        const rawValue = typeof row.value === "string" ? redactProfileSecrets(row.value) : row.value;
        const value = normalizeProfileValue(rawValue);
        const rawEvidence = typeof row.evidence === "string" ? row.evidence.trim() : "";
        const evidence = rawEvidence
            ? redactProfileSecrets(rawEvidence).slice(0, 50)
            : "";
        if (!dimension || !value || !evidence) continue;
        if (!isStorableProfileDraft(dimension, value, evidence)) continue;
        const confidence = clampProfileConfidence(
            typeof row.confidence === "number" ? row.confidence : Number(row.confidence),
        );
        drafts.push({ dimension, value, confidence, evidence });
    }
    return drafts;
}

export interface LocalProfileExtractorOptions {
    minNewMessages?: number;
    maxTranscriptChars?: number;
    maxOutputTokens?: number;
}

export interface LocalProfileExtractionResult {
    ok: boolean;
    skipped?: "consent" | "too-short" | "not-enough-new" | "no-transcript" | "llm-failed";
    drafts: number;
    visibleMessages: number;
}

export class LocalProfileExtractor {
    private readonly minNewMessages: number;
    private readonly maxTranscriptChars: number;
    private readonly maxOutputTokens: number;

    constructor(
        private readonly memory: LocalAgentMemory,
        private readonly llm: AgentLlmClient,
        options: LocalProfileExtractorOptions = {},
    ) {
        this.minNewMessages = Math.max(1, Math.round(options.minNewMessages ?? DEFAULT_MIN_NEW_MESSAGES));
        this.maxTranscriptChars = Math.max(1000, Math.round(options.maxTranscriptChars ?? DEFAULT_MAX_TRANSCRIPT_CHARS));
        this.maxOutputTokens = Math.max(128, Math.round(options.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS));
    }

    /**
     * Extract once for a session if enough new visible turns exist. Watermarks
     * are only advanced after the model produced text and the merge ran.
     */
    async maybeExtract(
        sessionId: string,
        messages: AgentChatMessage[],
        options: { model?: string } = {},
    ): Promise<LocalProfileExtractionResult> {
        const lines = visibleProfileMessages(messages);
        const visibleMessages = lines.length;
        if (visibleMessages < MIN_TOTAL_VISIBLE_MESSAGES) {
            return { ok: false, skipped: "too-short", drafts: 0, visibleMessages };
        }
        if (!(await this.memory.getProfileConsent())) {
            return { ok: false, skipped: "consent", drafts: 0, visibleMessages };
        }
        const lastCount = await this.memory.getProfileExtractionCount(sessionId);
        if (lastCount > 0 && visibleMessages - lastCount < this.minNewMessages) {
            return { ok: false, skipped: "not-enough-new", drafts: 0, visibleMessages };
        }
        const transcript = buildTranscript(lines, this.maxTranscriptChars);
        if (!transcript.trim()) {
            return { ok: false, skipped: "no-transcript", drafts: 0, visibleMessages };
        }

        const profile = await this.memory.getProfile();
        const known = profile.traits
            .filter((trait) => trait.status === "active")
            .slice(0, 80)
            .map((trait) => `${profileDimensionLabel(trait.dimension) ?? trait.dimensionLabel ?? trait.dimension}: ${trait.value}`);
        const userPrompt = [
            known.length ? `【已知画像（不要重复输出）】\n${known.map((item) => `- ${item}`).join("\n")}\n` : "",
            `【最近一段对话】\n${transcript}`,
        ].join("");

        let text = "";
        try {
            for await (const event of this.llm.stream({
                ...(options.model ? { model: options.model } : {}),
                messages: [
                    { role: "system", content: PROFILE_SYSTEM_PROMPT },
                    { role: "user", content: userPrompt },
                ],
                temperature: 0,
                maxTokens: this.maxOutputTokens,
                meta: { conversationId: sessionId, purpose: "profile" },
            })) {
                if (event.type === "text.delta") text += event.content;
                else if (event.type === "error") {
                    return { ok: false, skipped: "llm-failed", drafts: 0, visibleMessages };
                }
            }
        } catch {
            return { ok: false, skipped: "llm-failed", drafts: 0, visibleMessages };
        }
        if (!text.trim()) {
            return { ok: false, skipped: "llm-failed", drafts: 0, visibleMessages };
        }

        const drafts = parseProfileDrafts(text);
        const saved = await this.memory.mergeExtractedProfileTraits(sessionId, drafts);
        await this.memory.advanceProfileExtractionCount(sessionId, visibleMessages);
        return { ok: true, drafts: saved.length, visibleMessages };
    }
}
