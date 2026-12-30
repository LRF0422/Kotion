/**
 * Tool Approval Registry — the host-side channel between a tool that needs a
 * human decision and the UI that asks for it.
 *
 * Pure logic: no React, no plugin dependency, no transport. The executor hands
 * every tool `requestApproval` (see `tool-executor.ts`), that channel files a
 * pending entry here, the surface renders it, and `decide()` settles the
 * tool's promise. The host may create private registries (tests, multiple
 * windows); {@link toolApprovals} is the default one the SDK wiring uses.
 *
 * Guarantees the rest of the system relies on:
 *  - **Idempotent by (scope, callId).** A concurrent/replayed request in the
 *    same owner scope returns the SAME promise, so one call can never produce
 *    two approval cards, and a late replay after the decision returns the
 *    recorded decision instead of asking again. A different scope (another
 *    conversation/run) must not inherit that decision.
 *  - **Never hangs.** A pending request auto-denies after `timeoutMs`
 *    (default 5 minutes), and `cancelAll` / `cancelScope` deny everything a
 *    cancelled run still owes.
 *  - **Fail closed.** A missing/duplicated/throwing decision path only ever
 *    results in a denial; nothing here can approve on its own.
 *  - **Stable snapshots.** `snapshot()`/`get()` return referentially stable
 *    values between changes, so `useSyncExternalStore` (see
 *    `kernel/use-tool-approval.ts`) can subscribe without render loops.
 */

import type { ToolApprovalDecision, ToolApprovalRequest } from '../types'
import { isHostApprovalGranted } from './session-approval'

/** Default auto-deny window for a pending approval. */
export const DEFAULT_TOOL_APPROVAL_TIMEOUT_MS = 5 * 60 * 1000

/** Reason recorded when a run/UI is torn down with approvals still pending. */
export const TOOL_APPROVAL_CANCELLED_REASON = '操作已取消，审批自动拒绝'

/** Bound on remembered decisions (late replays of old callIds). */
const DECIDED_CACHE_LIMIT = 256

/** One approval the user has been asked to decide. */
export interface PendingToolApproval {
    callId: string
    request: ToolApprovalRequest
    /**
     * Owner scope (usually the conversation id). Lets a run cancel exactly its
     * own approvals instead of every approval in the window.
     */
    scope: string | null
    createdAt: number
    /** Absolute deadline; the entry auto-denies at this point. */
    expiresAt: number
}

/** Options for {@link ToolApprovalRegistry.request}. */
export interface ToolApprovalRequestOptions {
    /** Owner scope (conversation id) for scoped cancellation. */
    scope?: string | null
    /**
     * Optional sink for a durable decision (server ledger). Called exactly once
     * per request when it settles (human decision, timeout or cancellation).
     */
    onDecision?: (decision: ToolApprovalDecision) => void
}

export type ToolApprovalListener = () => void

interface PendingEntry {
    public: PendingToolApproval
    /** Scope-aware map key; the public callId alone is not globally unique. */
    key: string
    promise: Promise<ToolApprovalDecision>
    resolve: (decision: ToolApprovalDecision) => void
    timer: ReturnType<typeof setTimeout> | null
    onDecision?: (decision: ToolApprovalDecision) => void
}

interface DecidedEntry {
    callId: string
    scope: string | null
    decision: ToolApprovalDecision
}

/**
 * A provider's tool-call id is only unique inside its own response/run. Keep
 * the owner scope in the key so an approval from one session can never be
 * replayed into another even if an id collides.
 */
function storageKey(scope: string | null, callId: string): string {
    return JSON.stringify([scope, callId])
}

function normalizeTimeout(timeoutMs: number | undefined): number {
    if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
        return DEFAULT_TOOL_APPROVAL_TIMEOUT_MS
    }
    return Math.max(1, Math.floor(timeoutMs))
}

export class ToolApprovalRegistry {
    private readonly pending = new Map<string, PendingEntry>()
    /** Decisions already made, kept for a bounded window (late replays). */
    private readonly decided = new Map<string, DecidedEntry>()
    private readonly listeners = new Set<ToolApprovalListener>()
    private snapshotCache: PendingToolApproval[] | null = null

