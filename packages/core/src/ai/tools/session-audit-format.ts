/**
 * Pure formatting, search and summary logic for the Agent session audit tools.
 *
 * Kept dependency-free so `session-audit-format.check.ts` can exercise it in a
 * plain Node runtime without loading the browser tool registry.
 */

/** The subset of the session API shape this module reads. */
export interface AuditSessionLike {
    sessionId: string
    title?: string
    sessionKind?: string
    parentSessionId?: string
    agentName?: string
    agentRole?: string
    archivedAt?: number
    messageCount?: number
    createdAt?: number
    updatedAt?: number
    messages?: unknown
}

const SENSITIVE_KEY = /(api[-_]?key|authorization|cookie|password|passwd|secret|credential)/i
const TOKEN_KEY = /token$/i

function isSensitiveKey(key: string): boolean {
    // `TOKEN_KEY` is anchored so metrics such as promptTokens/tokenCount are
    // not redacted; accessToken/refresh_token/x-token are.
    return SENSITIVE_KEY.test(key) || TOKEN_KEY.test(key)
}

/** A loose view of the projector's `Message` JSON; every field is optional. */
export type AuditMessageRecord = Record<string, any>

function asRecord(value: unknown): AuditMessageRecord | null {
    return value && typeof value === 'object' && !Array.isArray(value)
        ? value as AuditMessageRecord
        : null
}

export function readAuditMessages(session: AuditSessionLike | null): AuditMessageRecord[] {
    if (!session) return []
    const raw = session.messages as unknown
    const parsed = typeof raw === 'string'
        ? (() => {
            try { return JSON.parse(raw) as unknown } catch { return null }
        })()
        : raw
    return Array.isArray(parsed)
        ? parsed.map(item => asRecord(item)).filter((item): item is AuditMessageRecord => !!item)
        : []
}

function clip(text: unknown, maxChars: number): string {
    if (typeof text !== 'string') return ''
    const value = text.replace(/\r\n?/g, '\n').trim()
    if (value.length <= maxChars) return value
    return value.slice(0, maxChars) + '… [truncated]'
}

/**
 * Depth/array/secret-bounded JSON for a tool payload. Tool arguments and
 * results are arbitrary; they must not smuggle unbounded base64 or a pasted
 * credential into the auditor's context.
 */
function sanitize(value: unknown, depth = 0, seen = new WeakSet<object>()): unknown {
    if (value === null || value === undefined) return value
    if (typeof value === 'string') return value.length > 4_000 ? value.slice(0, 4_000) + '…' : value
    if (typeof value !== 'object') return value
    if (depth > 6) return '[truncated]'
    if (seen.has(value)) return '[circular]'
    seen.add(value)
    try {
        if (Array.isArray(value)) {
            return value.slice(0, 30).map(item => sanitize(item, depth + 1, seen))
        }
        const out: Record<string, unknown> = {}
        for (const [key, item] of Object.entries(value as Record<string, unknown>).slice(0, 40)) {
            out[key] = isSensitiveKey(key) ? '[redacted]' : sanitize(item, depth + 1, seen)
        }
        return out
    } finally {
        seen.delete(value)
    }
}

function jsonText(value: unknown, maxChars: number): string {
    if (value === undefined || value === null) return ''
    if (typeof value === 'string') return clip(value, maxChars)
    try {
        return clip(JSON.stringify(sanitize(value)), maxChars)
    } catch {
        return clip(String(value), maxChars)
    }
}

export function clampInt(value: unknown, fallback: number, min: number, max: number): number {
    const parsed = typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : fallback
    return Math.min(max, Math.max(min, parsed))
}

function timeText(value: unknown): string | undefined {
    if (typeof value !== 'number' && typeof value !== 'string') return undefined
    const stamp = typeof value === 'number' ? value : Date.parse(value)
    if (!Number.isFinite(stamp) || stamp <= 0) return undefined
    return new Date(stamp).toISOString()
}

function senderOf(message: AuditMessageRecord): string {
    return message.sender === 'user' ? 'user' : 'ai'
}

function stringValue(value: unknown): string {
    return typeof value === 'string' ? value : ''
}

function activityOf(message: AuditMessageRecord): AuditMessageRecord[] {
    return Array.isArray(message.activitySteps)
        ? message.activitySteps.map((item: unknown) => asRecord(item)).filter((item): item is AuditMessageRecord => !!item)
        : []
}

function stepsOf(message: AuditMessageRecord): AuditMessageRecord[] {
    return Array.isArray(message.steps)
        ? message.steps.map((item: unknown) => asRecord(item)).filter((item): item is AuditMessageRecord => !!item)
        : []
}

export function buildAuditSessionMeta(session: AuditSessionLike): Record<string, unknown> {
    return {
        sessionId: session.sessionId,
        title: session.title || '',
        sessionKind: session.sessionKind || 'chat',
        parentSessionId: session.parentSessionId,
        agentName: session.agentName,
        agentRole: session.agentRole,
        archivedAt: session.archivedAt,
        messageCount: typeof session.messageCount === 'number' ? session.messageCount : 0,
        createdAt: timeText(session.createdAt),
        updatedAt: timeText(session.updatedAt),
    }
}

