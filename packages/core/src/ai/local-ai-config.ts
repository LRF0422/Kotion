/**
 * Local AI provider configuration.
 *
 * A local-first desktop talks to model vendors directly, so provider metadata
 * (display name, base URL, model list) lives in the app's SQLite storage while
 * API keys are kept out of the regular data path: the desktop's encrypted
 * secret store (`storage.secret*`, safeStorage/keychain) holds them when
 * available. The plaintext fallback only exists for machines without a
 * keychain; the settings UI states that explicitly.
 */
import {
    appStorageNamespace,
    resolveDesktop,
    resolveStorage,
    setModelCatalogProvider,
    type ModelInfo,
    type StorageService,
} from "@kn/common";

export interface LocalAiProviderModel {
    id: string;
    name?: string;
    supportsVision?: boolean;
    supportsToolCalling?: boolean;
    contextLength?: number;
    maxTokens?: number;
    temperature?: number;
}

export type LocalAiProtocol = "openai" | "anthropic";

export interface LocalAiProvider {
    id: string;
    name: string;
    baseUrl: string;
    models: LocalAiProviderModel[];
    /** Wire protocol. Omitted (old configs) means OpenAI-compatible. */
    protocol?: LocalAiProtocol;
    /** Extra provider headers (e.g. a vendor-specific API key header). */
    headers?: Record<string, string>;
}

export interface LocalAiConfig {
    providers: LocalAiProvider[];
    defaultProviderId?: string;
    defaultModel?: string;
}

export interface LocalAiProviderWithKey extends LocalAiProvider {
    apiKey?: string;
}

export interface LocalAiRuntimeConfig extends LocalAiConfig {
    providers: LocalAiProviderWithKey[];
}

const NAMESPACE = appStorageNamespace("ai");
const CONFIG_KEY = "providers";
const SECRET_NAMESPACE = "app.ai";
const FALLBACK_PREFIX = "api-key/";
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

const storage = (): StorageService | undefined => resolveStorage();
const secrets = () => resolveDesktop()?.secrets;

const cleanLimit = (value: unknown): number | undefined =>
    typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;

/** Validate + normalise the metadata written by the settings UI. */
export function normalizeLocalAiConfig(input: unknown): LocalAiConfig {
    const raw = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
    const providersInput = Array.isArray(raw.providers) ? raw.providers : [];
    const providers: LocalAiProvider[] = [];
    for (const item of providersInput) {
        if (!item || typeof item !== "object") continue;
        const provider = item as Record<string, unknown>;
        const id = typeof provider.id === "string" ? provider.id.trim() : "";
        if (!ID_PATTERN.test(id)) continue;
        const baseUrl = typeof provider.baseUrl === "string" ? provider.baseUrl.trim() : "";
        if (!/^https?:\/\/[^\s]+$/i.test(baseUrl)) continue;
        const modelsInput = Array.isArray(provider.models) ? provider.models : [];
        const models: LocalAiProviderModel[] = [];
        for (const model of modelsInput) {
            if (!model || typeof model !== "object") continue;
            const record = model as Record<string, unknown>;
            const modelId = typeof record.id === "string" ? record.id.trim() : "";
            if (!modelId) continue;
            const next: LocalAiProviderModel = { id: modelId };
            if (typeof record.name === "string" && record.name.trim()) next.name = record.name.trim();
            if (typeof record.supportsVision === "boolean") next.supportsVision = record.supportsVision;
            if (typeof record.supportsToolCalling === "boolean") next.supportsToolCalling = record.supportsToolCalling;
            const contextLength = cleanLimit(record.contextLength);
            if (contextLength !== undefined) next.contextLength = contextLength;
            const maxTokens = cleanLimit(record.maxTokens);
            if (maxTokens !== undefined) next.maxTokens = maxTokens;
            if (typeof record.temperature === "number" && Number.isFinite(record.temperature)) {
                next.temperature = record.temperature;
            }
            models.push(next);
        }
        const headers: Record<string, string> = {};
        if (provider.headers && typeof provider.headers === "object") {
            for (const [key, value] of Object.entries(provider.headers as Record<string, unknown>)) {
                if (typeof value === "string" && key.trim()) headers[key.trim()] = value;
            }
        }
        providers.push({
            id,
            name: typeof provider.name === "string" && provider.name.trim() ? provider.name.trim() : id,
            baseUrl,
            models,
            protocol: provider.protocol === "anthropic" ? "anthropic" : "openai",
            ...(Object.keys(headers).length ? { headers } : {}),
        });
    }
    const defaultProviderId =
        typeof raw.defaultProviderId === "string" && providers.some((p) => p.id === raw.defaultProviderId)
            ? raw.defaultProviderId
            : undefined;
    const defaultModel = typeof raw.defaultModel === "string" && raw.defaultModel.trim() ? raw.defaultModel.trim() : undefined;
    return {
        providers,
        ...(defaultProviderId ? { defaultProviderId } : {}),
        ...(defaultModel ? { defaultModel } : {}),
    };
}

