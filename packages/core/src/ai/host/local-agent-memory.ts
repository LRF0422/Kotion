/**
 * Local long-term memory and derived-profile store for the desktop agent.
 *
 * The server used to own both tables. In the local-first workspace they live in
 * the desktop SQLite storage: memories under `app.memory`, profile traits and
 * consent under `app.profile`. Scopes keep the same `u:{owner}` /
 * `…:s:{space}` / `…:p:{page}` shape so the existing settings UI and the
 * agent's recall tools keep working without a login.
 *
 * There is no extraction model here: profile traits are only user-declared
 * (`source: 'user'`). Extraction can be added later without changing the shape.
 */
import {
    appStorageNamespace,
    type AgentProfile,
    type AgentProfileEvidence,
    type AgentProfileTrait,
    type CreateMemoryInput,
    type ListMemoryParams,
    type MemoryItem,
    type MemoryListPage,
    type MemoryType,
    type StorageService,
} from "@kn/common";

const MEMORY_NAMESPACE = appStorageNamespace("memory");
const PROFILE_NAMESPACE = appStorageNamespace("profile");
const MEMORY_PREFIX = "memory/";
const TRAIT_PREFIX = "trait/";
const EVIDENCE_PREFIX = "evidence/";
const CONSENT_KEY = "consent";

const LOCAL_OWNER = "local";
const LOCAL_USER_SCOPE = `u:${LOCAL_OWNER}`;

const MEMORY_INJECT_TOP_K = 5;
const PROFILE_MIN_CONFIDENCE = 55;
const PROFILE_INJECT_TOP_K = 6;
const PROFILE_INJECT_MAX_CHARS = 600;

const DEFAULT_PROFILE_DIMENSIONS = [
    "occupation",
    "industry",
    "expertise",
    "tech_stack",
    "content_topic",
    "content_format",
    "interaction_pref",
    "active_hours",
];

const PROFILE_DIMENSION_LABELS: Record<string, string> = {
    occupation: "职业",
    industry: "行业",
    expertise: "专业主题",
    tech_stack: "技术栈",
    content_topic: "内容兴趣",
    content_format: "内容形式偏好",
    interaction_pref: "交互偏好",
    active_hours: "活跃时段",
};

