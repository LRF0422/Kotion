/**
 * useEditorAgent — the editor-facing React hook over the AgentCore SDK.
 *
 * Owns one run's lifecycle: start / attach (断点恢复) / resume / cancel, the
 * typed event stream, frontend tool auto-execution, plan approval and budget
 * continuation. The host supplies the editor tool specs + executables; the
 * hook never touches editor internals.
 */

import { useCallback, useEffect, useMemo, useReducer, useRef, useState, useSyncExternalStore } from 'react'
import type { OnToolExecution, ToolsRecord } from '../types'
import { AgentClient } from './client'
import { createConfiguredAgentClient } from './client-factory'
import { AgentControlError } from './events'
import { EditorToolExecutor, type ToolExecutionResult } from './tool-executor'
import { TOOL_APPROVAL_CANCELLED_REASON, toolApprovals } from './tool-approval'
import type { ToolApprovalDecision, ToolApprovalRequest } from '../types'
import { useSubRuns } from './use-sub-runs'
import { usePendingToolExecution } from './use-pending-tools'
import { useAgentStream } from './use-agent-stream'
import { useBackgroundTaskNotifications } from './use-background-task-notifications'
import { useFormRequestNotifications } from './use-form-request-notifications'
import { backgroundTasks, type BackgroundTaskView } from './background-tasks'
import { formRequests, type FormRequestView } from './form-requests'
import { USER_STOPPED_TURN_NOTE, joinContextNote } from './stopped-turn'
import { isMissingRunError, isPermanentTransportError } from './retry-policy'
import { createAgentPersistence, type AgentRunStore, type AgentTabLock } from './persistence'
import type {
    AgentChatMessage,
    AgentEvent,
    AgentSkillInput,
    AgentToolSpec,
    NativeToolPolicy,
    ResumePayload,
    RunUsage,
    RunView,
} from './types'
import { parseToolArgs, TERMINAL_EVENT_TYPES } from './types'
import {
    type HostApprovalGrantStorage,
    isHostApprovalGranted,
    loadHostApprovalGrant,
    setHostApprovalGrant,
    subscribeHostApprovalGrants,
} from './session-approval'
import { getSessionPageBinding, type SessionPageBinding } from '../session-page-binding'
import { inferToolNeedsEditor } from '../discovery/tool-metadata'
import { isPluginTaskConversation } from '../plugin-agent/task-session'
import { reducer, initialState } from './editor-agent-state'
import type {
    AgentStepRecord,
    EditorAgentPhase,
    EditorAgentState,
    SubRunRecord,
    ToolCallRecord,
} from './editor-agent-state'

// Re-exported so the existing public surface (@kn/common agent types) is
// unchanged after the state machine moved to its own module.
export type {
    AgentStepRecord,
    EditorAgentPhase,
    EditorAgentState,
    SubRunRecord,
    ToolCallRecord,
} from './editor-agent-state'

const MAX_ATTACH_RETRIES = 5

/**
 * The latest user utterance in a turn's message list. `start` sends only the
 * new turn, and a turn submitted while another start is still in flight is
 * folded into the run that start produced instead of being dropped.
 */
function lastUserUtterance(messages: AgentChatMessage[]): AgentChatMessage | undefined {
    for (let index = messages.length - 1; index >= 0; index -= 1) {
        if (messages[index]?.role === 'user') return messages[index]
    }
    return undefined
}

/** Whether a user utterance carries anything the engine can accept. */
function hasUtteranceContent(utterance: AgentChatMessage | undefined): boolean {
    return Boolean(
        utterance
        && ((utterance.content && utterance.content.trim())
            || (utterance.contentParts && utterance.contentParts.length > 0))
    )
}

// ==================== hook ====================

export interface UseEditorAgentOptions {
    conversationId: string
    /** Client-declared editor tool specs (host builds them from its registry). */
    tools: AgentToolSpec[]
    /**
     * Engine-native tools the run may use. Defaults to `all`; Ask mode passes
     * `none`, and a surface with a custom-agent tool restriction passes
     * `state` so web/memory/delegate/team tools cannot bypass that restriction.
     */
    nativeToolPolicy?: NativeToolPolicy
    /**
     * Live editor-bound tool executables keyed by name. The optional owner is a
     * delegated sub-run id; hosts that bind children to their own editor return
     * that agent's tools instead of the conversation's.
     */
    resolveTools: (owner?: string | null) => ToolsRecord | Promise<ToolsRecord>
    /**
     * Read-only classification (write-lease decision). Mutating calls from two
     * agents on the same document are serialized instead of interleaving.
     */
    isReadOnlyTool?: (name: string) => boolean
    /**
     * Host veto for mutating calls, evaluated at call time. Returns false while
     * the bound editor is read-only (READ collaboration invitation, read-only
     * page) so the agent cannot write the shared Y.Doc programmatically.
     *
     * `owner` is the delegated child the call belongs to; a host that gives
     * children their own edit target must answer for the child's page.
     */
    canMutate?: (owner?: string | null) => boolean
    /**
     * Whether a tool needs a live editor. Editor-independent tools are executed
     * even while the edit target is not ready (see the frontend-tool gate);
     * unknown tools count as editor-bound.
     */
    needsEditor?: (name: string) => boolean
    skills?: AgentSkillInput[]
    /**
     * Tools past the provider's tool ceiling: callable from the first turn, but
     * advertised by name + signature only until the model calls one, so their
     * schemas stay out of the prompt. Produced by `buildAgentRunInputs`.
     */
    deferredTools?: AgentToolSpec[]
    spaceId?: string
    pageId?: string
    client?: AgentClient
    onToolExecution?: OnToolExecution
    /** Execute frontend tool calls automatically and resume (editor UX). */
    autoExecuteTools?: boolean
    /** Persist the run handle for refresh re-attach. */
    persist?: boolean
    /** Crash-recovery store; defaults to the host-registered persistence. */
    store?: AgentRunStore
    /** Cross-tab lock; defaults to the host-registered persistence. */
    lock?: AgentTabLock
    /**
     * Host-provided storage for the per-conversation host-gate grant. The
     * surface resolves it with `useStorageScope(HOST_APPROVAL_GRANT_NAMESPACE)`;
     * omitted → the grant is in-memory for this renderer session only.
     */
    hostApprovalStorage?: HostApprovalGrantStorage
    /**
     * Host resolver for the per-agent edit-target binding. Defaults to the
     * global registry for backward compatibility, but hosts should pass their
     * own so the SDK does not depend on a module-level singleton.
     */
    sessionBinding?: () => SessionPageBinding | null
    /**
     * Whether THIS run can execute a tool right now — surface scope plus live
     * state. Discovery tools (`load_skill`) answer for the asking run, so a
     * workbench run without a document is not offered document tools. Omit when
     * the surface can run everything it registered (the editor panel).
     */
    isToolAvailable?: (name: string) => boolean
    /**
     * Skill names THIS run may load, when the selected custom agent configured
     * an explicit skill list. Omit to allow every skill in the catalog. The
     * executor hands it to `load_skill`, which refuses anything else — otherwise
     * a per-agent restriction could be bypassed with one discovery call.
     */
    allowedSkills?: readonly string[] | null
    /**
     * Hard tool allow-list for this run, when the selected custom agent enabled
     * only some tools. Omit for "everything this surface could run". Kept
     * separate from `isToolAvailable` (a scope/live-state question) because this
     * one is a user configuration and must also refuse calls that reach the
     * executor from a stale transcript or a delegated child.
     */
    isToolAllowed?: (name: string) => boolean
    /**
     * A background task (`background: true`) settled and nobody has shown the
     * agent the result — the run is idle, so this is the moment the completion
     * can become a new turn. Pages that do not pass it simply lose the
     * auto-notification: the result still waits in `getBackgroundTask`, and a
     * later `listBackgroundTasks` shows it.
     */
    onBackgroundTaskSettled?: (tasks: BackgroundTaskView[], note: string) => void
    /**
     * A dynamic form was answered but nobody was parked on it any more (the wait
     * budget expired, or the user filled it from the unified inbox after the run
     * moved on). The run is idle, so this is the moment the answers can become a
     * new turn — otherwise the user filled the form and the agent never learns it.
     * Pages that do not pass it lose only the auto-notification: the answers stay
     * readable through `getFormRequest` / `listFormRequests`.
     */
    onFormRequestAnswered?: (requests: FormRequestView[], note: string) => void
}

