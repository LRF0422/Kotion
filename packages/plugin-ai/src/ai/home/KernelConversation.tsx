import React, { useCallback, useEffect, useMemo, useRef, useState } from "react"
import type { MutableRefObject } from "react"
import {
    Conversation,
    ConversationContent,
    ConversationScrollButton,
    Loader,
    PlanApprovalCard,
    VirtualizedConversation,
    cn,
} from "@kn/ui"
import {
    fileToAgentImage,
    toImageDataUrl,
    useAgentArtifacts,
    describeAgentTarget,
    useCustomAgents,
    usePendingFormRequests,
    useRouteCacheActive,
    useTranslation,
    useStorageScope,
    useWorkspaceAgent,
    useAgentArtifactTargetProvider,
    HOST_APPROVAL_GRANT_NAMESPACE,
    type AgentArtifact,
    type AgentImageData,
    type AgentToolInvocation,
    type ChatMode,
    type ChatModelParams,
} from "@kn/common"

import { ChatComposer } from "../menu/chat/ChatComposer"
import { ChatEmptyState } from "../menu/chat/ChatEmptyState"
import { FormRequestCard } from "../menu/chat/FormRequestCard"
import { UserChoiceCard } from "../menu/chat/UserChoiceCard"
import { useUserChoiceBridge } from "../menu/use-user-choice-bridge"
import { useModelVisionSupport } from "../components/model-catalog"
import type { ExecutionStep, Message } from "../menu/chat-types"
import { MessageBubble } from "../menu/MessageBubble"
import { TrajectoryView } from "./trajectory/TrajectoryView"
import { useSessionTranscript } from "../menu/use-session-transcript"
import type { ChatPanelControls } from "../menu/use-session-actions"
import type { ChatTabStatus } from "../menu/chat/ChatTabs"
import { takeSessionPrompt } from "../menu/chat-sessions"
import type { ChatSessionMeta } from "../menu/chat-sessions"
import { selectFinalAnswer, toolCallsToSteps } from "../menu/chat-helpers"
import { isRenderableMessage } from "../menu/message-visibility"
import {
    canYieldAgentSurface,
    claimAgentSurface,
    getAgentSurfaceOwner,
    registerAgentSurfaceMount,
    releaseAgentSurface,
    useAgentSurfaceOwner,
} from "../menu/chat/agent-surface"

const ACTIVE_PHASES = new Set([
    'creating', 'streaming', 'waiting-tools', 'waiting-approval', 'suspended',
])

export interface KernelConversationProps {
    sessionId: string
    session: ChatSessionMeta | undefined
    selectedModel: string
    onModelChange: (model: string) => void
    chatMode: ChatMode
    onModeChange: (mode: ChatMode) => void
    modelParams: ChatModelParams
    onModelParamsChange: (params: ChatModelParams) => void
    onPatchSession: (sessionId: string, patch: Partial<ChatSessionMeta>) => void
    onMessagesChange: (sessionId: string, messages: Message[]) => void
    onRunStatus: (sessionId: string, status: ChatTabStatus) => void
    /** Publish this conversation's artifact list to the surface's shelf. */
    onArtifacts: (sessionId: string, artifacts: AgentArtifact[]) => void
    controlsRef: MutableRefObject<Map<string, ChatPanelControls>>
    /** Open a delegated child session as the focused conversation. */
    onOpenSession?: (sessionId: string) => void
    /** Whether this conversation pane shows the transcript or the read-only inspector. */
    viewMode: 'chat' | 'trajectory'
}

/**
 * One mounted conversation of the kernel home (/home, alias /ai).
 *
 * Same contract as the dock's panel — its own agent, transcript and run — but
 * workspace-scoped: no editor is bound, the capability set GROWS with the
 * conversation (the first `createPage`/`editPage` acquires the page's hidden
 * editor inside `useWorkspaceAgent`), and the working target is the
 * conversation's own artifact rather than a document.
 */
interface KernelConversationActiveProps extends KernelConversationProps {
    /** Whether the home route is actually on screen (route cache keeps it mounted). */
    visible: boolean
}