const newId = (prefix: string): string =>
    `${prefix}-${globalThis.crypto?.randomUUID?.() ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`}`;

const memoryKey = (memoryId: string): string => `${MEMORY_PREFIX}${memoryId}`;
const traitKey = (traitId: string): string => `${TRAIT_PREFIX}${traitId}`;
const evidenceKey = (traitId: string): string => `${EVIDENCE_PREFIX}${traitId}`;

const userScope = (): string => LOCAL_USER_SCOPE;
const spaceScope = (spaceId: string): string => `${LOCAL_USER_SCOPE}:s:${spaceId}`;
const pageScope = (spaceId: string | undefined, pageId: string): string =>
    spaceId ? `${LOCAL_USER_SCOPE}:s:${spaceId}:p:${pageId}` : `${LOCAL_USER_SCOPE}:p:${pageId}`;

function clampImportance(value: unknown): number {
    const number = typeof value === "number" && Number.isFinite(value) ? value : 50;
    return Math.max(0, Math.min(100, Math.round(number)));
}

function normalizeTags(tags: unknown): string[] | undefined {
    if (!Array.isArray(tags)) return undefined;
    const out: string[] = [];
    for (const tag of tags) {
        if (typeof tag !== "string") continue;
        const trimmed = tag.trim();
        if (trimmed && !out.includes(trimmed)) out.push(trimmed);
    }
    return out.length ? out : undefined;
}

function resolveScope(input: CreateMemoryInput): string {
    const kind = input.scope ?? "user";
    if (kind === "space") {
        const spaceId = input.spaceId?.trim();
        if (!spaceId) throw new Error("空间级记忆需要 spaceId");
        return spaceScope(spaceId);
    }
    if (kind === "page") {
        const pageId = input.pageId?.trim();
        if (!pageId) throw new Error("页面级记忆需要 pageId");
        return pageScope(input.spaceId?.trim() || undefined, pageId);
    }
    return userScope();
}

function filterScopes(params: ListMemoryParams): string[] | null {
    const raw = (params.scope ?? "").trim();
    if (raw === "*" || raw.toLowerCase() === "all") return null;
    if (raw === "user") return [userScope()];
    if (raw === "space") return params.spaceId?.trim() ? [spaceScope(params.spaceId.trim())] : [];
    if (raw === "page") return params.pageId?.trim() ? [pageScope(params.spaceId?.trim() || undefined, params.pageId.trim())] : [];
    if (raw) return [raw];
    if (params.pageId?.trim()) return [pageScope(params.spaceId?.trim() || undefined, params.pageId.trim())];
    if (params.spaceId?.trim()) return [spaceScope(params.spaceId.trim())];
    return [userScope()];
}

function matchesQuery(item: MemoryItem, query: string): boolean {
    const tokens = query.toLowerCase().split(/\s+/).filter(Boolean);
    if (!tokens.length) return true;
    const haystack = [item.content, ...(item.tags ?? [])].join("\n").toLowerCase();
    return tokens.every((token) => haystack.includes(token));
}

function recencyScore(item: MemoryItem, now: number): number {
    const ageDays = Math.max(0, (now - (item.createTime || now)) / 86_400_000);
    return Math.max(0, 60 - ageDays * 2);
}

function scoreMemory(item: MemoryItem, query: string, now: number): number {
    const tokens = query.toLowerCase().split(/\s+/).filter(Boolean);
    const haystack = [item.content, ...(item.tags ?? [])].join("\n").toLowerCase();
    const hits = tokens.filter((token) => haystack.includes(token)).length;
    return (item.importance ?? 0) + recencyScore(item, now) + hits * 20;
}

export interface MemoryInjection {
    memoryLines: string[];
    profileLines: string[];
}

export class LocalAgentMemory {
    private readonly storage: StorageService;
    private readonly now: () => number;
    private memoryChain: Promise<void> = Promise.resolve();
    private profileChain: Promise<void> = Promise.resolve();

    constructor(storage: StorageService, options: { now?: () => number } = {}) {
        this.storage = storage;
        this.now = options.now ?? (() => Date.now());
    }

    private serialize<T>(chain: "memory" | "profile", task: () => Promise<T>): Promise<T> {
        const previous = chain === "memory" ? this.memoryChain : this.profileChain;
        const result = previous.then(task);
        const settled = result.then(
            () => undefined,
            () => undefined,
        );
        if (chain === "memory") this.memoryChain = settled;
        else this.profileChain = settled;
        return result;
    }

    private async listAllMemories(): Promise<MemoryItem[]> {
        const out: MemoryItem[] = [];
        let cursor: string | null = null;
        do {
            const page: { entries: Array<{ value: MemoryItem }>; cursor: string | null } =
                await this.storage.list<MemoryItem>({
                    namespace: MEMORY_NAMESPACE,
                    prefix: MEMORY_PREFIX,
                    limit: 500,
                    cursor,
                });
            for (const entry of page.entries) out.push(entry.value);
            cursor = page.cursor;
        } while (cursor);
        return out;
    }

    private async listAllTraits(): Promise<AgentProfileTrait[]> {
        const out: AgentProfileTrait[] = [];
        let cursor: string | null = null;
        do {
            const page: { entries: Array<{ value: AgentProfileTrait }>; cursor: string | null } =
                await this.storage.list<AgentProfileTrait>({
                    namespace: PROFILE_NAMESPACE,
                    prefix: TRAIT_PREFIX,
                    limit: 500,
                    cursor,
                });
            for (const entry of page.entries) out.push(entry.value);
            cursor = page.cursor;
        } while (cursor);
        return out;
    }

    // ---- memory -------------------------------------------------------------

    async listMemoryPage(params: ListMemoryParams = {}): Promise<MemoryListPage> {
        return this.serialize("memory", async () => {
            const now = this.now();
            const scopes = filterScopes(params);
            const typeFilter = params.type && params.type !== "all" ? String(params.type) : undefined;
            const query = (params.query ?? "").trim();
            let items = await this.listAllMemories();
            if (scopes) {
                const allowed = new Set(scopes);
                items = items.filter((item) => allowed.has(item.scope));
            }
            if (typeFilter) items = items.filter((item) => item.type === typeFilter);
            if (query) items = items.filter((item) => matchesQuery(item, query));
            items.sort((a, b) => {
                if (query) {
                    const score = scoreMemory(b, query, now) - scoreMemory(a, query, now);
                    if (score !== 0) return score;
                }
                return (b.createTime ?? 0) - (a.createTime ?? 0);
            });
            const total = items.length;
            const rawLimit = params.limit ?? 20;
            const limit = Math.max(1, Math.min(200, Number.isFinite(rawLimit) ? Math.floor(rawLimit) : 20));
            const rawOffset = params.offset ?? 0;
            const offset = Math.max(0, Number.isFinite(rawOffset) ? Math.floor(rawOffset) : 0);
            const page = items.slice(offset, offset + limit);
            if (query && page.length) {
                const touched = page.map((item) => ({ ...item, lastAccessTime: now }));
                for (const item of touched) await this.storage.set(MEMORY_NAMESPACE, memoryKey(item.memoryId), item);
            }
            return { items: page, count: page.length, total };
        });
    }

    async createMemory(input: CreateMemoryInput): Promise<MemoryItem> {
        return this.serialize("memory", async () => {
            const content = (input.content ?? "").trim();
            if (!content) throw new Error("记忆内容不能为空");
            const now = this.now();
            const type: MemoryType = input.type ?? "note";
            const tags = normalizeTags(input.tags);
            const item: MemoryItem = {
                memoryId: newId("mem"),
                scope: resolveScope(input),
                type,
                content,
                importance: clampImportance(input.importance),
                ...(tags ? { tags } : {}),
                createTime: now,
                lastAccessTime: now,
            };
            await this.storage.set(MEMORY_NAMESPACE, memoryKey(item.memoryId), item);
            return item;
        });
    }

    async deleteMemory(memoryId: string): Promise<void> {
        await this.serialize("memory", async () => {
            await this.storage.delete(MEMORY_NAMESPACE, memoryKey(memoryId));
        });
    }

    async purgeMemory(): Promise<number> {
        return this.serialize("memory", async () => {
            const items = await this.listAllMemories();
            for (const item of items) {
                await this.storage.delete(MEMORY_NAMESPACE, memoryKey(item.memoryId));
            }
            return items.length;
        });
    }

    // ---- derived profile ----------------------------------------------------

    private async readConsent(): Promise<boolean> {
        const entry = await this.storage.get<boolean>(PROFILE_NAMESPACE, CONSENT_KEY);
        return Boolean(entry?.value);
    }

    async getProfileConsent(): Promise<boolean> {
        return this.serialize("profile", () => this.readConsent());
    }

    private async listEvidence(traitId: string): Promise<AgentProfileEvidence[]> {
        const entry = await this.storage.get<AgentProfileEvidence[]>(PROFILE_NAMESPACE, evidenceKey(traitId));
        return Array.isArray(entry?.value) ? entry.value : [];
    }

    async getProfile(): Promise<AgentProfile> {
        return this.serialize("profile", async () => {
            const consent = await this.readConsent();
            const traits = await this.listAllTraits();
            const dimensions = [...DEFAULT_PROFILE_DIMENSIONS];
            for (const trait of traits) {
                if (trait.dimension && !dimensions.includes(trait.dimension)) dimensions.push(trait.dimension);
            }
            return { consent, count: traits.length, traits, dimensions };
        });
    }

    async listProfileEvidence(traitId: string): Promise<AgentProfileEvidence[]> {
        return this.serialize("profile", () => this.listEvidence(traitId));
    }

    async setProfileConsent(enabled: boolean): Promise<void> {
        await this.serialize("profile", async () => {
            await this.storage.set(PROFILE_NAMESPACE, CONSENT_KEY, Boolean(enabled));
            if (!enabled) await this.purgeProfileData();
        });
    }

    private async purgeProfileData(): Promise<void> {
        const traits = await this.listAllTraits();
        for (const trait of traits) {
            await this.storage.delete(PROFILE_NAMESPACE, traitKey(trait.traitId));
            await this.storage.delete(PROFILE_NAMESPACE, evidenceKey(trait.traitId));
        }
        let cursor: string | null = null;
        do {
            const page: { entries: Array<{ key: string }>; cursor: string | null } = await this.storage.list({
                namespace: PROFILE_NAMESPACE,
                prefix: EVIDENCE_PREFIX,
                limit: 500,
                cursor,
            });
            for (const entry of page.entries) await this.storage.delete(PROFILE_NAMESPACE, entry.key);
            cursor = page.cursor;
        } while (cursor);
    }

    async resetProfile(): Promise<void> {
        await this.serialize("profile", () => this.purgeProfileData());
    }

    async addProfileTrait(dimension: string, value: string): Promise<AgentProfileTrait> {
        return this.serialize("profile", async () => {
            const dimensionKey = (dimension ?? "").trim();
            const traitValue = (value ?? "").trim();
            if (!dimensionKey) throw new Error("画像维度不能为空");
            if (!traitValue) throw new Error("画像内容不能为空");
            if (!(await this.readConsent())) throw new Error("请先开启用户画像");
            const now = this.now();
            const traits = await this.listAllTraits();
            const existing = traits.find(
                (trait) => trait.dimension === dimensionKey && trait.value === traitValue && trait.status === "active",
            );
            if (existing) {
                const next: AgentProfileTrait = {
                    ...existing,
                    confidence: 100,
                    source: "user",
                    locked: true,
                    status: "active",
                    lastSeen: now,
                    updateTime: now,
                };
                await this.storage.set(PROFILE_NAMESPACE, traitKey(next.traitId), next);
                return next;
            }
            const trait: AgentProfileTrait = {
                traitId: newId("trait"),
                dimension: dimensionKey,
                dimensionLabel: PROFILE_DIMENSION_LABELS[dimensionKey],
                value: traitValue,
                confidence: 100,
                source: "user",
                status: "active",
                locked: true,
                evidenceCount: 0,
                firstSeen: now,
                lastSeen: now,
                updateTime: now,
            };
            await this.storage.set(PROFILE_NAMESPACE, traitKey(trait.traitId), trait);
            return trait;
        });
    }

    async updateProfileTrait(traitId: string, dimension: string, value: string): Promise<AgentProfileTrait> {
        return this.serialize("profile", async () => {
            const entry = await this.storage.get<AgentProfileTrait>(PROFILE_NAMESPACE, traitKey(traitId));
            if (!entry) throw new Error("画像特征不存在");
            const dimensionKey = (dimension ?? "").trim();
            const traitValue = (value ?? "").trim();
            if (!dimensionKey) throw new Error("画像维度不能为空");
            if (!traitValue) throw new Error("画像内容不能为空");
            const next: AgentProfileTrait = {
                ...entry.value,
                dimension: dimensionKey,
                dimensionLabel: PROFILE_DIMENSION_LABELS[dimensionKey],
                value: traitValue,
                updateTime: this.now(),
            };
            await this.storage.set(PROFILE_NAMESPACE, traitKey(traitId), next);
            return next;
        });
    }

    async deleteProfileTrait(traitId: string): Promise<void> {
        await this.serialize("profile", async () => {
            await this.storage.delete(PROFILE_NAMESPACE, traitKey(traitId));
            await this.storage.delete(PROFILE_NAMESPACE, evidenceKey(traitId));
        });
    }

    // ---- context injection --------------------------------------------------

    async buildInjection(options: { spaceId?: string; pageId?: string } = {}): Promise<MemoryInjection> {
        const memoryLines = await this.serialize("memory", async () => {
            const now = this.now();
            const scopes = new Set<string>([userScope()]);
            if (options.spaceId?.trim()) scopes.add(spaceScope(options.spaceId.trim()));
            if (options.pageId?.trim()) scopes.add(pageScope(options.spaceId?.trim() || undefined, options.pageId.trim()));
            const items = (await this.listAllMemories())
                .filter((item) => scopes.has(item.scope))
                .filter((item) => (item.content ?? "").trim().length > 0)
                .sort((a, b) => scoreMemory(b, "", now) - scoreMemory(a, "", now))
                .slice(0, MEMORY_INJECT_TOP_K);
            return items.map(
                (item) => `[${item.type}] ${item.content.trim()} (重要性 ${item.importance})`,
            );
        });
        const profileLines = await this.serialize("profile", async () => {
            if (!(await this.readConsent())) return [];
            const now = this.now();
            const traits = (await this.listAllTraits())
                .filter(
                    (trait) =>
                        trait.status === "active" &&
                        trait.confidence >= PROFILE_MIN_CONFIDENCE &&
                        (trait.value ?? "").trim().length > 0,
                )
                .sort((a, b) => b.confidence - a.confidence)
                .slice(0, PROFILE_INJECT_TOP_K);
            const lines: string[] = [];
            let used = 0;
            for (const trait of traits) {
                const label =
                    trait.dimensionLabel ?? PROFILE_DIMENSION_LABELS[trait.dimension] ?? trait.dimension;
                const line = `${label}: ${trait.value.trim()} (${trait.confidence})`;
                if (used + line.length > PROFILE_INJECT_MAX_CHARS) break;
                lines.push(line);
                used += line.length;
            }
            return lines;
        });
        return { memoryLines, profileLines };
    }
}
