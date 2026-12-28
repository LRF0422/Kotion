/**
 * Global inbox for plugin-owned agent work.
 *
 * Two kinds of entries share one panel because they are the same user moment:
 * the agent is blocked and needs a human.
 *
 * - **Decisions**: an external task (GitHub issue, email, build failure) that
 *   the agent handled autonomously until it needed a choice or missing data.
 * - **Approvals**: a tool call that mutates data, filed with a `plugin-*` scope.
 *
 * Chat approvals keep their in-conversation cards; this panel only renders
 * plugin scopes, so the same request is never shown twice.
 */

import React, { useEffect, useMemo, useState } from 'react'
import {
    agentTaskCenter,
    resolvePluginAgentRuntime,
    toolApprovals,
    type PendingToolApproval,
    type PluginTask,
} from '@kn/common'
import { Button, Input } from '@kn/ui'

const isPluginScope = (scope: string | null | undefined): boolean =>
    typeof scope === 'string'
    && (scope.startsWith('plugin-run:') || scope.startsWith('plugin-invoke:'))

const pluginApprovals = (): PendingToolApproval[] =>
    toolApprovals.snapshot().filter(entry => isPluginScope(entry.scope))

const waitingTasks = (): PluginTask[] =>
    agentTaskCenter.snapshot().filter(task => task.status === 'waiting_decision' && task.decision)

const metaString = (value: unknown): string => typeof value === 'string' ? value : ''

