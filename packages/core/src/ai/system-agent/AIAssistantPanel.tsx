/**
 * AI Assistant Panel — AgentCore 版（通用助手；doc 为可选绑定）
 *
 * 内部全部基于新 SDK：useEditorAgent 驱动 run 生命周期（创建/断点恢复/
 * 工具自动执行/计划审批/预算续跑），useCapabilityProviders 提供工具目录与
 * 技能片段。编辑器是可选的：没有页面时它仍然是一个可以对话、检索、建页的
 * 通用助手；文档编辑规范只在真正绑定了文档时才展开（capability pack）。
 * 导出名保持兼容（AIAssistantPanel / AIAssistantTrigger /
 * useAIAssistantShortcut）。
 */

import React, { useState, useCallback, useRef, useEffect, useMemo } from 'react'
import { createPortal } from 'react-dom'
import {
    Sparkles,
    Send,
    X,
    CheckCircle2,
    XCircle,
    MessageSquare,
    Copy,
    Check,
    Trash2,
    AlertTriangle,
    Play,
    ShieldCheck,
    Wrench
} from '@kn/icon'
import {
    Button,
    Badge,
    Tooltip,
    TooltipContent,
    TooltipTrigger,
    TooltipProvider,
    ScrollArea,
    ToolApprovalCard,
    cn
} from '@kn/ui'
import type { Editor } from '@kn/editor'
import {
    AgentClient,
    createConfiguredAgentClient,
    useEditorAgent,
    useCapabilityProviders,
    buildAgentRunInputs,
    useLoadedSkills,
    rememberLoadedSkillsFromTranscript,
    useCurrentPage,
    cacheHitRate,
    useTranslation,
    useStorageScope,
    HOST_APPROVAL_GRANT_NAMESPACE,
    localizeToolApprovalRequest,
    buildCustomAgentNote,
    buildCapabilityGapNote,
    customAgentCapabilities,
    filterCatalogForCustomAgent,
    useCustomAgents,
    isImeComposing,
    toolApprovals,
    type AgentChatMessage,
    type EditorAgentApi,
    type SessionPageBinding,
} from '@kn/common'
import { SubAgentTree, buildSubAgentTreeLabels } from './SubAgentTree'
import { PlanApprovalCard } from './PlanApprovalCard'
import { AgentPicker } from '../../components/Agents/AgentPicker'

// ============ Types ============

export interface AIAssistantPanelProps {
    /** Whether the panel is open */
    open: boolean
    /** Callback when open state changes */
    onOpenChange: (open: boolean) => void
    /** Editor to bind */
    editor?: Editor
    /** Panel position */
    position?: 'bottom-right' | 'bottom-left' | 'center'
    /** Default width */
    width?: number
    /** Default height */
    height?: number
}

interface Message {
    id: string
    role: 'user' | 'assistant'
    content: string
    timestamp: number
    toolCalls?: import('@kn/common').ToolCallRecord[]
    subRuns?: import('@kn/common').SubRunRecord[]
    usage?: import('@kn/common').RunUsage | null
}

const CONVERSATION_KEY = 'agentcore:editor-conversation'

function loadConversationId(): string {
    try {
        const existing = localStorage.getItem(CONVERSATION_KEY)
        if (existing) return existing
        const fresh = 'editor-' + Math.random().toString(36).slice(2) + Date.now().toString(36)
        localStorage.setItem(CONVERSATION_KEY, fresh)
        return fresh
    } catch {
        return 'editor-' + Math.random().toString(36).slice(2)
    }
}

const renderContent = (content: string) => {
    return content.split('\n').map((line, i) => (
        <React.Fragment key={i}>
            {line}
            {i < content.split('\n').length - 1 && <br />}
        </React.Fragment>
    ))
}

// ============ Panel Component ============

