/**
 * Session-level "always allow" grant for the prompt-injection gate.
 *
 * The host gate (see `security/untrusted-content.ts`) requires confirmation
 * before a mutating tool runs after untrusted content was observed. That is
 * intentionally strict, but a long editing session should not ask on every
 * call. A user may opt in, per conversation, to auto-allow all confirmable tool
 * approvals for the rest of the session.
 *
 * Scope is the conversation:
 *  - every confirmable tool approval request in that conversation is covered,
 *    including the generic untrusted-content host gate and tool-owned
 *    confirmations (custom cards, destructive operations exposed through the
 *    shared channel);
 *  - `level: 'block'` declarations are never bypassed;
 *  - plan approval and plugin-run approvals use different scopes/mechanisms and
 *    stay manual;
 *  - the grant is per conversation and can be turned off at any time.
 *
 * The map is shared by every hook/surface in one renderer so the composer
 * switch and the executor always agree. Persistence uses the host
 * `StorageService` (`app.agent` namespace); without a storage service the grant
 * lives for the lifetime of this renderer only.
 */
export interface HostApprovalGrantRecord {
    allowed: boolean
    updatedAt?: number
}

/** Minimal storage slice used here; a host `StorageScope` satisfies it. */
export interface HostApprovalGrantStorage {
    get<T = unknown>(key: string): Promise<{ value: T } | null>
    set<T = unknown>(key: string, value: T): Promise<unknown>
}

/** Same value as `appStorageNamespace('agent')`; kept literal so the agent SDK
 *  stays self-contained for the standalone check builds (no runtime storage import). */
export const HOST_APPROVAL_GRANT_NAMESPACE = 'app.agent'

export const hostApprovalGrantKey = (conversationId: string): string =>
    `host-approval-grant/${conversationId}`

const grants = new Map<string, boolean>()
const listeners = new Set<() => void>()
let version = 0

function emit(): void {
    version += 1
    for (const listener of [...listeners]) {
        try {
            listener()
        } catch {
            // A broken subscriber must not stop the others (or the gate).
        }
    }
}

/** Current in-memory grant; absent means "ask" (the safe default). */
export function isHostApprovalGranted(conversationId: string): boolean {
    return grants.get(conversationId) === true
}

/** Subscribe to grant changes from any surface. */
export function subscribeHostApprovalGrants(listener: () => void): () => void {
    listeners.add(listener)
    return () => {
        listeners.delete(listener)
    }
}

/** Monotonic counter, exported for tests / external-store snapshots. */
export function hostApprovalGrantVersion(): number {
    return version
}

/**
 * Load the persisted grant for a conversation once. Once a value exists in
 * memory (loaded or toggled) a later load never overrides it, so a slow read
 * cannot undo an explicit user toggle from another surface.
 */
export async function loadHostApprovalGrant(
    conversationId: string,
    storage?: HostApprovalGrantStorage,
): Promise<boolean> {
    if (grants.has(conversationId)) return grants.get(conversationId) === true
    let allowed = false
    if (storage) {
        try {
            const entry = await storage.get<HostApprovalGrantRecord>(hostApprovalGrantKey(conversationId))
            allowed = entry?.value?.allowed === true
        } catch {
            // Unreadable storage behaves like "not granted": fail toward asking.
            allowed = false
        }
    }
    if (!grants.has(conversationId)) {
        grants.set(conversationId, allowed)
        emit()
    }
    return grants.get(conversationId) === true
}

/**
 * Toggle the session grant. Memory updates synchronously (so the executor sees
 * it immediately); persistence is best-effort and reported as a rejection-free
 * promise.
 */
export async function setHostApprovalGrant(
    conversationId: string,
    allowed: boolean,
    storage?: HostApprovalGrantStorage,
): Promise<void> {
    const next = allowed === true
    if (grants.get(conversationId) !== next) {
        grants.set(conversationId, next)
        emit()
    }
    if (!storage) return
    try {
        await storage.set<HostApprovalGrantRecord>(hostApprovalGrantKey(conversationId), {
            allowed: next,
            updatedAt: Date.now(),
        })
    } catch {
        // The in-memory decision still holds for this renderer; a later mount
        // falls back to asking, which is the safe failure mode.
    }
}
