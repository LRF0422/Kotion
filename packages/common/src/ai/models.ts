/**
 * Model discovery for the local-first client.
 *
 * The desktop agent calls model vendors directly from its local provider
 * configuration and registers that catalog through
 * {@link setModelCatalogProvider}. The old server /api/v1/models fallback was
 * removed with the server LLM/model code.
 */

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

/** A host-installed catalog (local providers). Returns undefined when not configured. */
export type ModelCatalogProvider = () => Promise<ModelInfo[] | undefined> | ModelInfo[] | undefined;

let catalogProvider: ModelCatalogProvider | null = null;

/**
 * Install a local model catalog. The desktop app registers this from its local
 * provider configuration; when it returns `undefined` or fails, `fetchModels`
 * returns an empty list (not configured).
 */
export function setModelCatalogProvider(provider: ModelCatalogProvider | null): void {
    catalogProvider = provider;
}

/**
 * Fetch the locally configured model catalog. No server call is made: the
 * desktop owns providers and model metadata.
 */
export async function fetchModels(): Promise<ModelInfo[]> {
    if (!catalogProvider) return []
    try {
        const local = await catalogProvider()
        return local ?? []
    } catch (error) {
        console.warn('[Models] Local model catalog failed:', error)
        return []
    }
}