export function summarizeAuditSession(session: AuditSessionLike): Record<string, unknown> {
    const messages = readAuditMessages(session)
    let userMessages = 0
    let aiMessages = 0
    let toolCalls = 0
    let toolErrors = 0
    let imageCount = 0
    const toolUsage = new Map<string, number>()
    for (const message of messages) {
        if (senderOf(message) === 'user') {
            userMessages++
            if (Array.isArray(message.images)) imageCount += message.images.length
            continue
        }
        aiMessages++
        for (const step of stepsOf(message)) {
            toolCalls++
            const name = typeof step.toolName === 'string' ? step.toolName : 'unknown'
            toolUsage.set(name, (toolUsage.get(name) ?? 0) + 1)
            if (step.status === 'error' || step.error) toolErrors++
        }
    }
    return {
        ...buildAuditSessionMeta(session),
        messageCount: messages.length,
        userMessages,
        aiMessages,
        toolCalls,
        toolErrors,
        imageCount,
        toolUsage: Array.from(toolUsage.entries())
            .sort((left, right) => right[1] - left[1])
            .slice(0, 12)
            .map(([toolName, count]) => ({ toolName, count })),
    }
}

export function buildAuditMessage(
    message: AuditMessageRecord,
    index: number,
    detail: 'outline' | 'detail',
    options: { includeReasoning: boolean; includeToolResults: boolean; includeActivity: boolean },
): Record<string, unknown> {
    const base: Record<string, unknown> = {
        index,
        id: message.id,
        sender: senderOf(message),
        timestamp: timeText(message.timestamp),
    }
    const contentLimit = detail === 'detail' ? 1_200 : 420
    const content = stringValue(message.content)
    if (content.trim()) base.content = clip(content, contentLimit)
    if (Array.isArray(message.images) && message.images.length > 0) {
        base.imageCount = message.images.length
    }
    if (message.steered === true) base.steered = true
    if (message.stopped === true) base.stopped = true
    if (message.error === true) base.error = true
    if (message.errorMessage) base.errorMessage = clip(message.errorMessage, detail === 'detail' ? 600 : 300)
    if (message.todos !== undefined) {
        base.todos = jsonText(message.todos, detail === 'detail' ? 900 : 500)
    }
    if (message.usage !== undefined) base.usage = sanitize(message.usage)
    if (message.grounding !== undefined) base.grounding = sanitize(message.grounding)

    const activity = activityOf(message)
    if (options.includeActivity && activity.length > 0) {
        const limit = 4
        const limitChars = detail === 'detail' ? 260 : 180
        base.activity = activity.slice(0, limit).map(step => ({
            step: step.step,
            text: clip(stringValue(step.text), limitChars),
            reasoning: options.includeReasoning && detail === 'detail'
                ? clip(stringValue(step.reasoning), 140)
                : undefined,
        }))
        if (activity.length > limit) base.activityOmitted = activity.length - limit
    }
    if (options.includeReasoning) {
        const reasoning = stringValue(message.reasoningContent)
        if (reasoning.trim()) {
            base.reasoning = clip(reasoning, detail === 'detail' ? 700 : 260)
        }
    }
    if (options.includeToolResults) {
        const steps = stepsOf(message)
        if (steps.length > 0) {
            const limit = detail === 'detail' ? 4 : 8
            base.tools = steps.slice(0, limit).map(step => ({
                toolName: step.toolName,
                status: step.status,
                args: detail === 'detail' ? jsonText(step.args, 220) : undefined,
                result: jsonText(step.result, detail === 'detail' ? 380 : 140),
                error: step.error ? clip(step.error, detail === 'detail' ? 160 : 200) : undefined,
                step: step.step,
            }))
            if (steps.length > limit) base.toolsOmitted = steps.length - limit
        }
    }
    return base
}

function searchableFields(message: AuditMessageRecord): Array<{ field: string; text: string; toolName?: string }> {
    const fields: Array<{ field: string; text: string; toolName?: string }> = []
    const content = stringValue(message.content)
    if (content) fields.push({ field: 'content', text: content })
    const reasoning = stringValue(message.reasoningContent)
    if (reasoning) fields.push({ field: 'reasoningContent', text: reasoning })
    for (const step of activityOf(message)) {
        const text = stringValue(step.text)
        if (text) fields.push({ field: `activity[${step.step ?? '?'}].text`, text })
        const stepReasoning = stringValue(step.reasoning)
        if (stepReasoning) fields.push({ field: `activity[${step.step ?? '?'}].reasoning`, text: stepReasoning })
    }
    for (const step of stepsOf(message)) {
        const name = stringValue(step.toolName) || 'tool'
        const args = jsonText(step.args, 8_000)
        if (args) fields.push({ field: `tool.${name}.args`, text: args, toolName: name })
        const result = jsonText(step.result, 8_000)
        if (result) fields.push({ field: `tool.${name}.result`, text: result, toolName: name })
        const error = stringValue(step.error)
        if (error) fields.push({ field: `tool.${name}.error`, text: error, toolName: name })
    }
    return fields
}

/** Case-insensitive literal search over the projected message fields. */
export function searchAuditMessages(
    messages: AuditMessageRecord[],
    query: string,
    limit: number,
): Array<Record<string, unknown>> {
    const needle = query.toLocaleLowerCase()
    if (!needle) return []
    const matches: Array<Record<string, unknown>> = []
    const maxIndex = messages.length
    for (let index = 0; index < maxIndex && matches.length < limit; index++) {
        const message = messages[index]
        for (const part of searchableFields(message)) {
            const at = part.text.toLocaleLowerCase().indexOf(needle)
            if (at < 0) continue
            const start = Math.max(0, at - 80)
            const end = Math.min(part.text.length, at + needle.length + 140)
            matches.push({
                index,
                sender: senderOf(message),
                field: part.field,
                toolName: part.toolName,
                snippet: part.text.slice(start, end).replace(/\s+/g, ' ').trim(),
            })
            if (matches.length >= limit) break
        }
    }
    return matches
}