    /**
     * File an approval request for one call. The returned promise ALWAYS
     * settles (decision, timeout, or cancellation) and never rejects.
     *
     * Calling it twice with the same (scope, callId) is safe: the second caller
     * gets the same promise (or the already-recorded decision), never a second
     * prompt. A different scope starts a separate request.
     */
    request(
        callId: string,
        request: ToolApprovalRequest,
        options: ToolApprovalRequestOptions = {},
    ): Promise<ToolApprovalDecision> {
        const scope = options.scope ?? null
        const key = storageKey(scope, callId)
        // `block` is a declaration that the operation is NOT approvable: the
        // tool must reject on its own (see ToolApprovalRequest#level). It is
        // checked before the pending/decided fast paths so a host-level
        // confirmation for the same call can never satisfy a tool's later
        // block declaration (the generic gate and the tool share the callId).
        if (request.level === 'block') {
            const decision: ToolApprovalDecision = {
                allowed: false,
                reason: '该操作被标记为不可审批（block），已拒绝执行',
            }
            if (this.pending.has(key)) {
                this.settle(key, decision)
            } else {
                this.remember(key, { callId, scope, decision })
            }
            return Promise.resolve(decision)
        }
        // A per-conversation "always allow" grant covers every confirmable
        // tool request in that conversation (the host gate AND any tool-owned
        // approval). Block declarations above are never covered. Scope is the
        // conversation id for chat surfaces; plugin-run scopes are different
        // and stay in the plugin approval inbox.
        if (scope && isHostApprovalGranted(scope)) {
            const decision: ToolApprovalDecision = {
                allowed: true,
                note: '本会话已开启自动允许',
            }
            this.remember(key, { callId, scope, decision })
            return Promise.resolve(decision)
        }
        const existing = this.pending.get(key)
        if (existing) return existing.promise
        const decided = this.decided.get(key)
        if (decided) return Promise.resolve(decided.decision)

        const timeoutMs = normalizeTimeout(request.timeoutMs)
        const now = Date.now()
        let resolve!: (decision: ToolApprovalDecision) => void
        const promise = new Promise<ToolApprovalDecision>(res => { resolve = res })
        const entry: PendingEntry = {
            public: {
                callId,
                request,
                scope,
                createdAt: now,
                expiresAt: now + timeoutMs,
            },
            key,
            promise,
            resolve,
            timer: null,
            onDecision: options.onDecision,
        }
        entry.timer = setTimeout(() => {
            this.settle(key, {
                allowed: false,
                reason: `审批超时（${Math.round(timeoutMs / 1000)} 秒），已自动拒绝`,
            })
        }, timeoutMs)
        this.pending.set(key, entry)
        this.invalidate()
        this.notify()
        return promise
    }

    /**
     * Resolve a pending approval. Returns false when the call has no pending
     * entry (already decided, timed out, cancelled, or never asked) — a late or
     * duplicated click is a no-op, never an error.
     *
     * Passing `scope` resolves only that scope's entry. Without it, an
     * ambiguous callId (the same id pending in two scopes) is refused rather
     * than guessing which human decision the card belongs to.
     */
    decide(callId: string, decision: ToolApprovalDecision, scope?: string | null): boolean {
        const entry = this.findPending(callId, scope)
        if (!entry) return false
        // Normalise the decision so a malformed object can only ever deny.
        const normalised: ToolApprovalDecision = decision?.allowed === true
            ? { allowed: true, ...(decision.note ? { note: decision.note } : {}) }
            : { allowed: false, ...(decision?.reason ? { reason: decision.reason } : {}) }
        this.settle(entry.key, normalised)
        return true
    }

    /** True when a card is pending OR a decision is remembered for this call. */
    has(callId: string, scope?: string | null): boolean {
        if (scope !== undefined) {
            const key = storageKey(scope, callId)
            return this.pending.has(key) || this.decided.has(key)
        }
        return this.pendingForCall(callId).length > 0
            || Array.from(this.decided.values()).some(entry => entry.callId === callId)
    }

