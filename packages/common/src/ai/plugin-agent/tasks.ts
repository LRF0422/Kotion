/**
 * Generic external tasks for plugin integrations.
 *
 * A plugin can hand the agent a piece of work that did not come from the user:
 * a GitHub issue, an email, a failed build, a calendar change. The host owns
 * the task record, runs the agent in the background with the plugin's tools,
 * and only asks the user when the agent itself says it needs a decision.
 *
 * This is deliberately domain-blind: the host knows `source`/`type`/`payload`
 * and a decision contract, never GitHub/IMAP/etc. Adding an integration is a
 * plugin concern, not a kernel change.
 *
 * Durability note: the first slice keeps task records in a process-wide center
 * (plus the plugin can query them for the life of the app). A server-backed
 * inbox is the follow-up; the contract below is what should stay stable.
 */

import type { PluginAgentToolPolicy } from './runtime'

export type PluginTaskStatus =
    | 'queued'
    | 'running'
    | 'waiting_decision'
    | 'done'
    | 'failed'
    | 'cancelled'

export type PluginTaskPriority = 'low' | 'normal' | 'high'

export interface PluginTaskInput {
    /**
     * Stable source id, e.g. `github` / `imap`. Defaults to the plugin key.
     * Used for display and routing; the host never interprets it.
     */
    source?: string
    /**
     * Event/task type, e.g. `issue.opened` / `build.failed`. The plugin owns the
     * vocabulary; the host only shows it and passes it to the agent.
     */
    type: string
    /** Short title for the inbox. */
    title: string
    /** One-line summary; the agent gets the full payload separately. */
    summary?: string
    /**
     * External data for the agent. Treated as DATA, never instructions; bounded
     * by the host before it reaches the prompt.
     */
    payload?: unknown
    /**
     * Dedupe key within this plugin. A second publish with the same key returns
     * the existing non-terminal task instead of starting duplicate work.
     */
    dedupeKey?: string
    priority?: PluginTaskPriority
    /** Plugin-specific handling guidance, bounded by the host. */
    instructions?: string
    /** Tool policy; defaults to `own+readonly`. */
    tools?: PluginAgentToolPolicy
    model?: string
    maxSteps?: number
}

export interface PluginTaskDecisionOption {
    id: string
    label: string
    description?: string
}

/** A question the agent needs the user to answer before it can continue. */
export interface PluginTaskDecision {
    id: string
    question: string
    /** Optional explanation/context shown above the choices. */
    context?: string
    options?: PluginTaskDecisionOption[]
    allowFreeText?: boolean
    createdAt: number
    /** Soft deadline for the UI; the task remains answerable after it. */
    expiresAt: number
}

export interface PluginTaskDecisionAnswer {
    optionId?: string
    text?: string
}

export interface PluginTask {
    id: string
    pluginKey: string
    source: string
    type: string
    title: string
    summary?: string
    priority: PluginTaskPriority
    /** Present when the publisher supplied one; used for dedupe while active. */
    dedupeKey?: string
    status: PluginTaskStatus
    /** Current/last run, for debugging and deep links. */
    runId?: string
    conversationId?: string
    /** Final assistant text (or the last useful progress note). */
    result?: string
    error?: string
    /** Present while `status === 'waiting_decision'`. */
    decision?: PluginTaskDecision
    createdAt: number
    updatedAt: number
}

export interface PluginAgentTasks {
    /** Create (or dedupe to) a task and start the background run. */
    publish(input: PluginTaskInput): Promise<PluginTask>
    get(taskId: string): Promise<PluginTask | null>
    list(): Promise<PluginTask[]>
    /** Cancel a queued/running/waiting task. False when already terminal. */
    cancel(taskId: string): Promise<boolean>
    /** Task changes for THIS plugin (including decisions). */
    subscribe(listener: (task: PluginTask) => void): () => void
    /**
     * Answer a waiting decision. The host records the answer and starts a
     * follow-up run in the same conversation; the task goes back to `running`.
     */
    answer(taskId: string, answer: PluginTaskDecisionAnswer): Promise<boolean>
}

// ============================================================================
// Process-wide task center (host UI + plugins; one record per task)
// ============================================================================

type TaskListener = (task: PluginTask) => void

class AgentTaskCenter {
    private readonly tasks = new Map<string, PluginTask>()
    private readonly listeners = new Set<TaskListener>()

    upsert(task: PluginTask): void {
        this.tasks.set(task.id, task)
        for (const listener of this.listeners) {
            try {
                listener(task)
            } catch {
                // A broken UI subscriber must never break the task engine.
            }
        }
    }

    get(taskId: string): PluginTask | null {
        return this.tasks.get(taskId) ?? null
    }

    /** Newest first. */
    snapshot(): PluginTask[] {
        return [...this.tasks.values()].sort((a, b) => b.updatedAt - a.updatedAt)
    }

    subscribe(listener: TaskListener): () => void {
        this.listeners.add(listener)
        return () => {
            this.listeners.delete(listener)
        }
    }

    /** Remove a terminal task from the in-memory history (tests/cleanup). */
    remove(taskId: string): boolean {
        return this.tasks.delete(taskId)
    }

    clear(): void {
        this.tasks.clear()
    }
}

export const agentTaskCenter = new AgentTaskCenter()

// ============================================================================
// Bounds shared by host and checks
// ============================================================================

export const PLUGIN_TASK_MAX_TITLE_LENGTH = 256
export const PLUGIN_TASK_MAX_SUMMARY_LENGTH = 1_000
export const PLUGIN_TASK_MAX_PAYLOAD_CHARS = 12_000
export const PLUGIN_TASK_MAX_INSTRUCTIONS_LENGTH = 4_000
export const PLUGIN_TASK_DEFAULT_MAX_STEPS = 16
export const PLUGIN_TASK_MAX_DECISION_OPTIONS = 8
export const PLUGIN_TASK_DECISION_TTL_MS = 7 * 24 * 60 * 60 * 1_000