export interface StartTurnOptions {
    model?: string
    mode?: 'execute' | 'plan'
    temperature?: number
    maxTokens?: number
    /**
     * Per-turn volatile context (e.g. the bound page header). The backend
     * appends it to the persisted <context> block behind the cacheable
     * history — never into the invariant system prefix, and never as a visible
     * user bubble.
     */
    contextNote?: string
}

export interface EditorAgentApi {
    state: EditorAgentState
    start: (messages: AgentChatMessage[], options?: StartTurnOptions) => Promise<void>
    /**
     * Talk to the run that is already executing. Only the last user turn of
     * `messages` is sent — the run holds the rest of the conversation.
     *
     * Resolves to `false` when the run can no longer take a turn (it is past its
     * last safe boundary, or another tab/node drives it): the caller answers the
     * turn by starting a new run instead.
     */
    steer: (messages: AgentChatMessage[]) => Promise<boolean>
    /** Re-attach to a saved run (断点恢复). Returns false when nothing to restore. */
    attach: (runId?: string) => Promise<boolean>
    approvePlan: (approved: boolean, feedback?: string) => Promise<void>
    continueRun: () => Promise<void>
    retryConnection: () => void
    cancel: () => Promise<boolean>
    /**
     * Stop following this run locally so another surface (the `/ai` page or the
     * dock) can attach to it. This is NOT a cancel: the backend run keeps going.
     * Only safe phases are accepted (idle/streaming/terminal); a pending
     * frontend tool, approval, plan or budget wait belongs to this surface, so
     * detach refuses and returns false.
     */
    detach: () => boolean
    reset: () => void
    /** A plugin-task conversation: display-only in chat; the host driver owns it. */
    externalRun: boolean
    /**
     * Session-level "always allow". When true, every confirmable tool approval
     * request in this conversation (the untrusted-content host gate and
     * tool-owned confirmations) is allowed automatically. `block` declarations,
     * plan approval and plugin-run approvals are not covered.
     */
    hostApprovalGranted: boolean
    /** Toggle the session grant; persists through the host StorageService. */
    setHostApprovalGranted: (granted: boolean) => void
}

/** Validate the ledger's stored approval JSON before handing it to the card. */
function asApprovalRequest(value: unknown): ToolApprovalRequest | null {
    if (!value || typeof value !== 'object') return null
    const request = value as ToolApprovalRequest
    if (typeof request.title !== 'string' || typeof request.message !== 'string') return null
    return request
}

