/**
 * Privacy and merge policy for the local user profile.
 *
 * The model output is untrusted, so this is the last gate before a derived
 * trait reaches `app.profile`: an allowlist of low-sensitivity dimensions plus
 * a sensitive-token blocklist, re-checked independently of the prompt. Keep
 * these rules conservative — dropping a legitimate trait is cheaper than
 * storing an inferred sensitive attribute.
 */

export interface LocalProfileTraitDraft {
    dimension: string
    value: string
    confidence: number
    evidence: string
}

/** Dimensions the extractor may ever emit, with their confidence half-lives. */
export const LOCAL_PROFILE_DIMENSIONS: Record<string, { label: string; halfLifeDays: number }> = {
    occupation: { label: "职业", halfLifeDays: 180 },
    industry: { label: "行业", halfLifeDays: 180 },
    expertise: { label: "专业主题", halfLifeDays: 45 },
    tech_stack: { label: "技术栈", halfLifeDays: 45 },
    content_topic: { label: "内容兴趣", halfLifeDays: 45 },
    content_format: { label: "内容形式偏好", halfLifeDays: 45 },
    interaction_pref: { label: "交互偏好", halfLifeDays: 45 },
    active_hours: { label: "活跃时段", halfLifeDays: 14 },
};

export const LOCAL_PROFILE_MAX_TRAITS = 200;
export const LOCAL_PROFILE_MAX_EVIDENCE = 20;

/**
 * Substrings that mark a value or excerpt as sensitive. Lower-cased matching.
 * Mirrors the server-side hard gate; the bias is intentionally towards
 * blocking (gender/age/mental state/personality/health/politics/religion/
 * orientation/finance/location/identity).
 */
const BLOCKED_TOKENS = [
    // gender / sex
    "性别", "男生", "女生", "男性", "女性", "男士", "女士", "男", "女",
    "gender", "male", "female", "woman", "man ",
    // age
    "年龄", "岁", "age ", "years old",
    // mental state / personality
    "抑郁", "焦虑", "情绪", "心情", "心理", "精神", "性格", "内向", "外向", "人格",
    "depress", "anxiety", "anxious", "mental", "personality", "introvert", "extrovert", "mbti",
    // health
    "健康", "疾病", "生病", "怀孕", "残疾", "health", "disease", "illness", "pregnan",
    // politics / religion
    "政治", "党派", "宗教", "信仰", "politics", "political", "religio",
    // sexual orientation / relationship
    "性取向", "同性", "恋爱", "婚姻", "sexual", "gay", "lesbian",
    // finance / location / identity
    "收入", "工资", "薪资", "负债", "住址", "家庭住址", "身份证",
    "income", "salary", "address", "id card",
].map((token) => token.toLowerCase());

export function isAllowedProfileDimension(dimension: string): boolean {
    return Object.prototype.hasOwnProperty.call(LOCAL_PROFILE_DIMENSIONS, dimension);
}

export function profileDimensionLabel(dimension: string): string | undefined {
    return LOCAL_PROFILE_DIMENSIONS[dimension]?.label;
}

export function profileDimensionHalfLife(dimension: string): number {
    return LOCAL_PROFILE_DIMENSIONS[dimension]?.halfLifeDays ?? 45;
}

export function isBlockedProfileText(text: string | null | undefined): boolean {
    if (!text || !text.trim()) return false;
    const normalized = text.toLowerCase();
    return BLOCKED_TOKENS.some((token) => normalized.includes(token));
}

/** Trim/collapse whitespace; null when empty or over the storage length. */
export function normalizeProfileValue(value: unknown): string | null {
    if (typeof value !== "string") return null;
    const trimmed = value.trim().replace(/\s+/g, " ");
    if (!trimmed || trimmed.length > 128) return null;
    return trimmed;
}

export function clampProfileConfidence(value: unknown): number {
    const number = typeof value === "number" && Number.isFinite(value) ? Math.round(value) : 0;
    return Math.max(0, Math.min(100, number));
}

/** Dimension, value and evidence must all be clean before a draft may be stored. */
export function isStorableProfileDraft(dimension: string, value: string, evidence: string): boolean {
    return isAllowedProfileDimension(dimension)
        && !isBlockedProfileText(value)
        && !isBlockedProfileText(evidence);
}

function recencyFactor(lastSeen: number, now: number): number {
    if (lastSeen <= 0 || now <= lastSeen) return 1;
    const gapDays = (now - lastSeen) / 86_400_000;
    if (gapDays <= 1) return 1;
    if (gapDays >= 30) return 0.3;
    return 1 - 0.7 * ((gapDays - 1) / 29);
}

/** Diminishing confidence increment for a fresh observation. */
export function nextProfileConfidence(previous: number, lastSeen: number, now: number): number {
    const old = clampProfileConfidence(previous);
    const recency = recencyFactor(lastSeen, now);
    const next = old + 18 * (1 - old / 100) * recency;
    return clampProfileConfidence(next);
}