export const AIAssistantPanel: React.FC<AIAssistantPanelProps> = ({
    open,
    onOpenChange,
    editor,
    position = 'bottom-right',
    width = 400,
    height = 600
}) => {
    const conversationId = useMemo(loadConversationId, [])
    const [input, setInput] = useState('')
    const [mode, setMode] = useState<'execute' | 'plan'>('execute')
    const [messages, setMessages] = useState<Message[]>([])
    const [copiedId, setCopiedId] = useState<string | null>(null)

    const inputRef = useRef<HTMLTextAreaElement>(null)
    const messagesEndRef = useRef<HTMLDivElement>(null)
    const sessionClient = useMemo(() => createConfiguredAgentClient() ?? new AgentClient(), [])
    const hydratedRef = useRef(false)

    /**
     * Load the engine-owned session projection. `replace` is used after a
     * finished run was found on another surface: the transcript, not a live
     * replay, is the authoritative record.
     */
    const restoreSessionMessages = useCallback(async (replace: boolean) => {
        try {
            const session = await sessionClient.getChatSession(conversationId)
            const raw = (session as { messages?: unknown } | null)?.messages
            if (!Array.isArray(raw) || raw.length === 0) return
            // The engine projection keeps each `load_skill` result in the
            // steps; that is the only surviving record of which skills this
            // conversation loaded, and their tools are routable only when the
            // client re-sends them as deferred tools.
            rememberLoadedSkillsFromTranscript(conversationId, raw)
            const restored: Message[] = []
            raw.forEach((node, index) => {
                if (!node || typeof node !== 'object') return
                const entry = node as Record<string, any>
                const timestamp = Number(entry.timestamp) || Date.now()
                if (entry.sender === 'user') {
                    restored.push({
                        id: String(entry.id ?? 'u-' + index),
                        role: 'user',
                        content: String(entry.content ?? ''),
                        timestamp,
                    })
                    return
                }
                const toolCalls = Array.isArray(entry.steps)
                    ? entry.steps
                        .filter((step: any) => step && (step.callId || step.id))
                        .map((step: any) => ({
                            callId: String(step.callId ?? step.id),
                            tool: String(step.toolName ?? 'tool'),
                            args: step.args && typeof step.args === 'object' ? step.args : {},
                            status: 'success' as const,
                            result: step.result,
                        }))
                    : []
                restored.push({
                    id: String(entry.id ?? 'a-' + index),
                    role: 'assistant',
                    content: String(entry.content ?? ''),
                    timestamp,
                    toolCalls,
                })
            })
            if (restored.length > 0) {
                setMessages(prev => (replace || prev.length === 0 ? restored : prev))
            }
        } catch {
            // No persisted session yet — an empty panel is correct.
        }
    }, [conversationId, sessionClient])

    // Hydrate the visible history from the engine-owned session projection.
    // The transcript is written on each terminal run; without this the panel
    // loses every prior turn on reopen.
    useEffect(() => {
        if (hydratedRef.current) return
        hydratedRef.current = true
        void restoreSessionMessages(false)
    }, [restoreSessionMessages])

    // 当前选中的自定义 Agent：它的指引作为每轮上下文注入，它手动配置的技能/工具
    // 白名单则作用在下面的能力目录上（先于 run 输入构建，模型看到的工具就是它）。
    const { selectedAgent } = useCustomAgents()

    // The page the user is looking at, as published by the visible page surface.
    // Read BEFORE the capability providers: the system agent's binding must be
    // its own (the visible page), never the focused chat conversation's global
    // binding. Otherwise a chat tab working on page B could redirect this
    // panel's document tools while page A is on screen.
    const currentPage = useCurrentPage()
    const sessionBinding = useMemo<SessionPageBinding>(() => {
        const page = currentPage?.pageId === undefined || currentPage.pageId === null
            ? null
            : {
                pageId: String(currentPage.pageId),
                title: currentPage.title,
                spaceId: currentPage.spaceId === undefined ? undefined : String(currentPage.spaceId),
            }
        const currentEditor = editor ?? null
        const targetEditor = (pageId?: string): Editor | null => (
            currentEditor && page && (pageId === undefined || pageId === page.pageId)
                ? currentEditor
                : null
        )
        return {
            bindPage: () => { /* this panel follows the visible page */ },
            getBoundPage: () => page,
            getEditor: () => currentEditor,
            editPage: async (next) => {
                const target = targetEditor(String(next.pageId))
                if (!target) {
                    throw new Error('系统助手只能编辑当前打开的页面；请先打开目标页面，或改用页面侧边聊天')
                }
                return { ...next, pageId: String(next.pageId), editor: target }
            },
            // No `openPageWindow`: this panel's page is the one already on screen,
            // which `openPage` reports as already open (see
            // SessionPageBinding#openPageWindow).
            getPageFor: () => page,
            getEditorFor: () => currentEditor,
            getEditorForAsync: async () => currentEditor,
            getEditorForPage: async (next) => targetEditor(String(next.pageId)),
            getPageForEditor: (target): { pageId: string; title?: string; spaceId?: string } | null => (
                target && target === currentEditor && page ? page : null
            ),
            editPageFor: async () => {
                throw new Error('系统助手不支持给委派子 agent 单独切换页面')
            },
        }
    }, [currentPage, editor])
    const getSessionBinding = useCallback(() => sessionBinding, [sessionBinding])

    // 编辑器工具目录 + 技能片段（保留的供应商层）
    const { getCatalog, resolveTools, isReadOnlyTool } = useCapabilityProviders(editor ?? null, {
        sessionBinding: getSessionBinding,
    })
    const { t } = useTranslation()
    const subAgentLabels = useMemo(() => buildSubAgentTreeLabels(t), [t])
    // 自定义 Agent 的「只启用这些技能/工具」是最后一层过滤：不能超出本界面能跑的
    // 能力，只能在其中挑一个子集。
    const catalog = useMemo(
        () => filterCatalogForCustomAgent(getCatalog(), selectedAgent),
        [getCatalog, selectedAgent],
    )
    const agentCapabilities = useMemo(
        () => customAgentCapabilities(selectedAgent),
        [selectedAgent],
    )
    const allowedSkills = useMemo(
        () => (agentCapabilities ? agentCapabilities.skills : null),
        [agentCapabilities],
    )
    // load_skill 也按白名单回答：目录已经不列的工具，不能再从发现通道拿回来。
    // 同一份白名单交给执行器，挡住「上一轮还记得工具名」的调用。
    const allowedToolNames = useMemo(
        () => (agentCapabilities ? new Set(catalog.tools.map(tool => tool.function.name)) : null),
        [agentCapabilities, catalog],
    )
    const isToolAllowedByAgent = useCallback(
        (name: string) => !allowedToolNames || allowedToolNames.has(name),
        [allowedToolNames],
    )
    // 所有可执行工具都带完整 schema 下发；skills[] 只补提示词片段与各自拥有的工具名。
    // 仅超出 provider 工具上限的部分回落到 deferredTools —— 外加**本会话已通过
    // `load_skill` 加载过的技能**：它们的工具保持可调用，不需要再发现一次。
    // 文档编辑是按需能力包：只有真的绑定了文档（editor）时才展开它的规范；
    // 没有文档时 agent 是一个通用助手，文档能力等用户需要时再 load_skill。
    const loadedSkills = useLoadedSkills(conversationId)
    const documentCapabilityActive = !!editor
    const { tools: toolSpecs, skills, deferredTools } = useMemo(
        () => buildAgentRunInputs(catalog, {
            loadedSkills,
            activeCapabilities: documentCapabilityActive ? ['document'] : [],
        }),
        [catalog, loadedSkills, documentCapabilityActive],
    )
    // The selected agent's guidance rides in the per-turn context note, never in
    // the backend-owned system prompt. The gap note names configured
    // capabilities the live catalog is missing (plugin not loaded / disabled).
    const customAgentNote = useMemo(
        () => [
            buildCustomAgentNote(selectedAgent),
            buildCapabilityGapNote(getCatalog(), selectedAgent),
        ].filter(Boolean).join('\n\n') || undefined,
        [selectedAgent, getCatalog],
    )
    /** Set right after `useEditorAgent`: the completion callback needs `start`. */
    const agentRef = useRef<EditorAgentApi | null>(null)

    const hostApprovalStorage = useStorageScope(HOST_APPROVAL_GRANT_NAMESPACE)
    const agent = useEditorAgent({
        conversationId,
        tools: toolSpecs,
        nativeToolPolicy: agentCapabilities ? 'state' : undefined,
        skills,
        deferredTools,
        resolveTools,
        // THIS panel's binding (the visible page), never the global chat
        // conversation's target: two surfaces can be open on different pages.
        sessionBinding: getSessionBinding,
        // Mutating calls take the document's write lease (no per-agent editor
        // target in this panel, so all agents share the conversation document).
        isReadOnlyTool,
        isToolAvailable: isToolAllowedByAgent,
        isToolAllowed: isToolAllowedByAgent,
        allowedSkills,
        hostApprovalStorage,
        spaceId: currentPage?.spaceId,
        pageId: currentPage?.pageId !== undefined ? String(currentPage.pageId) : undefined,
        // 长任务（background: true 的工具调用，如构建/装依赖/发布）跑完后，若 agent
        // 没有在等它，就把结果作为一条通知推进对话——否则"帮我 build 一下"会安安静静
        // 地结束，模型再也不会提起它。回调是 hook 的 OPTIONS，拿不到 hook 的返回值，
        // 所以用 ref 桥接（hook 内部每次都读最新回调）。
        // 面板关着时不推进：那会是一次用户看不见的模型调用。等用户打开面板，
        // `enabled` 由 false 变 true，待投递的结果会在那一刻补上。
        onBackgroundTaskSettled: open
            ? (_tasks, note) => {
                const notification: Message = {
                    id: 'background-' + Date.now().toString(36),
                    role: 'user',
                    content: note,
                    timestamp: Date.now(),
                }
                setMessages(prev => [...prev, notification])
                void agentRef.current
                    ?.start([{ role: 'user', content: note } satisfies AgentChatMessage], {
                        mode,
                        contextNote: customAgentNote,
                    })
                    .catch(() => undefined)
            }
            : undefined,
        // 动态表单：用户稍后从「填写请求」面板补填的答案没人等，空闲时同样作为一条
        // 通知推进对话。这个旧面板自身没有表单 UI（formRequestHostAvailable 为 false
        // 时工具会直接报错），但会话仍可能由统一面板投递答案回来。
        onFormRequestAnswered: open
            ? (_requests, note) => {
                const notification: Message = {
                    id: 'form-' + Date.now().toString(36),
                    role: 'user',
                    content: note,
                    timestamp: Date.now(),
                }
                setMessages(prev => [...prev, notification])
                void agentRef.current
                    ?.start([{ role: 'user', content: note } satisfies AgentChatMessage], {
                        mode,
                        contextNote: customAgentNote,
                    })
                    .catch(() => undefined)
            }
            : undefined,
    })
    // 桥接：completion 回调在 agent 之前定义，触发时（异步）agent 早已就位。
    agentRef.current = agent

    // 主 agent 自己的工具调用记录；带 subRunId 的调用属于子 agent，归入委派树。
    const parentToolCalls = useMemo(
        () => agent.state.toolCalls.filter(call => !call.subRunId),
        [agent.state.toolCalls]
    )

    // 断点恢复：面板打开且空闲时自动续接未过期的 run（防重入）。
    // 不再要求“必须先有页面”：没有文档时也是一个可以对话、检索、建页的通用助手。
    useEffect(() => {
        if (open && agent.state.phase === 'idle' && !agent.state.runId) {
            void agent.attach().then(attached => {
                if (!attached) void restoreSessionMessages(true)
            })
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [open, restoreSessionMessages])

    // run 终态 → 快照进消息历史，重置 agent 状态迎接下一轮。
    const lastPhaseRef = useRef(agent.state.phase)
    useEffect(() => {
        const phase = agent.state.phase
        if (lastPhaseRef.current === phase) return
        lastPhaseRef.current = phase
        if (phase === 'completed' || phase === 'failed' || phase === 'cancelled') {
            const text = agent.state.text
            const hasContent = text.trim().length > 0 || agent.state.toolCalls.length > 0
            if (hasContent) {
                const snapshot: Message = {
                    id: 'assistant-' + Date.now().toString(36),
                    role: 'assistant',
                    content: text || (phase === 'failed' ? '' : '（本轮无文本输出）'),
                    timestamp: Date.now(),
                    toolCalls: agent.state.toolCalls.slice(),
                    subRuns: agent.state.subRuns.slice(),
                    usage: agent.state.usage,
                }
                setMessages(prev => [...prev, snapshot])
            }
            agent.reset()
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [agent.state.phase])

    // 自动滚动到底部
    useEffect(() => {
        if (agent.state.phase === 'streaming' || agent.state.phase === 'waiting-tools') {
            messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' })
        }
    }, [agent.state.text, agent.state.phase, agent.state.toolCalls.length])

    const handleSubmit = useCallback(async () => {
        const trimmed = input.trim()
        // 没有页面也能发：agent 是通用助手，文档编辑只是它需要时才用的能力。
        if (!trimmed || agent.state.phase !== 'idle') return
        const userMessage: Message = {
            id: 'user-' + Date.now().toString(36),
            role: 'user',
            content: trimmed,
            timestamp: Date.now(),
        }
        setMessages(prev => [...prev, userMessage])
        setInput('')
        // History is engine-owned (session model log); send only the new turn.
        await agent.start([{ role: 'user', content: trimmed }], {
            mode,
            // A selected custom agent's guidance is per-turn context.
            contextNote: customAgentNote,
        }).catch(() => undefined)
    }, [input, agent, mode, customAgentNote])

    const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
        // Let the IME confirm its candidate: Enter is not a send while composing.
        if (isImeComposing(e)) return
        if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault()
            void handleSubmit()
        }
    }

    const handleCopy = (content: string, id: string) => {
        void navigator.clipboard?.writeText(content).then(() => {
            setCopiedId(id)
            setTimeout(() => setCopiedId(null), 1500)
        })
    }

    const isGenerating = agent.state.phase === 'creating' || agent.state.phase === 'streaming'
    const isWaiting = agent.state.phase === 'waiting-tools'

    if (!open) return null

    const positionClasses = {
        'bottom-right': 'bottom-4 right-4',
        'bottom-left': 'bottom-4 left-4',
        center: 'top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2',
    }[position]

    return createPortal(
        <TooltipProvider>
            <div
                className={cn(
                    'fixed z-[100] flex flex-col rounded-2xl border border-border/60 bg-background/95 backdrop-blur-xl shadow-2xl',
                    positionClasses
                )}
                style={{ width, height }}
            >
                {/* Header */}
                <div className="flex items-center justify-between px-4 py-3 border-b border-border/50">
                    <div className="flex items-center gap-2">
                        <div className="p-1.5 rounded-lg bg-gradient-to-br from-indigo-500 to-purple-600">
                            <Sparkles className="h-3.5 w-3.5 text-white" />
                        </div>
                        <div>
                            <div className="text-sm font-semibold">AI 助手</div>
                            <div className="text-[10px] text-muted-foreground">
                                {editor ? '已连接当前文档' : '未绑定文档 · 对话/检索/建页'} · {agent.state.runId ? '可断点恢复' : '空闲'}
                            </div>
                        </div>
                    </div>
                    <div className="flex items-center gap-1">
                        <AgentPicker disabled={agent.state.phase !== 'idle'} />
                        <Button
                            variant="ghost"
                            size="icon"
                            className={cn('h-7 w-7 rounded-lg', mode === 'plan' && 'bg-primary/10 text-primary')}
                            onClick={() => setMode(mode === 'plan' ? 'execute' : 'plan')}
                        >
                            <Wrench className="h-3.5 w-3.5" />
                        </Button>
                        <Button
                            variant="ghost"
                            size="icon"
                            className="h-7 w-7 rounded-lg"
                            onClick={() => onOpenChange(false)}
                        >
                            <X className="h-4 w-4" />
                        </Button>
                    </div>
                </div>

                {/* Messages */}
                <ScrollArea className="flex-1">
                    <div className="p-4 space-y-4">
                        {messages.length === 0 && !isGenerating && !isWaiting && agent.state.phase === 'idle' && (
                            <div className="flex flex-col items-center justify-center h-full gap-3 text-muted-foreground py-16">
                                <div className="p-3 rounded-2xl bg-gradient-to-br from-indigo-500/10 to-purple-600/10">
                                    <MessageSquare className="h-6 w-6" />
                                </div>
                                <p className="text-sm">让 AI 直接编辑你的文档</p>
                                <p className="text-xs text-muted-foreground/60">
                                    支持计划模式（先调研后批准）、子 agent 委派与长期记忆
                                </p>
                            </div>
                        )}

                        {messages.map(message => {
                            // 子 agent 的调用归委派树，这里只数主 agent 自己的调用。
                            const parentCallCount = (message.toolCalls ?? [])
                                .filter(call => !call.subRunId).length
                            return (
                            <div key={message.id} className={cn('flex gap-2', message.role === 'user' ? 'justify-end' : 'justify-start')}>
                                <div
                                    className={cn(
                                        'max-w-[85%] rounded-2xl px-3.5 py-2.5 text-sm whitespace-pre-wrap',
                                        message.role === 'user'
                                            ? 'bg-gradient-to-r from-indigo-500 to-purple-600 text-white'
                                            : 'bg-muted/60'
                                    )}
                                >
                                    {message.role === 'assistant' && message.content && renderContent(message.content)}
                                    {message.role === 'user' && message.content}
                                    {message.role === 'assistant' && (
                                        <div className="flex items-center gap-1.5 mt-1.5">
                                            {parentCallCount > 0 && (
                                                <Badge variant="outline" className="text-[10px]">
                                                    {parentCallCount} 次工具调用
                                                </Badge>
                                            )}
                                            {message.subRuns && message.subRuns.length > 0 && (
                                                <SubAgentTree subRuns={message.subRuns} toolCalls={message.toolCalls} labels={subAgentLabels} />
                                            )}
                                            {message.usage && message.usage.promptTokens > 0 && (
                                                <span
                                                    className="text-[10px] text-muted-foreground"
                                                    title={
                                                        '输入 ' + message.usage.promptTokens.toLocaleString()
                                                        + ' · 输出 ' + message.usage.completionTokens.toLocaleString()
                                                        + (cacheHitRate(message.usage) != null
                                                            ? ' · 缓存命中 ' + Math.round((cacheHitRate(message.usage) as number) * 100) + '%'
                                                            : '')
                                                    }
                                                >
                                                    {message.usage.promptTokens.toLocaleString()}
                                                    {' + '}
                                                    {message.usage.completionTokens.toLocaleString()} tokens
                                                </span>
                                            )}
                                            <Button
                                                variant="ghost"
                                                size="icon"
                                                className="h-6 w-6 rounded-md"
                                                onClick={() => handleCopy(message.content, message.id)}
                                            >
                                                {copiedId === message.id ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
                                            </Button>
                                        </div>
                                    )}
                                </div>
                            </div>
                            )
                        })}

                        {/* 当前进行中的 assistant 气泡 */}
                        {(isGenerating || isWaiting || agent.state.phase === 'suspended' || agent.state.phase === 'waiting-approval') && (
                            <div className="flex gap-2 justify-start">
                                <div className="max-w-[85%] rounded-2xl bg-muted/60 px-3.5 py-2.5 text-sm whitespace-pre-wrap">
                                    {agent.state.text ? renderContent(agent.state.text) : (
                                        <div className="flex items-center gap-2 text-muted-foreground">
                                            <span className="inline-block h-2 w-2 animate-pulse rounded-full bg-primary" />
                                            {isWaiting ? '正在执行编辑器操作…' : '思考中…'}
                                        </div>
                                    )}

                                    {/* 工具执行记录（子 agent 自己的调用在下方委派树里） */}
                                    {parentToolCalls.length > 0 && (
                                        <div className="mt-2 space-y-1.5">
                                            {parentToolCalls.map(call => (
                                                <React.Fragment key={call.callId}>
                                                    <div className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
                                                        {call.status === 'success' && <CheckCircle2 className="h-3 w-3 text-emerald-500" />}
                                                        {call.status === 'error' && <XCircle className="h-3 w-3 text-destructive" />}
                                                        {call.status === 'running' && <span className="inline-block h-2 w-2 animate-pulse rounded-full bg-primary" />}
                                                        <span className="font-mono">{call.tool}</span>
                                                        {call.error && <span className="text-destructive">失败: {call.error}</span>}
                                                    </div>
                                                    {/* 需要人工确认的调用：卡片就地展开；决策后状态机
                                                        记录结果，条件不再满足，卡片自动消失 */}
                                                    {call.approval?.status === 'pending' && (
                                                        <ToolApprovalCard
                                                            request={localizeToolApprovalRequest(call.approval.request, t)}
                                                            onDecide={decision => {
                                                                toolApprovals.decide(call.callId, decision)
                                                            }}
                                                            labels={{
                                                                allow: t('ai.chat.approvalAllow', { defaultValue: '允许执行' }),
                                                                deny: t('ai.chat.approvalDeny', { defaultValue: '取消' }),
                                                                reasons: t('ai.chat.approvalReasons', { defaultValue: '风险提示' }),
                                                                deciding: t('ai.chat.approvalDeciding', { defaultValue: '处理中…' }),
                                                            }}
                                                        />
                                                    )}
                                                </React.Fragment>
                                            ))}
                                        </div>
                                    )}

                                    {/* 子 agent 树 */}
                                    {agent.state.subRuns.length > 0 && (
                                        <SubAgentTree subRuns={agent.state.subRuns} toolCalls={agent.state.toolCalls} labels={subAgentLabels} />
                                    )}

                                    {/* 计划审批卡片 */}
                                    {agent.state.phase === 'waiting-approval' && agent.state.plan && (
                                        <PlanApprovalCard
                                            planText={agent.state.plan.text}
                                            onDecision={(approved, feedback) => agent.approvePlan(approved, feedback)}
                                        />
                                    )}

                                    {/* 预算耗尽 → 继续执行 */}
                                    {agent.state.phase === 'suspended' && agent.state.suspendReason === 'budget' && (
                                        <div className="mt-2">
                                            <Button
                                                size="sm"
                                                variant="outline"
                                                onClick={() => void agent.continueRun()}
                                            >
                                                <Play className="h-3.5 w-3.5 mr-1" />
                                                继续执行（续批预算）
                                            </Button>
                                        </div>
                                    )}
                                </div>
                            </div>
                        )}

                        <div ref={messagesEndRef} />
                    </div>
                </ScrollArea>

                {/* 连接错误保持 run 可恢复，不把后端任务误判为终态。 */}
                {agent.state.phase !== 'failed' && agent.state.error && (
                    <div className="px-4 py-2 bg-amber-500/10 border-t border-amber-500/20">
                        <div className="flex items-center gap-2 text-xs text-amber-700 dark:text-amber-300">
                            <AlertTriangle className="h-3.5 w-3.5" />
                            <span className="min-w-0 flex-1">{agent.state.error}</span>
                            {agent.state.phase === 'suspended' && (
                                <Button
                                    size="sm"
                                    variant="outline"
                                    className="h-7 border-amber-500/30 px-2 text-xs"
                                    onClick={agent.retryConnection}
                                >
                                    重试
                                </Button>
                            )}
                        </div>
                    </div>
                )}
                {agent.state.phase === 'failed' && agent.state.error && (
                    <div className="px-4 py-2 bg-destructive/10 border-t border-destructive/20">
                        <div className="flex items-center gap-2 text-xs text-destructive">
                            <AlertTriangle className="h-3.5 w-3.5" />
                            <span>{agent.state.error}</span>
                        </div>
                    </div>
                )}

                {/* 输入区 */}
                <div className="p-3 border-t border-border/50">
                    <div className="flex items-end gap-2">
                        <div className="flex-1 relative">
                            <textarea
                                ref={inputRef}
                                value={input}
                                onChange={e => setInput(e.target.value)}
                                onKeyDown={handleKeyDown}
                                placeholder={mode === 'plan' ? '描述目标，Agent 先调研并提交计划…' : '问点什么，或让 AI 帮你完成一项任务…'}
                                disabled={agent.state.phase !== 'idle'}
                                rows={1}
                                className={cn(
                                    'w-full resize-none text-sm bg-muted/50 border border-border/50 rounded-xl',
                                    'px-4 py-2.5 pr-10 outline-none',
                                    'placeholder:text-muted-foreground/50',
                                    'focus:ring-2 focus:ring-primary/20 focus:border-primary/50',
                                    'disabled:opacity-50 transition-all',
                                )}
                                style={{ minHeight: 44, maxHeight: 120 }}
                            />
                            {isGenerating || isWaiting ? (
                                <Button
                                    variant="ghost"
                                    size="icon"
                                    className="absolute right-1.5 bottom-1.5 h-8 w-8 rounded-lg bg-destructive text-destructive-foreground hover:bg-destructive/90"
                                    onClick={() => void agent.cancel()}
                                >
                                    <X className="h-4 w-4" />
                                </Button>
                            ) : (
                                <Button
                                    variant="ghost"
                                    size="icon"
                                    className="absolute right-1.5 bottom-1.5 h-8 w-8 rounded-lg bg-gradient-to-r from-indigo-500 to-purple-600 text-white hover:from-indigo-600 hover:to-purple-700"
                                    onClick={() => void handleSubmit()}
                                    disabled={!input.trim() || agent.state.phase !== 'idle'}
                                >
                                    <Send className="h-4 w-4" />
                                </Button>
                            )}
                        </div>
                    </div>
                    <div className="flex items-center justify-between mt-2 text-[10px] text-muted-foreground">
                        <span>Enter 发送 · Shift+Enter 换行 · {mode === 'plan' ? '计划模式' : '执行模式'}</span>
                        <div className="flex items-center gap-2">
                            <button
                                type="button"
                                aria-pressed={agent.hostApprovalGranted}
                                onClick={() => agent.setHostApprovalGranted(!agent.hostApprovalGranted)}
                                title={t('ai.chat.sessionAutoApproveHint', {
                                    defaultValue:
                                        '开启后，本会话内工具的所有确认请求都会自动允许；不可审批的操作仍会拒绝。' +
                                        '计划审批和插件审批不受影响。再次点击可关闭。',
                                })}
                                className={
                                    'flex items-center gap-1 rounded px-1.5 py-0.5 transition-colors ' +
                                    (agent.hostApprovalGranted
                                        ? 'bg-blue-500/15 text-blue-600 hover:bg-blue-500/25 dark:text-blue-300'
                                        : 'text-muted-foreground hover:bg-muted/60 hover:text-foreground')
                                }
                            >
                                <ShieldCheck className="h-3 w-3" />
                                <span>{t('ai.chat.sessionAutoApprove', { defaultValue: '本会话自动允许' })}</span>
                            </button>
                            {agent.state.runId && (
                                <Badge variant="outline" className="text-[10px]">
                                    run #{agent.state.runId.slice(0, 8)}
                                </Badge>
                            )}
                        </div>
                    </div>
                </div>
            </div>
        </TooltipProvider>,
        document.body
    )
}

// ============ Trigger Button ============

export interface AIAssistantTriggerProps {
    /** Whether the panel is open */
    open: boolean
    /** Callback when clicked */
    onClick: () => void
    /** Show label */
    showLabel?: boolean
}

export const AIAssistantTrigger: React.FC<AIAssistantTriggerProps> = ({
    open,
    onClick,
    showLabel = false
}) => {
    return (
        <Tooltip>
            <TooltipTrigger asChild>
                <Button
                    variant="ghost"
                    size={showLabel ? 'default' : 'icon'}
                    className={cn('flex items-center gap-2', open && 'bg-muted')}
                    onClick={onClick}
                >
                    <div className="p-1 rounded-md bg-gradient-to-br from-indigo-500 to-purple-600">
                        <Sparkles className="h-4 w-4 text-white" />
                    </div>
                    {showLabel && <span className="text-sm font-medium">AI Assistant</span>}
                </Button>
            </TooltipTrigger>
            <TooltipContent side="right">
                <span>AI Assistant (Ctrl+Shift+A)</span>
            </TooltipContent>
        </Tooltip>
    )
}

// ============ Hook for keyboard shortcut ============

/**
 * @deprecated The agent shortcut is owned by Layout (Ctrl+Shift+A). Kept only
 * for plugin bundles compiled against the old export; it binds nothing.
 */
export function useAIAssistantShortcut(
    _open: boolean,
    _onOpenChange: (open: boolean) => void
) {
    // Intentionally empty: binding Ctrl+K here would collide with the space's
    // global search.
}