const KernelConversationActive: React.FC<KernelConversationActiveProps> = ({
    sessionId,
    session,
    selectedModel,
    onModelChange,
    chatMode,
    onModeChange,
    modelParams,
    onModelParamsChange,
    onPatchSession,
    onMessagesChange,
    onRunStatus,
    onArtifacts,
    controlsRef,
    onOpenSession,
    viewMode,
    visible,
}) => {
    const { t } = useTranslation()
    const [sessionError, setSessionError] = useState<string | null>(null)
    const [input, setInput] = useState('')
    const pendingPromptConsumedRef = useRef(false)
    // Image attachments: handed to the model as multimodal content parts.
    const [pendingImages, setPendingImages] = useState<AgentImageData[]>([])
    const [imageError, setImageError] = useState<string | null>(null)
    const { selectedAgent } = useCustomAgents()

    const {
        messages,
        setMessages,
        loadingTranscript,
        resetTranscript,
        reloadTranscript,
    } = useSessionTranscript({
        sessionId,
        boundPageTitle: session?.targetPage?.title,
    })

    // A session-list audit action may leave a ready-to-send prompt for this
    // freshly created conversation. Fill the composer once the transcript is
    // initialized; the user still decides when to send.
    useEffect(() => {
        if (loadingTranscript || pendingPromptConsumedRef.current) return
        pendingPromptConsumedRef.current = true
        const pending = takeSessionPrompt(sessionId)
        if (pending && !input.trim()) setInput(pending)
    }, [sessionId, loadingTranscript, input])

    // Agent dynamic forms still waiting for the user in THIS conversation. The
    // chat header board (same registry) is the cross-conversation inbox; this is
    // the inline card so the user does not have to open it.
    const pendingForms = usePendingFormRequests(sessionId)

    // `askUserChoice` bridge. The workbench NEEDS it: with no document open, the
    // general assistant's default move for "帮我写一份报告" is to ask WHERE the
    // content goes (new page / existing page / only in chat). Without a UI here
    // the tool would have no way to reach the user from this surface.
    const {
        pendingChoice,
        customInput,
        setCustomInput,
        handleUserChoiceRequest,
        handleOptionSelect,
        handleCustomSubmit,
        handleCancelChoice,
    } = useUserChoiceBridge()

    // Every SETTLED transcript change reaches the container: it needs the size
    // for the clear affordance, derives the auto title and bumps the recency of
    // the conversation. The load itself is held back (`loadingTranscript`) so
    // that opening an old chat reports its history as the baseline instead of
    // looking like a turn the user just took.
    useEffect(() => {
        if (loadingTranscript) return
        onMessagesChange(sessionId, messages)
    }, [loadingTranscript, messages, onMessagesChange, sessionId])

    // The conversation's own working target is what the model is told about:
    // a background tab must not describe the artifact the USER is looking at.
    const contextNote = describeAgentTarget(session?.targetArtifact ?? null)
    // The pane's artifact is a generic operation target (page, file, table, …):
    // `getCurrentTarget` can report its KIND, not just "a page". The page
    // provider still supplies document-edit operations for page artifacts.
    useAgentArtifactTargetProvider(sessionId, session?.targetArtifact ?? null)
    /**
     * A page target is also a DOCUMENT target. Without this, the pane showed the
     * page while the workspace agent kept no edit target (or an old one), and
     * document tools either had nothing to write to or wrote elsewhere.
     */
    const focusedPage = useMemo(() => {
        const artifact = session?.targetArtifact
        if (!artifact || artifact.kind !== 'page') return null
        return {
            pageId: String(artifact.id),
            title: artifact.title,
            spaceId: artifact.spaceId,
        }
    }, [session?.targetArtifact])

    // A selected custom agent's guidance rides as per-turn context; the agent
    // prompt itself is backend-owned and selected from the `workspace` scope.
    const hostApprovalStorage = useStorageScope(HOST_APPROVAL_GRANT_NAMESPACE)
    const { agent, send } = useWorkspaceAgent({
        conversationId: sessionId,
        mode: chatMode,
        customAgent: selectedAgent,
        hostApprovalStorage,
        // The page shown in the kernel's side peek is the conversation's
        // document target, not just a preview. This also covers the refresh
        // case: the artifact is restored from session metadata before any tool
        // runs, so the target is re-established without a model round trip.
        focusedPage,
        // "Where should this go?" reaches the user as an inline card instead of
        // the model guessing (or the tool picking an option for them).
        onUserChoiceRequest: handleUserChoiceRequest,
        // 长任务（background: true 的构建/装依赖/发布）跑完、而 agent 没有在等它时，
        // 把结果作为一条通知推进对话：工作台正是这些长任务发生的地方，不推的话
        // "帮我 build 一下"就没有下文了。回调先于 `send` 定义，触发时它早已就位。
        onBackgroundTaskSettled: (_tasks, note) => {
            setMessages(prev => [...prev, {
                id: `background-${Date.now()}-${Math.random().toString(36).slice(2, 11)}`,
                sender: 'user' as const,
                content: note,
                timestamp: Date.now(),
            }])
            void send(note).catch(() => undefined)
        },
        // 动态表单：用户在「填写请求」面板里补填了已经没人等的表单时，把答案作为一条
        // 通知推进对话。与上面的长任务回调同构——工作台正是用户补填的主要入口。
        onFormRequestAnswered: (_requests, note) => {
            setMessages(prev => [...prev, {
                id: `form-${Date.now()}-${Math.random().toString(36).slice(2, 11)}`,
                sender: 'user' as const,
                content: note,
                timestamp: Date.now(),
            }])
            void send(note).catch(() => undefined)
        },
    })
    const { state } = agent
    const surfaceOwner = useAgentSurfaceOwner(sessionId)
    const detachedRef = useRef(false)
    const attachingRef = useRef(false)
    const attachAttemptedRef = useRef<string | null>(null)

    /**
     * Surface ownership. On screen, the page claims the conversation; when the
     * route is cached in the background it yields at a safe boundary (the run
     * keeps going) so the dock can drive it again. A tool/approval/plan wait
     * keeps ownership here, and the dock shows a "running elsewhere" banner.
     */
    useEffect(() => {
        const pendingApproval = state.toolCalls.some(call => call.approval?.status === 'pending')
        const safe = canYieldAgentSurface(state.phase, state.pendingToolIds, pendingApproval)

        if (visible) {
            const reattach = () => {
                if (attachingRef.current) return
                attachingRef.current = true
                detachedRef.current = false
                void agent.attach()
                    .then(attached => {
                        if (!attached) void reloadTranscript()
                    })
                    .finally(() => { attachingRef.current = false })
            }
            if (surfaceOwner === 'kernel') {
                if (detachedRef.current && safe) reattach()
                return
            }
            if (surfaceOwner === null && claimAgentSurface(sessionId, 'kernel')) {
                if (detachedRef.current && safe) reattach()
            }
            return
        }

        if (surfaceOwner === 'kernel' && safe && agent.detach()) {
            detachedRef.current = true
            releaseAgentSurface(sessionId, 'kernel')
        }
    }, [
        visible, surfaceOwner, sessionId, agent.attach, agent.detach, reloadTranscript,
        state.phase, state.pendingToolIds, state.toolCalls,
    ])

    // First activation (or a handoff from the dock): adopt the engine's active
    // run. The handle is persisted by this surface too (see useWorkspaceAgent),
    // so `attach` can also replay a run that finished while this page was hidden.
    useEffect(() => {
        if (!visible || surfaceOwner !== 'kernel') {
            attachAttemptedRef.current = null
            return
        }
        if (state.phase !== 'idle' || state.runId) return
        if (attachAttemptedRef.current === sessionId) return
        if (attachingRef.current) return
        attachAttemptedRef.current = sessionId
        attachingRef.current = true
        void agent.attach()
            .then(attached => {
                if (!attached) void reloadTranscript()
            })
            .finally(() => { attachingRef.current = false })
    }, [visible, surfaceOwner, sessionId, state.phase, state.runId, agent.attach, reloadTranscript])

    // Route-cache eviction / plugin reload: do not leave a stale owner behind.
    useEffect(() => () => {
        if (getAgentSurfaceOwner(sessionId) === 'kernel') releaseAgentSurface(sessionId, 'kernel')
    }, [sessionId])

    const modelVision = useModelVisionSupport(selectedModel)
    const visionBlocked = modelVision.known && !modelVision.supportsVision

    const isActive = ACTIVE_PHASES.has(state.phase)
    // Defensive view filter: an already-mounted transcript can still contain
    // empty entries from an older build (or a HMR-preserved state snapshot).
    const visibleMessages = useMemo(
        () => messages.filter(isRenderableMessage),
        [messages],
    )
    // Keep the settled transcript's row list stable across streaming updates.
    // The virtualiser only mounts the rows in the viewport.
    const historyItems = useMemo(() => {
        const items: Array<{ key: string; node: React.ReactNode }> = []
        for (const message of visibleMessages) {
            if (isActive && message.steered) continue
            items.push({
                key: `msg:${message.id}`,
                node: (
                    <MessageBubble
                        message={message}
                        onOpenSession={onOpenSession}
                    />
                ),
            })
        }
        return items
    }, [visibleMessages, isActive, onOpenSession])
    const isEmpty = visibleMessages.length === 0 && !isActive && !loadingTranscript

    const generateId = useCallback(
        () => `msg-${Date.now()}-${Math.random().toString(36).slice(2, 11)}`,
        [],
    )

    const currentSteps = useMemo(() => toolCallsToSteps(state.toolCalls), [state.toolCalls])
    const liveMessage = useMemo<Message>(() => ({
        id: 'active-agent-turn',
        content: selectFinalAnswer(state.steps, state.answerStepId, state.text),
        reasoningContent: state.reasoning || undefined,
        activitySteps: state.steps,
        answerStepId: state.answerStepId ?? undefined,
        sender: 'ai',
        timestamp: Date.now(),
        steps: currentSteps,
        subRuns: state.subRuns,
        todos: state.todos,
        grounding: state.grounding,
    }), [
        state.answerStepId, state.grounding, state.reasoning, state.steps, state.subRuns, state.text,
        state.todos, currentSteps,
    ])
    // The inspector follows the same ordering as the transcript: a mid-run
    // steer sits after the live answer until the run folds it into history.
    const trajectoryMessages = useMemo(() => {
        if (!isActive) return visibleMessages
        const steered = visibleMessages.filter(message => message.steered)
        const settled = visibleMessages.filter(message => !message.steered)
        return [...settled, liveMessage, ...steered]
    }, [visibleMessages, liveMessage, isActive])

    // Current-run rows. Kept separate from the settled history so a streaming
    // live message never rebuilds the old rows' elements.
    const liveItems = useMemo(() => {
        const items: Array<{ key: string; node: React.ReactNode }> = []
        if (isActive) {
            items.push({
                key: 'live',
                node: (
                    <MessageBubble
                        message={liveMessage}
                        isStreaming
                        onOpenSession={onOpenSession}
                    />
                ),
            })
            for (const message of visibleMessages) {
                if (!message.steered) continue
                items.push({
                    key: `msg:${message.id}`,
                    node: (
                        <MessageBubble
                            message={message}
                            onOpenSession={onOpenSession}
                        />
                    ),
                })
            }
        }
        if (state.phase === 'waiting-approval' && state.plan) {
            items.push({
                key: 'plan',
                node: (
                    <div className="mx-2 my-1.5">
                        <PlanApprovalCard
                            planText={state.plan.text}
                            onDecision={(approved, feedback) => agent.approvePlan(approved, feedback)}
                        />
                    </div>
                ),
            })
        }
        if (state.phase === 'suspended' && state.suspendReason === 'budget') {
            items.push({
                key: 'budget',
                node: (
                    <div className="mx-2 my-1.5 flex items-center gap-2 rounded-lg border border-border/60 bg-card p-2.5 text-[12px] text-muted-foreground">
                        <span>{t('ai.chat.budgetPaused')}</span>
                        <button
                            type="button"
                            className="ml-auto shrink-0 rounded-md bg-primary px-2.5 py-1 text-[12px] font-medium text-primary-foreground hover:opacity-90"
                            onClick={() => void agent.continueRun()}
                        >
                            {t('ai.chat.continueRun')}
                        </button>
                    </div>
                ),
            })
        }
        for (const request of pendingForms) {
            items.push({
                key: `form:${request.id}`,
                node: (
                    <div className="mx-2 my-1.5">
                        <FormRequestCard request={request} />
                    </div>
                ),
            })
        }
        if (pendingChoice) {
            items.push({
                key: 'choice',
                node: (
                    <UserChoiceCard
                        choice={pendingChoice}
                        customInput={customInput}
                        onCustomInputChange={setCustomInput}
                        onSelect={handleOptionSelect}
                        onCustomSubmit={handleCustomSubmit}
                        onCancel={handleCancelChoice}
                    />
                ),
            })
        }
        if (sessionError || (state.error && state.phase !== 'failed')) {
            items.push({
                key: 'session-error',
                node: (
                    <div className="mx-2 my-1.5 flex items-center gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-2.5 py-2 text-[11px] text-amber-700 dark:text-amber-300">
                        <span className="min-w-0 flex-1">
                            {sessionError ?? t('ai.chat.unavailable', { error: state.error })}
                        </span>
                        {state.error && (
                            <button
                                type="button"
                                className="shrink-0 rounded-md border border-amber-500/30 px-2 py-1 font-medium hover:bg-amber-500/10"
                                onClick={agent.retryConnection}
                            >
                                {t('ai.chat.retry')}
                            </button>
                        )}
                    </div>
                ),
            })
        }
        return items
    }, [
        agent, customInput, handleCancelChoice, handleCustomSubmit, handleOptionSelect,
        isActive, liveMessage, onOpenSession, pendingChoice, pendingForms, sessionError,
        setCustomInput, state.error, state.phase, state.plan, state.suspendReason, t,
        visibleMessages,
    ])
    const transcriptItems = useMemo(
        () => [...historyItems, ...liveItems],
        [historyItems, liveItems],
    )

    // ─── Artifacts shelf (kernel abstraction) ────────────────────────
    // A session can touch many targets; the kernel derives the shelf from the
    // transcript, so it survives a refresh for free and can never drift.
    const liveSteps = liveMessage.steps
    const invocations = useMemo<AgentToolInvocation[]>(() => {
        const list: AgentToolInvocation[] = []
        for (const message of messages) {
            for (const step of (message.steps ?? []) as ExecutionStep[]) {
                list.push({ tool: step.toolName, args: step.args, result: step.result })
            }
        }
        if (isActive) {
            for (const step of (liveSteps ?? []) as ExecutionStep[]) {
                list.push({ tool: step.toolName, args: step.args, result: step.result })
            }
        }
        return list
    }, [messages, liveSteps, isActive])
    // The conversation id scopes the BACKGROUND tasks whose artifacts this
    // shelf includes: a long build (e.g. a plugin build) contributes its artifact
    // from the moment it starts, not only when its tool result comes back.
    const artifactsShelf = useAgentArtifacts(invocations, sessionId)
    const shelfArtifacts = artifactsShelf.artifacts
    useEffect(() => {
        onArtifacts(sessionId, shelfArtifacts)
    }, [onArtifacts, sessionId, shelfArtifacts])

    // ─── Tab status reporting ─────────────────────────────────────
    // A pending choice needs the user just as much as an approval does: the run is
    // parked on the tool call, so the tab must advertise attention.
    const liveChoice = !!pendingChoice
        || state.phase === 'waiting-approval'
        || state.phase === 'suspended'
    const reportedStatusRef = useRef<ChatTabStatus>('idle')
    useEffect(() => {
        const phase = state.phase
        const status: ChatTabStatus =
            liveChoice
                ? 'attention'
                : phase === 'failed'
                    ? 'failed'
                    : ACTIVE_PHASES.has(phase)
                        ? 'running'
                        : phase === 'completed' || phase === 'cancelled'
                            ? 'done'
                            : 'idle'
        if (status === reportedStatusRef.current) return
        reportedStatusRef.current = status
        if (status === 'idle') return
        onRunStatus(sessionId, status)
    }, [state.phase, liveChoice, onRunStatus, sessionId])

    // Snapshot a terminal turn into history, then reset the live run so the
    // next turn starts clean. Mirrors the dock chat's lifecycle.
    const abandoningRef = useRef(false)
    const lastPhaseRef = useRef(state.phase)
    useEffect(() => {
        const phase = state.phase
        if (lastPhaseRef.current === phase) return
        lastPhaseRef.current = phase
        if (phase !== 'completed' && phase !== 'failed' && phase !== 'cancelled') return
        // The steered turns belong to the run that just ended: the engine has
        // persisted them in place, so the live view drops the pending marker too.
        // Keeping it would drag them below whatever runs NEXT, and would disagree
        // with a reload (the transcript comes from the backend).
        setMessages(prev => prev.some(m => m.steered)
            ? prev.map(m => (m.steered ? { ...m, steered: false } : m))
            : prev)
        // Abandoning (clear / tab close): never snapshot the abandoned turn back
        // into the conversation.
        if (abandoningRef.current) {
            agent.reset()
            return
        }

        const steps = toolCallsToSteps(state.toolCalls)
        const content = selectFinalAnswer(state.steps, state.answerStepId, state.text)
        const hasContent = Boolean(
            content.trim() || steps.length || state.steps.length || state.subRuns.length || state.error,
        )
        if (hasContent) {
            const snapshot: Message = {
                id: generateId(),
                content,
                reasoningContent: state.reasoning || undefined,
                activitySteps: state.steps.map(step => ({ ...step })),
                answerStepId: state.answerStepId ?? undefined,
                sender: 'ai',
                timestamp: Date.now(),
                steps,
                subRuns: state.subRuns.slice(),
                todos: state.todos.slice(),
                usage: state.usage ?? undefined,
                grounding: state.grounding,
                error: phase === 'failed',
                errorMessage: state.error ?? undefined,
            }
            // An interrupted run can leave only started (empty) activity steps.
            // That snapshot renders as nothing but still consumes a row, so drop
            // it instead of accumulating blank transcript entries.
            if (isRenderableMessage(snapshot)) {
                setMessages(prev => [...prev, snapshot])
            }
        }
        agent.reset()
        // Only the phase transition matters here.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [state.phase])

    // Stop/clear for THIS conversation, published to the container.
    const clear = useCallback(async () => {
        abandoningRef.current = true
        await agent.cancel().catch(() => false)
        agent.reset()
        abandoningRef.current = false
        resetTranscript()
        setSessionError(null)
        setInput('')
        setPendingImages([])
        setImageError(null)
    }, [agent, resetTranscript])

    useEffect(() => {
        const controls = controlsRef.current
        controls.set(sessionId, {
            cancel: async () => {
                const cancelled = await agent.cancel().catch(() => false)
                if (cancelled) agent.reset()
                return cancelled
            },
            clear,
        })
        return () => { controls.delete(sessionId) }
    }, [sessionId, agent, clear, controlsRef])

    const pushUserTurn = useCallback((text: string, images: AgentImageData[] = []) => {
        const id = generateId()
        // Typed mid-run: render it below the streaming answer immediately, then
        // clear the flag if the run refused it (it then answers as a fresh run).
        const typedMidRun = isActive
        setMessages(prev => [...prev, {
            id,
            content: text,
            images: images.length > 0 ? images.map(toImageDataUrl) : undefined,
            sender: 'user',
            timestamp: Date.now(),
            steered: typedMidRun,
        }])
        // Tell the model what it is operating on every turn. contextNote travels
        // behind the cacheable history, so a target switch never rewrites the
        // system prefix.
        void send(text, { model: selectedModel || undefined, images, contextNote })
            .then(steered => {
                if (typedMidRun && !steered) {
                    setMessages(prev => prev.map(m => (m.id === id ? { ...m, steered: false } : m)))
                }
            })
            .catch(() => { /* surfaced via state.error */ })
    }, [generateId, send, selectedModel, contextNote, isActive, setMessages])

    const handleAddImages = useCallback(async (files: File[]) => {
        // A model the backend knows cannot see images would have the parts
        // dropped server-side; refuse here and say why.
        if (visionBlocked) {
            setImageError(t('ai.chat.visionUnsupportedError', {
                model: selectedModel,
                defaultValue: '当前模型「{{model}}」不支持图片输入，图片未添加。请切换到支持识图的模型。',
            }))
            return
        }
        const images: AgentImageData[] = []
        for (const file of files) {
            try {
                images.push(await fileToAgentImage(file))
            } catch (err: any) {
                setImageError(err?.message ?? String(err))
            }
        }
        if (images.length > 0) {
            setPendingImages(prev => [...prev, ...images])
            setImageError(null)
        }
    }, [visionBlocked, selectedModel, t])

    const handleRemoveImage = useCallback((index: number) => {
        setPendingImages(prev => prev.filter((_, i) => i !== index))
    }, [])

    const handleSend = useCallback(() => {
        const text = input.trim()
        const images = pendingImages
        // Sending mid-run is allowed: useWorkspaceAgent hands the turn to the
        // running run, so the workbench composer never waits for it to finish.
        if (!text && images.length === 0) return
        if (visionBlocked && images.length > 0) return
        setInput('')
        setPendingImages([])
        pushUserTurn(text, images)
    }, [input, pendingImages, visionBlocked, pushUserTurn])

    const handleQuickSubmit = useCallback((prompt: string) => {
        if (isActive) return
        pushUserTurn(prompt)
    }, [isActive, pushUserTurn])

    // Kernel scoping: the workspace agent's own capability growth is what makes
    // document work possible, so the panel reports nothing about the editor.
    const noop = useCallback(() => { /* workspace scope has no page target */ }, [])

    return (
        <div className="flex min-h-0 w-full flex-1 flex-col">
            {/* Only the rows in and near the viewport mount. The virtualised
                scroller follows the tail while the reader is at the bottom and
                keeps the readable max-w-3xl column per row. */}
            {viewMode === 'trajectory' ? (
                <TrajectoryView messages={trajectoryMessages} loading={loadingTranscript} />
            ) : transcriptItems.length > 0 ? (
                <VirtualizedConversation
                    data={transcriptItems}
                    computeItemKey={(_index, item) => item.key}
                    itemContent={(index, item) => (
                        <div
                            className={cn(
                                "mx-auto w-full max-w-3xl px-5 md:px-6",
                                index === 0 && "pt-2",
                                index === transcriptItems.length - 1 ? "pb-2" : "pb-0.5",
                            )}
                        >
                            {item.node}
                        </div>
                    )}
                    followKey={liveMessage}
                >
                    <ConversationScrollButton label={t('ai.chat.scrollToBottom')} />
                </VirtualizedConversation>
            ) : (
                <Conversation>
                    <ConversationContent className="flex flex-col p-0">
                        <div className="mx-auto flex w-full max-w-3xl grow flex-col gap-0.5 px-5 py-2 md:px-6">
                            {loadingTranscript && messages.length === 0 && (
                                <div className="flex flex-col items-center justify-center gap-2 py-16 text-muted-foreground">
                                    <Loader size={18} />
                                    <span className="text-xs">
                                        {t('ai.chat.loadingSession')}
                                    </span>
                                </div>
                            )}

                            {/* Center the hero in the message viewport instead of
                                pinning it to the top of the scroll area. */}
                            {isEmpty && (
                                <div className="flex flex-1 flex-col justify-center">
                                    <ChatEmptyState mode={chatMode} onSubmit={handleQuickSubmit} />
                                </div>
                            )}
                        </div>
                    </ConversationContent>
                </Conversation>
            )}

            {/* No top divider: the composer draws its own outline, so a
                full-bleed hairline over a max-w-3xl composer is just a stray
                line. The header row keeps the page's divider. */}
            <div className="bg-background p-2">
                <div className="mx-auto w-full max-w-3xl">
                    {session?.sessionKind === 'subagent' ? (
                        <div className="rounded-xl border border-dashed border-border bg-muted/40 px-3 py-3 text-xs text-muted-foreground">
                            {t('ai.chat.subagentSessionNotice')}
                        </div>
                    ) : (
                    <ChatComposer
                        value={input}
                        onChange={setInput}
                        onSubmit={handleSend}
                        onStop={() => void agent.cancel()}
                        isLoading={isActive}
                        mode={chatMode}
                        onModeChange={onModeChange}
                        model={selectedModel}
                        onModelChange={onModelChange}
                        modelParams={modelParams}
                        onModelParamsChange={onModelParamsChange}
                        hideTargetPage
                        targetStatus="idle"
                        onPickPage={noop}
                        onClearPage={noop}
                        onRetryPage={noop}
                        onOpenPageWindow={noop}
                        images={pendingImages.map(toImageDataUrl)}
                        onAddImages={handleAddImages}
                        onRemoveImage={handleRemoveImage}
                        visionSupported={modelVision.known ? modelVision.supportsVision : undefined}
                        visionModelLabel={selectedModel}
                        sessionAutoApprove={agent.hostApprovalGranted}
                        onSessionAutoApproveChange={agent.setHostApprovalGranted}
                    />
                    )}
                    {imageError && (
                        <div className="px-2 pt-1 text-[11px] text-destructive">{imageError}</div>
                    )}
                </div>
            </div>
        </div>
    )
}

/**
 * The dock still owns the conversation (it is waiting for a frontend tool, an
 * approval, or a plan/budget decision). Mounting a second agent here would fight
 * the RunLock, so show why the page is passive until the dock hands over.
 */
const KernelConversationHeld: React.FC<{ session: ChatSessionMeta | undefined }> = ({ session }) => {
    const { t } = useTranslation()
    return (
        <div
            role="status"
            aria-live="polite"
            className="flex h-full min-h-0 w-full flex-1 flex-col items-center justify-center gap-2 p-6 text-center"
        >
            {session?.title && (
                <p className="max-w-md text-sm font-medium text-foreground">{session.title}</p>
            )}
            <p className="text-sm text-muted-foreground">
                {t('ai.chat.runningInDock', {
                    defaultValue: '该会话正在右侧 AI 面板中运行（等待工具或审批）。',
                })}
            </p>
            <p className="max-w-sm text-xs text-muted-foreground">
                {t('ai.chat.runningInDockHint', {
                    defaultValue: '完成当前步骤后会自动切换到这里；也可以直接在右侧面板继续。',
                })}
            </p>
        </div>
    )
}

/**
 * One conversation of the kernel home. The wrapper decides which surface may
 * drive it; the active component below owns all the agent/transcript hooks.
 */
export const KernelConversation: React.FC<KernelConversationProps> = (props) => {
    const visible = useRouteCacheActive()
    const owner = useAgentSurfaceOwner(props.sessionId)

    // Tell the dock that /ai really has a panel for this conversation. The two
    // session indexes can briefly disagree; yielding to a page that has not
    // mounted the conversation would hide the run from both surfaces.
    useEffect(
        () => registerAgentSurfaceMount(props.sessionId, 'kernel'),
        [props.sessionId],
    )

    if (owner === 'dock') return <KernelConversationHeld session={props.session} />
    // A cached-but-hidden page must not keep an agent mounted for a conversation
    // it does not own; when it owns one (unsafe hold), it stays mounted to
    // finish/yield it.
    if (!visible && owner !== 'kernel') return null
    return <KernelConversationActive {...props} visible={visible} />
}