/** Provider metadata only (no API keys). */
export async function loadLocalAiConfig(): Promise<LocalAiConfig> {
    const store = storage();
    if (!store) return { providers: [] };
    try {
        const entry = await store.get<LocalAiConfig>(NAMESPACE, CONFIG_KEY);
        return entry ? normalizeLocalAiConfig(entry.value) : { providers: [] };
    } catch {
        return { providers: [] };
    }
}

/** Whether an API key is stored for the provider. */
export async function hasLocalAiKey(providerId: string): Promise<boolean> {
    if (!ID_PATTERN.test(providerId)) return false;
    const secret = secrets();
    if (secret) {
        try {
            if (await secret.available()) return await secret.has({ namespace: SECRET_NAMESPACE, key: `provider.${providerId}` });
        } catch {
            // fall through to the plaintext fallback
        }
    }
    const store = storage();
    if (!store) return false;
    try {
        return (await store.get(NAMESPACE, `${FALLBACK_PREFIX}${providerId}`)) !== null;
    } catch {
        return false;
    }
}

async function readKey(providerId: string): Promise<string | undefined> {
    const secret = secrets();
    if (secret) {
        try {
            if (await secret.available()) {
                const entry = await secret.get({ namespace: SECRET_NAMESPACE, key: `provider.${providerId}` });
                if (entry) return entry.value;
            }
        } catch {
            // fall through
        }
    }
    const store = storage();
    if (!store) return undefined;
    try {
        const entry = await store.get<string>(NAMESPACE, `${FALLBACK_PREFIX}${providerId}`);
        return typeof entry?.value === "string" ? entry.value : undefined;
    } catch {
        return undefined;
    }
}

async function writeKey(providerId: string, value: string): Promise<void> {
    const secret = secrets();
    if (secret) {
        try {
            if (await secret.available()) {
                await secret.set({ namespace: SECRET_NAMESPACE, key: `provider.${providerId}`, value });
                // A key written to the keychain must not also linger in the
                // plaintext fallback from an earlier build/policy.
                const store = storage();
                if (store) await store.delete(NAMESPACE, `${FALLBACK_PREFIX}${providerId}`).catch(() => undefined);
                return;
            }
        } catch {
            // fall through to plaintext
        }
    }
    const store = storage();
    if (!store) throw new Error("本地存储不可用，无法保存 API Key");
    await store.set(NAMESPACE, `${FALLBACK_PREFIX}${providerId}`, value);
}

async function removeKey(providerId: string): Promise<void> {
    const secret = secrets();
    if (secret) {
        try {
            await secret.remove({ namespace: SECRET_NAMESPACE, key: `provider.${providerId}` });
        } catch {
            // ignore
        }
    }
    const store = storage();
    if (store) await store.delete(NAMESPACE, `${FALLBACK_PREFIX}${providerId}`).catch(() => undefined);
}