export function useEditorAgent(options: UseEditorAgentOptions): EditorAgentApi {
    const {
        conversationId, tools, resolveTools, skills, deferredTools, spaceId, pageId, onToolExecution,
        autoExecuteTools: configuredAutoExecuteTools = true, persist = true,
        store: providedStore, lock: providedLock,
    } = options
    // A plugin task runs in its own conversation and is driven headlessly. A
    // chat surface that opens it must follow the stream only: executing tools or
    // sending a turn here would race the task driver.
    const externalRun = isPluginTaskConversation(conversationId)
    const autoExecuteTools = configuredAutoExecuteTools && !externalRun
    const isReadOnlyTool = options.isReadOnlyTool
    const canMutate = options.canMutate
    // Held in a ref: the classifier reads live tool records, so an
    // identity-unstable host callback must not rebuild anything downstream.
    const needsEditorRef = useRef(options.needsEditor)
    needsEditorRef.current = options.needsEditor
    /**
     * Editor dependency per tool, without requiring host wiring: a host-supplied
     * classifier wins; otherwise the registry + the live tool record decide.
     * The registry has to be consulted because a built-in's scope lives in its
     * METADATA, not in the record: `load_skill` and the background-task tools are
     * protocol-level (`scope: 'any'`) and read no editor, yet the record-only rule
     * called them editor-bound and parked their batch behind an editor that was
     * never coming. Unknown tools stay editor-bound — the conservative direction,
     * since running a document tool against a half-switched target is worse than
     * waiting for it.
     */
    const needsEditorTool = useCallback((toolName: string): boolean => {
        const provided = needsEditorRef.current
        if (provided) return provided(toolName)
        const resolved = resolveTools()
        if (resolved instanceof Promise) return true
        const definition = (resolved as Record<string, { requiresEditor?: boolean } | undefined>)[toolName]
        return inferToolNeedsEditor(toolName, definition)
    }, [resolveTools])

    const client = useMemo(
        () => options.client ?? createConfiguredAgentClient() ?? new AgentClient(),
        [options.client]
    )
    // Persistence is host-registered (contract in ./persistence); the SDK never
    // constructs browser storage itself.
    const persistence = useMemo(() => createAgentPersistence(), [])
    const store = useMemo(() => providedStore ?? persistence.store, [providedStore, persistence])
    const lock = useMemo(() => providedLock ?? persistence.lock, [providedLock, persistence])

    // Session-level opt-in for the prompt-injection host gate. Shared across
    // surfaces through a tiny external store; persisted per conversation.
    const grantStorage = options.hostApprovalStorage
    useEffect(() => {
        void loadHostApprovalGrant(conversationId, grantStorage)
    }, [conversationId, grantStorage])
    const hostApprovalGranted = useSyncExternalStore(
        subscribeHostApprovalGrants,
        () => isHostApprovalGranted(conversationId),
        () => false,
    )
    const setHostApprovalGranted = useCallback((granted: boolean) => {
        void setHostApprovalGrant(conversationId, granted, grantStorage)
        if (!granted) return
        // The user may flip the switch while a host confirmation is already on
        // screen: that is an explicit approval for the pending confirmation
        // cards of this conversation. Non-approvable (`block`) requests never
        // become pending and stay denied.
        for (const pending of toolApprovals.snapshot()) {
            if (pending.scope !== conversationId) continue
            toolApprovals.decide(
                pending.callId,
                { allowed: true, note: '本会话已开启自动允许' },
                conversationId,
            )
        }
    }, [conversationId, grantStorage])

    // Host binding is resolved through a ref so an identity-unstable getter (or
    // a host that registers its binding after mount) never recreates callbacks.
    const sessionBindingRef = useRef<() => SessionPageBinding | null>(
        options.sessionBinding ?? getSessionPageBinding
    )
    sessionBindingRef.current = options.sessionBinding ?? getSessionPageBinding
    /** Stable getter passed to collaborators (sub-run worker / executors). */
    const getSessionBinding = useCallback(() => sessionBindingRef.current(), [])

    const [state, dispatch] = useReducer(reducer, initialState)

    const abortRef = useRef<AbortController | null>(null)
    /** False after `detach()`: another surface drives the run, so this hook must not watchdog it. */
    const followingRef = useRef(true)
    const mountedRef = useRef(true)
    const generationRef = useRef(0)
    const attachRetryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
    const attachRetryAttemptRef = useRef(0)
    const attachReplayThroughRef = useRef(0)
    const controlResumeRef = useRef<Promise<void> | null>(null)
    const startInFlightRef = useRef<Promise<void> | null>(null)
    /** Run created by the most recent successful `start` (fold-in target). */
    const lastStartRunIdRef = useRef<string | null>(null)
    const createRequestRef = useRef<{ signature: string; id: string } | null>(null)
    /**
     * A user-initiated stop happened and the next run has not consumed it yet.
     * The stopped turn's partial work is already in the transcript, so without
     * this the next instruction reads as "finish what you started".
     */
    const stoppedByUserRef = useRef(false)
    /** Set while `cancel()` is talking to the server; a dying run takes no steers. */
    const cancelInFlightRef = useRef<Promise<void> | null>(null)
    const [autoTurnsPaused, setAutoTurnsPaused] = useState(false)
    const conversationRef = useRef(conversationId)
    const stateRef = useRef(state)
    const attachRef = useRef<(runId?: string) => Promise<boolean>>(async () => false)
    stateRef.current = state

    /**
     * Serialize mutating calls per document. The document is the page the owner
     * currently edits: the delegated child's own target when it has one, else
     * the conversation's target. No binding / no known page → no serialization
     * (single-editor hosts keep their existing behaviour).
     */
    const resolveDocumentId = useCallback((owner: string | null): string | null => {
        const binding = sessionBindingRef.current()
        if (!binding) return null
        // A forked (private) document is edited exclusively by its own agent, so
        // the shared-document write lease must not serialize it — that lease
        // exists for agents writing one document, which no longer happens.
        if (owner && binding.isOwnerIsolated?.(owner)) return null
        const page = (owner ? binding.getPageFor?.(owner) : binding.getPageFor?.(null))
            ?? binding.getBoundPage?.()
        const pageId = page?.pageId
        return pageId === undefined || pageId === null || pageId === '' ? null : String(pageId)
    }, [])

    // Held in a ref so the executor is not rebuilt (and its result cache not
    // dropped) when a surface's availability changes mid-conversation — the
    // workbench gains a document exactly that way.
    const isToolAvailableRef = useRef(options.isToolAvailable)
    isToolAvailableRef.current = options.isToolAvailable
    // Same ref treatment: the allow-list can change without rebuilding the
    // executor (and its result cache), while every call still sees the latest.
    const allowedSkillsRef = useRef(options.allowedSkills)
    allowedSkillsRef.current = options.allowedSkills
    const isToolAllowedRef = useRef(options.isToolAllowed)
    isToolAllowedRef.current = options.isToolAllowed

    /**
     * The run-input arrays are read at SEND time, not from the render that
     * produced this closure.
     *
     * A plugin registry change (install / enable / hot reload) lands
     * asynchronously and the host's catalog memo updates on the next render. A
     * send that happens in between used to create the run from the previous
     * arrays — the turn then had no tools for the plugin that had just become
     * available, which reads exactly like "the tools disappeared". The run's
     * catalog is frozen at creation, so the only place to fix it is here.
     */
    const runInputsRef = useRef({ tools, skills, deferredTools })
    runInputsRef.current = { tools, skills, deferredTools }
    // Same reasoning as runInputsRef: the surface can switch Ask/custom-agent
    // policy without recreating the executor, and the start callback must read
    // the current policy at send time.
    const nativeToolPolicyRef = useRef(options.nativeToolPolicy)
    nativeToolPolicyRef.current = options.nativeToolPolicy

    const executor = useMemo(
        () => new EditorToolExecutor({
            resolveTools,
            // Same classifier the readiness gate uses: a document tool resolves
            // the exact edit target before running, an editor-free tool does not.
            needsEditor: needsEditorTool,
            isReadOnlyTool,
            canMutate,
            resolveDocumentId,
            onExecution: onToolExecution,
            getSessionBinding,
            isToolAvailable: (name: string) => isToolAvailableRef.current?.(name) ?? true,
            getAllowedSkills: () => allowedSkillsRef.current ?? null,
            isToolAllowed: (name: string) => isToolAllowedRef.current?.(name) ?? true,
            // Session switch: skip only the generic untrusted-content gate.
            // Tool-specific approvals still go through the normal channel.
            autoApproveHostGate: () => isHostApprovalGranted(conversationId),
            // Session memory for discovery: `load_skill` files what it loaded under
            // this conversation, so the next turn's run can call those tools without
            // loading them again (see skills/loaded-skill-cache).
            conversationId,
            // The ONE approval channel: every editor/plugin tool reaches it
            // through its execution context (see editor-agent-state's approval
            // actions and agent/tool-approval.ts). The state machine renders the
            // pending card; the registry settles the tool's promise and scopes
            // cancellation to this conversation.
            requestApproval: (callId, request) => {
                // Capture the run at request time: a later turn must not receive
                // this call's approval decision.
                const approvalRunId = stateRef.current.runId
                const settled = toolApprovals.request(callId, request, {
                    scope: conversationId,
                    // Persist the decision so a restart does not ask twice and a
                    // late/duplicate click cannot flip it.
                    onDecision: decision => {
                        if (!approvalRunId) return
                        void client.decideToolApproval(approvalRunId, callId, {
                            allowed: decision.allowed === true,
                            note: decision.allowed === true ? decision.note : decision.reason,
                        }).catch((error: any) => {
                            console.warn('[agent] tool approval decision not persisted:', error?.message ?? error)
                        })
                    },
                })
                // Only a genuinely PENDING request gets a card. `level: 'block'`
                // (and a replayed callId that was already decided) resolves
                // immediately in the registry and must never flash a pending
                // card in the state machine.
                if (toolApprovals.get(callId, conversationId)) {
                    dispatch({ type: 'tool-approval-requested', callId, request })
                    if (approvalRunId && request.level !== 'block') {
                        void client.requestToolApproval(approvalRunId, callId, {
                            request,
                            timeoutMs: request.timeoutMs,
                        }).catch((error: any) => {
                            console.warn('[agent] tool approval request not persisted:', error?.message ?? error)
                        })
                    }
                }
                return settled.then(decision => {
                    dispatch({ type: 'tool-approval-resolved', callId, decision })
                    return decision
                })
            },
        }),
        [resolveTools, needsEditorTool, isReadOnlyTool, canMutate, resolveDocumentId, onToolExecution, getSessionBinding, conversationId, dispatch, client]
    )

    /**
     * Delegated children are driven by useSubRuns, not through the parent run:
     * each child gets its own stream + resume round-trips, so several children
     * can work (and touch their own documents) at the same time.
     */
    const { stopAll: stopSubRuns } = useSubRuns({
        client,
        store,
        executor,
        getSessionBinding,
        dispatch,
        subRuns: state.subRuns,
        toolCalls: state.toolCalls,
        mountedRef,
    })

    // Run SSE transport (live tail + reconnect + resume) is its own concern.
    const { startStream, resumeWith, resetReconnect, clearReconnectTimer } = useAgentStream({
        client,
        store,
        conversationId,
        persist,
        dispatch,
        stateRef,
        mountedRef,
        generationRef,
        abortRef,
    })

    /**
     * Consume the "the user stopped the last turn" state for the next run.
     *
     * One-shot by design: the note describes what happened right before THIS
     * turn, so it must not ride on every later run. While the surface was
     * stopped, finished background tasks / answered forms were deliberately not
     * turned into turns of their own (that is the other way a stopped task
     * resumes); they are folded into this turn instead of being dropped.
     */
    const takeStoppedTurnContext = useCallback((): string | undefined => {
        if (!stoppedByUserRef.current) return undefined
        stoppedByUserRef.current = false
        setAutoTurnsPaused(false)
        const settled = backgroundTasks.takeUndelivered(conversationId)
        const answered = formRequests.takeUndelivered(conversationId)
        return joinContextNote([
            USER_STOPPED_TURN_NOTE,
            settled.length > 0 ? backgroundTasks.describe(settled) : undefined,
            answered.length > 0 ? formRequests.describe(answered) : undefined,
        ])
    }, [conversationId])

    const start = useCallback(
        (messages: AgentChatMessage[], opts: StartTurnOptions = {}): Promise<void> => {
            if (externalRun) {
                dispatch({
                    type: 'error',
                    error: '这是一个外部任务会话，由后台 Agent 处理；请在「Agent 待你处理」里回答决策。',
                })
                return Promise.resolve()
            }
            followingRef.current = true
            if (startInFlightRef.current) {
                // A second turn landed while the previous run was still being
                // created. Silently returning the in-flight promise (the old
                // behaviour) put the second bubble on screen but never sent it.
                // Wait for creation, then fold the turn into that run; if the
                // start produced no live run, fall through and create one.
                return (async () => {
                    try {
                        await startInFlightRef.current
                    } catch {
                        // The first start failed; this turn still deserves a try.
                    }
                    // A third start may have won the slot while we awaited.
                    if (startInFlightRef.current) return start(messages, opts)
                    const utterance = lastUserUtterance(messages)
                    const runId = lastStartRunIdRef.current
                    if (runId && hasUtteranceContent(utterance)) {
                        try {
                            const accepted = await client.sendRunMessage(runId, {
                                content: utterance!.content ?? '',
                                contentParts: utterance!.contentParts,
                            })
                            if (accepted) return
                        } catch {
                            // The run may have ended between creation and here:
                            // fall through to a fresh run so the turn is kept.
                        }
                    }
                    return start(messages, opts)
                })()
            }
            const task = (async () => {
                // A stop is still talking to the server: starting now would hit
                // the lock this surface has not released yet (and would race the
                // terminal event that releases it). Wait for the stop to land.
                const pendingCancel = cancelInFlightRef.current
                if (pendingCancel) await pendingCancel.catch(() => undefined)
                const requestGeneration = generationRef.current
            const acquired = await lock.acquire(conversationId)
            if (!mountedRef.current || requestGeneration !== generationRef.current) {
                if (acquired && lock.owns(conversationId)) lock.release(acquired)
                return
            }
            if (!acquired) {
                const error = new Error('该会话正在另一个窗口、标签页或面板中运行')
                dispatch({ type: 'transport-error', error: error.message })
                throw error
            }
            const generation = ++generationRef.current
            abortRef.current?.abort()
            resetPending()
            resetReconnect()
            if (attachRetryTimerRef.current) clearTimeout(attachRetryTimerRef.current)
            attachRetryAttemptRef.current = 0
            attachReplayThroughRef.current = 0
            executor.clearCache()
            dispatch({ type: 'creating' })
            let previousActiveRunId: string | undefined
            let createAttempted = false
            try {
                try {
                    previousActiveRunId = (await client.getThread(conversationId, true))?.activeRunId
                } catch (error: any) {
                    if (!(error?.message ?? '').includes('会话不存在')) throw error
                }
                if (!mountedRef.current || generation !== generationRef.current) return
                createAttempted = true
                // Per-run context (the bound page, a custom agent's guidance)
                // travels in contextNote, which the backend persists as an
                // append-only block behind the history. The system prompt is the
                // backend's own; nothing here supplies prompt text.
                // Diagnostic: exactly which capabilities this run ships. Helps
                // pin down a plugin tool that registered but never reached the
                // catalog. Cheap (one line per run) and worth keeping until the
                // plugin-tool registration path is confirmed end to end.
                const runInputs = runInputsRef.current
                const runTools = runInputs.tools ?? []
                const runSkills = runInputs.skills ?? []
                const runDeferred = runInputs.deferredTools ?? []
                console.log('[Agent] run capabilities', {
                    tools: runTools.map(t => t.name),
                    skills: runSkills.map(s => ({
                        name: s.name,
                        requiredTools: s.requiredTools,
                        optionalTools: s.optionalTools?.length,
                    })),
                    deferred: runDeferred.length,
                })
                if (runTools.length === 0 && runSkills.length === 0 && runDeferred.length === 0) {
                    // A non-ask run with nothing to call is not normal: it means
                    // the catalog was empty/stale or a capability filter removed
                    // everything. The model cannot do anything with this run, so
                    // leave a trace that names the conversation.
                    console.warn('[Agent] run created with no tools, skills or deferred tools', {
                        conversationId,
                    })
                }
                const utterance = lastUserUtterance(messages)
                const requestSignature = conversationId + '|'
                    + (utterance?.content ?? '') + '|'
                    + JSON.stringify(utterance?.contentParts ?? [])
                let createRequest = createRequestRef.current
                if (!createRequest || createRequest.signature !== requestSignature) {
                    createRequest = {
                        signature: requestSignature,
                        id: 'turn-' + Date.now().toString(36) + '-'
                            + Math.random().toString(36).slice(2),
                    }
                    createRequestRef.current = createRequest
                }
                const run = await client.createRun({
                    conversationId,
                    clientRequestId: createRequest.id,
                    messages,
                    tools: runTools,
                    ...(nativeToolPolicyRef.current ? { nativeToolPolicy: nativeToolPolicyRef.current } : {}),
                    skills: runSkills,
                    deferredTools: runDeferred.length > 0 ? runDeferred : undefined,
                    // A stop is not a failed turn: the next run must be told the
                    // previous work was abandoned, or its transcript (unfinished
                    // todos + dangling tool calls) reads as "keep going" and the
                    // user's new instruction turns into a continuation.
                    contextNote: joinContextNote([takeStoppedTurnContext(), opts.contextNote]),
                    spaceId,
                    pageId,
                    model: opts.model,
                    mode: opts.mode,
                    temperature: opts.temperature,
                    maxTokens: opts.maxTokens,
                })
                createRequestRef.current = null
                if (!mountedRef.current || generation !== generationRef.current) {
                    await client.cancelRun(run.runId).catch(() => undefined)
                    return
                }
                // Remember the live run so a turn submitted while this start was
                // still resolving can be steered into it instead of dropped.
                lastStartRunIdRef.current = run.runId
                if (persist) {
                    store.save({ conversationId, runId: run.runId, lastSeq: 0, status: run.status, updatedAt: Date.now() })
                }
                dispatch({ type: 'run-created', runId: run.runId, lastSeq: 0, text: '', phase: 'streaming' })
                startStream(run.runId, 0, generation)
            } catch (error: any) {
                if (!mountedRef.current || generation !== generationRef.current) return
                if (createAttempted) {
                    // The create may have committed server-side before its response
                    // was lost. Recover only a newly changed active-run id.
                    const thread = await client.getThread(conversationId).catch(() => null)
                    if (!mountedRef.current || generation !== generationRef.current) return
                    if (thread?.activeRunId
                        && thread.activeRunId !== previousActiveRunId
                        && generation === generationRef.current) {
                        if (persist) {
                            store.save({
                                conversationId,
                                runId: thread.activeRunId,
                                lastSeq: 0,
                                status: 'QUEUED',
                                updatedAt: Date.now(),
                            })
                        }
                        if (lock.owns(conversationId)) lock.release(acquired)
                        createRequestRef.current = null
                        await attachRef.current(thread.activeRunId)
                        return
                    }
                }
                if (lock.owns(conversationId)) lock.release()
                dispatch({ type: 'error', error: error?.message ?? String(error) })
                throw error
            }
            })()
            let tracked: Promise<void>
            tracked = task.finally(() => {
                if (startInFlightRef.current === tracked) startInFlightRef.current = null
            })
            startInFlightRef.current = tracked
            return tracked
        },
        // `deferredTools` belongs here even though `tools` usually changes with it:
        // discovery can move a tool from "withheld" to "deferred" WITHOUT touching
        // the advertised array (that is the whole point of the channel), and a
        // stale closure would then drop it from the next request.
        // `tools` / `skills` / `deferredTools` are deliberately NOT here: the run
        // inputs are read from `runInputsRef` at send time, so a late plugin
        // registration cannot be missed by a closure created one render earlier.
        [client, conversationId, spaceId, pageId, persist, store, lock, executor, startStream, takeStoppedTurnContext, externalRun]
    )

    // Frontend tool execution is its own concern (see ./use-pending-tools).
    const { retryPendingTools, resetPending, clearRetryTimer } = usePendingToolExecution({
        client,
        store,
        conversationId,
        executor,
        resumeWith,
        dispatch,
        state,
        stateRef,
        generationRef,
        mountedRef,
        attachReplayThroughRef,
        autoExecuteTools,
        enabled: !externalRun,
        needsEditor: needsEditorTool,
        // Read-only tools are safe to replay after a crash; side-effecting ones
        // surface TOOL_EXECUTION_UNCERTAIN instead.
        isToolSafeToRetry: (toolName: string) => Boolean(isReadOnlyTool?.(toolName)),
    })

    // ─── No-progress watchdog ─────────────────────────────────────
    // "Working…" with no event is normally a slow tool or model step, both of
    // which are bounded elsewhere (tool deadline / provider timeout). If NOTHING
    // changes the client state for this long — no run event, no tool status, no
    // phase change — the run is stranded (a frontend call the client never saw,
    // or a server loop that stopped emitting). Surfacing a stopped state here
    // beats an infinite spinner; the retry action re-attaches from the cursor.
    const NO_PROGRESS_TIMEOUT_MS = 240_000
    const lastActivityAtRef = useRef(Date.now())
    useEffect(() => {
        lastActivityAtRef.current = Date.now()
        // A parent parked on `wait_for_children` emits no parent events; the
        // child stream is its only sign of life. Without subRuns here a healthy
        // long delegation was killed after four minutes.
    }, [state.lastSeq, state.phase, state.toolCalls, state.subRuns, state.toolRetryToken])
    useEffect(() => {
        // A task session is follow-only: the host driver owns progress and its
        // own timeout. A chat-side "no progress" banner here would lie.
        if (externalRun) return
        const timer = setInterval(() => {
            // Another surface drives the run while detached; its own hook owns
            // the no-progress decision.
            if (!followingRef.current) return
            const current = stateRef.current
            if (current.phase !== 'streaming' && current.phase !== 'waiting-tools' && current.phase !== 'creating') {
                return
            }
            const idleMs = Date.now() - lastActivityAtRef.current
            if (idleMs < NO_PROGRESS_TIMEOUT_MS) return
            console.warn('[agent] run made no progress; stopping the wait', {
                runId: current.runId ?? null,
                phase: current.phase,
                idleMs,
                pendingToolIds: current.pendingToolIds,
                toolCalls: current.toolCalls.map(call => ({ callId: call.callId, tool: call.tool, status: call.status })),
            })
            dispatch({
                type: 'connection-stopped',
                error: `已 ${Math.round(idleMs / 1000)}s 没有收到任何运行进展（前端工具未执行，或服务端停止响应）。可以点“重试”继续等待，或新开一个会话。`,
            })
        }, 15_000)
        return () => clearInterval(timer)
        // dispatch/stateRef/refs are stable; the interval reads live state.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [externalRun])

    const scheduleAttachRetry = useCallback((runId: string | undefined, generation: number, error: unknown) => {
        const message = error instanceof Error ? error.message : String(error)
        const attempt = attachRetryAttemptRef.current++
        if (isPermanentTransportError(error) || attempt >= MAX_ATTACH_RETRIES) {
            dispatch({ type: 'connection-stopped', error: message })
            return
        }
        dispatch({ type: 'transport-error', error: message })
        if (attachRetryTimerRef.current) clearTimeout(attachRetryTimerRef.current)
        const delay = Math.min(10_000, 1000 * Math.pow(2, attempt))
        attachRetryTimerRef.current = setTimeout(() => {
            attachRetryTimerRef.current = null
            if (!mountedRef.current || generation !== generationRef.current) return
            void attachRef.current(runId)
        }, delay)
    }, [])

    const attach = useCallback(
        async (runId?: string): Promise<boolean> => {
            // Re-attaching means this surface is following the run again; the
            // no-progress watchdog must be live even if the attach later fails
            // (it surfaces the stall instead of leaving a stale spinner).
            followingRef.current = true
            const requestGeneration = generationRef.current
            let saved = runId ? { runId, lastSeq: 0 } : store.load(conversationId)
            if (!runId) {
                // The run-handle store is a write-behind cache (SQLite on the
                // desktop) and its in-memory view can lag a run started by
                // another window. Resolve the authoritative active pointer
                // first; only fall back to the cached handle when the thread
                // has no pointer (a suspended run may still be waiting).
                try {
                    const activeRunId = (await client.getThread(conversationId, true))?.activeRunId
                    if (activeRunId) {
                        if (!mountedRef.current || requestGeneration !== generationRef.current) return false
                        saved = { runId: activeRunId, lastSeq: 0 }
                    } else {
                        // The thread pointer can be missing after a crash/restart
                        // even though a suspended run is still waiting for tools.
                        // Ask the server for non-terminal runs; the write-behind
                        // cache is not authoritative across windows.
                        const active = await client.listActiveRuns(conversationId, 5)
                        if (!mountedRef.current || requestGeneration !== generationRef.current) return false
                        const latest = active[0]
                        if (latest?.runId) {
                            saved = { runId: latest.runId, lastSeq: 0 }
                        } else if (!saved) {
                            return false
                        }
                    }
                } catch (error: any) {
                    if (!saved) {
                        if ((error?.message ?? '').includes('会话不存在')) return false
                        scheduleAttachRetry(runId, requestGeneration, error)
                        return false
                    }
                    // The cache remains a valid fallback when the thread read
                    // is temporarily unavailable.
                }
            }
            if (!saved) return false
            let acquiredClaim: number | null = null
            try {
                acquiredClaim = await lock.acquire(conversationId)
                if (!mountedRef.current || requestGeneration !== generationRef.current) {
                    if (acquiredClaim) lock.release(acquiredClaim)
                    return false
                }
                if (!acquiredClaim) {
                    scheduleAttachRetry(
                        runId,
                        requestGeneration,
                        new AgentControlError('RUN_BUSY', '该会话正在另一个窗口、标签页或面板中运行')
                    )
                    return false
                }
                let view: RunView
                try {
                    view = await client.getRun(saved.runId)
                } catch (error: any) {
                    // A saved handle can outlive the run (database reset,
                    // retention purge, a thread pointer from another
                    // deployment). Retrying returns the same 404 forever, so
                    // drop the handle and leave the surface ready for a new
                    // turn instead of surfacing "no such run".
                    if (!isMissingRunError(error)) throw error
                    if (persist) store.clear(conversationId)
                    lastStartRunIdRef.current = null
                    lock.release(acquiredClaim)
                    acquiredClaim = null
                    dispatch({ type: 'reset' })
                    dispatch({
                        type: 'transport-error',
                        error: '该会话之前的运行已不存在（可能已被清理），已重置，请重新发送',
                    })
                    return false
                }
                if (!mountedRef.current || requestGeneration !== generationRef.current || !view) return false
                // The run is bound to its conversation, not to the page it was
                // started from: re-attaching on a different page is expected
                // (the agent survives navigation), so the old page-context
                // guard would wrongly strand a resumable run.
                if (view.status === 'COMPLETED' || view.status === 'FAILED' || view.status === 'CANCELLED') {
                    lock.release(acquiredClaim)
                    acquiredClaim = null
                    // A finished run is not something to "attach to" as live
                    // work. Replaying it would flip the surface to streaming
                    // again and make its terminal handler append a duplicate
                    // snapshot of an answer already in the transcript. Drop the
                    // local live state; the caller refreshes the durable
                    // transcript when attach() reports no live run.
                    generationRef.current += 1
                    abortRef.current?.abort()
                    abortRef.current = null
                    resetReconnect()
                    resetPending()
                    executor.clearCache()
                    attachReplayThroughRef.current = 0
                    attachRetryAttemptRef.current = 0
                    followingRef.current = true
                    lastStartRunIdRef.current = null
                    if (persist) store.clear(conversationId)
                    dispatch({ type: 'reset' })
                    return false
                }
                resetReconnect()
                if (attachRetryTimerRef.current) clearTimeout(attachRetryTimerRef.current)
                clearRetryTimer()
                attachRetryAttemptRef.current = 0
                const generation = ++generationRef.current
                // A resumed/attached live run is a valid fold-in target for a
                // turn that arrives while the attach round-trip is in flight.
                // A SUSPENDED run has no live loop to steer (approval/budget or
                // a detached client), so it is not a fold-in target.
                lastStartRunIdRef.current =
                    view.status === 'RUNNING' || view.status === 'WAITING_TOOLS'
                        ? view.runId
                        : null
                // An actively streaming run can be re-attached from the durable
                // watermark with the accumulated text, avoiding a full replay of
                // the event log (and its re-render). Paused runs need the
                // run.suspended/plan.proposed events to rebuild their state, so
                // they still replay from 0.
                const restorePending = () => {
                    const pending = view.pendingTools ?? []
                    if (pending.length === 0) return
                    dispatch({
                        type: 'restore-pending',
                        records: pending.map(tool => ({
                            callId: tool.callId,
                            tool: tool.tool,
                            args: parseToolArgs(tool.argsJson),
                            status: 'running' as const,
                            subRunId: tool.subRunId,
                            startedSeq: view.lastSeq || undefined,
                            ...(tool.approvalRequired ? { approvalRequired: tool.approvalRequired } : {}),
                        })),
                    })
                }
                /**
                 * A pending approval is durable in the server ledger, but the
                 * registry that settles the tool promise is process-local. On
                 * attach we re-file the card from `agent_tool_call.approval` so
                 * the run does not stay parked behind a card nobody can answer.
                 * Re-filing is idempotent by callId; the pending-tool pass is
                 * allowed to execute because the tool blocks on this decision.
                 */
                const restoreApprovals = async () => {
                    try {
                        const rows = await client.listToolCalls(view.runId, 'awaiting_approval')
                        if (!mountedRef.current || requestGeneration !== generationRef.current) return
                        for (const row of rows) {
                            if (!row?.callId || toolApprovals.has(row.callId, conversationId)) continue
                            const request = asApprovalRequest(row.approval)
                            if (!request) continue
                            const settled = toolApprovals.request(row.callId, request, {
                                scope: conversationId,
                                onDecision: (decision: ToolApprovalDecision) => {
                                    // The restored card has no executor promise to
                                    // dispatch this for us if the tool never runs;
                                    // settle the UI here, idempotently.
                                    dispatch({ type: 'tool-approval-resolved', callId: row.callId, decision })
                                    void client.decideToolApproval(view.runId, row.callId, {
                                        allowed: decision.allowed === true,
                                        note: decision.allowed === true ? decision.note : decision.reason,
                                    }).catch((error: any) => {
                                        console.warn('[agent] restored approval decision not persisted:', error?.message ?? error)
                                    })
                                },
                            })
                            if (toolApprovals.get(row.callId, conversationId)) {
                                dispatch({ type: 'tool-approval-requested', callId: row.callId, request })
                                continue
                            }
                            // Already decided/blocked before this attach: let the
                            // tool see the remembered decision, no card.
                            void settled
                        }
                    } catch (error: any) {
                        // Old backend/offline: the pending batch still shows the
                        // tool; the user can retry from the run instead.
                        console.warn('[agent] pending approvals not restored:', error?.message ?? error)
                    }
                }
                if (view.status === 'RUNNING' && view.lastSeq > 0) {
                    attachReplayThroughRef.current = view.lastSeq
                    dispatch({
                        type: 'run-created',
                        runId: view.runId,
                        lastSeq: view.lastSeq,
                        text: view.assistantText ?? '',
                        phase: 'streaming',
                    })
                    await restoreApprovals()
                    restorePending()
                    startStream(view.runId, view.lastSeq, generation)
                } else {
                    attachReplayThroughRef.current = Math.max(view.lastSeq, view.replayThroughSeq)
                    dispatch({
                        type: 'run-created',
                        runId: view.runId,
                        lastSeq: 0,
                        text: '',
                        phase: 'streaming',
                    })
                    await restoreApprovals()
                    restorePending()
                    startStream(view.runId, 0, generation)
                }
                followingRef.current = true
                return true
            } catch (error: any) {
                if (acquiredClaim) lock.release(acquiredClaim)
                if (mountedRef.current && requestGeneration === generationRef.current) {
                    scheduleAttachRetry(runId, requestGeneration, error)
                }
                return false
            }
        },
        [client, conversationId, lock, scheduleAttachRetry, store, startStream]
    )
    attachRef.current = attach

    const resumeControl = useCallback((payload: ResumePayload): Promise<void> => {
        if (controlResumeRef.current) return controlResumeRef.current
        const current = stateRef.current
        const generation = generationRef.current
        if (!current.runId) return Promise.resolve()
        // Approval and budget grants are not safe to auto-retry after an
        // ambiguous response: the first payload may already be queued.
        const task = resumeWith(current.runId, payload, generation)
        controlResumeRef.current = task.finally(() => {
            controlResumeRef.current = null
        })
        return controlResumeRef.current
    }, [resumeWith])

    const approvePlan = useCallback(
        async (approved: boolean, feedback?: string) => {
            await resumeControl({ action: 'approve_plan', planDecision: { approved, feedback } })
        },
        [resumeControl]
    )

    const continueRun = useCallback(async () => {
        await resumeControl({ action: 'continue' })
    }, [resumeControl])

    const steer = useCallback(async (messages: AgentChatMessage[]): Promise<boolean> => {
        if (externalRun) return false
        const current = stateRef.current
        if (!current.runId) return false
        // A run the user is stopping must not swallow the next turn: the server
        // may still accept the input, and then the cancellation discards it (or
        // the engine folds it into the task the user just abandoned). Let the
        // host start a fresh run once the stop has landed.
        if (cancelInFlightRef.current) return false
        const utterance = lastUserUtterance(messages)
        if (!hasUtteranceContent(utterance)) return false
        try {
            return await client.sendRunMessage(current.runId, {
                content: utterance!.content ?? '',
                contentParts: utterance!.contentParts,
            })
        } catch {
            // Falls back to a new run, which re-reads the transcript: a steer that
            // could not be delivered costs a round trip, never the message.
            return false
        }
    }, [client, externalRun])

    const retryConnection = useCallback(() => {
        const current = stateRef.current
        if (!current.runId) {
            attachRetryAttemptRef.current = 0
            dispatch({ type: 'reset' })
            void attachRef.current()
            return
        }
        resetReconnect()
        attachRetryAttemptRef.current = 0
        dispatch({ type: 'retry-connection' })
        if (current.pendingToolIds.length > 0) {
            retryPendingTools()
        } else {
            startStream(current.runId, current.lastSeq, generationRef.current)
        }
    }, [startStream, resetReconnect, retryPendingTools])

    const cancel = useCallback(async () => {
        if (externalRun) return false
        const current = stateRef.current
        const ownsConversation = lock.owns(conversationId)
        // A stop is a decision about the WORK, not just about this stream.
        // Remember it before the network round trip: the next run has to know
        // the previous turn was abandoned, and auto-delivery must not turn the
        // stopped task back on while the cancellation is in flight.
        const live = Boolean(current.runId)
            && current.phase !== 'completed'
            && current.phase !== 'failed'
            && current.phase !== 'cancelled'
        if (live) {
            stoppedByUserRef.current = true
            setAutoTurnsPaused(true)
        }
        // `start()` waits on this instead of hitting the tab lock the stop is
        // about to release, and `steer()` refuses while it is set.
        let landStop: () => void = () => undefined
        const stopInFlight = new Promise<void>(resolve => { landStop = resolve })
        cancelInFlightRef.current = stopInFlight
        try {
            generationRef.current += 1
            startInFlightRef.current = null
            lastStartRunIdRef.current = null
            followingRef.current = true
            abortRef.current?.abort()
            // A pending approval's promise must settle NOW: the tool is awaiting it
            // and the surface is being torn down. Denying is the only safe answer.
            toolApprovals.cancelScope(conversationId, TOOL_APPROVAL_CANCELLED_REASON)
            resetPending()
            executor.clearCache()
            stopSubRuns()
            resetReconnect()
            if (attachRetryTimerRef.current) clearTimeout(attachRetryTimerRef.current)
            attachRetryAttemptRef.current = 0
            attachReplayThroughRef.current = 0
            if (current.runId && ownsConversation) {
                try {
                    await client.cancelRun(current.runId)
                } catch (error: any) {
                    dispatch({ type: 'connection-stopped', error: error?.message ?? String(error) })
                    return false
                }
            }
            const terminal = current.phase === 'completed' || current.phase === 'failed' || current.phase === 'cancelled'
            if (current.runId && (ownsConversation || terminal)) store.clearToolResults(current.runId)
            lock.release()
            if (ownsConversation || terminal) store.clear(conversationId)
            dispatch({ type: 'event', event: { seq: current.lastSeq, type: 'run.cancelled' } })
            return true
        } finally {
            // A second stop may have replaced the gate while this one ran; do
            // not clear (or resolve) the newer one out from under it.
            if (cancelInFlightRef.current === stopInFlight) cancelInFlightRef.current = null
            landStop()
        }
    }, [client, conversationId, lock, store, executor, stopSubRuns])

    /**
     * Hand the run to another surface without cancelling it.
     *
     * <p>Only safe boundaries are accepted. A frontend tool batch, an approval,
     * a plan/budget pause or an in-flight create are all owned by THIS surface's
     * UI/executor — detaching there would strand a promise or move a tool call
     * to a surface that cannot execute it. The caller keeps ownership until the
     * phase settles, then retries.
     */
    const detach = useCallback((): boolean => {
        const current = stateRef.current
        const pendingApproval = current.toolCalls.some(call => call.approval?.status === 'pending')
        const unsafe = current.phase === 'creating'
            || current.phase === 'waiting-tools'
            || current.phase === 'waiting-approval'
            || current.phase === 'suspended'
            || current.pendingToolIds.length > 0
            || pendingApproval
        if (unsafe) return false
        followingRef.current = false
        generationRef.current += 1
        startInFlightRef.current = null
        lastStartRunIdRef.current = null
        abortRef.current?.abort()
        resetPending()
        executor.clearCache()
        stopSubRuns()
        resetReconnect()
        if (attachRetryTimerRef.current) clearTimeout(attachRetryTimerRef.current)
        attachRetryAttemptRef.current = 0
        attachReplayThroughRef.current = 0
        // A card can appear between the check and the abort; settle it so its
        // tool promise cannot hang after this surface stops rendering it. A
        // task session is owned by the host driver, so leave its approvals be.
        if (!externalRun) {
            toolApprovals.cancelScope(conversationId, '界面已切换，审批自动拒绝')
        }
        lock.release()
        return true
    }, [conversationId, executor, lock, stopSubRuns, resetPending, resetReconnect, externalRun])

    const reset = useCallback(() => {
        const current = stateRef.current
        const ownsConversation = lock.owns(conversationId)
        const terminal = current.phase === 'completed' || current.phase === 'failed' || current.phase === 'cancelled'
        generationRef.current += 1
        startInFlightRef.current = null
        lastStartRunIdRef.current = null
        followingRef.current = true
        abortRef.current?.abort()
        if (!externalRun) {
            toolApprovals.cancelScope(conversationId, TOOL_APPROVAL_CANCELLED_REASON)
        }
        resetPending()
        executor.clearCache()
        stopSubRuns()
        resetReconnect()
        if (attachRetryTimerRef.current) clearTimeout(attachRetryTimerRef.current)
        attachRetryAttemptRef.current = 0
        attachReplayThroughRef.current = 0
        if (current.runId && (ownsConversation || terminal)) store.clearToolResults(current.runId)
        lock.release()
        if (ownsConversation || terminal) store.clear(conversationId)
        dispatch({ type: 'reset' })
    }, [conversationId, lock, store, executor, stopSubRuns, externalRun])

    // A single mounted chat component can switch conversations. Release only the
    // local stream/lock; keep the previous conversation's saved handle intact.
    useEffect(() => {
        if (conversationRef.current === conversationId) return
        generationRef.current += 1
        startInFlightRef.current = null
        lastStartRunIdRef.current = null
        followingRef.current = true
        abortRef.current?.abort()
        // Do NOT deny the previous conversation's approvals on a switch. The
        // run is still owned by the host, and a plugin-initiated approval is
        // also visible in the global inbox; a normal chat approval re-renders
        // when the user returns. The registry's own timeout still bounds it, so
        // a forgotten approval cannot hang forever.
        resetPending()
        executor.clearCache()
        resetReconnect()
        if (attachRetryTimerRef.current) clearTimeout(attachRetryTimerRef.current)
        attachRetryAttemptRef.current = 0
        attachReplayThroughRef.current = 0
        lock.release()
        stopSubRuns()
        // The stop note / paused auto-turns belong to the conversation that was
        // stopped, not to the one this surface switches to.
        stoppedByUserRef.current = false
        setAutoTurnsPaused(false)
        conversationRef.current = conversationId
        dispatch({ type: 'reset' })
    }, [conversationId, executor, lock, stopSubRuns])

    // Cleanup on unmount: release the stream (keep the stored handle for re-attach).
    useEffect(() => {
        mountedRef.current = true
        return () => {
            mountedRef.current = false
            generationRef.current += 1
            startInFlightRef.current = null
            lastStartRunIdRef.current = null
            followingRef.current = true
            abortRef.current?.abort()
            attachReplayThroughRef.current = 0
            // Children keep running server-side; this tab simply stops driving
            // them (another tab / a later re-attach picks them up). useSubRuns
            // disposes its worker on unmount; usePendingToolExecution clears its
            // own retry timer. An approval the user never answered is denied so
            // its tool promise settles.
            if (!externalRun) {
                toolApprovals.cancelScope(conversationId, '界面已关闭，审批自动拒绝')
            }
            clearReconnectTimer()
            if (attachRetryTimerRef.current) clearTimeout(attachRetryTimerRef.current)
            lock.release()
        }
    }, [lock, conversationId, externalRun])

    /**
     * A run that reaches a terminal phase can no longer deliver its pending
     * tool results, so no card will ever be answered. Deny the approvals it
     * still owes instead of leaving the executor awaiting until the timeout.
     */
    useEffect(() => {
        if (externalRun) return
        if (state.phase === 'completed' || state.phase === 'failed' || state.phase === 'cancelled') {
            toolApprovals.cancelScope(conversationId, '运行已结束，审批自动拒绝')
        }
    }, [state.phase, conversationId, externalRun])

    /**
     * A finished background task becomes a note in the conversation — but only
     * once the run is genuinely at rest and only when nobody waited on it (a
     * `getBackgroundTask` result already told the agent).
     *
     * `idle` is the only ready phase, not `completed`: every host snapshots the
     * finished turn and calls `reset()` in that same commit, which would abort a
     * turn started from here. The live check also covers the window between
     * `start()` being called and the phase actually moving off `idle`.
     */
    const onBackgroundTaskSettledRef = useRef(options.onBackgroundTaskSettled)
    onBackgroundTaskSettledRef.current = options.onBackgroundTaskSettled
    const isBackgroundTurnBusy = useCallback(
        () => stateRef.current.phase !== 'idle' || startInFlightRef.current !== null,
        [],
    )
    useBackgroundTaskNotifications({
        conversationId,
        busy: state.phase !== 'idle' || startInFlightRef.current !== null,
        isBusy: isBackgroundTurnBusy,
        onNotify: (tasks, note) => onBackgroundTaskSettledRef.current?.(tasks, note),
        // After a user stop, a finished task must not start a turn on its own:
        // that turn IS the "old task" coming back, and it steals the user's next
        // message as a steer. It stays pending and rides the next user turn
        // (see takeStoppedTurnContext).
        enabled: Boolean(options.onBackgroundTaskSettled) && !autoTurnsPaused && !externalRun,
    })

    /**
     * Same first-idle delivery for dynamic forms: filling a form is not always
     * tied to a tool call that is still parked (the wait may have expired, and the
     * user can answer from the unified inbox). The busy predicate is the same one
     * the background path uses — "genuinely at rest" is a property of the run.
     */
    const onFormRequestAnsweredRef = useRef(options.onFormRequestAnswered)
    onFormRequestAnsweredRef.current = options.onFormRequestAnswered
    useFormRequestNotifications({
        conversationId,
        busy: state.phase !== 'idle' || startInFlightRef.current !== null,
        isBusy: isBackgroundTurnBusy,
        onNotify: (requests, note) => onFormRequestAnsweredRef.current?.(requests, note),
        // Same rule as the background path: an answer that arrives after a stop
        // must not resume the abandoned turn by itself.
        enabled: Boolean(options.onFormRequestAnswered) && !autoTurnsPaused && !externalRun,
    })

    return {
        state, start, steer, attach, approvePlan, continueRun, retryConnection, cancel, detach, reset,
        externalRun, hostApprovalGranted, setHostApprovalGranted,
    }
}
