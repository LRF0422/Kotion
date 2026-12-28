/**
 * Context-window compaction for the client-hosted run.
 *
 * The Java loop used to call `ContextManager.assemble` before every model
 * request. After the loop moved into the browser, the server only froze the
 * full history into the run envelope and the client sent that history back on
 * every step — so a long conversation kept growing the prompt (and the request
 * body) without bound. This is the missing budget gate on the client side of
 * the seam.
 *
 * Deterministic on purpose: the same history always produces the same request
 * bytes, so provider prefix caching is not invalidated by compaction itself.
 * Nothing here is persisted; `state.messages` / checkpoints keep the full
 * conversation and the UI still reads the projector's transcript.
 *
 * Tiers, mirroring the server-side policy:
 *   1. replace the oldest non-essential chunks with stable per-chunk digests
 *      until the message budget fits (chunk boundaries are anchored to the
 *      start of the history, so folds are append-only across turns);
 *   2. prune over-sized tool results (head + marker + tail) — only when the
 *      retained tail still cannot fit, because a tool result the model just
 *      received must not lose its middle while the window has room for it;
 *   3. cap any single message that alone cannot fit.
 *
 * The current run's user turn and any later user steering turns are pinned
 * (the engine passes its input boundary as an anchor), while older output of
 * a long multi-step run remains foldable. The latest injected context blocks
 * and skill discovery payloads are pinned too because they are the only copy
 * of the current capabilities in the prompt.
 *
 * The engine gate (`AgentRunEngineOptions.compactContext`) is ON by default;
 * set it to false to send the full transcript instead.
 */
import type { AgentChatMessage, AgentToolSpec } from '../agent/types'

export const AGENT_CONTEXT_DEFAULTS = {
    /** Hard budget for the prompt (system + history + tool schemas). */
    maxContextTokens: 60_000,
    /** Compact once the estimated prompt exceeds this fraction of the window. */
    compactionThreshold: 0.75,
    /**
     * Messages per foldable chunk. Chunk boundaries are anchored to the start
     * of the history and only advance as new messages arrive, so a folded
     * chunk's digest — and the prefix before it — stays byte-stable across
     * turns. The last chunk is always kept verbatim.
     */
    chunkMessages: 16,
    /** A tool result longer than this (characters) is head/tail pruned. */
    toolResultMaxChars: 12_000,
    /** Character cap for the folded-history digest. */
    digestMaxChars: 3_200,
    /** Per-line clipping inside the digest. */
    snippetMaxChars: 320,
} as const

export interface AgentContextCompactionOptions {
    maxContextTokens?: number
    compactionThreshold?: number
    chunkMessages?: number
    toolResultMaxChars?: number
    digestMaxChars?: number
    /** Tools offered to the model; their rendered schemas count toward the window. */
    tools?: readonly AgentToolSpec[]
    /** Precomputed token estimate of `tools` (avoids re-serialising per step). */
    toolTokens?: number
    /**
     * Index (in `messages`) of the current run's input message to preserve
     * without keeping the whole run verbatim. The input message and any real
     * user steering turns after it are pinned while older run output can still
     * be folded. This is what the engine passes for a long multi-step turn.
     */
    anchorFromIndex?: number
}

/** Context block names that must survive because they carry live instructions. */
const PINNED_CONTEXT_NAMES = new Set([
    '__context__',
    '__context_stable__',
    '__context_tools__',
    '__context_scratchpad__',
])

/** User-role messages authored by the engine rather than the human. */
const ENGINE_USER_NAMES = new Set([
    '__nudge__',
    '__context__',
    '__context_stable__',
    '__context_tools__',
    '__context_folded__',
    '__context_scratchpad__',
])

const FOLDED_CONTEXT_NAME = '__context_folded__'
const FOLDED_CONTEXT_PREFIX = '[较早对话已压缩]'

/** Fields that mark a tool result as an indivisible skill/tool discovery payload. */
const DISCOVERY_MARKERS = ['"activateTools"', '"skillFragment"'] as const

const messageTokenCache = new WeakMap<AgentChatMessage, number>()
const toolsTokenCache = new WeakMap<readonly AgentToolSpec[], number>()

/**
 * Estimation is chars/4 for ASCII plus one token per non-ASCII character.
 * The server-side estimator (chars/4 for everything) undercounts Chinese
 * prompts by roughly the width of the text, which is exactly the kind of
 * conversation this product runs. Being conservative is safe: the worst case
 * is an earlier fold, not an oversized request.
 */
export function estimateAgentTextTokens(text: string | undefined): number {
    if (!text) return 0
    let ascii = 0
    let wide = 0
    for (let index = 0; index < text.length; index++) {
        if (text.charCodeAt(index) < 0x80) ascii++
        else wide++
    }
    return wide + Math.ceil(ascii / 4)
}

