import React, { useCallback, useEffect, useMemo, useState } from 'react'
import {
    AlertCircle,
    CheckCircle2,
    Loader2,
    Search,
    X,
} from '@kn/icon'
import {
    MessageResponse,
    Sheet,
    SheetContent,
    SheetTitle,
    cn,
    useResponsive,
} from '@kn/ui'
import { cacheHitRate, useTranslation } from '@kn/common'
import type { RunUsage } from '@kn/common'
import type { ExecutionStep, Message } from '../../menu/chat-types'
import { toolCallTitle } from '../../menu/tool-titles'
import {
    buildTrajectory,
    formatTokenCount,
    type TrajectoryEvent,
    type TrajectoryEventKind,
    type TrajectoryEventStatus,
    type TrajectoryTurn,
} from './trajectory-model'

type Translate = ReturnType<typeof useTranslation>['t']
type DetailTab = 'summary' | 'preview' | 'raw'

const KIND_META: Record<TrajectoryEventKind, { badge: string; dot: string }> = {
    user: {
        badge: 'border-sky-500/30 bg-sky-500/10 text-sky-600 dark:text-sky-300',
        dot: 'bg-sky-500/70',
    },
    reasoning: {
        badge: 'border-violet-500/30 bg-violet-500/10 text-violet-600 dark:text-violet-300',
        dot: 'bg-violet-500/70',
    },
    assistant: {
        badge: 'border-emerald-500/30 bg-emerald-500/10 text-emerald-600 dark:text-emerald-300',
        dot: 'bg-emerald-500/70',
    },
    tool: {
        badge: 'border-amber-500/30 bg-amber-500/10 text-amber-600 dark:text-amber-300',
        dot: 'bg-amber-500/70',
    },
    subagent: {
        badge: 'border-cyan-500/30 bg-cyan-500/10 text-cyan-600 dark:text-cyan-300',
        dot: 'bg-cyan-500/70',
    },
    error: {
        badge: 'border-red-500/30 bg-red-500/10 text-red-600 dark:text-red-300',
        dot: 'bg-red-500/70',
    },
}

const KIND_ORDER: TrajectoryEventKind[] = [
    'user',
    'reasoning',
    'tool',
    'subagent',
    'assistant',
    'error',
]

/** A tool payload is not a document; keep a huge result from freezing the page. */
const MAX_DISPLAY_CHARS = 20000

const kindLabel = (t: Translate, kind: TrajectoryEventKind): string =>
    t(`ai.trajectory.kinds.${kind}`, { defaultValue: kind })

const statusLabel = (t: Translate, status: TrajectoryEventStatus): string => {
    switch (status) {
        case 'running':
            return t('ai.trajectory.detail.statusRunning', { defaultValue: '运行中' })
        case 'success':
            return t('ai.trajectory.detail.statusSuccess', { defaultValue: '成功' })
        case 'error':
            return t('ai.trajectory.detail.statusError', { defaultValue: '失败' })
        case 'cancelled':
            return t('ai.trajectory.detail.statusCancelled', { defaultValue: '已取消' })
        default:
            return t('ai.trajectory.detail.statusInfo', { defaultValue: '信息' })
    }
}

const eventTitle = (t: Translate, event: TrajectoryEvent): string => {
    if (event.kind === 'tool' && event.toolName) {
        return toolCallTitle(
            (key, options) => t(key, options),
            { toolName: event.toolName, args: event.args, result: event.result },
        )
    }
    if (event.kind === 'subagent') {
        return event.subRun?.name
            || event.subRun?.description
            || t('ai.trajectory.titles.subagent', { defaultValue: '子 Agent' })
    }
    if (event.kind === 'assistant' && event.isAnswer) {
        return t('ai.trajectory.finalAnswer', { defaultValue: '最终回答' })
    }
    return t(`ai.trajectory.titles.${event.kind}`, {
        defaultValue: kindLabel(t, event.kind),
    })
}

const eventSummary = (t: Translate, event: TrajectoryEvent): string => {
    if (event.summary) return event.summary
    if (event.kind === 'user' && event.images?.length) {
        return t('ai.trajectory.imageCount', { count: event.images.length })
    }
    if (event.kind === 'error') {
        return event.error || t('ai.trajectory.detail.unknownError')
    }
    return ''
}