    /** The pending approval for a call, or undefined. Stable while pending. */
    get(callId: string, scope?: string | null): PendingToolApproval | undefined {
        if (scope !== undefined) return this.pending.get(storageKey(scope, callId))?.public
        const matches = this.pendingForCall(callId)
        return matches.length === 1 ? matches[0].public : undefined
    }

    /** Every pending approval, oldest first. Stable between changes. */
    snapshot(): PendingToolApproval[] {
        if (!this.snapshotCache) {
            this.snapshotCache = [...this.pending.values()]
                .map(entry => entry.public)
                .sort((a, b) => a.createdAt - b.createdAt)
        }
        return this.snapshotCache
    }

    /** Number of approvals still waiting for a human. */
    get size(): number {
        return this.pending.size
    }

    /** Subscribe to pending/resolved changes. Returns the unsubscribe. */
    subscribe(listener: ToolApprovalListener): () => void {
        this.listeners.add(listener)
        return () => {
            this.listeners.delete(listener)
        }
    }

    /**
     * Deny every pending approval owned by `scope` (a run cancel / tab close).
     * Returns how many were denied.
     */
    cancelScope(scope: string | null, reason?: string): number {
        let cancelled = 0
        for (const [key, entry] of [...this.pending.entries()]) {
            if (entry.public.scope !== scope) continue
            this.settle(key, { allowed: false, reason: reason ?? TOOL_APPROVAL_CANCELLED_REASON })
            cancelled += 1
        }
        return cancelled
    }

    /** Deny every pending approval (tests / whole-window teardown). */
    cancelAll(reason?: string): number {
        const keys = [...this.pending.keys()]
        for (const key of keys) {
            this.settle(key, { allowed: false, reason: reason ?? TOOL_APPROVAL_CANCELLED_REASON })
        }
        return keys.length
    }

    /** Deny everything, drop listeners and remembered decisions (unmount). */
    dispose(): void {
        this.cancelAll()
        this.listeners.clear()
        this.decided.clear()
        this.invalidate()
    }

    private pendingForCall(callId: string): PendingEntry[] {
        return [...this.pending.values()].filter(entry => entry.public.callId === callId)
    }

    private findPending(callId: string, scope?: string | null): PendingEntry | undefined {
        if (scope !== undefined) return this.pending.get(storageKey(scope, callId))
        const matches = this.pendingForCall(callId)
        return matches.length === 1 ? matches[0] : undefined
    }

    private settle(key: string, decision: ToolApprovalDecision): void {
        const entry = this.pending.get(key)
        if (!entry) return
        this.pending.delete(key)
        if (entry.timer) {
            clearTimeout(entry.timer)
            entry.timer = null
        }
        this.remember(key, {
            callId: entry.public.callId,
            scope: entry.public.scope,
            decision,
        })
        this.invalidate()
        // Resolve BEFORE notifying: the awaiting tool can resume while the UI
        // re-renders the resolved state in the same tick.
        entry.resolve(decision)
        try {
            entry.onDecision?.(decision)
        } catch (error) {
            console.warn('[agent] tool approval decision sink failed:', error)
        }
        this.notify()
    }

    private remember(key: string, entry: DecidedEntry): void {
        this.decided.set(key, entry)
        while (this.decided.size > DECIDED_CACHE_LIMIT) {
            const oldest = this.decided.keys().next().value
            if (oldest === undefined) break
            this.decided.delete(oldest)
        }
    }

    private invalidate(): void {
        this.snapshotCache = null
    }

    private notify(): void {
        for (const listener of [...this.listeners]) {
            try {
                listener()
            } catch (error) {
                // A broken subscriber must not break the approval channel.
                console.warn('[agent] tool approval subscriber failed:', error)
            }
        }
    }
}

/** Create an isolated registry (tests, multi-window hosts). */
export function createToolApprovalRegistry(): ToolApprovalRegistry {
    return new ToolApprovalRegistry()
}

/**
 * The default process-wide registry used by the SDK wiring. One host window has
 * one approval surface, and callIds are unique per run, so a single board is
 * both sufficient and what lets a card anywhere in the conversation decide a
 * call filed by the executor.
 */
export const toolApprovals = new ToolApprovalRegistry()