export function estimateAgentMessageTokens(message: AgentChatMessage): number {
    const cached = messageTokenCache.get(message)
    if (cached !== undefined) return cached
    let tokens = 4
    tokens += estimateAgentTextTokens(message.content)
    if (message.contentParts) {
        for (const part of message.contentParts) {
            if (part.type === 'text') tokens += estimateAgentTextTokens(part.text)
            else if (part.type === 'image_url') tokens += 1024
        }
    }
    tokens += estimateAgentTextTokens(message.reasoning_content)
    if (message.tool_calls) {
        for (const call of message.tool_calls) {
            tokens += estimateAgentTextTokens(call.function?.name) + 8
            tokens += estimateAgentTextTokens(call.function?.arguments)
        }
    }
    messageTokenCache.set(message, tokens)
    return tokens
}

export function estimateAgentMessagesTokens(messages: readonly AgentChatMessage[]): number {
    let tokens = 0
    for (const message of messages) tokens += estimateAgentMessageTokens(message)
    return tokens
}

function estimateToolsTokens(tools: readonly AgentToolSpec[] | undefined): number {
    if (!tools || tools.length === 0) return 0
    const cached = toolsTokenCache.get(tools)
    if (cached !== undefined) return cached
    // Only the provider-facing shape is counted; internal catalog fields
    // (`kind`, `readOnly`, `source`) are stripped by the request factory.
    const payload = JSON.stringify(tools.map(tool => ({
        name: tool.name,
        description: tool.description,
        parameters: tool.inputSchema,
    })))
    const tokens = estimateAgentTextTokens(payload)
    toolsTokenCache.set(tools, tokens)
    return tokens
}

/** Head + marker + tail; the output is stable for a given input and cap. */
function capContent(content: string, maxChars: number): string {
    if (content.length <= maxChars) return content
    const head = Math.max(1, Math.floor(maxChars * 0.6))
    const tail = Math.max(0, Math.floor(maxChars * 0.2))
    const tailStart = Math.min(Math.max(head, content.length - tail), content.length)
    return content.slice(0, Math.min(head, content.length))
        + '\n\n[... middle pruned: ' + content.length +
        ' chars — 中段不可见；需要时请用更小范围重读，并把结论写进 scratchpad ...]\n\n'
        + content.slice(tailStart)
}

function isDiscoveryPayload(message: AgentChatMessage): boolean {
    if (typeof message.content !== 'string') return false
    return DISCOVERY_MARKERS.some(marker => message.content!.includes(marker))
}

function isEngineAuthoredUser(message: AgentChatMessage): boolean {
    return message.role === 'user' && !!message.name && (
        ENGINE_USER_NAMES.has(message.name) || message.name.startsWith('__')
    )
}

function contentText(message: AgentChatMessage): string {
    if (typeof message.content === 'string' && message.content.trim()) return message.content
    if (message.contentParts) {
        const parts: string[] = []
        for (const part of message.contentParts) {
            if (part.type === 'text' && part.text.trim()) parts.push(part.text)
        }
        return parts.join('\n')
    }
    return ''
}

function snippet(text: string, limit: number): string {
    // Clip before flattening: a folded tool result can be tens of kilobytes and
    // this runs for every candidate fold on every step.
    const head = text.length > limit * 4 + 64 ? text.slice(0, limit * 4 + 64) : text
    const flat = head.replace(/\s+/g, ' ').trim()
    return flat.length > limit ? flat.slice(0, limit) + '…' : flat
}

function digestLine(message: AgentChatMessage): string | null {
    if (message.role === 'user') {
        if (isEngineAuthoredUser(message)) return null
        const text = snippet(contentText(message), AGENT_CONTEXT_DEFAULTS.snippetMaxChars)
        return text ? '用户：' + text : null
    }
    if (message.role === 'assistant') {
        const parts: string[] = []
        const text = snippet(contentText(message), AGENT_CONTEXT_DEFAULTS.snippetMaxChars)
        if (text) parts.push('助手：' + text)
        const calls = message.tool_calls
            ?.map(call => {
                const name = call.function?.name
                if (!name) return ''
                const args = snippet(call.function?.arguments ?? '', 140)
                return args ? `${name}(${args})` : name
            })
            .filter((entry): entry is string => entry.length > 0)
        if (calls && calls.length > 0) parts.push('调用：' + calls.join('、'))
        return parts.length > 0 ? parts.join('；') : null
    }
    if (message.role === 'tool') {
        const text = snippet(contentText(message), AGENT_CONTEXT_DEFAULTS.snippetMaxChars)
        if (!text) return null
        return (message.name ? `工具结果(${message.name})：` : '工具结果：') + text
    }
    return null
}