const eventSearchText = (event: TrajectoryEvent): string => [
    event.kind,
    event.toolName,
    event.summary,
    event.text,
    event.reasoning,
    event.error,
    event.subRun?.name,
    event.subRun?.description,
    event.subRun?.task,
].filter(Boolean).join(' ').toLowerCase()

const formatDuration = (durationMs: number): string =>
    durationMs >= 1000
        ? `${(durationMs / 1000).toFixed(durationMs < 10000 ? 2 : 1)}s`
        : `${Math.round(durationMs)}ms`

const hasDisplayValue = (value: unknown): boolean => {
    if (value === undefined || value === null) return false
    if (typeof value === 'string') return value.trim().length > 0
    if (Array.isArray(value)) return value.length > 0
    if (typeof value === 'object') return Object.keys(value as Record<string, unknown>).length > 0
    return true
}

const valueToText = (value: unknown): string => {
    if (value === undefined || value === null) return ''
    if (typeof value === 'string') return value
    try {
        return JSON.stringify(value, null, 2) ?? String(value)
    } catch {
        return String(value)
    }
}

const truncateDisplay = (value: unknown, t: Translate): string => {
    const text = valueToText(value)
    if (text.length <= MAX_DISPLAY_CHARS) return text
    return `${text.slice(0, MAX_DISPLAY_CHARS)}\n${t('ai.trajectory.detail.truncated', {
        total: text.length,
    })}`
}

const stepStatus = (status: ExecutionStep['status']): TrajectoryEventStatus =>
    status === 'running' ? 'running' : status === 'error' ? 'error' : 'success'

// ─── Small presentation primitives ──────────────────────────────────

const StatusGlyph: React.FC<{ status: TrajectoryEventStatus }> = ({ status }) => {
    if (status === 'running') {
        return <Loader2 aria-hidden className="h-3 w-3 shrink-0 animate-spin text-sky-500" />
    }
    if (status === 'error') {
        return <AlertCircle aria-hidden className="h-3 w-3 shrink-0 text-destructive" />
    }
    if (status === 'success') {
        return <CheckCircle2 aria-hidden className="h-3 w-3 shrink-0 text-emerald-500" />
    }
    return null
}

const KindBadge: React.FC<{ kind: TrajectoryEventKind }> = ({ kind }) => {
    const { t } = useTranslation()
    return (
        <span
            className={cn(
                'inline-flex h-[18px] shrink-0 items-center rounded border px-1.5 text-[10px] font-medium uppercase tracking-wide',
                KIND_META[kind].badge,
            )}
        >
            {kindLabel(t, kind)}
        </span>
    )
}

const FieldBlock: React.FC<{
    label: string
    value: unknown
    mono?: boolean
}> = ({ label, value, mono = false }) => {
    const { t } = useTranslation()
    if (!hasDisplayValue(value)) return null
    return (
        <div className="mt-3">
            <div className="mb-1 text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
                {label}
            </div>
            <pre
                className={cn(
                    'max-h-[360px] overflow-auto whitespace-pre-wrap break-words rounded-md border border-border/60 bg-muted/30 p-2 text-[11px] leading-relaxed text-foreground/90',
                    mono ? 'font-mono' : 'font-sans',
                )}
            >
                {truncateDisplay(value, t)}
            </pre>
        </div>
    )
}

const ImagesBlock: React.FC<{ images?: string[] }> = ({ images }) => {
    const { t } = useTranslation()
    if (!images?.length) return null
    return (
        <div className="mt-3">
            <div className="mb-1 text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
                {t('ai.trajectory.detail.images', { defaultValue: '图片' })}
            </div>
            <div className="flex flex-wrap gap-1.5">
                {images.map((src, index) => (
                    <img
                        key={index}
                        src={src}
                        alt=""
                        className="h-20 w-20 rounded-md border border-border/60 object-cover"
                    />
                ))}
            </div>
        </div>
    )
}

