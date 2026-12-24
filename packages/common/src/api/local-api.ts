/**
 * Local API interception for endpoints the desktop implements itself.
 *
 * Plugins (the file manager above all) still call `useApi(APIS.X)`. When the
 * host can answer an endpoint locally it registers a handler here; `handleRequest`
 * consults those handlers before touching HTTP. The registry is deliberately
 * small and prefix-free: each handler decides whether it owns the request and
 * returns `undefined` to fall through to the network.
 */
import type { API } from "./use-api";
import type { ApiResponse } from "./types";

export interface LocalApiRequest {
    api: API;
    param?: unknown;
    body?: unknown;
    header?: Record<string, string>;
    silent?: boolean;
}

export type LocalApiHandler = (
    request: LocalApiRequest,
) => Promise<ApiResponse<unknown> | undefined> | ApiResponse<unknown> | undefined;

const handlers: LocalApiHandler[] = [];

/** Register a local endpoint handler. Returns an unregister function. */
export function registerLocalApiHandler(handler: LocalApiHandler): () => void {
    handlers.push(handler);
    return () => {
        const index = handlers.indexOf(handler);
        if (index >= 0) handlers.splice(index, 1);
    };
}

/** Try every local handler, in registration order. */
export async function resolveLocalApi(
    request: LocalApiRequest,
): Promise<ApiResponse<unknown> | undefined> {
    for (const handler of [...handlers]) {
        const result = await handler(request);
        if (result !== undefined) return result;
    }
    return undefined;
}

/** Whether any local handler is registered (diagnostics / tests). */
export function hasLocalApiHandlers(): boolean {
    return handlers.length > 0;
}