function buildDigest(
    dropped: readonly AgentChatMessage[],
    maxChars: number,
): AgentChatMessage | null {
    if (dropped.length === 0) return null
    const header = `${FOLDED_CONTEXT_PREFIX} ${dropped.length} 条较早消息已压缩为要点（原文已移除）。` +
        '先依据工作记忆和已经确认的结论继续；只有确实缺少某个具体事实时才重读一次对应来源，不要重新调研或反复总结：'
    const lines: string[] = []
    let used = header.length
    // Newest lines win when the digest has to be clipped.
    for (let index = dropped.length - 1; index >= 0; index--) {
        const line = digestLine(dropped[index])
        if (!line) continue
        if (used + line.length + 1 > maxChars) break
        lines.push(line)
        used += line.length + 1
    }
    lines.reverse()
    return {
        role: 'system',
        name: FOLDED_CONTEXT_NAME,
        content: lines.length > 0
            ? header + '\n' + lines.join('\n')
            : `${FOLDED_CONTEXT_PREFIX} ${dropped.length} 条较早消息已压缩（原文已移除）。` +
                '请依据工作记忆和已经确认的结论继续，不要重新调研或反复总结。',
    }
}

/**
 * Latest context block per name, plus every tool group that carries a skill /
 * tool discovery payload. Those messages are the only copy of the currently
 * loaded capabilities, so losing them breaks later tool calls and skill
 * instructions. Inside the current run, user instructions and assistant
 * conclusions also stay verbatim: they are the task's working memory, while
 * bulky tool results are what compression is allowed to fold.
 */
function collectEssentialIndices(
    messages: readonly AgentChatMessage[],
    anchorFromIndex: number | undefined,
): Set<number> {
    const essential = new Set<number>()
    for (const name of PINNED_CONTEXT_NAMES) {
        for (let index = messages.length - 1; index >= 1; index--) {
            if (messages[index].name === name) {
                essential.add(index)
                break
            }
        }
    }
    for (let index = 1; index < messages.length; index++) {
        const message = messages[index]
        if (message.role !== 'tool' || !isDiscoveryPayload(message)) continue
        let start = index
        while (start > 1 && messages[start - 1].role === 'tool') start--
        if (start > 1 && messages[start - 1].role === 'assistant') start--
        let end = index
        while (end + 1 < messages.length && messages[end + 1].role === 'tool') end++
        for (let cursor = start; cursor <= end; cursor++) essential.add(cursor)
    }
    if (anchorFromIndex !== undefined) {
        const from = Math.min(messages.length - 1, Math.max(1, anchorFromIndex))
        for (let index = from; index < messages.length; index++) {
            const message = messages[index]
            if (index === from
                || (message.role === 'user' && !isEngineAuthoredUser(message))
                || (message.role === 'assistant' && contentText(message).length > 0)) {
                essential.add(index)
            }
        }
    }
    return essential
}

/**
 * Group history messages (`messages[1..]`) into foldable chunks anchored at
 * index 1. A chunk never splits a tool-call group (an assistant message with
 * tool_calls together with the tool results that answer it), because folding
 * half a group would leave an orphan tool call or result.
 */
function buildChunks(messages: readonly AgentChatMessage[], target: number): number[][] {
    const chunks: number[][] = []
    let current: number[] = []
    const size = Math.max(1, target)
    let index = 1
    while (index < messages.length) {
        let end = index + 1
        if (messages[index].role === 'assistant' && messages[index].tool_calls?.length) {
            while (end < messages.length && messages[end].role === 'tool') end++
        }
        const unitSize = end - index
        if (current.length > 0 && current.length + unitSize > size) {
            chunks.push(current)
            current = []
        }
        for (let cursor = index; cursor < end; cursor++) current.push(cursor)
        index = end
    }
    if (current.length > 0) chunks.push(current)
    return chunks
}

/**
 * Render the request for a number of folded leading chunks. Folded chunks are
 * reduced to a stable per-chunk digest; pinned messages inside them survive
 * after their digest. The last chunk is always emitted verbatim.
 */
function materializeChunks(
    messages: readonly AgentChatMessage[],
    essential: ReadonlySet<number>,
    chunks: readonly number[][],
    digests: readonly (AgentChatMessage | null)[],
    foldedChunks: number,
): AgentChatMessage[] {
    const out: AgentChatMessage[] = [messages[0]]
    for (let chunkIndex = 0; chunkIndex < chunks.length; chunkIndex++) {
        if (chunkIndex >= foldedChunks) {
            for (const index of chunks[chunkIndex]) out.push(messages[index])
            continue
        }
        const digest = digests[chunkIndex]
        if (digest) out.push(digest)
        for (const index of chunks[chunkIndex]) {
            if (essential.has(index)) out.push(messages[index])
        }
    }
    return out
}

