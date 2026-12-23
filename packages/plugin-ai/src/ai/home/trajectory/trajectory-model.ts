/**
 * Trajectory projection for one conversation.
 *
 * The transcript already carries the agent's own accounting — reasoning and
 * answer text (`activitySteps`), tool calls (`steps`), delegated child runs
 * (`subRuns`) and token usage (live runs). This module turns those messages
 * into a flat, ordered event stream that a read-only inspector can render,
 * without adding a second source of truth or touching the chat projection.
 *
 * Pure and dependency-light on purpose: the model can be reasoned about (and
 * later pinned by a check) without React or the app's module graph.
 */

import type { AgentStepRecord, RunUsage, SubRunRecord } from '@kn/common'
import type { ExecutionStep, Message } from '../../menu/chat-types'
import { sanitizeToolPayload } from '../../menu/chat-types'

export type TrajectoryEventKind =
    | 'user'
    | 'reasoning'
    | 'assistant'
    | 'tool'
    | 'subagent'
    | 'error'

export type TrajectoryEventStatus =
    | 'info'
    | 'running'
    | 'success'
    | 'error'
    | 'cancelled'

export interface TrajectoryEvent {
    /** Stable across live updates for the same message/step. */
    id: string
    kind: TrajectoryEventKind
    /** 1-based conversation turn this event belongs to. */
    turn: number
    /** Global display order across the whole conversation. */
    order: number
    /** Ordering hint inside the owning message. */
    sequence: number
    messageId: string
    status: TrajectoryEventStatus
    /** One-line preview for the event list. */
    summary: string
    timestamp?: number
    durationMs?: number
    step?: number
    stepId?: string
    callId?: string
    subRunId?: string
    /** User / assistant / error text. */
    text?: string
    reasoning?: string
    /** User-attached images (data URLs). */
    images?: string[]
    toolName?: string
    args?: unknown
    result?: unknown
    error?: string
    /** The assistant activity step AgentCore selected as the answer. */
    isAnswer?: boolean
    approval?: ExecutionStep['approval']
    /** Delegated child run, when this event is a subcall. */
    subRun?: SubRunRecord
    /** Tool calls the child made (also present as flat tool events). */
    childSteps?: ExecutionStep[]
}

export interface TrajectoryTurn {
    index: number
    id: string
    startedAt?: number
    hasAssistant: boolean
    usage?: RunUsage
    events: TrajectoryEvent[]
}

export interface TrajectorySummary {
    turns: number
    calls: number
    subcalls: number
    tokens: number
    hasUsage: boolean
    errors: number
}

export interface TrajectoryData {
    events: TrajectoryEvent[]
    turns: TrajectoryTurn[]
    summary: TrajectorySummary
}

const MAX_SUMMARY_CHARS = 180

const collapseWhitespace = (value: string): string => value.replace(/\s+/g, ' ').trim()