const UsageBlock: React.FC<{ usage?: RunUsage | null }> = ({ usage }) => {
    const { t } = useTranslation()
    if (!usage || usage.promptTokens <= 0) return null
    const rate = cacheHitRate(usage)
    return (
        <div className="mt-3">
            <div className="mb-1 text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
                {t('ai.trajectory.detail.usage', { defaultValue: 'Token 用量' })}
            </div>
            <div className="space-y-0.5 rounded-md border border-border/60 bg-muted/30 p-2 text-[11px]">
                <div className="flex items-center justify-between gap-3">
                    <span className="text-muted-foreground">
                        {t('ai.trajectory.detail.usageInput', { defaultValue: '输入' })}
                    </span>
                    <span className="tabular-nums">{usage.promptTokens.toLocaleString()}</span>
                </div>
                <div className="flex items-center justify-between gap-3">
                    <span className="text-muted-foreground">
                        {t('ai.trajectory.detail.usageOutput', { defaultValue: '输出' })}
                    </span>
                    <span className="tabular-nums">{usage.completionTokens.toLocaleString()}</span>
                </div>
                {rate !== null && (
                    <div className="flex items-center justify-between gap-3">
                        <span className="text-muted-foreground">
                            {t('ai.trajectory.detail.usageCached', { defaultValue: '缓存' })}
                        </span>
                        <span className="tabular-nums">
                            {usage.cachedPromptTokens.toLocaleString()} · {Math.round(rate * 100)}%
                        </span>
                    </div>
                )}
            </div>
        </div>
    )
}

const ChildSteps: React.FC<{ steps?: ExecutionStep[] }> = ({ steps }) => {
    const { t } = useTranslation()
    if (!steps?.length) return null
    return (
        <div className="mt-3">
            <div className="mb-1 text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
                {t('ai.trajectory.detail.childSteps', { defaultValue: '子步骤' })}
            </div>
            <div className="space-y-0.5">
                {steps.map((step, index) => {
                    const title = toolCallTitle(
                        (key, options) => t(key, options),
                        { toolName: step.toolName, args: step.args, result: step.result },
                    )
                    return (
                        <div
                            key={step.callId ?? step.id ?? index}
                            className="flex items-center gap-1.5 rounded-md border border-border/50 bg-muted/20 px-2 py-1 text-[11px]"
                        >
                            <StatusGlyph status={stepStatus(step.status)} />
                            <span className="min-w-0 flex-1 truncate">{title}</span>
                            <span className="shrink-0 text-[10px] text-muted-foreground">
                                {statusLabel(t, stepStatus(step.status))}
                            </span>
                        </div>
                    )
                })}
            </div>
        </div>
    )
}

const ContentSections: React.FC<{
    event: TrajectoryEvent
    markdown?: boolean
}> = ({ event, markdown = false }) => {
    const { t } = useTranslation()
    const sub = event.subRun
    if (event.kind === 'user') {
        return (
            <>
                <FieldBlock
                    label={t('ai.trajectory.detail.content', { defaultValue: '内容' })}
                    value={event.text}
                />
                <ImagesBlock images={event.images} />
            </>
        )
    }
    if (event.kind === 'reasoning') {
        return (
            <FieldBlock
                label={t('ai.trajectory.detail.reasoning', { defaultValue: '思考' })}
                value={event.reasoning}
            />
        )
    }
    if (event.kind === 'assistant') {
        if (markdown && event.text?.trim()) {
            return (
                <div className="mt-3">
                    <div className="mb-1 text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
                        {t('ai.trajectory.detail.content', { defaultValue: '内容' })}
                    </div>
                    <MessageResponse
                        isAnimating={false}
                        className="text-xs leading-6 text-foreground [&_pre]:max-w-full [&_pre]:overflow-x-auto [&_table]:block [&_table]:max-w-full [&_table]:overflow-x-auto"
                    >
                        {event.text}
                    </MessageResponse>
                </div>
            )
        }
        return (
            <FieldBlock
                label={t('ai.trajectory.detail.content', { defaultValue: '内容' })}
                value={event.text}
            />
        )
    }
    if (event.kind === 'tool') {
        return (
            <>
                <FieldBlock
                    label={t('ai.trajectory.detail.arguments', { defaultValue: '参数' })}
                    value={event.args}
                    mono
                />
                <FieldBlock
                    label={t('ai.trajectory.detail.result', { defaultValue: '结果' })}
                    value={event.result}
                    mono
                />
                <FieldBlock
                    label={t('ai.trajectory.detail.error', { defaultValue: '错误' })}
                    value={event.error}
                    mono
                />
            </>
        )
    }
    if (event.kind === 'subagent') {
        return (
            <>
                <FieldBlock
                    label={t('ai.trajectory.detail.task', { defaultValue: '任务' })}
                    value={sub?.task || sub?.description}
                />
                <FieldBlock
                    label={t('ai.trajectory.detail.reasoning', { defaultValue: '思考' })}
                    value={sub?.reasoning}
                />
                <FieldBlock
                    label={t('ai.trajectory.detail.content', { defaultValue: '内容' })}
                    value={sub?.text}
                />
                <ChildSteps steps={event.childSteps} />
                <UsageBlock usage={sub?.usage} />
                <FieldBlock
                    label={t('ai.trajectory.detail.result', { defaultValue: '结果' })}
                    value={sub?.result}
                    mono
                />
                <FieldBlock
                    label={t('ai.trajectory.detail.error', { defaultValue: '错误' })}
                    value={sub?.error ?? event.error}
                    mono
                />
            </>
        )
    }
    return (
        <FieldBlock
            label={t('ai.trajectory.detail.error', { defaultValue: '错误' })}
            value={event.error || t('ai.trajectory.detail.unknownError', { defaultValue: '未知错误' })}
        />
    )
}

