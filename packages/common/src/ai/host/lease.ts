/**
 * Lease + fencing rules for client-hosted runs.
 *
 * A run is executed by exactly one host at a time, and hosts are unreliable:
 * tabs are closed, laptops sleep, the network partitions. The classic failure
 * is not "no host" but **two hosts**: host A sleeps past its TTL, host B claims
 * and starts writing, A wakes up and keeps appending. The fence is what makes
 * that harmless — every write carries the token it was issued, and the server
 * rejects anything but the current token.
 *
 * These are the pure decisions the client and the server must agree on. The
 * mechanisms (Web Locks for same-origin tabs, DB row locks for cross-device)
 * are transport details and live outside this module.
 */

import type { RunStatus } from '../agent/types'
import type { AgentFence, AgentRunLease } from './protocol'
import { isTerminalStatus } from './run-machine'

/** Clock skew tolerated when judging a lease as expired (ms). */
export const LEASE_CLOCK_SKEW_MS = 2_000

/** Default lease lifetime. Long enough to survive a slow tool, short enough to fail over. */
export const DEFAULT_LEASE_TTL_MS = 30_000

/** Default heartbeat cadence: a third of the TTL leaves room for two lost beats. */
export const DEFAULT_LEASE_HEARTBEAT_MS = 10_000

/**
 * Extra wait before another host may take an expired lease. Guards the window
 * where the old host is merely throttled (a background tab can be limited to
 * one timer per minute) but still believes it is alive. Fencing still rejects
 * its writes; the cooldown is what keeps it from *starting* side effects.
 */
export const LEASE_CLAIM_COOLDOWN_MS = 2_000

/** Is the lease still valid at `now`? Expiry is inclusive to stay conservative. */
export function leaseIsLive(lease: AgentRunLease | null | undefined, now: number): boolean {
    if (!lease) return false
    if (!Number.isFinite(lease.expiresAt)) return false
    return now < lease.expiresAt + LEASE_CLOCK_SKEW_MS
}

/** How long until the lease must be renewed; 0 when already due. */
export function renewalDelayMs(lease: AgentRunLease, now: number, heartbeatMs = DEFAULT_LEASE_HEARTBEAT_MS): number {
    const dueAt = lease.acquiredAt + heartbeatMs
    return Math.max(0, dueAt - now)
}

/**
 * May this host claim the run? `token` is only advisory here — the server makes
 * the final atomic decision; this keeps the client from spamming a claim it
 * knows will lose.
 */
export function canClaim(
    lease: AgentRunLease | null | undefined,
    now: number,
    hostId?: string,
    cooldownMs = LEASE_CLAIM_COOLDOWN_MS
): { ok: boolean; reason?: 'held_by_other' | 'already_owned' } {
    // Claimability uses expiry + cooldown, not the skew-tolerant liveness
    // window: a host must not take over the instant the old lease lapses.
    if (!lease || now >= lease.expiresAt + Math.max(0, cooldownMs)) return { ok: true }
    if (hostId && lease.hostId === hostId) return { ok: false, reason: 'already_owned' }
    return { ok: false, reason: 'held_by_other' }
}

/**
 * The token a new claim receives. Strictly greater than the last issued token,
 * so an old host's in-flight write can never be mistaken for the new owner's.
 */
export function nextFencingToken(previousToken: number | null | undefined): number {
    const previous = Number.isFinite(previousToken ?? NaN) ? Number(previousToken) : 0
    return Math.max(0, Math.floor(previous)) + 1
}

/** Does a write carry the currently-issued fence? Equality, not `>=`. */
export function fenceMatches(currentToken: number, presentedToken: number): boolean {
    return Number.isFinite(presentedToken) && presentedToken === currentToken
}

/**
 * A write is acceptable only when it comes from the lease owner with the
 * current token. `runId`/`hostId` are checked as well so a malformed request
 * cannot smuggle a valid token across runs.
 */
export function fenceIsValid(lease: AgentRunLease | null | undefined, fence: AgentFence, now?: number): boolean {
    if (!lease) return false
    if (lease.runId !== fence.runId) return false
    if (lease.hostId !== fence.hostId) return false
    if (!fenceMatches(lease.fencingToken, fence.fencingToken)) return false
    if (now !== undefined && !leaseIsLive(lease, now)) return false
    return true
}

/**
 * A host must stop writing as soon as it knows it lost the lease, even if it
 * believes it is still alive. `status` is consulted because a run that reached
 * a terminal state must not be resurrected by a late renewal.
 */
export function mustStopWriting(status: RunStatus, lease: AgentRunLease | null | undefined, now: number): boolean {
    if (isTerminalStatus(status)) return true
    if (!lease) return true
    return !leaseIsLive(lease, now)
}

/**
 * How long to wait after `LEASE_HELD` before retrying a claim. Exponential,
 * capped, with jitter supplied by the caller so a thundering herd of tabs
 * does not retry in lockstep.
 */
export function claimRetryDelayMs(attempt: number, jitter = 0): number {
    const base = 500
    const cap = 10_000
    const exp = Math.min(cap, base * Math.pow(2, Math.max(0, attempt)))
    const boundedJitter = Math.max(0, Math.min(1, jitter))
    return Math.round(exp * (0.75 + boundedJitter * 0.5))
}