const clip = (value: string, max = MAX_SUMMARY_CHARS): string => {
    const text = collapseWhitespace(value)
    return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

const jsonSummary = (value: unknown): string => {
    if (value === undefined || value === null) return ''
    try {
        const json = JSON.stringify(value)
        if (!json || json === '{}' || json === '[]') return ''
        return clip(json)
    } catch {
        return ''
    }
}

/** Prompt + completion tokens for one run. */
export const trajectoryTokenTotal = (usage?: RunUsage | null): number =>
    usage ? usage.promptTokens + usage.completionTokens : 0

/** Compact token count: 1234 → 1.2k. */
export const formatTokenCount = (value: number): string =>
    value >= 1000 ? `${(value / 1000).toFixed(1).replace(/\.0$/, '')}k` : String(value)

const addUsage = (
    current: RunUsage | undefined,
    next: RunUsage | undefined,
): RunUsage | undefined => {
    if (!next) return current
    if (!current) return { ...next }
    return {
        promptTokens: current.promptTokens + next.promptTokens,
        completionTokens: current.completionTokens + next.completionTokens,
        cachedPromptTokens: current.cachedPromptTokens + next.cachedPromptTokens,
    }
}

const sanitizeStep = (step: ExecutionStep): ExecutionStep => ({
    ...step,
    args: sanitizeToolPayload(step.args),
    result: sanitizeToolPayload(step.result),
    error: typeof step.error === 'string'
        ? sanitizeToolPayload(step.error) as string
        : step.error,
    approval: step.approval
        ? sanitizeToolPayload(step.approval) as ExecutionStep['approval']
        : undefined,
})

const stepStatus = (status: ExecutionStep['status']): TrajectoryEventStatus =>
    status === 'running' ? 'running' : status === 'error' ? 'error' : 'success'

const subRunStatus = (sub: SubRunRecord): TrajectoryEventStatus =>
    sub.status === 'running'
        ? 'running'
        : sub.status === 'failed'
            ? 'error'
            : sub.status === 'cancelled'
                ? 'cancelled'
                : 'success'

interface DraftEvent {
    event: Omit<TrajectoryEvent, 'order' | 'turn'>
    sortKey: number
    buildOrder: number
}

const assistantDrafts = (message: Message): DraftEvent[] => {
    const drafts: DraftEvent[] = []
    let buildOrder = 0
    const add = (
        event: Omit<TrajectoryEvent, 'order' | 'turn' | 'sequence'>,
        sortKey: number,
    ) => {
        drafts.push({
            event: { ...event, sequence: sortKey },
            sortKey,
            buildOrder: buildOrder++,
        })
    }

    const activitySteps = message.activitySteps ?? []
    const hasActivityReasoning = activitySteps.some(step => Boolean(step.reasoning?.trim()))
    const answerText = message.content?.trim() ?? ''
    const texts = activitySteps.filter(step => Boolean(step.text?.trim()))

    // Legacy transcript entries can carry only `reasoningContent`; keep them
    // inspectable instead of dropping the whole reasoning block.
    if (!hasActivityReasoning && message.reasoningContent?.trim()) {
        add({
            id: `reasoning:${message.id}:fallback`,
            kind: 'reasoning',
            messageId: message.id,
            status: 'info',
            summary: clip(message.reasoningContent),
            reasoning: message.reasoningContent,
            timestamp: message.timestamp,
        }, -1)
    }

    activitySteps.forEach((step: AgentStepRecord, index) => {
        const key = step.startedSeq ?? step.step ?? index
        const stepId = step.id || `step-${index}`
        if (step.reasoning?.trim()) {
            add({
                id: `reasoning:${message.id}:${stepId}`,
                kind: 'reasoning',
                messageId: message.id,
                status: 'info',
                summary: clip(step.reasoning),
                reasoning: step.reasoning,
                step: step.step,
                stepId: step.id,
                timestamp: message.timestamp,
            }, key)
        }
        if (step.text?.trim()) {
            const isAnswer = Boolean(message.answerStepId) && step.id === message.answerStepId
            add({
                id: `text:${message.id}:${stepId}`,
                kind: 'assistant',
                messageId: message.id,
                status: 'info',
                summary: clip(step.text),
                text: step.text,
                isAnswer,
                step: step.step,
                stepId: step.id,
                timestamp: message.timestamp,
            }, key)
        }
    })

    // If the activity projection did not include the visible answer, add it as
    // one final assistant event so the trajectory never loses the reply.
    const contentCovered = Boolean(answerText)
        && texts.some(step => step.text!.trim() === answerText)
    if (answerText && !contentCovered) {
        add({
            id: `text:${message.id}:answer`,
            kind: 'assistant',
            messageId: message.id,
            status: 'info',
            summary: clip(answerText),
            text: message.content,
            isAnswer: true,
            timestamp: message.timestamp,
        }, 1e6 + buildOrder)
    }

    for (const [index, rawStep] of (message.steps ?? []).entries()) {
        const step = sanitizeStep(rawStep)
        const args = step.args
        const key = step.sequence ?? step.timestamp ?? 1e6 + index
        add({
            id: `tool:${message.id}:${step.callId ?? step.id ?? 'tool'}:${index}`,
            kind: 'tool',
            messageId: message.id,
            status: stepStatus(step.status),
            summary: jsonSummary(args),
            toolName: step.toolName,
            args,
            result: step.result,
            error: typeof step.error === 'string' ? step.error : undefined,
            timestamp: step.timestamp || undefined,
            durationMs: step.duration,
            step: step.step,
            stepId: step.stepId,
            callId: step.callId,
            subRunId: step.subRunId,
            approval: step.approval,
        }, key)
    }

    for (const [index, rawSub] of (message.subRuns ?? []).entries()) {
        const sub = sanitizeToolPayload(rawSub) as SubRunRecord
        const childSteps = (message.steps ?? [])
            .filter(step => step.subRunId === rawSub.subRunId)
            .map(sanitizeStep)
        const parentCall = (message.steps ?? [])
            .find(step => step.callId === rawSub.callId)
        const childSequences = childSteps
            .map(step => step.sequence ?? step.timestamp)
            .filter((value): value is number => typeof value === 'number')
        const key = parentCall?.sequence
            ?? parentCall?.timestamp
            ?? (childSequences.length > 0 ? Math.min(...childSequences) : 1e6 + index)
        add({
            id: `sub:${message.id}:${rawSub.subRunId || rawSub.callId || index}`,
            kind: 'subagent',
            messageId: message.id,
            status: subRunStatus(sub),
            summary: clip(sub.description || sub.task || sub.name || ''),
            timestamp: message.timestamp,
            callId: sub.callId,
            subRunId: sub.subRunId,
            subRun: sub,
            childSteps,
        }, key)
    }

    if (message.error || message.errorMessage) {
        add({
            id: `error:${message.id}`,
            kind: 'error',
            messageId: message.id,
            status: 'error',
            summary: clip(message.errorMessage ?? ''),
            error: message.errorMessage,
            timestamp: message.timestamp,
        }, 1e9 + buildOrder)
    }

    return drafts.sort((a, b) => a.sortKey - b.sortKey || a.buildOrder - b.buildOrder)
}

export function buildTrajectory(messages: Message[]): TrajectoryData {
    const turns: TrajectoryTurn[] = []
    const events: TrajectoryEvent[] = []
    let currentTurn: TrajectoryTurn | undefined
    let nextOrder = 0

    const createTurn = (
        id: string,
        startedAt?: number,
    ): TrajectoryTurn => {
        const turn: TrajectoryTurn = {
            index: turns.length + 1,
            id,
            startedAt,
            hasAssistant: false,
            events: [],
        }
        turns.push(turn)
        return turn
    }

    const ensureTurn = (startedAt?: number): TrajectoryTurn => {
        if (!currentTurn) {
            currentTurn = createTurn(`turn-${turns.length + 1}`, startedAt)
        } else if (
            currentTurn.startedAt === undefined
            && startedAt !== undefined
        ) {
            currentTurn.startedAt = startedAt
        }
        return currentTurn
    }

    for (const message of messages) {
        if (message.sender === 'user') {
            if (!currentTurn || currentTurn.hasAssistant) {
                currentTurn = createTurn(`turn:${message.id}`, message.timestamp)
            }
            const turn = currentTurn
            const event: TrajectoryEvent = {
                id: `user:${message.id}`,
                kind: 'user',
                turn: turn.index,
                order: nextOrder++,
                sequence: 0,
                messageId: message.id,
                status: 'info',
                summary: clip(message.content ?? ''),
                text: message.content,
                images: message.images,
                timestamp: message.timestamp,
            }
            turn.events.push(event)
            events.push(event)
            continue
        }

        const drafts = assistantDrafts(message)
        if (drafts.length === 0) continue
        const turn = ensureTurn(message.timestamp)
        turn.hasAssistant = true
        turn.usage = addUsage(turn.usage, message.usage)
        for (const draft of drafts) {
            const event: TrajectoryEvent = {
                ...draft.event,
                turn: turn.index,
                order: nextOrder++,
            }
            turn.events.push(event)
            events.push(event)
        }
    }

    let tokens = 0
    let hasUsage = false
    for (const turn of turns) {
        if (turn.usage) {
            hasUsage = true
            tokens += trajectoryTokenTotal(turn.usage)
        }
    }

    return {
        events,
        turns,
        summary: {
            turns: turns.filter(turn => turn.hasAssistant).length,
            calls: events.filter(event => event.kind === 'tool').length,
            subcalls: events.filter(event => event.kind === 'subagent').length,
            tokens,
            hasUsage,
            errors: events.filter(event => event.status === 'error').length,
        },
    }
}
