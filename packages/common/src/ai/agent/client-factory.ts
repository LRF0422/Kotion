/**
 * Host-owned `AgentClient` factory.
 *
 * The SDK must not import `@kn/core` (package boundary), but the host needs to
 * substitute a client-hosted implementation once the run loop lives on the
 * client. This is the seam: core registers a factory at startup, the hooks ask
 * for it, and with no factory the default HTTP/SSE client is used.
 *
 * Returning a **singleton** is intentional: two surfaces must not each claim
 * the same run. The factory's owner decides the lifetime.
 */

import type { AgentClient } from './client'

let factory: (() => AgentClient) | null = null

/** Register (or clear, with `null`) the host client factory. */
export function configureAgentClientFactory(next: (() => AgentClient) | null): void {
    factory = next
}

/** The configured client, or null when the host has not installed one. */
export function createConfiguredAgentClient(): AgentClient | null {
    return factory ? factory() : null
}
