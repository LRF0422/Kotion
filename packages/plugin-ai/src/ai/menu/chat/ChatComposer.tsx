import React, {
    forwardRef,
    useEffect,
    useRef,
    useState,
} from 'react'
import { Send, Square, CornerDownRight, MessageCircle, Bot, FileDiff, ImagePlus, ImageOff, X, ShieldCheck } from '@kn/icon'
import {
    Button,
    PromptInput,
    PromptInputBody,
    PromptInputFooter,
    PromptInputHeader,
    PromptInputSubmit,
    PromptInputTextarea,
    Tooltip,
    TooltipContent,
    TooltipProvider,
    TooltipTrigger,
    ZoomableImage,
} from '@kn/ui'
import type { ChatMode, ChatModelParams } from '@kn/common'
import { useTranslation } from '@kn/common'

import { ModelSelector } from '../../components/ModelSelector'
import { AgentSelector } from '../../components/AgentSelector'
import type { ChatTargetPage } from '../chat-sessions'
import { PageMentionPicker, TargetPageStatus } from './PageMentionPicker'
import { useImageViewerLabels } from './image-viewer-labels'

// TEMP(chat): the change-tracking toggle is hidden in the chat composer for now.
// Flip this back to `true` to restore the button.
const SHOW_TRACKING_TOGGLE: boolean = false

// TEMP(chat): the "@-page" chip (and the `@` shortcut that opens the page
// picker) is hidden in the chat composer for now — a conversation already acts
// on the page it was opened from, so the chip mostly advertised a binding the
// user never asked for. The binding machinery itself is untouched: flipping this
// back to `true` restores both the chip and the picker shortcut.
const SHOW_TARGET_PAGE_CHIP: boolean = false

// ─── Mode toggle ───────────────────────────────────────────────────

interface ModeToggleProps {
    mode: ChatMode
    onModeChange: (mode: ChatMode) => void
    disabled?: boolean
}

const ModeToggle: React.FC<ModeToggleProps> = ({ mode, onModeChange, disabled }) => {
    const { t } = useTranslation()
    const modes: { id: ChatMode; label: string; icon: React.ReactNode; hint: string }[] = [
        { id: 'ask', label: t('ai.chat.modeAsk', { defaultValue: 'Ask' }), icon: <MessageCircle className="h-3 w-3" />, hint: t('ai.chat.modeAskHint', { defaultValue: 'Ask 模式 — 仅回答，只读' }) },
        { id: 'agent', label: t('ai.chat.modeAgent', { defaultValue: 'Agent' }), icon: <Bot className="h-3 w-3" />, hint: t('ai.chat.modeAgentHint', { defaultValue: 'Agent 模式 — 可编辑文档' }) },
    ]
    return (
        <div className="inline-flex shrink-0 items-center gap-0.5 text-xs font-medium lg:text-[11px]">
            {modes.map((m) => {
                const active = mode === m.id
                return (
                    <button
                        key={m.id}
                        type="button"
                        disabled={disabled}
                        onClick={() => onModeChange(m.id)}
                        title={m.hint}
                        className={
                            'flex h-11 items-center gap-1.5 rounded-lg px-2.5 transition-colors disabled:opacity-50 lg:h-7 lg:gap-1 lg:rounded-md lg:px-2 ' +
                            (active
                                ? 'bg-muted text-foreground'
                                : 'text-muted-foreground hover:bg-muted/60 hover:text-foreground')
                        }
                    >
                        {m.icon}
                        <span>{m.label}</span>
                    </button>
                )
            })}
        </div>
    )
}

// ─── Composer ──────────────────────────────────────────────────────

