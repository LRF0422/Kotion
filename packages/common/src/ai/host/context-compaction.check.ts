/**
 * Executable checks for the client-side context budget gate.
 *
 * The cases pin the properties that keep long conversations fast without
 * silently corrupting what the model sees: the current turn and the latest
 * injected capability context survive, tool call/result pairs stay paired, and
 * the same history always produces the same request bytes.
 *
 * `pnpm --filter @kn/common check:agent-context` compiles and runs this.
 */
import {
    AGENT_CONTEXT_FOLDED_NAME,
    compactAgentPromptMessages,
    estimateAgentMessagesTokens,
    estimateAgentTextTokens,
} from './context-compaction'
import type { AgentChatMessage } from '../agent/types'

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

function system(content: string): AgentChatMessage {
    return { role: 'system', content }
}

function user(content: string, name?: string): AgentChatMessage {
    return { role: 'user', content, ...(name ? { name } : {}) }
}

function assistant(content: string, extra: Partial<AgentChatMessage> = {}): AgentChatMessage {
    return { role: 'assistant', content, ...extra }
}

function tool(callId: string, content: string): AgentChatMessage {
    return { role: 'tool', tool_call_id: callId, content }
}

function assistantCall(callId: string, name = 'read_file'): AgentChatMessage {
    return {
        role: 'assistant',
        content: '',
        tool_calls: [{ id: callId, type: 'function', function: { name, arguments: '{}' } }],
    }
}

function toolPairsBalanced(messages: AgentChatMessage[]): boolean {
    const seen = new Set<string>()
    for (const message of messages) {
        if (message.role === 'assistant') {
            for (const call of message.tool_calls ?? []) seen.add(call.id)
        }
        if (message.role === 'tool') {
            if (!message.tool_call_id || !seen.has(message.tool_call_id)) return false
        }
    }
    return true
}

// ============================================================================
console.log('\ncontext compaction')
// ============================================================================

check('short requests are returned unchanged',
    compactAgentPromptMessages([system('rules'), user('hi'), assistant('hello')]).length === 3)

check('CJK text is counted conservatively',
    estimateAgentTextTokens('你好世界') === 4 && estimateAgentTextTokens('abcd') === 1)

const huge = 'x'.repeat(50_000)
const withBigTool: AgentChatMessage[] = [
    system('rules'),
    user('read it'),
    assistantCall('call-1'),
    tool('call-1', huge),
]
const keptHuge = compactAgentPromptMessages(withBigTool)
const keptHugeTool = keptHuge.find(message => message.role === 'tool')
check('a tool result that fits the window is kept intact even when oversized',
    keptHugeTool?.content === huge)

const overBudgetTool = compactAgentPromptMessages(withBigTool, {
    maxContextTokens: 8_000,
    compactionThreshold: 0.75,
    tools: [],
})
const overBudgetToolResult = overBudgetTool.find(message => message.role === 'tool')
check('tool results are never shortened, even far over budget',
    !!overBudgetToolResult
    && overBudgetToolResult.content === huge
    && !JSON.stringify(overBudgetToolResult).includes('middle pruned'))
check('the tool-call linkage is preserved', overBudgetToolResult?.tool_call_id === 'call-1')

const discovery = JSON.stringify({
    activateTools: [{ name: 'read_file', description: 'reads', inputSchema: {} }],
    padding: huge,
})
const withDiscovery: AgentChatMessage[] = [
    system('rules'),
    user('load the skill'),
    assistantCall('call-2', 'load_skill'),
    tool('call-2', discovery),
]
const keptDiscovery = compactAgentPromptMessages(withDiscovery, {
    maxContextTokens: 8_000,
    compactionThreshold: 0.75,
    tools: [],
})
    .find(message => message.role === 'tool')
check('tool/skill discovery payloads are never character-pruned',
    keptDiscovery?.content === discovery)