export function AgentInbox() {
    const [approvals, setApprovals] = useState<PendingToolApproval[]>(pluginApprovals)
    const [tasks, setTasks] = useState<PluginTask[]>(waitingTasks)
    const [freeText, setFreeText] = useState<Record<string, string>>({})
    const [submitting, setSubmitting] = useState<Record<string, boolean>>({})

    useEffect(() => {
        const syncApprovals = () => setApprovals(pluginApprovals())
        const syncTasks = () => setTasks(waitingTasks())
        syncApprovals()
        syncTasks()
        const offApprovals = toolApprovals.subscribe(syncApprovals)
        const offTasks = agentTaskCenter.subscribe(syncTasks)
        return () => {
            offApprovals()
            offTasks()
        }
    }, [])

    const total = approvals.length + tasks.length
    const sortedTasks = useMemo(
        () => [...tasks].sort((a, b) => (a.priority === b.priority ? b.updatedAt - a.updatedAt : a.priority === 'high' ? -1 : 1)),
        [tasks],
    )

    if (total === 0) return null

    const answerTask = async (task: PluginTask, answer: { optionId?: string; text?: string }) => {
        const runtime = resolvePluginAgentRuntime(task.pluginKey)
        if (!runtime) return
        setSubmitting(previous => ({ ...previous, [task.id]: true }))
        try {
            await runtime.tasks.answer(task.id, answer)
            setFreeText(previous => {
                const next = { ...previous }
                delete next[task.id]
                return next
            })
        } finally {
            setSubmitting(previous => {
                const next = { ...previous }
                delete next[task.id]
                return next
            })
        }
    }

    return (
        <div
            className="fixed bottom-4 right-4 z-[90] w-[min(24rem,calc(100vw-2rem))] rounded-xl border border-border bg-background p-4 shadow-lg"
            role="region"
            aria-label="Agent 待处理"
            aria-live="polite"
        >
            <div className="mb-3 flex items-center justify-between gap-3">
                <div className="text-sm font-semibold">Agent 待你处理</div>
                <span className="rounded-full bg-muted px-2 py-0.5 text-xs text-muted-foreground">
                    {total}
                </span>
            </div>
            <div className="max-h-[65vh] space-y-3 overflow-auto">
                {sortedTasks.map(task => {
                    const decision = task.decision
                    if (!decision) return null
                    const busy = submitting[task.id] === true
                    return (
                        <div key={task.id} className="rounded-lg border border-border/60 p-3">
                            <div className="flex items-start justify-between gap-2">
                                <div className="min-w-0">
                                    <div className="truncate text-sm font-medium">{task.title}</div>
                                    <div className="mt-0.5 text-xs text-muted-foreground">
                                        {[task.source, task.type].filter(Boolean).join(' · ')}
                                    </div>
                                </div>
                                {task.priority === 'high' && (
                                    <span className="shrink-0 rounded-full bg-destructive/10 px-2 py-0.5 text-[10px] text-destructive">
                                        高优先
                                    </span>
                                )}
                            </div>
                            <div className="mt-2 whitespace-pre-wrap text-sm">{decision.question}</div>
                            {decision.context && (
                                <div className="mt-1 whitespace-pre-wrap text-xs text-muted-foreground">
                                    {decision.context}
                                </div>
                            )}
                            {decision.options && decision.options.length > 0 && (
                                <div className="mt-2 flex flex-wrap gap-2">
                                    {decision.options.map(option => (
                                        <Button
                                            key={option.id}
                                            type="button"
                                            size="sm"
                                            variant="outline"
                                            disabled={busy}
                                            title={option.description}
                                            onClick={() => void answerTask(task, { optionId: option.id })}
                                        >
                                            {option.label}
                                        </Button>
                                    ))}
                                </div>
                            )}
                            {decision.allowFreeText !== false && (
                                <div className="mt-2 flex gap-2">
                                    <Input
                                        value={freeText[task.id] ?? ''}
                                        onChange={event => setFreeText(previous => ({
                                            ...previous,
                                            [task.id]: event.target.value,
                                        }))}
                                        placeholder="用一句话回答…"
                                        disabled={busy}
                                        onKeyDown={event => {
                                            if (event.key !== 'Enter' || event.nativeEvent.isComposing) return
                                            const text = (freeText[task.id] ?? '').trim()
                                            if (text) void answerTask(task, { text })
                                        }}
                                    />
                                    <Button
                                        type="button"
                                        size="sm"
                                        disabled={busy || !(freeText[task.id] ?? '').trim()}
                                        onClick={() => {
                                            const text = (freeText[task.id] ?? '').trim()
                                            if (text) void answerTask(task, { text })
                                        }}
                                    >
                                        回答
                                    </Button>
                                </div>
                            )}
                        </div>
                    )
                })}

                {approvals.map(entry => {
                    const pluginKey = metaString(entry.request.meta?.pluginKey)
                    const tool = metaString(entry.request.meta?.tool)
                    return (
                        <div key={entry.callId} className="rounded-lg border border-border/60 p-3">
                            <div className="text-sm font-medium">{entry.request.title}</div>
                            {(pluginKey || tool) && (
                                <div className="mt-0.5 text-xs text-muted-foreground">
                                    {[pluginKey, tool].filter(Boolean).join(' · ')}
                                </div>
                            )}
                            <div className="mt-1 whitespace-pre-wrap text-xs text-muted-foreground">
                                {entry.request.message}
                            </div>
                            {entry.request.reasons && entry.request.reasons.length > 0 && (
                                <ul className="mt-1 list-inside list-disc text-xs text-muted-foreground">
                                    {entry.request.reasons.map((reason, index) => (
                                        <li key={index}>{reason}</li>
                                    ))}
                                </ul>
                            )}
                            <div className="mt-2 flex justify-end gap-2">
                                <Button
                                    type="button"
                                    size="sm"
                                    variant="outline"
                                    onClick={() => toolApprovals.decide(entry.callId, {
                                        allowed: false,
                                        reason: '用户在插件审批收件箱中拒绝',
                                    }, entry.scope)}
                                >
                                    拒绝
                                </Button>
                                <Button
                                    type="button"
                                    size="sm"
                                    onClick={() => toolApprovals.decide(entry.callId, { allowed: true }, entry.scope)}
                                >
                                    批准
                                </Button>
                            </div>
                        </div>
                    )
                })}
            </div>
        </div>
    )
}
