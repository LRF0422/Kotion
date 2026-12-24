/**
 * Agent runtime registration — the host side of the SDK's transport seam.
 *
 * The agent SDK lives in @kn/common and must not hard-code the product gateway
 * path or the auth/session policy (docs/PACKAGE_BOUNDARIES.md: common owns
 * contracts, not product policy). This module owns both and registers them on
 * startup via {@link registerAgentRuntime}; the SDK then resolves the transport
 * lazily on first request.
 *
 * Kept deliberately tiny: any additional concrete runtime policy (persistence,
 * tab lock) belongs here too as the SDK is inverted further.
 */

import {
    authorizedFetch,
    configureAgentClientFactory,
    configureAgentPersistence,
    configureAgentStreamBudget,
    configureAgentTransport,
    createConfiguredAgentClient,
    resolveStorage,
    type AgentPersistence,
} from '@kn/common'
import { RunLock, RunStore } from './browser-persistence'
import { SqliteAgentRunStore } from './sqlite-persistence'
import { createAgentStateApi } from '../host/api-transport'
import { createLocalFirstAgentLlmClient } from '../host/local-llm-transport'
import { installLocalModelCatalog } from '../local-ai-config'
import { LocalAgentState } from '../host/local-agent-state'
import { LocalAgentSessions } from '../host/local-agent-sessions'
import { LocalAgentMemory } from '../host/local-agent-memory'
import { LocalAgentToolCalls } from '../host/local-agent-tool-calls'
import { HostedAgentClient } from '../host/hosted-agent-client'

/** Gateway route that fronts the knowledge-agent service. */
export const AGENT_API_BASE = '/api/knowledge-agent/api/agent/v1'

/** Register the concrete transport once, at application startup. */
export function registerAgentRuntime(): void {
    installLocalModelCatalog()
    configureAgentTransport({
        // JWT-aware fetch: adds the auth header and handles session expiry.
        fetch: (input, init) => authorizedFetch(input, init),
        apiBase: AGENT_API_BASE,
    })
    // The run/tool-result cache is write-behind SQLite when the host has
    // durable storage; the in-memory store is shared by every surface so a
    // hydrate or legacy import cannot overwrite another surface's newer write.
    // The tab lock stays a Web Locks/localStorage coordination primitive (not
    // user data). The return annotation is the compile-time assertion that the
    // implementation still satisfies the @kn/common AgentPersistence contract.
    let sqliteRunStore: SqliteAgentRunStore | null = null
    configureAgentPersistence((): AgentPersistence => {
        const storage = resolveStorage()
        if (storage?.durable) {
            sqliteRunStore ??= new SqliteAgentRunStore(storage, {
                legacy: typeof localStorage !== 'undefined' ? localStorage : null,
            })
            return { store: sqliteRunStore, lock: new RunLock() }
        }
        return { store: new RunStore(), lock: new RunLock() }
    })
    // Cap concurrent live run streams per client. Every open run costs a
    // permanently-open HTTP connection, so an unbounded fan-out of delegated
    // agents starves ordinary API calls (the browser caps ~6 per HTTP/1.1
    // origin). One slot stays reserved for the conversation; children attach
    // later from their durable event log via afterSeq, losing nothing.
    configureAgentStreamBudget({ maxConcurrentStreams: 4, reservedForRootStreams: 1 })
    // The run loop now lives here. One singleton host per renderer: two surfaces
    // (workbench, dock, editor panel) must share its run registry, not claim the
    // same run twice. The factory is lazy so the transport registered above is
    // ready before the first client is constructed.
    configureAgentClientFactory(() => {
        if (!hosted) {
            // The run ledger is local when the host has durable storage
            // (Electron SQLite); only a build without storage falls back to the
            // old HTTP state transport.
            const storage = resolveStorage()
            const sessions = storage ? new LocalAgentSessions(storage) : undefined
            const memory = storage ? new LocalAgentMemory(storage) : undefined
            const toolCalls = storage ? new LocalAgentToolCalls(storage) : undefined
            hosted = new HostedAgentClient({
                state: storage
                    ? new LocalAgentState(storage, {
                          ...(sessions ? { sessions } : {}),
                          ...(memory ? { memory } : {}),
                      })
                    : createAgentStateApi(),
                llm: createLocalFirstAgentLlmClient(),
                ...(sessions ? { sessions } : {}),
                ...(memory ? { memory } : {}),
                ...(toolCalls ? { toolCalls } : {}),
                ...(sessions && memory ? { profileExtraction: true } : {}),
                ...(sessions ? { threadSummary: true } : {}),
                ...(storage ? { storage } : {}),
            })
        }
        return hosted
    })
    // Adopt runs nobody is executing: a refresh/crash left a lease behind, or a
    // goal/team run was created while this client was offline. A live lease on
    // another device makes the claim fail, so this cannot steal active work.
    if (hostRecoveryTimer === null && typeof setInterval === 'function') {
        hostRecoveryTimer = setInterval(() => {
            void runHostTick()
        }, 20_000)
    }
}

async function runHostTick(): Promise<void> {
    // Background goals/teams/orphan recovery must run even if no chat surface
    // has needed the lazy client yet; otherwise a restart leaves every queued
    // run idle until someone opens a chat. The factory is a singleton and the
    // transport is registered before the interval starts.
    const client = hosted ?? (createConfiguredAgentClient() as HostedAgentClient | null)
    if (!client || hostTickRunning) return
    if (!hosted) hosted = client
    hostTickRunning = true
    try {
        // Goals first: it may create runs, which the orphan sweep would
        // otherwise only pick up on the next tick.
        // Each subsystem is isolated: a failing goal endpoint must not skip
        // team settlement or orphan recovery for the entire process lifetime.
        try {
            await client.tickGoals()
        } catch (error) {
            console.warn('[agent-host] goal tick failed', error)
        }
        try {
            await client.tickTeam()
        } catch (error) {
            console.warn('[agent-host] team tick failed', error)
        }
        try {
            await client.recoverOrphanedRuns()
        } catch (error) {
            console.warn('[agent-host] orphan recovery failed', error)
        }
    } finally {
        hostTickRunning = false
    }
}

let hosted: HostedAgentClient | null = null
let hostRecoveryTimer: ReturnType<typeof setInterval> | null = null
let hostTickRunning = false