// Fold the oldest history while keeping the current run's input and output.
const oldHistory: AgentChatMessage[] = []
for (let index = 0; index < 20; index++) {
    oldHistory.push(user(`old question ${index} ` + 'q'.repeat(1400)))
    oldHistory.push(assistant(`old answer ${index} ` + 'a'.repeat(1400)))
}
const currentUser = user('CURRENT TASK')
const currentAnswer = assistant('current work')

// A fresh oversized tool result is the newest information the model has: fold
// old history first and leave its middle intact while the tail still fits.
const bigRecent = 'r'.repeat(20_000)
const recentToolHistory: AgentChatMessage[] = [
    system('rules'),
    ...oldHistory,
    currentUser,
    assistantCall('call-3'),
    tool('call-3', bigRecent),
]
const recentCompacted = compactAgentPromptMessages(recentToolHistory, {
    maxContextTokens: 16_000,
    compactionThreshold: 0.75,
    tools: [],
})
const retainedRecent = recentCompacted.find(message => message.tool_call_id === 'call-3')
check('folding old history keeps the newest oversized tool result verbatim',
    retainedRecent?.content === bigRecent)
check('the old history still folds under the tighter budget',
    recentCompacted.some(message => message.name === AGENT_CONTEXT_FOLDED_NAME)
    && !recentCompacted.includes(oldHistory[0]))

const fullHistory: AgentChatMessage[] = [system('rules'), ...oldHistory, currentUser, currentAnswer]
const compacted = compactAgentPromptMessages(fullHistory, {
    maxContextTokens: 8_000,
    compactionThreshold: 0.75,
    tools: [],
    anchorFromIndex: fullHistory.indexOf(currentUser),
})
check('old history is folded into one digest',
    compacted.length < fullHistory.length
    && compacted.some(message => message.name === AGENT_CONTEXT_FOLDED_NAME)
    && !compacted.includes(oldHistory[0]))
check('the current input and current run output are kept verbatim',
    compacted.includes(currentUser) && compacted.includes(currentAnswer))
check('the system prefix is never dropped',
    compacted[0].content === 'rules' && compacted[0].role === 'system')
check('the compacted request fits the message budget',
    estimateAgentMessagesTokens(compacted) <= Math.floor(8_000 * 0.75))
check('the input array is not mutated', fullHistory.length === 43)
const foldedDigest = compacted.find(message => message.name === AGENT_CONTEXT_FOLDED_NAME)
check('the folded header points at working memory instead of demanding a re-read',
    !!foldedDigest?.content?.includes('不要重新调研或反复总结'), foldedDigest)

// The latest injected context blocks are the live capability contract.
const stableContext = user('<context>skills and tool directory</context>', '__context_stable__')
const perTurnContext = user('<context>memory and page note</context>', '__context__')
const withContexts: AgentChatMessage[] = [
    system('rules'),
    stableContext,
    ...oldHistory,
    perTurnContext,
    currentUser,
]
const compactedContexts = compactAgentPromptMessages(withContexts, {
    maxContextTokens: 2_000,
    compactionThreshold: 0.75,
    anchorFromIndex: withContexts.indexOf(currentUser),
})
check('the latest stable and per-turn context blocks survive folding',
    compactedContexts.includes(stableContext) && compactedContexts.includes(perTurnContext))

// The run injects its working memory every request; folding the transcript
// must never remove that block (it is the only copy of the confirmed contract).
const workingMemory = user('API contract: readFile returns { path, text }', '__context_scratchpad__')
const withWorkingMemory: AgentChatMessage[] = [
    system('rules'),
    ...oldHistory,
    workingMemory,
    currentUser,
]
const compactedWorkingMemory = compactAgentPromptMessages(withWorkingMemory, {
    maxContextTokens: 2_000,
    compactionThreshold: 0.75,
    anchorFromIndex: withWorkingMemory.indexOf(currentUser),
})
check('the injected working-memory block survives folding',
    compactedWorkingMemory.includes(workingMemory))

