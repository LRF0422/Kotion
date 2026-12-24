/**
 * Model discovery — the kept /api/v1/models endpoint (ModelController).
 *
 * The legacy chat-client owned model discovery; after its removal this small
 * helper keeps the OpenAI-compatible models list available to the AI plugin.
 */

import { authorizedFetch } from '../utils/session'

export interface ModelInfo {
    /** Model identifier (e.g. 'deepseek-chat', 'gpt-4o') */
    id: string
    /** Human-readable model name */
    name?: string
    /** Provider name (e.g. 'deepseek', 'openai', 'anthropic') */
    provider?: string
    /** Whether this model supports tool calling */
    supportsToolCalling?: boolean
    /** Whether this model supports streaming */
    supportsStreaming?: boolean
    /** Whether this model accepts image input (vision / multimodal). */
    supportsVision?: boolean
    /** Maximum context length */
    contextLength?: number
}

export interface ModelsResponse {
    /** List of available models */
    data: ModelInfo[]
}

/** A host-installed catalog (local providers). Returns undefined to fall back. */
export type ModelCatalogProvider = () => Promise<ModelInfo[] | undefined> | ModelInfo[] | undefined;

let catalogProvider: ModelCatalogProvider | null = null;

/**
 * Install a local model catalog. The desktop app registers this from its local
 * provider configuration; when it returns `undefined` (not configured yet),
 * `fetchModels` keeps its historical backend fallback.
 */
export function setModelCatalogProvider(provider: ModelCatalogProvider | null): void {
    catalogProvider = provider;
}

/**
 * Fetch available models from the backend /api/v1/models endpoint
 * (ModelController contract is unchanged: { object, data: [{ id, provider, ... }] }).
 *
 * Falls back to an empty list on failure.
 */
export async function fetchModels(): Promise<ModelInfo[]> {
    if (catalogProvider) {
        try {
            const local = await catalogProvider();
            if (local !== undefined) return local;
        } catch (error) {
            console.warn('[Models] Local model catalog failed; falling back:', error);
        }
    }
    try {
        const response = await authorizedFetch('/api/knowledge-agent/api/v1/models', {
            method: 'GET',
            headers: {},
        })

        if (!response.ok) {
            console.warn(`[Models] Failed to fetch models (${response.status})`)
            return []
        }

        const json: ModelsResponse | ModelInfo[] = await response.json()

        // Support both { data: [...] } and flat array formats
        const models = Array.isArray(json) ? json : (json.data || [])
        return models
    } catch (error) {
        console.warn('[Models] Failed to fetch models:', error)
        return []
    }
}