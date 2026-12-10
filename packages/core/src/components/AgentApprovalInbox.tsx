/**
 * Global inbox for approvals raised by plugin-initiated agent work.
 *
 * A plugin-started run has no chat card of its own: the approval is filed in
 * the process-wide registry with a `plugin-run:` / `plugin-invoke:` scope. This
 * surface makes those decisions reachable from anywhere in the app, including
 * after the user navigated away from the conversation that started the work.
 *
 * Chat approvals keep using their in-conversation cards; this component only
 * renders plugin-owned scopes, so the same request is never shown twice.
 */

import React, { useEffect, useState } from 'react'
import { toolApprovals, type PendingToolApproval } from '@kn/common'
import { Button } from '@kn/ui'

const isPluginScope = (scope: string | null | undefined): boolean =>
    typeof scope === 'string'
    && (scope.startsWith('plugin-run:') || scope.startsWith('plugin-invoke:'))

const pluginApprovals = (): PendingToolApproval[] =>
    toolApprovals.snapshot().filter(entry => isPluginScope(entry.scope))

const metaString = (value: unknown): string =>
    typeof value === 'string' ? value : ''

export function AgentApprovalInbox() {
    const [pending, setPending] = useState<PendingToolApproval[]>(pluginApprovals)

    useEffect(() => {
        const sync = () => setPending(pluginApprovals())
        sync()
        return toolApprovals.subscribe(sync)
    }, [])

    if (pending.length === 0) return null

    return (
        <div
            className="fixed bottom-4 right-4 z-[90] w-[min(22rem,calc(100vw-2rem))] rounded-xl border border-border bg-background p-4 shadow-lg"
            role="region"
            aria-label="插件审批请求"
            aria-live="polite"
        >
            <div className="mb-3 flex items-center justify-between gap-3">
                <div className="text-sm font-semibold">插件请求审批</div>
                <span className="rounded-full bg-muted px-2 py-0.5 text-xs text-muted-foreground">
                    {pending.length}
                </span>
            </div>
            <div className="max-h-[60vh] space-y-3 overflow-auto">
                {pending.map(entry => {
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
                                    })}
                                >
                                    拒绝
                                </Button>
                                <Button
                                    type="button"
                                    size="sm"
                                    onClick={() => toolApprovals.decide(entry.callId, { allowed: true })}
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