// A skill discovery group before the retained tail must keep both halves.
const earlyDiscovery = tool('call-3', JSON.stringify({ skillFragment: 'the skill body', padding: huge }))
const withEarlyDiscovery: AgentChatMessage[] = [
    system('rules'),
    user('load earlier skill'),
    assistantCall('call-3', 'load_skill'),
    earlyDiscovery,
    ...oldHistory,
    currentUser,
]
const compactedDiscovery = compactAgentPromptMessages(withEarlyDiscovery, {
    maxContextTokens: 2_000,
    compactionThreshold: 0.75,
    anchorFromIndex: withEarlyDiscovery.indexOf(currentUser),
})
check('an earlier skill discovery group keeps its assistant call and result',
    compactedDiscovery.includes(earlyDiscovery)
    && compactedDiscovery.some(message => message.tool_calls?.some(call => call.id === 'call-3')))

// Tool-call groups straddling the fold boundary must not leave orphan results.
const toolHeavy: AgentChatMessage[] = [system('rules')]
for (let index = 0; index < 12; index++) {
    toolHeavy.push(user(`step ${index} ` + 'u'.repeat(1200)))
    toolHeavy.push(assistantCall(`call-${index}`))
    toolHeavy.push(tool(`call-${index}`, `result ${index} ` + 'r'.repeat(1200)))
}
const toolCurrent = user('continue the task')
toolHeavy.push(toolCurrent)
const compactedTools = compactAgentPromptMessages(toolHeavy, {
    maxContextTokens: 1_500,
    compactionThreshold: 0.75,
    anchorFromIndex: toolHeavy.indexOf(toolCurrent),
})
check('folded history never starts the retained suffix with an orphan tool result',
    toolPairsBalanced(compactedTools))
check('the current task still survives the tool-heavy fold',
    compactedTools.includes(toolCurrent))

// A long multi-step turn: the task and later steering stay, tool evidence
// stays verbatim, and only old narrative history folds.
const longRun: AgentChatMessage[] = [system('rules'), ...oldHistory, user('LONG CURRENT TASK')]
const longTask = longRun[longRun.length - 1]
const firstRunResult = tool('run-a', 'unique-run-result-a ' + 'r'.repeat(300))
longRun.push(assistantCall('run-a'), firstRunResult)
const steer = user('NEW STEER')
longRun.push(steer)
for (let index = 0; index < 24; index++) {
    longRun.push(assistantCall(`run-${index}`))
    longRun.push(tool(`run-${index}`, `unique-run-result-${index} ` + 'r'.repeat(300)))
}
const compactedLongRun = compactAgentPromptMessages(longRun, {
    maxContextTokens: 8_000,
    compactionThreshold: 0.75,
    anchorFromIndex: longRun.indexOf(longTask),
})
check('current task, steering, and tool evidence survive while old history folds',
    compactedLongRun.includes(longTask) && compactedLongRun.includes(steer)
    && compactedLongRun.includes(firstRunResult)
    && compactedLongRun.some(message => message.name === AGENT_CONTEXT_FOLDED_NAME)
    && !compactedLongRun.includes(oldHistory[0]))
check('long-run folding keeps tool call/result pairs valid',
    toolPairsBalanced(compactedLongRun))
check('long-run folding stays within budget',
    estimateAgentMessagesTokens(compactedLongRun) <= Math.floor(8_000 * 0.75))

// Assistant conclusions are the point of a long task: folding old narrative
// must not fold away what the model already established or the tool evidence.
const noteRun: AgentChatMessage[] = [system('rules'), ...oldHistory, user('LONG TASK')]
const noteTask = noteRun[noteRun.length - 1]
const taskNote = assistant('已确认的关键结论：接口 X 的字段 Y 必填（不能丢）')
noteRun.push(taskNote)
for (let index = 0; index < 30; index++) {
    noteRun.push(assistantCall(`note-${index}`))
    noteRun.push(tool(`note-${index}`, `note-result-${index} ` + 'r'.repeat(300)))
}
const compactedNote = compactAgentPromptMessages(noteRun, {
    maxContextTokens: 8_000,
    compactionThreshold: 0.75,
    anchorFromIndex: noteRun.indexOf(noteTask),
})
check('assistant conclusions from the current run stay verbatim',
    compactedNote.includes(taskNote))
