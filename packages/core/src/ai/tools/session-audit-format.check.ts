/**
 * Executable checks for the pure Agent-session audit formatting layer.
 *
 * `pnpm --filter @kn/core check:session-audit` compiles and runs this without
 * the React/network module graph.
 */
import {
    buildAuditMessage,
    buildAuditSessionMeta,
    clampInt,
    readAuditMessages,
    searchAuditMessages,
    summarizeAuditSession,
    type AuditMessageRecord,
    type AuditSessionLike,
} from './session-audit-format'

let pass = 0
let fail = 0

function check(name: string, condition: boolean, extra?: unknown): void {
    if (condition) {
        pass++
        console.log('  ok   ' + name)
    } else {
        fail++
        console.log('  FAIL ' + name + (extra !== undefined ? '  -> ' + JSON.stringify(extra) : ''))
    }
}

const messages: AuditMessageRecord[] = [
    {
        id: 'u1',
        sender: 'user',
        timestamp: 1_700_000_000_000,
        content: 'please audit this ' + 'x'.repeat(2_000),
        images: ['data:image/png;base64,AAAA'],
    },
    {
        id: 'a1',
        sender: 'ai',
        timestamp: 1_700_000_001_000,
        content: 'final answer',
        reasoningContent: 'reasoning ' + 'r'.repeat(1_000),
        activitySteps: [
            { step: 1, text: 'step text', reasoning: 'why' },
        ],
        steps: [
            {
                toolName: 'read_file',
                status: 'success',
                step: 1,
                args: { path: '/a', accessToken: 'secret', promptTokens: 42 },
                result: { content: 'tool result about needle' },
            },
        ],
        todos: [{ title: 'finish', status: 'pending' }],
        usage: { promptTokens: 100, completionTokens: 10, cachedPromptTokens: 0 },
    },
]

const session: AuditSessionLike = {
    sessionId: 's1',
    title: 'Audit target',
    messageCount: 2,
    messages,
}

// ============================================================================
console.log('\nsession audit format')
// ============================================================================

check('a transcript blob parses into message records',
    readAuditMessages(session).length === 2
    && readAuditMessages({ sessionId: 's2', messages: JSON.stringify(messages) }).length === 2)
check('a missing/invalid transcript degrades to an empty list',
    readAuditMessages(null).length === 0
    && readAuditMessages({ sessionId: 's2', messages: '{bad' }).length === 0)

const summary = summarizeAuditSession(session)
check('the session summary counts messages and tool usage',
    summary.messageCount === 2 && summary.userMessages === 1 && summary.aiMessages === 1
    && summary.toolCalls === 1 && summary.toolErrors === 0
    && JSON.stringify(summary.toolUsage) === JSON.stringify([{ toolName: 'read_file', count: 1 }]),
    summary)
check('list metadata uses the index count when the blob is absent',
    buildAuditSessionMeta({ sessionId: 's2', messageCount: 7 }).messageCount === 7)

const outline = buildAuditMessage(messages[1], 1, 'outline', {
    includeReasoning: true,
    includeToolResults: true,
    includeActivity: true,
})
const outlineUser = buildAuditMessage(messages[0], 0, 'outline', {
    includeReasoning: true,
    includeToolResults: true,
    includeActivity: true,
})
check('outline content is clipped', String(outlineUser.content).includes('[truncated]'))
check('outline keeps a compact tool preview without full arguments',
    Array.isArray(outline.tools) && (outline.tools as any[]).length === 1
    && (outline.tools as any[])[0].args === undefined
    && String((outline.tools as any[])[0].result).includes('needle'))
check('outline reasoning and activity are present but compact',
    String(outline.reasoning).includes('[truncated]')
    && Array.isArray(outline.activity))

const detail = buildAuditMessage(messages[1], 1, 'detail', {
    includeReasoning: true,
    includeToolResults: true,
    includeActivity: true,
})
const detailArgs = String((detail.tools as any[])[0].args)
check('detail includes full arguments with secrets redacted and metrics intact',
    detailArgs.includes('[redacted]')
    && detailArgs.includes('promptTokens')
    && !detailArgs.includes('secret'), detailArgs)
check('detail keeps the per-step reasoning',
    (detail.activity as any[])[0].reasoning === 'why')
check('usage metrics survive sanitisation',
    JSON.stringify(detail.usage) === JSON.stringify({
        promptTokens: 100, completionTokens: 10, cachedPromptTokens: 0,
    }))

const worstCase: AuditMessageRecord = {
    id: 'worst',
    sender: 'ai',
    content: 'c'.repeat(5_000),
    reasoningContent: 'r'.repeat(5_000),
    activitySteps: Array.from({ length: 10 }, (_, index) => ({
        step: index,
        text: 'x'.repeat(2_000),
        reasoning: 'y'.repeat(2_000),
    })),
    steps: Array.from({ length: 10 }, (_, index) => ({
        toolName: 'tool_' + index,
        status: 'error',
        step: index,
        args: { huge: 'a'.repeat(5_000) },
        result: { huge: 'b'.repeat(5_000) },
        error: 'e'.repeat(2_000),
    })),
}
const worstItem = buildAuditMessage(worstCase, 1, 'detail', {
    includeReasoning: true,
    includeToolResults: true,
    includeActivity: true,
})
check('a worst-case detail message stays below the tool-result safety budget',
    JSON.stringify(worstItem).length < 10_000, JSON.stringify(worstItem).length)

const noTools = buildAuditMessage(messages[1], 1, 'outline', {
    includeReasoning: false,
    includeToolResults: false,
    includeActivity: false,
})
check('optional fields can be omitted for a lighter page',
    noTools.tools === undefined && noTools.reasoning === undefined && noTools.activity === undefined)
check('the user image is reported by count, never by data URL',
    (buildAuditMessage(messages[0], 0, 'outline', {
        includeReasoning: true, includeToolResults: true, includeActivity: true,
    }) as any).imageCount === 1
    && !JSON.stringify(buildAuditMessage(messages[0], 0, 'outline', {
        includeReasoning: true, includeToolResults: true, includeActivity: true,
    })).includes('base64'))

check('search finds a tool result by index and field',
    searchAuditMessages(messages, 'needle', 10).length === 1
    && (searchAuditMessages(messages, 'needle', 10)[0] as any).index === 1
    && (searchAuditMessages(messages, 'needle', 10)[0] as any).field === 'tool.read_file.result')
check('search is case-insensitive and honours the limit',
    searchAuditMessages(messages, 'NEEDLE', 10).length === 1
    && searchAuditMessages(messages, 'e', 1).length === 1)
check('search only reports matching fields',
    searchAuditMessages(messages, 'not-present', 10).length === 0)

check('numeric bounds clamp like the tool arguments do',
    clampInt(5, 0, 1, 10) === 5 && clampInt('x', 3, 1, 10) === 3 && clampInt(99, 0, 1, 10) === 10)

console.log('\n' + pass + ' passed, ' + fail + ' failed')
process.exit(fail === 0 ? 0 : 1)