/**
 * Save provider metadata. `keys`: a non-empty string replaces the stored key,
 * `null` removes it, and `undefined` keeps the existing key.
 */
export async function saveLocalAiConfig(
    input: unknown,
    keys: Record<string, string | null | undefined> = {},
): Promise<LocalAiConfig> {
    const config = normalizeLocalAiConfig(input);
    const rawProviders = (input && typeof input === "object" ? (input as Record<string, unknown>).providers : undefined);
    if (Array.isArray(rawProviders) && rawProviders.length !== config.providers.length) {
        throw new Error("存在无效的 Provider：请填写名称、以 http(s):// 开头的接口地址");
    }
    const withoutModels = config.providers.find((provider) => provider.models.length === 0);
    if (withoutModels) {
        throw new Error(`Provider "${withoutModels.name}" 至少需要一个模型 ID`);
    }
    const store = storage();
    if (!store) throw new Error("本地存储不可用，无法保存模型配置");
    const previous = await loadLocalAiConfig();
    const previousIds = new Set(previous.providers.map((provider) => provider.id));
    await store.set(NAMESPACE, CONFIG_KEY, config);
    for (const [providerId, value] of Object.entries(keys)) {
        if (value === undefined) continue;
        if (value === null) {
            await removeKey(providerId);
        } else if (typeof value === "string" && value.trim()) {
            await writeKey(providerId, value.trim());
        }
    }
    for (const providerId of previousIds) {
        if (!config.providers.some((provider) => provider.id === providerId)) await removeKey(providerId);
    }
    return config;
}

/** Metadata + decrypted keys, used by the direct LLM client. */
export async function loadLocalAiRuntimeConfig(): Promise<LocalAiRuntimeConfig> {
    const config = await loadLocalAiConfig();
    const providers = await Promise.all(
        config.providers.map(async (provider) => ({
            ...provider,
            apiKey: await readKey(provider.id),
        })),
    );
    return { ...config, providers };
}

export function localProviderChatUrl(provider: Pick<LocalAiProvider, "baseUrl">): string {
    const clean = provider.baseUrl.trim().replace(/\/+$/, "");
    return /\/chat\/completions$/.test(clean) ? clean : `${clean}/chat/completions`;
}

/** Anthropic Messages endpoint. `baseUrl` may be the host or already end in `/v1`. */
export function localProviderMessagesUrl(provider: Pick<LocalAiProvider, "baseUrl">): string {
    const clean = provider.baseUrl.trim().replace(/\/+$/, "");
    if (/\/v1\/messages$/.test(clean) || /\/messages$/.test(clean)) return clean;
    if (/\/v1$/.test(clean)) return `${clean}/messages`;
    return `${clean}/v1/messages`;
}

/** Model catalog for the picker; undefined means "not configured, use fallback". */
export async function loadLocalModelCatalog(): Promise<ModelInfo[] | undefined> {
    const config = await loadLocalAiConfig();
    if (config.providers.length === 0) return undefined;
    const models: ModelInfo[] = [];
    for (const provider of config.providers) {
        for (const model of provider.models) {
            models.push({
                id: model.id,
                ...(model.name ? { name: model.name } : {}),
                provider: provider.name || provider.id,
                supportsToolCalling: model.supportsToolCalling ?? true,
                supportsStreaming: true,
                ...(model.supportsVision === undefined ? {} : { supportsVision: model.supportsVision }),
                ...(model.contextLength === undefined ? {} : { contextLength: model.contextLength }),
            });
        }
    }
    return models.length > 0 ? models : undefined;
}

/** Register the local catalog with the shared model picker. */
export function installLocalModelCatalog(): void {
    setModelCatalogProvider(loadLocalModelCatalog);
}

/** Whether keys can be encrypted at rest on this machine (UI status). */
export async function localAiSecretsAvailable(): Promise<boolean> {
    const secret = secrets();
    if (!secret) return false;
    try {
        return await secret.available();
    } catch {
        return false;
    }
}