interface ChatComposerProps {
    value: string
    onChange: (value: string) => void
    onSubmit: () => void
    onStop: () => void
    isLoading: boolean
    mode: ChatMode
    onModeChange: (mode: ChatMode) => void
    model: string
    onModelChange: (model: string) => void
    modelParams: ChatModelParams
    onModelParamsChange: (params: ChatModelParams) => void
    /** @-page binding of the active session (rendered as a chip row). */
    targetPage?: ChatTargetPage
    /** Page hosting this chat — shown as the implicit default target. */
    currentPage?: ChatTargetPage
    targetStatus: TargetPageStatus
    /**
     * Hide the "@-page" affordance. Workspace-scoped surfaces have no document
     * to bind, so the chip would only advertise something that does not apply.
     */
    hideTargetPage?: boolean
    onPickPage: (page: ChatTargetPage) => void
    onClearPage: () => void
    onRetryPage: () => void
    /** Open the bound page in the floating PageEditWindow. */
    onOpenPageWindow: () => void
    /** Whether change tracking is active on the target editor. */
    tracking?: boolean
    /** Toggle the editor's change tracker; merging happens in the editor. */
    onToggleTracking?: () => void
    /** Pending image attachments, as `data:` URLs for preview. */
    images?: string[]
    /** Add image files picked or pasted by the user. */
    onAddImages?: (files: File[]) => void
    /** Remove the attachment at the given index. */
    onRemoveImage?: (index: number) => void
    /**
     * Whether the selected model accepts image input. `undefined` = unknown
     * (catalog not loaded, custom model id, or backend default) and never
     * blocks anything — only a *known* non-vision model does.
     */
    visionSupported?: boolean
    /** Model id to name in the non-vision warnings. */
    visionModelLabel?: string
    /**
     * Session-level "always allow" switch for the prompt-injection host gate.
     * Covers only confirmations raised because the run observed untrusted
     * content; a tool's own approvals and block declarations still apply.
     */
    sessionAutoApprove?: boolean
    onSessionAutoApproveChange?: (enabled: boolean) => void
}

/**
 * Composer surface — a single rounded card with a controls row above the
 * auto-grow textarea (mode toggle, agent picker, model picker) and the send
 * action pinned to the input's bottom-right.  Removed legacy
 * "attach"/"settings" placeholder buttons so the affordance stays focused on
 * what actually works.
 */