const MetaRow: React.FC<{ label: string; value: React.ReactNode }> = ({ label, value }) => (
    <div className="flex items-start justify-between gap-3 py-0.5 text-[11px]">
        <span className="shrink-0 text-muted-foreground">{label}</span>
        <span className="min-w-0 break-words text-right text-foreground/90">{value}</span>
    </div>
)

const approvalLabel = (t: Translate, approval: NonNullable<TrajectoryEvent['approval']>): string => {
    if (approval.status === 'pending') {
        return t('ai.trajectory.detail.approvalPending', { defaultValue: '等待审批' })
    }
    if (approval.status === 'allowed') {
        return t('ai.trajectory.detail.approvalAllowed', { defaultValue: '已允许' })
    }
    return t('ai.trajectory.detail.approvalDenied', { defaultValue: '已拒绝' })
}

// ─── Detail panel ───────────────────────────────────────────────────

const TrajectoryDetail: React.FC<{
    event: TrajectoryEvent
    turn?: TrajectoryTurn
    clockFormatter: Intl.DateTimeFormat
    onClose?: () => void
}> = ({ event, turn, clockFormatter, onClose }) => {
    const { t } = useTranslation()
    const [tab, setTab] = useState<DetailTab>('summary')

    useEffect(() => {
        setTab('summary')
    }, [event.id])

    const raw = useMemo(() => {
        const { images, ...rest } = event
        return {
            ...rest,
            ...(images?.length ? { imageCount: images.length } : {}),
        }
    }, [event])

    const renderBody = () => {
        if (tab === 'summary') {
            return (
                <>
                    <div className="space-y-0.5">
                        {event.status !== 'info' && (
                            <MetaRow
                                label={t('ai.trajectory.detail.status', { defaultValue: '状态' })}
                                value={statusLabel(t, event.status)}
                            />
                        )}
                        {event.durationMs !== undefined && (
                            <MetaRow
                                label={t('ai.trajectory.detail.duration', { defaultValue: '耗时' })}
                                value={formatDuration(event.durationMs)}
                            />
                        )}
                        {event.step !== undefined && (
                            <MetaRow
                                label={t('ai.trajectory.detail.step', { defaultValue: '步骤' })}
                                value={event.step}
                            />
                        )}
                        {event.approval && (
                            <MetaRow
                                label={t('ai.trajectory.detail.approval', { defaultValue: '审批' })}
                                value={approvalLabel(t, event.approval)}
                            />
                        )}
                        {event.timestamp && (
                            <MetaRow
                                label={t('ai.trajectory.detail.time', { defaultValue: '时间' })}
                                value={clockFormatter.format(event.timestamp)}
                            />
                        )}
                    </div>
                    <ContentSections event={event} />
                    <UsageBlock usage={turn?.usage} />
                </>
            )
        }
        if (tab === 'preview') {
            return <ContentSections event={event} markdown />
        }
        return (
            <FieldBlock
                label={t('ai.trajectory.detail.raw', { defaultValue: '原始' })}
                value={raw}
                mono
            />
        )
    }

    return (
        <div className="flex h-full min-h-0 flex-col">
            <div className="flex shrink-0 items-start gap-2 border-b border-border/60 px-3 py-2.5">
                <KindBadge kind={event.kind} />
                <div className="min-w-0 flex-1">
                    <div className="break-words text-xs font-medium text-foreground">
                        {eventTitle(t, event)}
                    </div>
                    <div className="mt-0.5 text-[10px] text-muted-foreground">
                        {t('ai.trajectory.turn', { index: event.turn, defaultValue: '第 {{index}} 轮' })}
                        {event.timestamp && (
                            <span className="ml-2 tabular-nums">
                                {clockFormatter.format(event.timestamp)}
                            </span>
                        )}
                    </div>
                </div>
                {onClose && (
                    <button
                        type="button"
                        onClick={onClose}
                        aria-label={t('ai.trajectory.detail.close', { defaultValue: '关闭详情' })}
                        className="-mr-1 -mt-0.5 rounded p-1 text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground"
                    >
                        <X aria-hidden className="h-3.5 w-3.5" />
                    </button>
                )}
            </div>

            <div className="flex shrink-0 items-center gap-1 border-b border-border/60 px-3 py-1.5">
                {(['summary', 'preview', 'raw'] as const).map(item => (
                    <button
                        key={item}
                        type="button"
                        onClick={() => setTab(item)}
                        className={cn(
                            'rounded px-2 py-1 text-[11px] transition-colors',
                            tab === item
                                ? 'bg-muted text-foreground'
                                : 'text-muted-foreground hover:bg-muted/50 hover:text-foreground',
                        )}
                    >
                        {t(`ai.trajectory.detail.${item}`, { defaultValue: item })}
                    </button>
                ))}
            </div>

            <div className="min-h-0 flex-1 overflow-y-auto px-3 py-2">
                {renderBody()}
            </div>
        </div>
    )
}