function pruneToolResults(
    messages: readonly AgentChatMessage[],
    maxChars: number,
): AgentChatMessage[] {
    const out = messages.slice()
    for (let index = 1; index < out.length; index++) {
        const message = out[index]
        if (message.role !== 'tool' || typeof message.content !== 'string') continue
        if (message.content.length <= maxChars || isDiscoveryPayload(message)) continue
        out[index] = { ...message, content: capContent(message.content, maxChars) }
    }
    return out
}

/**
 * Compact one model-request message list.
 *
 * The first message is treated as the stable system prompt and is never
 * dropped. Fold boundaries are fixed message chunks anchored at the start of
 * the history, so a chunk folded in one request keeps exactly the same digest
 * in every later request. The final chunk is always kept verbatim.
 *
 * A request that already fits is returned untouched: pruning a tool result is
 * a last-resort budget fallback, not a permanent truncation. Pruning first
 * (as this gate used to) meant a page returned by a read tool had its middle
 * silently dropped even when the model had context to spare — the model then
 * saw an incomplete file and kept re-reading the same source.
 */
export function compactAgentPromptMessages(
    messagesInput: readonly AgentChatMessage[],
    options: AgentContextCompactionOptions = {},
): AgentChatMessage[] {
    // Keep the caller's objects; the request builder shares message identity
    // with state.messages (anchor lookup relies on it).
    const messages = messagesInput
    if (messages.length <= 1) return messages.slice()

    const maxContextTokens = options.maxContextTokens ?? AGENT_CONTEXT_DEFAULTS.maxContextTokens
    const threshold = options.compactionThreshold ?? AGENT_CONTEXT_DEFAULTS.compactionThreshold
    const toolTokens = options.toolTokens ?? estimateToolsTokens(options.tools)
    const budget = Math.max(1, Math.floor(maxContextTokens * threshold) - toolTokens)
    // Under budget: no pruning, no folding. The model sees exactly what the
    // tools returned, so a large read stays complete while it fits.
    if (estimateAgentMessagesTokens(messages) <= budget) return messages.slice()

    const chunkMessages = Math.max(1, options.chunkMessages ?? AGENT_CONTEXT_DEFAULTS.chunkMessages)
    const essential = collectEssentialIndices(messages, options.anchorFromIndex)
    const digestMaxChars = options.digestMaxChars ?? AGENT_CONTEXT_DEFAULTS.digestMaxChars
    const chunks = buildChunks(messages, chunkMessages)
    // Keep the final chunk raw: it is the recent tail the next step depends
    // on. Everything before it is foldable in anchored chunks.
    const maxFold = Math.max(0, chunks.length - 1)
    // Build each chunk's digest once per request; the candidate loop below
    // reuses them. An unchanged chunk therefore renders identically on every
    // later request, which is what preserves the provider's cached prefix.
    const digests = chunks.map((chunk, chunkIndex) => {
        if (chunkIndex >= maxFold) return null
        const dropped: AgentChatMessage[] = []
        for (const index of chunk) {
            if (!essential.has(index)) dropped.push(messages[index])
        }
        return buildDigest(dropped, digestMaxChars)
    })

    let selected: AgentChatMessage[] = messages.slice()
    let fits = false
    for (let folded = 1; folded <= maxFold; folded++) {
        selected = materializeChunks(messages, essential, chunks, digests, folded)
        if (estimateAgentMessagesTokens(selected) <= budget) {
            fits = true
            break
        }
    }
    if (!fits) {
        // Either there is only one chunk, or even the minimal retained tail
        // (last chunk + pinned context) is over budget. Cap oversized content
        // rather than dropping the messages the next step needs.
        selected = materializeChunks(messages, essential, chunks, digests, maxFold)
    }
    if (estimateAgentMessagesTokens(selected) <= budget) return selected
    // Folding all foldable history still left the retained tail over budget:
    // now (and only now) shorten over-sized tool results, then cap whatever
    // remains.
    const pruned = pruneToolResults(
        selected,
        options.toolResultMaxChars ?? AGENT_CONTEXT_DEFAULTS.toolResultMaxChars,
    )
    return estimateAgentMessagesTokens(pruned) > budget
        ? capOversizedMessages(pruned, budget)
        : pruned
}

/** Last resort: one huge paste/tool dump cannot own the whole window. */
function capOversizedMessages(
    messages: AgentChatMessage[],
    budgetTokens: number,
): AgentChatMessage[] {
    const maxChars = Math.max(4_000, Math.floor((budgetTokens * 4) / 3))
    let changed = false
    const out = messages.slice()
    for (let index = 1; index < out.length; index++) {
        const message = out[index]
        if (message.role === 'system' || isDiscoveryPayload(message)) continue
        if (typeof message.content === 'string' && message.content.length > maxChars) {
            out[index] = { ...message, content: capContent(message.content, maxChars) }
            changed = true
        }
    }
    return changed ? out : messages
}

export const AGENT_CONTEXT_FOLDED_NAME = FOLDED_CONTEXT_NAME