export const ChatComposer = forwardRef<HTMLTextAreaElement, ChatComposerProps>(function ChatComposer(
    {
        value, onChange, onSubmit, onStop, isLoading,
        mode, onModeChange, model, onModelChange,
        modelParams, onModelParamsChange,
        targetPage, currentPage, targetStatus, hideTargetPage, onPickPage, onClearPage, onRetryPage, onOpenPageWindow,
        tracking, onToggleTracking, images, onAddImages, onRemoveImage,
        visionSupported, visionModelLabel,
        sessionAutoApprove, onSessionAutoApproveChange,
    },
    ref,
) {
    const { t } = useTranslation()
    const imageViewer = useImageViewerLabels()
    const inputRef = useRef<HTMLTextAreaElement | null>(null)
    const fileInputRef = useRef<HTMLInputElement | null>(null)
    // Popover of the @-page picker; typing `@` at a word boundary opens it.
    const [mentionOpen, setMentionOpen] = useState(false)
    // Expose the internal ref to the parent.
    React.useImperativeHandle(ref, () => inputRef.current as HTMLTextAreaElement)

    // Auto-grow the textarea with its content (capped at ~5 lines).
    useEffect(() => {
        const el = inputRef.current
        if (!el) return
        el.style.maxHeight = '120px'
        el.style.height = 'auto'
        el.style.height = `${Math.min(el.scrollHeight, 120)}px`
    }, [value])

    const connecting = targetStatus === 'connecting'
    const targetUnavailable = connecting || targetStatus === 'error'
    const hasImages = (images?.length ?? 0) > 0
    // The backend silently drops image parts for a model it knows cannot see
    // them, so attaching one there only produces a confusing "看不到图片"
    // answer. Block the upload up front — but only on a *known* non-vision
    // model (see the prop docs), and never silently: the button tooltip and the
    // warning below both say what to do.
    const visionBlocked = visionSupported === false
    const visionModel = visionModelLabel || t('ai.chat.thisModel', { defaultValue: '当前模型' })
    const attachImageLabel = visionBlocked
        ? t('ai.chat.attachImageBlocked', {
            model: visionModel,
            defaultValue: '当前模型「{{model}}」不支持图片识图，请先切换到支持识图的模型',
        })
        : t('ai.chat.attachImage', { defaultValue: '上传图片（模型可直接查看）' })
    const blockedByAttachedImages = visionBlocked && hasImages
    // Sending while a run is in flight is allowed on purpose: the agent takes the
    // turn at its next safe boundary instead of the user having to wait for it to
    // finish. `isLoading` never blocks validation — it only renames the submit
    // button to an explicit "steer" action and adds stop next to it.
    const isValid = (value.trim().length > 0 || hasImages)
        && !targetUnavailable && !blockedByAttachedImages

    // Enter / Shift+Enter live in PromptInputTextarea, which guards IME
    // composition. This handler only keeps the optional `@` shortcut.
    const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
        // `@` at the start or after whitespace opens the page picker. Gated with
        // the chip: with no chip rendered there is nothing to anchor the
        // popover, so `@` must stay a plain text character.
        if (SHOW_TARGET_PAGE_CHIP && e.key === '@' && !targetPage) {
            const el = e.currentTarget
            const before = el.value.slice(0, el.selectionStart ?? 0)
            if (before === '' || /\s$/.test(before)) {
                e.preventDefault()
                setMentionOpen(true)
            }
        }
    }

    const handlePaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
        const files = Array.from(e.clipboardData?.files ?? []).filter(file => file.type.startsWith('image/'))
        if (files.length === 0) return
        e.preventDefault()
        // A pasted image would be dropped by the backend on a non-vision model;
        // swallow it and let the parent surface the reason (Chat.tsx).
        if (visionBlocked) return
        onAddImages?.(files)
    }

    const handlePickFiles = (e: React.ChangeEvent<HTMLInputElement>) => {
        const files = Array.from(e.target.files ?? [])
        if (files.length > 0) onAddImages?.(files)
        // Allow re-picking the same file.
        e.target.value = ''
    }

    return (
        <PromptInput
            value={value}
            onValueChange={onChange}
            onSubmit={() => {
                if (!isValid) return
                onSubmit()
            }}
            className="relative rounded-xl border border-border/60 bg-background transition-colors focus-within:border-ring/50 focus-within:ring-1 focus-within:ring-ring/15"
        >
            {blockedByAttachedImages && (
                <div
                    role="status"
                    className="mx-2 mt-2 flex items-start gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-2.5 py-2 text-[11px] text-amber-700 dark:text-amber-300"
                >
                    <ImageOff aria-hidden="true" className="mt-px h-3.5 w-3.5 shrink-0" />
                    <span className="min-w-0 flex-1">
                        {t('ai.chat.visionUnsupportedWarning', {
                            model: visionModel,
                            defaultValue: '当前模型「{{model}}」不支持图片输入，这些图片不会发送给模型。请切换到支持识图的模型，或移除图片后再发送。',
                        })}
                    </span>
                </div>
            )}
            {SHOW_TARGET_PAGE_CHIP && !hideTargetPage && (
                <PageMentionPicker
                    targetPage={targetPage}
                    currentPage={currentPage}
                    status={targetStatus}
                    disabled={isLoading}
                    open={mentionOpen}
                    onOpenChange={setMentionOpen}
                    onPick={onPickPage}
                    onClear={onClearPage}
                    onRetry={onRetryPage}
                    onOpenWindow={onOpenPageWindow}
                />
            )}
            {images && images.length > 0 && (
                <div className="flex flex-wrap gap-1.5 px-3 pt-2.5">
                    {images.map((src, index) => (
                        <div key={index} className="group/image relative">
                            <ZoomableImage
                                src={src}
                                alt=""
                                gallery={images}
                                index={index}
                                zoomLabel={imageViewer.zoomLabel}
                                labels={imageViewer.labels}
                                className="h-14 w-14 border border-border/50 object-cover"
                            />
                            <button
                                type="button"
                                onClick={() => onRemoveImage?.(index)}
                                aria-label={t('ai.chat.removeImage', { defaultValue: '移除图片' })}
                                className="absolute -right-1.5 -top-1.5 flex h-5 w-5 items-center justify-center rounded-full bg-foreground/80 text-background transition-opacity hover:bg-foreground"
                            >
                                <X className="h-3 w-3" />
                            </button>
                        </div>
                    ))}
                </div>
            )}
            <input
                ref={fileInputRef}
                type="file"
                accept="image/*"
                multiple
                hidden
                onChange={handlePickFiles}
            />
            {/* The run is executing: say so, and say what submitting does now.
                Without this strip the composer looks identical to its idle self,
                so the steer action has no visible entry point. */}
            {isLoading && (
                <div
                    role="status"
                    className="mx-2 mt-2 flex items-start gap-1.5 rounded-lg bg-muted/60 px-2.5 py-1.5 text-[11px] text-muted-foreground"
                >
                    <span aria-hidden="true" className="relative mt-1 flex h-1.5 w-1.5 shrink-0">
                        <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-primary/60 motion-reduce:animate-none" />
                        <span className="relative inline-flex h-1.5 w-1.5 rounded-full bg-primary" />
                    </span>
                    <span className="min-w-0 flex-1 leading-relaxed">
                        {t('ai.chat.steerBanner', {
                            defaultValue: 'Agent 正在执行 —— 现在发送会「插话」给当前任务，不必等它结束',
                        })}
                    </span>
                </div>
            )}
            {/* Controls sit ABOVE the input: sharing one row with send made the
                footer read as a single crowded strip once the mode toggle, agent
                picker and model picker all landed there. Secondary controls stay
                icon-only (the change-tracking toggle is temporarily hidden — see
                SHOW_TRACKING_TOGGLE) and sampling params are folded into the model
                menu, so the row still fits one line in the narrow side dock;
                `flex-wrap` remains as a safety net. */}
            <PromptInputHeader className="flex flex-wrap items-center gap-1 px-2 pt-1.5">
                <ModeToggle mode={mode} onModeChange={onModeChange} disabled={isLoading} />
                <AgentSelector disabled={isLoading} triggerClassName="hover:bg-muted/60" />
                <ModelSelector
                    model={model}
                    onModelChange={onModelChange}
                    modelParams={modelParams}
                    onModelParamsChange={onModelParamsChange}
                    disabled={isLoading}
                    triggerClassName="hover:bg-muted/60"
                />
                {SHOW_TRACKING_TOGGLE && onToggleTracking && (
                    <button
                        type="button"
                        disabled={isLoading}
                        onClick={onToggleTracking}
                        aria-pressed={tracking}
                        title={
                            (tracking
                                ? t('ai.chat.trackingOn', { defaultValue: '跟踪中' })
                                : t('ai.chat.trackingOff', { defaultValue: '跟踪变动' })) +
                            ' — ' +
                            t('ai.chat.trackingHint', { defaultValue: '跟踪文档变动，可在编辑器中审阅并合并' })
                        }
                        className={
                            'flex h-11 w-11 shrink-0 items-center justify-center rounded-lg transition-colors disabled:opacity-50 lg:h-7 lg:w-7 lg:rounded-md ' +
                            (tracking
                                ? 'bg-primary/10 text-primary hover:bg-primary/20'
                                : 'text-muted-foreground hover:text-foreground hover:bg-muted/70')
                        }
                    >
                        <FileDiff className="h-3 w-3 shrink-0" />
                    </button>
                )}
            </PromptInputHeader>
            {/* Input takes the full card width; the attach button sits in the
                bottom-LEFT corner and send/stop in the bottom-right, on their
                own row below the textarea. */}
            <PromptInputBody>
                <div className="px-0.5">
                    <PromptInputTextarea
                        ref={inputRef}
                        onKeyDown={handleKeyDown}
                        onPaste={handlePaste}
                        placeholder={
                            connecting
                                ? t('ai.chat.targetPageConnectingPlaceholder', { defaultValue: '正在连接目标页面…' })
                                : isLoading
                                    ? t('ai.chat.steerPlaceholder', {
                                        defaultValue: 'Agent 正在执行，可继续输入，它会在当前步骤结束后处理…',
                                    })
                                    : mode === 'ask'
                                        ? t('ai.chat.askPlaceholder', { defaultValue: '向 AI 提问关于文档的问题…' })
                                        : t('ai.chat.agentPlaceholder', { defaultValue: '提问、编辑或自动化任何事情…' })
                        }
                        disabled={targetUnavailable}
                        rows={1}
                        className="min-h-[48px] max-h-[120px] w-full resize-none overflow-y-auto rounded-xl border-0 bg-transparent px-3 pb-1 pt-1.5 text-sm leading-relaxed shadow-none placeholder:text-muted-foreground/45 focus-visible:ring-0 lg:min-h-[38px] lg:pb-1 lg:pt-1 lg:text-[13px]"
                    />
                </div>
            </PromptInputBody>
            <PromptInputFooter className="px-2 pb-1.5">
                {onAddImages && (
                    <button
                        type="button"
                        disabled={isLoading || visionBlocked}
                        onClick={() => fileInputRef.current?.click()}
                        title={attachImageLabel}
                        aria-label={attachImageLabel}
                        className="flex h-11 w-11 shrink-0 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground disabled:opacity-50 lg:h-8 lg:w-8 lg:rounded-md"
                    >
                        <ImagePlus className="h-3.5 w-3.5 shrink-0" />
                    </button>
                )}
                {onSessionAutoApproveChange && (
                    <button
                        type="button"
                        aria-pressed={sessionAutoApprove === true}
                        onClick={() => onSessionAutoApproveChange(sessionAutoApprove !== true)}
                        title={t('ai.chat.sessionAutoApproveHint', {
                            defaultValue:
                                '开启后，本会话内工具的所有确认请求都会自动允许，不再逐次弹窗；' +
                                '不可审批的操作仍会拒绝。计划审批和插件审批不受影响。再次点击可关闭。',
                        })}
                        className={
                            'flex h-11 shrink-0 items-center gap-1.5 rounded-lg px-2.5 text-xs font-medium transition-colors lg:h-8 lg:gap-1 lg:rounded-md lg:px-2 ' +
                            (sessionAutoApprove === true
                                ? 'bg-blue-500/15 text-blue-600 hover:bg-blue-500/25 dark:text-blue-300'
                                : 'text-muted-foreground hover:bg-muted/60 hover:text-foreground')
                        }
                    >
                        <ShieldCheck className="h-3 w-3 shrink-0" />
                        <span>{t('ai.chat.sessionAutoApprove', { defaultValue: '本会话自动允许' })}</span>
                    </button>
                )}
                <div className="ml-auto flex shrink-0 items-center gap-1">
                    {isLoading && (
                        <TooltipProvider>
                            <Tooltip>
                                <TooltipTrigger asChild>
                                    <Button
                                        type="button"
                                        size="sm"
                                        variant="destructive"
                                        className="h-11 gap-1.5 rounded-xl px-3 lg:h-8 lg:rounded-lg lg:px-2.5"
                                        onClick={onStop}
                                    >
                                        <Square className="h-3.5 w-3.5" />
                                        <span className="text-xs font-medium lg:text-[10px]">
                                            {t('ai.stop', { defaultValue: '停止' })}
                                        </span>
                                    </Button>
                                </TooltipTrigger>
                                <TooltipContent side="top" className="text-xs">
                                    {t('ai.chat.stopGeneration', { defaultValue: '停止生成' })}
                                </TooltipContent>
                            </Tooltip>
                        </TooltipProvider>
                    )}
                    {isLoading ? (
                        // Mid-run the action is named: an icon alone read as a plain
                        // send, so there was nowhere to click "steer".
                        // `size="sm"` is load-bearing: PromptInputSubmit otherwise
                        // defaults to the icon size (h-8 w-8), which pinned this
                        // labeled action to a 32px square — the icon + "插话" then
                        // spilled out of the pill and got cut by the card's edge.
                        <TooltipProvider>
                            <Tooltip>
                                <TooltipTrigger asChild>
                                    <PromptInputSubmit
                                        status="streaming"
                                        size="sm"
                                        aria-label={t('ai.chat.steerSend', {
                                            defaultValue: '发送给正在执行的任务',
                                        })}
                                        disabled={!isValid}
                                        className="h-11 gap-1.5 rounded-xl bg-primary px-3 text-primary-foreground transition-all hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-40 lg:h-8 lg:rounded-lg lg:px-2.5"
                                    >
                                        <CornerDownRight className="h-3.5 w-3.5 shrink-0" />
                                        <span className="text-xs font-medium lg:text-[10px]">
                                            {t('ai.chat.steerAction', { defaultValue: '插话' })}
                                        </span>
                                    </PromptInputSubmit>
                                </TooltipTrigger>
                                <TooltipContent side="top" className="text-xs">
                                    {t('ai.chat.steerHint', {
                                        defaultValue: '发送后会交给正在运行的 Agent，无需等它结束',
                                    })}
                                </TooltipContent>
                            </Tooltip>
                        </TooltipProvider>
                    ) : (
                        <PromptInputSubmit
                            status="ready"
                            aria-label={t('ai.chat.send', { defaultValue: '发送消息' })}
                            disabled={!isValid}
                            className="h-11 w-11 rounded-xl bg-primary p-0 text-primary-foreground transition-all hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-40 lg:h-8 lg:w-8 lg:rounded-lg"
                        >
                            <Send className="h-3.5 w-3.5" />
                        </PromptInputSubmit>
                    )}
                </div>
            </PromptInputFooter>
        </PromptInput>
    )
})