// ─── Event list + overview + host ───────────────────────────────────

const Stat: React.FC<{ label: string; value: React.ReactNode }> = ({ label, value }) => (
    <div className="flex flex-col gap-0.5">
        <span className="text-[10px] uppercase tracking-wide text-muted-foreground">
            {label}
        </span>
        <span className="text-sm font-semibold tabular-nums text-foreground">
            {value}
        </span>
    </div>
)

export interface TrajectoryViewProps {
    /** Settled transcript plus (when active) the live assistant message. */
    messages: Message[]
    loading?: boolean
}

export const TrajectoryView: React.FC<TrajectoryViewProps> = ({ messages, loading = false }) => {
    const { t, i18n } = useTranslation()
    const { isDesktop } = useResponsive()
    const data = useMemo(() => buildTrajectory(messages), [messages])
    const [query, setQuery] = useState('')
    const [selectedEventId, setSelectedEventId] = useState<string | null>(null)
    const [detailOpen, setDetailOpen] = useState(false)
    const clockFormatter = useMemo(
        () => new Intl.DateTimeFormat(i18n.language, {
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit',
        }),
        [i18n.language],
    )

    const selectedEvent = useMemo(
        () => data.events.find(event => event.id === selectedEventId),
        [data.events, selectedEventId],
    )
    const selectedTurn = useMemo(
        () => selectedEvent
            ? data.turns.find(turn => turn.index === selectedEvent.turn)
            : undefined,
        [data.turns, selectedEvent],
    )

    // Keep a sensible selection as events stream in. A deliberate selection is
    // preserved; only a missing selection falls back to the newest event.
    useEffect(() => {
        if (selectedEventId && data.events.some(event => event.id === selectedEventId)) return
        const last = data.events[data.events.length - 1]
        setSelectedEventId(last?.id ?? null)
    }, [data.events, selectedEventId])

    const filteredTurns = useMemo(() => {
        const needle = query.trim().toLowerCase()
        return data.turns
            .map(turn => ({
                turn,
                events: needle
                    ? turn.events.filter(event => eventSearchText(event).includes(needle))
                    : turn.events,
            }))
            .filter(group => group.events.length > 0)
    }, [data.turns, query])
    const filteredCount = useMemo(
        () => filteredTurns.reduce((count, group) => count + group.events.length, 0),
        [filteredTurns],
    )
    const legendKinds = useMemo(
        () => KIND_ORDER.filter(kind => data.events.some(event => event.kind === kind)),
        [data.events],
    )

    const handleSelect = useCallback((eventId: string) => {
        setSelectedEventId(eventId)
        if (!isDesktop) setDetailOpen(true)
    }, [isDesktop])

    if (loading && data.events.length === 0) {
        return (
            <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 px-6 py-10 text-xs text-muted-foreground">
                <Loader2 aria-hidden className="h-4 w-4 animate-spin" />
                <span>{t('ai.chat.loadingSession')}</span>
            </div>
        )
    }

    if (data.events.length === 0) {
        return (
            <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 px-6 py-10 text-center">
                <div className="flex h-11 w-11 items-center justify-center rounded-full bg-muted text-muted-foreground">
                    <AlertCircle aria-hidden className="h-5 w-5" />
                </div>
                <p className="text-sm font-medium text-foreground">
                    {t('ai.trajectory.empty', { defaultValue: '还没有轨迹' })}
                </p>
                <p className="max-w-sm text-xs leading-5 text-muted-foreground">
                    {t('ai.trajectory.emptyHint', {
                        defaultValue: '发送一条消息后，这里会展示思考、工具调用和回答过程。',
                    })}
                </p>
            </div>
        )
    }

    const summary = data.summary

    return (
        <div className="mx-auto flex min-h-0 w-full max-w-7xl flex-1 flex-col gap-3 px-4 py-3 md:px-6">
            {/* Overview: counts + one compact strip for the whole conversation. */}
            <section className="shrink-0 rounded-lg border border-border/60 bg-card/40 px-3 py-2">
                <div className="flex flex-wrap items-start gap-x-7 gap-y-2">
                    <Stat
                        label={t('ai.trajectory.stats.turns', { defaultValue: '轮次' })}
                        value={summary.turns}
                    />
                    <Stat
                        label={t('ai.trajectory.stats.calls', { defaultValue: '工具调用' })}
                        value={summary.calls}
                    />
                    <Stat
                        label={t('ai.trajectory.stats.subcalls', { defaultValue: '子调用' })}
                        value={summary.subcalls}
                    />
                    <Stat
                        label={t('ai.trajectory.stats.tokens', { defaultValue: 'Token' })}
                        value={summary.hasUsage ? formatTokenCount(summary.tokens) : '—'}
                    />
                    {summary.errors > 0 && (
                        <Stat
                            label={t('ai.trajectory.stats.errors', { defaultValue: '错误' })}
                            value={summary.errors}
                        />
                    )}
                </div>
                <div className="mt-2 flex min-w-0 items-center gap-2">
                    <div className="flex min-w-0 flex-1 items-center gap-px overflow-x-auto py-1">
                        {data.events.map(event => (
                            <button
                                key={event.id}
                                type="button"
                                onClick={() => handleSelect(event.id)}
                                title={`${kindLabel(t, event.kind)}${event.summary ? ` · ${eventSummary(t, event)}` : ''}`}
                                aria-label={`${kindLabel(t, event.kind)} ${event.order + 1}`}
                                className={cn(
                                    'h-2.5 min-w-[3px] flex-1 rounded-[2px] transition-opacity hover:opacity-80',
                                    KIND_META[event.kind].dot,
                                    event.id === selectedEventId && 'ring-1 ring-foreground/40 ring-offset-1 ring-offset-background',
                                )}
                            />
                        ))}
                    </div>
                </div>
                <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-[10px] text-muted-foreground">
                    {legendKinds.map(kind => (
                        <span key={kind} className="inline-flex items-center gap-1">
                            <span
                                aria-hidden
                                className={cn('h-1.5 w-1.5 rounded-full', KIND_META[kind].dot)}
                            />
                            {kindLabel(t, kind)}
                        </span>
                    ))}
                </div>
            </section>

            <div className="flex min-h-0 flex-1 gap-3">
                <section className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-lg border border-border/60 bg-card/30">
                    <div className="flex shrink-0 items-center gap-2 border-b border-border/60 px-3 py-2">
                        <Search aria-hidden className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                        <input
                            value={query}
                            onChange={event => setQuery(event.target.value)}
                            placeholder={t('ai.trajectory.searchPlaceholder', { defaultValue: '搜索事件…' })}
                            aria-label={t('ai.trajectory.searchPlaceholder', { defaultValue: '搜索事件…' })}
                            className="min-w-0 flex-1 bg-transparent text-xs text-foreground outline-none placeholder:text-muted-foreground/70"
                        />
                        {query && (
                            <button
                                type="button"
                                onClick={() => setQuery('')}
                                aria-label={t('ai.trajectory.clearSearch', { defaultValue: '清除搜索' })}
                                className="rounded p-0.5 text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground"
                            >
                                <X aria-hidden className="h-3 w-3" />
                            </button>
                        )}
                        <span className="shrink-0 text-[10px] tabular-nums text-muted-foreground/80">
                            {query.trim()
                                ? t('ai.trajectory.filteredCount', {
                                    shown: filteredCount,
                                    total: data.events.length,
                                    defaultValue: '{{shown}} / {{total}}',
                                })
                                : t('ai.trajectory.eventCount', {
                                    count: data.events.length,
                                    defaultValue: '{{count}} 条事件',
                                })}
                        </span>
                    </div>

                    <div className="min-h-0 flex-1 overflow-y-auto">
                        {filteredTurns.length === 0 ? (
                            <div className="flex h-full min-h-32 flex-col items-center justify-center gap-1 p-6 text-center text-xs text-muted-foreground">
                                {t('ai.trajectory.noMatches', { defaultValue: '没有匹配的事件' })}
                            </div>
                        ) : (
                            filteredTurns.map(({ turn, events }) => (
                                <div key={turn.id}>
                                    <div className="sticky top-0 z-10 flex items-center gap-2 border-b border-border/40 bg-muted/40 px-3 py-1 text-[10px] font-medium uppercase tracking-wide text-muted-foreground backdrop-blur">
                                        <span>
                                            {t('ai.trajectory.turn', {
                                                index: turn.index,
                                                defaultValue: '第 {{index}} 轮',
                                            })}
                                        </span>
                                        {turn.startedAt && (
                                            <span className="font-normal normal-case tabular-nums">
                                                {clockFormatter.format(turn.startedAt)}
                                            </span>
                                        )}
                                        {turn.usage && (
                                            <span className="ml-auto font-normal normal-case tabular-nums">
                                                {formatTokenCount(
                                                    turn.usage.promptTokens + turn.usage.completionTokens,
                                                )}{' '}
                                                tokens
                                            </span>
                                        )}
                                    </div>
                                    {events.map(event => {
                                        const summaryText = eventSummary(t, event)
                                        const selected = event.id === selectedEventId
                                        return (
                                            <button
                                                key={event.id}
                                                type="button"
                                                onClick={() => handleSelect(event.id)}
                                                className={cn(
                                                    'flex w-full items-start gap-2 border-b border-border/25 px-3 py-2 text-left transition-colors',
                                                    selected
                                                        ? 'bg-muted/70'
                                                        : 'hover:bg-muted/40',
                                                )}
                                            >
                                                <KindBadge kind={event.kind} />
                                                <span className="min-w-0 flex-1">
                                                    <span className="flex items-center gap-1.5">
                                                        <span className="truncate text-xs font-medium text-foreground">
                                                            {eventTitle(t, event)}
                                                        </span>
                                                    </span>
                                                    {summaryText && (
                                                        <span className="mt-0.5 line-clamp-2 block break-words text-[11px] leading-4 text-muted-foreground">
                                                            {summaryText}
                                                        </span>
                                                    )}
                                                </span>
                                                <span className="flex shrink-0 items-center gap-1 pt-0.5 text-[10px] tabular-nums text-muted-foreground/75">
                                                    <StatusGlyph status={event.status} />
                                                    {event.durationMs !== undefined
                                                        ? formatDuration(event.durationMs)
                                                        : ''}
                                                </span>
                                            </button>
                                        )
                                    })}
                                </div>
                            ))
                        )}
                    </div>
                </section>

                {isDesktop && (
                    <aside className="flex w-[360px] shrink-0 flex-col overflow-hidden rounded-lg border border-border/60 bg-card/30">
                        {selectedEvent ? (
                            <TrajectoryDetail
                                event={selectedEvent}
                                turn={selectedTurn}
                                clockFormatter={clockFormatter}
                            />
                        ) : (
                            <div className="flex h-full items-center justify-center p-6 text-center text-xs text-muted-foreground">
                                {t('ai.trajectory.detail.emptySelection', { defaultValue: '选择左侧事件查看详情' })}
                            </div>
                        )}
                    </aside>
                )}
            </div>

            {!isDesktop && (
                <Sheet open={detailOpen} onOpenChange={setDetailOpen}>
                    <SheetContent
                        side="right"
                        hideClose
                        className="flex w-[420px] max-w-[92vw] flex-col gap-0 p-0"
                    >
                        <SheetTitle className="sr-only">
                            {t('ai.trajectory.detail.title', { defaultValue: '事件详情' })}
                        </SheetTitle>
                        {selectedEvent ? (
                            <TrajectoryDetail
                                event={selectedEvent}
                                turn={selectedTurn}
                                clockFormatter={clockFormatter}
                                onClose={() => setDetailOpen(false)}
                            />
                        ) : null}
                    </SheetContent>
                </Sheet>
            )}
        </div>
    )
}
