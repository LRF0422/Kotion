/**
 * OAuth2 token storage utilities.
 * Centralizes all token read/write operations for the application.
 */

import type { ContextTokenResponse, TokenContextState } from '../api/types'
import { clearCachedPluginSecrets } from '../services/plugin-secrets'

const ACCESS_TOKEN_KEY = 'knowledge-access-token';
const REFRESH_TOKEN_KEY = 'knowledge-refresh-token';
const CONTEXT_CHANGE_KEY = 'knowledge-context-change';

/**
 * Get the stored OAuth2 access token.
 */
export function getAccessToken(): string | null {
    if (typeof localStorage === 'undefined') return null;
    return localStorage.getItem(ACCESS_TOKEN_KEY);
}

/**
 * Get the stored OAuth2 refresh token.
 */
export function getRefreshToken(): string | null {
    if (typeof localStorage === 'undefined') return null;
    return localStorage.getItem(REFRESH_TOKEN_KEY);
}

/**
 * Persist both tokens after a successful login or token refresh.
 */
export function saveTokens(accessToken: string, refreshToken: string): void {
    localStorage.setItem(ACCESS_TOKEN_KEY, accessToken);
    localStorage.setItem(REFRESH_TOKEN_KEY, refreshToken);
}

export function normalizeTokenResponse(data: ContextTokenResponse): { accessToken: string; refreshToken: string } {
    return {
        accessToken: data.accessToken || data.access_token || '',
        refreshToken: data.refreshToken || data.refresh_token || '',
    }
}

/**
 * Remove all auth tokens (logout / session expiry).
 */
export function clearTokens(): void {
    localStorage.removeItem(ACCESS_TOKEN_KEY);
    localStorage.removeItem(REFRESH_TOKEN_KEY);
}

/**
 * Build a standard OAuth2 Bearer authorization header object.
 * Returns an empty object when no token is available.
 */
export function getBearerHeader(): Record<string, string> {
    const token = getAccessToken();
    return token ? { Authorization: `Bearer ${token}` } : {};
}

/** Clear local data that must not cross an authorization-context boundary. */
export function clearContextSensitiveClientState(): void {
    // Decrypted plugin credentials are memory-only; drop them so they cannot
    // outlive the authorization context that revealed them.
    clearCachedPluginSecrets()
    if (typeof localStorage === 'undefined') return
    try {
        const prefixes = ['kn:page-tabs:', 'agentcore:', 'kn-ai-chat-', 'kn_plugin_configs']
        for (let index = localStorage.length - 1; index >= 0; index -= 1) {
            const key = localStorage.key(index)
            if (key && prefixes.some(prefix => key.startsWith(prefix))) {
                localStorage.removeItem(key)
            }
        }
    } catch {
        // Storage can be unavailable in privacy-restricted browser contexts.
    }
}

export function notifyContextChanged(contextId: string): void {
    if (typeof localStorage === 'undefined') return
    try {
        localStorage.setItem(CONTEXT_CHANGE_KEY, JSON.stringify({ contextId, at: Date.now() }))
    } catch {
        // The initiating tab still performs a hard reload below.
    }
}

/** Key under which the login page mirrors the account name it pre-fills. */
const REMEMBERED_ACCOUNT_KEY = 'knowledge-remembered-account';

/**
 * Local sign-out: every logout affordance (side menu, mobile tab bar, account
 * settings, leaving an organization) must go through this so no sign-in state
 * survives for the next user of the machine.
 *
 * - auth tokens are cleared
 * - the remembered account name is cleared
 * - remembered credentials on the desktop app are cleared by the cleanup the
 *   app shell registered through `onSignOut` (the `credentials.*` channels are
 *   host-internal and not reachable from @kn/common, see
 *   packages/core/src/auth/saved-credentials.ts)
 *
 * The caller remains responsible for revoking the server-side session /
 * refresh token, and for navigating to the login page.
 */
export async function signOut(): Promise<void> {
    clearTokens();
    if (typeof localStorage !== 'undefined') {
        try {
            localStorage.removeItem(REMEMBERED_ACCOUNT_KEY);
        } catch {
            // Storage can be unavailable in privacy-restricted browser contexts.
        }
    }
    for (const cleanup of [...signOutCleanups]) {
        try {
            await cleanup();
        } catch {
            // Signing out locally must succeed even when one cleanup fails.
        }
    }
}

const signOutCleanups = new Set<() => void | Promise<void>>();

/**
 * Register work that `signOut()` must run after the tokens are gone (the app
 * shell uses it to forget the desktop-remembered password). Returns the
 * unregister function. Cleanups run in registration order; a failure in one
 * is swallowed so it cannot keep the user signed in.
 */
export function onSignOut(cleanup: () => void | Promise<void>): () => void {
    signOutCleanups.add(cleanup);
    return () => {
        signOutCleanups.delete(cleanup);
    };
}

export function subscribeToContextChanges(listener: (contextId?: string) => void): () => void {
    if (typeof window === 'undefined') return () => undefined
    const handleStorage = (event: StorageEvent) => {
        if (event.key !== CONTEXT_CHANGE_KEY || !event.newValue) return
        try {
            listener((JSON.parse(event.newValue) as { contextId?: string }).contextId)
        } catch {
            listener()
        }
    }
    window.addEventListener('storage', handleStorage)
    return () => window.removeEventListener('storage', handleStorage)
}

/** Read context authorization claims for UI gating. The backend remains authoritative. */
export function getTokenContextState(token = getAccessToken()): TokenContextState {
    const fallback: TokenContextState = {}
    if (!token) return fallback
    try {
        const payload = token.split('.')[1]
        if (!payload) return fallback
        const normalized = payload.replace(/-/g, '+').replace(/_/g, '/')
        const decoded = decodeURIComponent(
            atob(normalized.padEnd(Math.ceil(normalized.length / 4) * 4, '='))
                .split('')
                .map(char => `%${char.charCodeAt(0).toString(16).padStart(2, '0')}`)
                .join('')
        )
        const claims = JSON.parse(decoded) as Record<string, unknown>
        return {
            contextId: typeof claims.ctx_id === 'string'
                ? claims.ctx_id
                : typeof claims.tenant_id === 'string' ? claims.tenant_id : undefined,
            contextType: claims.ctx_type === 'INDIVIDUAL' || claims.ctx_type === 'TEAM'
                ? claims.ctx_type
                : undefined,
        }
    } catch {
        return fallback
    }
}
