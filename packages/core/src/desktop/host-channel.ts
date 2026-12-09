/**
 * The host-internal half of the desktop bridge.
 *
 * The preload script keeps two lists: plugin capabilities (reachable through
 * `window.knDesktop.invoke`, reported by `desktop.capabilities`) and
 * host-internal channels — today the remembered login credentials, whose
 * `credentials.load` answers with a plaintext password. Those channels are
 * handed out exactly once per renderer by `knDesktop.claimHost()`.
 *
 * This module claims the handle while the app bundle is still evaluating, i.e.
 * before any plugin code (bundled, remote, or a studio dev build) has run, and
 * keeps it in module scope. Nothing here is re-exported through the plugin
 * facade (`window.__KN__.core`), so a plugin that reaches `window.knDesktop`
 * finds the claim already spent and the `desktop` service without the group.
 */

interface HostInternalBridge {
    capabilities: readonly string[]
    invoke(capability: string, params?: unknown): Promise<unknown>
}

interface ClaimableDesktopHost {
    claimHost?: () => HostInternalBridge | undefined
}

const claim = (): HostInternalBridge | undefined => {
    if (typeof window === 'undefined') return undefined
    const host = (window as unknown as { knDesktop?: ClaimableDesktopHost }).knDesktop
    if (!host || typeof host.claimHost !== 'function') return undefined
    try {
        return host.claimHost()
    } catch {
        return undefined
    }
}

const channel = claim()

/** Whether this renderer holds the host-internal channel for `capability`. */
export const hasHostChannel = (capability: string): boolean =>
    channel?.capabilities.includes(capability) === true

/**
 * Call a host-internal channel. Rejects on the web, on a desktop build that
 * predates the split, and for any name outside the claimed list.
 */
export const invokeHost = <T = unknown>(capability: string, params?: unknown): Promise<T> => {
    if (!channel) {
        return Promise.reject(new Error('desktop host channel is not available in this renderer'))
    }
    return channel.invoke(capability, params) as Promise<T>
}
