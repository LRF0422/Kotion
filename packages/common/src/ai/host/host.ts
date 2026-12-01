/**
 * What a "host" is, and when one host may adopt another host's run.
 *
 * A host is one running client that can execute a loop: a browser tab or an
 * Electron window. It has an identity that survives reloads (`hostId`, stored
 * locally), a per-window identity (`deviceId`) and a **capability set** — the
 * tools it can actually execute. That last part is what makes adoption honest:
 * plugin tools, editor tools and desktop capabilities are not available on
 * every client, so taking over a run whose catalog you cannot honour would
 * produce a stream of "unknown tool" failures instead of work.
 *
 * The rule is: adoption is allowed, missing tools are **reported**, and the
 * calls that need them fail with an actionable error. Refusing to adopt at all
 * would strand a run every time a tab closes; pretending the tools exist would
 * be worse.
 */

import type { AgentRunEnvelope } from './protocol'

export type AgentHostPlatform = 'web' | 'desktop'

/** Stable-ish identity of one client installation. */
export interface AgentHostDescriptor {
    /** Per-installation id (desktop: machine/install id; web: per-origin id). */
    hostId: string
    /** Per-window id. Two tabs share `hostId` but differ here. */
    deviceId?: string
    platform: AgentHostPlatform
    appVersion?: string
    /** Epoch millis; used to prefer the longest-lived host when several are eligible. */
    startedAt: number
}

/** What this host can execute. Kept to names, not schemas (specs come from the envelope). */
export interface AgentHostCapabilities {
    /** Tool names with a working implementation on this host. */
    tools: string[]
    /**
     * Whether goals/teams may be scheduled here. A browser tab that is about to
     * be closed should report `false`; the desktop app reports `true` while it
     * keeps a background window.
     */
    backgroundScheduling: boolean
    /** Model ids this host can render images for, if relevant. */
    vision?: boolean
}

export interface AgentHost {
    readonly descriptor: AgentHostDescriptor
    capabilities(): AgentHostCapabilities
    /** Claim (if needed) and execute a run to its next parked/terminal state. */
    claimAndRun(runId: string): Promise<void>
    /** Reattach without claiming — used by the UI to follow another host's run. */
    follow(runId: string): Promise<void>
    cancel(runId: string, reason?: string): Promise<void>
    /** Scheduler tick: due goals, pending team events, expired leases. */
    tick(now?: number): Promise<void>
    shutdown(): Promise<void>
}

/**
 * Tool names the envelope requires that this host cannot execute. Empty means
 * adoption is lossless. Sorted + de-duplicated so the same diff is easy to
 * render and to compare in tests.
 */
export function missingRunCapabilities(
    envelope: Pick<AgentRunEnvelope, 'toolCatalog' | 'deferredTools' | 'noTools'>,
    capabilities: Pick<AgentHostCapabilities, 'tools'>
): string[] {
    if (envelope.noTools) return []
    const available = new Set(capabilities.tools)
    const required = new Set<string>()
    for (const tool of envelope.toolCatalog) required.add(tool.name)
    for (const tool of envelope.deferredTools ?? []) required.add(tool.name)
    const missing: string[] = []
    for (const name of required) {
        if (!available.has(name)) missing.push(name)
    }
    return missing.sort()
}

export interface AgentAdoptionReport {
    adoptable: boolean
    missingTools: string[]
    /** Human-readable reason to surface in the run banner. */
    reason?: string
}

/**
 * Decide whether to adopt a run on this host. A run with missing tools is still
 * adoptable — the UI shows which capabilities are degraded, and calls to them
 * fail individually. Only `noTools` runs from a future protocol version are
 * refused elsewhere (see the claim's `protocolVersion`).
 */
export function adoptionReport(
    envelope: Pick<AgentRunEnvelope, 'toolCatalog' | 'deferredTools' | 'noTools'>,
    capabilities: Pick<AgentHostCapabilities, 'tools'>
): AgentAdoptionReport {
    const missingTools = missingRunCapabilities(envelope, capabilities)
    if (missingTools.length === 0) return { adoptable: true, missingTools }
    return {
        adoptable: true,
        missingTools,
        reason:
            '该运行需要 ' +
            missingTools.length +
            ' 个当前客户端没有的工具（' +
            missingTools.slice(0, 5).join(', ') +
            (missingTools.length > 5 ? '…' : '') +
            '），这些调用会失败，其余不受影响。',
    }
}

/**
 * Which host should run a background job when several are online. Deterministic
 * so two clients independently agree without a coordination round trip; the
 * server lease still decides the winner.
 */
export function preferredBackgroundHost(
    hosts: ReadonlyArray<{ descriptor: AgentHostDescriptor; capabilities: AgentHostCapabilities }>
): AgentHostDescriptor | null {
    const eligible = hosts.filter(host => host.capabilities.backgroundScheduling)
    if (eligible.length === 0) return null
    return eligible
        .slice()
        .sort((a, b) => {
            // Desktop first (it survives a closed tab), then the oldest process.
            const platform = platformRank(a.descriptor.platform) - platformRank(b.descriptor.platform)
            if (platform !== 0) return platform
            if (a.descriptor.startedAt !== b.descriptor.startedAt) {
                return a.descriptor.startedAt - b.descriptor.startedAt
            }
            return a.descriptor.hostId.localeCompare(b.descriptor.hostId)
        })[0].descriptor
}

function platformRank(platform: AgentHostPlatform): number {
    return platform === 'desktop' ? 0 : 1
}