check('the current run keeps its tool evidence while old history folds',
    compactedNote.some(message => message.name === AGENT_CONTEXT_FOLDED_NAME)
    && compactedNote.find(message => message.tool_call_id === 'note-0')?.content
        === 'note-result-0 ' + 'r'.repeat(300)
    && compactedNote.length < noteRun.length)

// A tool step is never replaced by a digest: the call (with its arguments)
// and the full result stay in the request verbatim.
const locatorCall: AgentChatMessage = {
    role: 'assistant',
    content: '',
    tool_calls: [{
        id: 'loc-1',
        type: 'function',
        function: {
            name: 'readPluginProjectFile',
            arguments: JSON.stringify({ path: '/repo/src/agentTools.ts', offset: 275, limit: 60 }),
        },
    }],
}
const locatorResult: AgentChatMessage = {
    role: 'tool',
    tool_call_id: 'loc-1',
    name: 'readPluginProjectFile',
    content: 'line 275: export function audit() { return true } ' + 'z'.repeat(300),
}
const locatorHistory: AgentChatMessage[] = [
    system('rules'),
    user('read the audit file'),
    locatorCall,
    locatorResult,
    ...oldHistory,
    user('CURRENT TASK'),
]
const locatorCurrent = locatorHistory[locatorHistory.length - 1]
const compactedLocator = compactAgentPromptMessages(locatorHistory, {
    maxContextTokens: 1_500,
    compactionThreshold: 0.75,
    chunkMessages: 2,
    anchorFromIndex: locatorHistory.indexOf(locatorCurrent),
})
const locatorTool = compactedLocator.find(message => message.tool_call_id === 'loc-1')
check('a tool call and its full result survive compaction verbatim',
    compactedLocator.includes(locatorCall)
    && locatorTool?.content === locatorResult.content)
check('old narrative still folds around the preserved tool step',
    compactedLocator.some(message => message.name === AGENT_CONTEXT_FOLDED_NAME)
    && !compactedLocator.includes(oldHistory[0]))
check('the task instruction still survives the locator fold',
    compactedLocator.includes(locatorCurrent))

// Same input -> same request bytes (prefix cache stability).
const firstPass = compactAgentPromptMessages(fullHistory, {
    maxContextTokens: 8_000,
    compactionThreshold: 0.75,
    anchorFromIndex: fullHistory.indexOf(currentUser),
})
const secondPass = compactAgentPromptMessages(fullHistory, {
    maxContextTokens: 8_000,
    compactionThreshold: 0.75,
    anchorFromIndex: fullHistory.indexOf(currentUser),
})
check('compaction is deterministic for an unchanged history',
    JSON.stringify(firstPass) === JSON.stringify(secondPass))

// Appending a turn keeps already-folded chunk digests byte-identical, so
// provider prefix caching still hits after a compaction has happened.
const nextUser = user('NEXT TASK')
const extendedHistory = [...fullHistory, nextUser]
const extended = compactAgentPromptMessages(extendedHistory, {
    maxContextTokens: 8_000,
    compactionThreshold: 0.75,
    anchorFromIndex: extendedHistory.indexOf(nextUser),
})
check('a folded chunk digest stays stable when more history is appended',
    firstPass.length > 1 && extended.length > 1
    && firstPass[1].name === AGENT_CONTEXT_FOLDED_NAME
    && JSON.stringify(firstPass[1]) === JSON.stringify(extended[1]))

console.log('\n' + pass + ' passed, ' + fail + ' failed')
process.exit(fail === 0 ? 0 : 1)
