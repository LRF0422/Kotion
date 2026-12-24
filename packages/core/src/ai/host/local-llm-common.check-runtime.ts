/**
 * Runtime stand-in for the `@kn/common` slice the local provider/direct LLM
 * checks need. Mirrors protocol constants and resolves test-provided services
 * from globals so the real React/i18n package entry does not load.
 */
export class LlmProxyError extends Error {
    readonly code: string;
    readonly retryable: boolean;
    readonly status?: number;

    constructor(code: string, message: string, retryable = false, status?: number) {
        super(message);
        this.name = "LlmProxyError";
        this.code = code;
        this.retryable = retryable;
        this.status = status;
    }
}

export const appStorageNamespace = (area: string): string => `app.${area}`;
export const resolveStorage = (): any => (globalThis as any).__llmTestStorage;
export const resolveDesktop = (): any => (globalThis as any).__llmTestDesktop;
export const setModelCatalogProvider = (_provider: unknown): void => {};
