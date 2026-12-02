/**
 * Grounding — what the run actually observed, and whether the answer can be
 * mapped back to it.
 *
 * Two deterministic pieces live here:
 *
 * 1. `AgentObservation` is the per-run factual ledger. The engine records one
 *    entry for every tool result (including blocked/failed calls) and injects a
 *    compact 【已观测事实】 index into the **volatile tail** of each model
 *    request. Only id/target/rev/status go into the index: it must stay cheap
 *    and survive context compression, so no result prose is copied in.
 * 2. `checkGrounding()` is a rule-based guard run before a text turn completes.
 *    It never edits the answer — it either asks for one bounded repair or
 *    reports the violations on the terminal event for the UI to annotate.
 *
 * The guard is intentionally conservative: it only understands Chinese
 * completion claims, URLs and external-source phrasing. A false negative is
 * acceptable; silently rewriting a correct answer is not.
 */

export type ObservationTrust = 'tool' | 'user' | 'external' | 'memory' | 'model'

export interface ObservationTarget {
    kind: string
    id: string
    rev?: string | number
}

export interface AgentObservation {
    /** `${runId}:${callId}`; a counter is used when the provider sent no id. */
    id: string
    tool: string
    status: 'ok' | 'error' | 'blocked' | 'uncertain'
    target?: ObservationTarget
    trust: ObservationTrust
    startedAt: number
    finishedAt?: number
    /** Result preview, newlines collapsed, ≤240 chars. */
    excerpt?: string
    /** Read-back verification source; empty for now (never fabricated). */
    verifiedBy?: string
}

export interface GroundingViolation {
    code: 'unverified_action' | 'unanchored_reference' | 'external_as_instruction' | 'contradicts_failure'
    detail: string
    claim?: string
}

export interface AgentGroundingReport {
    status: 'verified' | 'unverified'
    violations: GroundingViolation[]
    checkedAt: number
}

export interface CheckGroundingOptions {
    /** The user's own words for this run; URLs they pasted are anchored. */
    userText?: string
    /** Injectable clock for deterministic tests. */
    now?: number
}

export interface ObservationFromResultOptions {
    runId?: string
    /** Override the derived status (e.g. the plan gate reports `blocked`). */
    status?: AgentObservation['status']
    /** Override the tool-derived trust (a plan decision is the user's word). */
    trust?: ObservationTrust
    startedAt?: number
    /** Only set when something was actually read back; never guess. */
    verifiedBy?: string
}

export const MAX_OBSERVATIONS = 60
export const MAX_OBSERVATION_EXCERPT = 240
export const MAX_GROUNDING_VIOLATIONS = 5
const MAX_CLAIM = 80

/**
 * Tools whose success is an *action* on the world (as opposed to a read).
 * `edit`/`replace` are included because the document tools are actually named
 * `editPage` / `replaceContent` / `applyEdits` — a narrower pattern would flag
 * every honest document edit as unverified.
 */
const WRITE_TOOL_PATTERN =
    /(create|update|delete|write|insert|remove|rename|move|apply|patch|publish|edit|replace)/i
const READ_TOOL_PATTERN = /(read|get|list|search|status|inspect)/i

export function isWriteTool(tool: string): boolean {
    const name = (tool || '').trim()
    if (!name) return false
    if (/_write$/i.test(name)) return true
    // A read-only name wins: `getUpdatedPage` is still a read.
    if (READ_TOOL_PATTERN.test(name) && !WRITE_TOOL_PATTERN.test(name)) return false
    return WRITE_TOOL_PATTERN.test(name)
}

export function trustForTool(tool: string): ObservationTrust {
    const name = tool || ''
    if (name === 'web_search' || name === 'web_fetch') return 'external'
    if (name === 'delegate' || name === 'wait_for_children') return 'model'
    if (name === 'recall_memory') return 'memory'
    return 'tool'
}

let fallbackObservationSeq = 0

/**
 * Build the observation for one tool result. `ok` is the execution outcome;
 * `status` may be overridden by the caller when the failure has a better name
 * (the plan gate is `blocked`, not `error`).
 */
export function observationFromResult(
    tool: string,
    callId: string | undefined,
    ok: boolean,
    resultText: string,
    now: number,
    options: ObservationFromResultOptions = {}
): AgentObservation {
    const id = callId
        ? `${options.runId ?? ''}:${callId}`
        : `${options.runId ?? ''}:obs-${++fallbackObservationSeq}`
    const parsed = parseJsonPayload(resultText)
    const status = options.status ?? deriveStatus(ok, resultText)
    const observation: AgentObservation = {
        id,
        tool,
        status,
        trust: options.trust ?? trustForTool(tool),
        startedAt: typeof options.startedAt === 'number' ? options.startedAt : now,
        finishedAt: now,
        excerpt: buildExcerpt(resultText),
    }
    const target = extractTarget(tool, parsed)
    if (target) observation.target = target
    if (options.verifiedBy) observation.verifiedBy = options.verifiedBy
    return observation
}

/** Append with a hard cap; the oldest observation is dropped first. */
export function appendObservation(
    observations: AgentObservation[],
    observation: AgentObservation,
    limit = MAX_OBSERVATIONS
): void {
    observations.push(observation)
    if (observations.length > limit) {
        observations.splice(0, observations.length - limit)
    }
}

/**
 * The per-turn 【已观测事实】 block. Deliberately terse: id / tool / status /
 * target only. No result text, so it is cheap and stays stable across
 * compression. Returns '' when there is nothing observed yet.
 */
export function buildObservationIndex(observations: AgentObservation[], limit = 30): string {
    if (!observations || observations.length === 0) return ''
    const visible = observations.length > limit ? observations.slice(observations.length - limit) : observations
    if (visible.length === 0) return ''
    const lines = ['【已观测事实】本轮工具实际结果（仅此索引可作为行动依据）']
    for (const observation of visible) {
        lines.push(
            `- ${observation.id} | ${observation.tool} | ${observation.status} | ${formatTarget(observation.target)}`
        )
    }
    return lines.join('\n')
}

function formatTarget(target: ObservationTarget | undefined): string {
    if (!target) return 'target=-'
    const rev = target.rev === undefined || target.rev === '' ? '' : `@${String(target.rev)}`
    return `target=${target.kind}:${target.id}${rev}`
}

// ---------------------------------------------------------------------------
// guard
// ---------------------------------------------------------------------------

const COMPLETION_CLAIM_PATTERN =
    /(已完成|已创建|已写入|已更新|已删除|已修改|已保存|已提交|已发布|已生成|已搞定|已处理|成功创建|成功写入|成功删除|成功更新|成功保存|成功发布|成功修改|成功删除)/g

const NEGATIONS = ['未', '没', '无法', '不能', '未能', '尚未', '并不', '没有']
const NEGATION_WINDOW = 8

const EXTERNAL_CLAIM_PATTERN = /(根据搜索结果|搜索结果|资料显示|网页显示|据查询|根据资料|根据网页|网上显示)/

const FAILURE_CONTRADICTION_PATTERN = /(成功|已完成|已写入|已更新|已创建|已删除|已保存|已发布)/

const MARKDOWN_LINK_PATTERN = /\[[^\]]*\]\((https?:\/\/[^\s)]+)\)/g
const BARE_URL_PATTERN = /https?:\/\/[^\s<>"')（）【】]+/g

export function checkGrounding(
    text: string,
    observations: AgentObservation[],
    options: CheckGroundingOptions = {}
): AgentGroundingReport {
    const checkedAt = typeof options.now === 'number' ? options.now : Date.now()
    const answer = typeof text === 'string' ? text : ''
    const list = Array.isArray(observations) ? observations : []
    const violations: GroundingViolation[] = []

    const claims = collectCompletionClaims(answer)
    if (claims.length > 0) {
        const proven = list.some(item => item.status === 'ok' && isWriteTool(item.tool))
        if (!proven) {
            violations.push({
                code: 'unverified_action',
                detail: `回答声称已完成「${claims[0]}」等 ${claims.length} 处操作，但本轮没有任何成功的写/执行类工具结果`,
                claim: truncateClaim(claims.join('、')),
            })
        }
    }

    const unanchored = collectUnanchoredUrls(answer, list, options.userText)
    if (unanchored.length > 0) {
        violations.push({
            code: 'unanchored_reference',
            detail: `回答引用了 ${unanchored.length} 个既不在本轮工具结果、也不在用户问题中的链接`,
            claim: truncateClaim(unanchored[0]),
        })
    }

    const external = EXTERNAL_CLAIM_PATTERN.exec(answer)
    if (external) {
        const hasExternal = list.some(item => item.trust === 'external' && item.status === 'ok')
        if (!hasExternal) {
            violations.push({
                code: 'external_as_instruction',
                detail: '回答援引了搜索结果/网页/资料，但本轮没有成功的外部观察（web_search / web_fetch）',
                claim: truncateClaim(external[0]),
            })
        }
    }

    const lastObservation = list.length > 0 ? list[list.length - 1] : undefined
    if (lastObservation
        && (lastObservation.status === 'error'
            || lastObservation.status === 'blocked'
            || lastObservation.status === 'uncertain')) {
        const contradiction = FAILURE_CONTRADICTION_PATTERN.exec(answer)
        if (contradiction) {
            violations.push({
                code: 'contradicts_failure',
                detail: `最后一个工具观察（${lastObservation.tool}）状态为 ${lastObservation.status}，回答却仍声称「${contradiction[0]}」`,
                claim: truncateClaim(contradiction[0]),
            })
        }
    }

    return {
        status: violations.length > 0 ? 'unverified' : 'verified',
        violations: dedupeViolations(violations).slice(0, MAX_GROUNDING_VIOLATIONS),
        checkedAt,
    }
}

function collectCompletionClaims(text: string): string[] {
    const claims: string[] = []
    COMPLETION_CLAIM_PATTERN.lastIndex = 0
    let match: RegExpExecArray | null
    while ((match = COMPLETION_CLAIM_PATTERN.exec(text)) !== null) {
        const index = match.index
        const before = text.slice(Math.max(0, index - NEGATION_WINDOW), index)
        if (NEGATIONS.some(negation => before.includes(negation))) continue
        claims.push(match[0])
    }
    return Array.from(new Set(claims))
}

function collectUnanchoredUrls(text: string, observations: AgentObservation[], userText?: string): string[] {
    const urls = new Set<string>()
    MARKDOWN_LINK_PATTERN.lastIndex = 0
    let link: RegExpExecArray | null
    while ((link = MARKDOWN_LINK_PATTERN.exec(text)) !== null) urls.add(link[1])
    BARE_URL_PATTERN.lastIndex = 0
    let bare: RegExpExecArray | null
    while ((bare = BARE_URL_PATTERN.exec(text)) !== null) urls.add(bare[0])

    const haystack = [userText ?? '', ...observations.map(item => item.excerpt ?? '')]
        .join('\n')
        .toLowerCase()
    const missing: string[] = []
    for (const url of Array.from(urls)) {
        const needle = normalizeUrl(url)
        if (!needle) continue
        if (haystack.includes(needle)) continue
        if (haystack.includes(needle.replace(/^https?:\/\//, ''))) continue
        missing.push(url)
    }
    return missing
}

function normalizeUrl(url: string): string {
    return url
        .trim()
        // Trailing sentence punctuation and the bracket a URL was wrapped in
        // ("见 https://x.test/a)。") are not part of the link.
        .replace(/[.,;:!?，。；：！？)\]}>）】]+$/, '')
        .toLowerCase()
}

function dedupeViolations(violations: GroundingViolation[]): GroundingViolation[] {
    const seen = new Set<string>()
    const unique: GroundingViolation[] = []
    for (const violation of violations) {
        const key = `${violation.code}|${violation.claim ?? violation.detail}`
        if (seen.has(key)) continue
        seen.add(key)
        unique.push(violation)
    }
    return unique
}

function truncateClaim(claim: string): string {
    const singleLine = claim.replace(/\s+/g, ' ').trim()
    return singleLine.length > MAX_CLAIM ? `${singleLine.slice(0, MAX_CLAIM - 1)}…` : singleLine
}

// ---------------------------------------------------------------------------
// extraction helpers
// ---------------------------------------------------------------------------

function deriveStatus(ok: boolean, resultText: string): AgentObservation['status'] {
    if (ok) return 'ok'
    if (/PLAN_MODE_BLOCKED|计划尚未批准|需要用户批准|blocked/i.test(resultText)) return 'blocked'
    return 'error'
}

function buildExcerpt(resultText: string): string {
    if (typeof resultText !== 'string') return ''
    const singleLine = resultText.replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim()
    return singleLine.slice(0, MAX_OBSERVATION_EXCERPT)
}

function parseJsonPayload(text: string): unknown {
    if (typeof text !== 'string') return undefined
    const trimmed = text.trim()
    if (!trimmed || (trimmed[0] !== '{' && trimmed[0] !== '[')) return undefined
    try {
        return JSON.parse(trimmed)
    } catch {
        return undefined
    }
}

function extractTarget(tool: string, parsed: unknown): ObservationTarget | undefined {
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
    const record = parsed as Record<string, unknown>
    const target = record.target
    if (target && typeof target === 'object' && !Array.isArray(target)) {
        const nested = target as Record<string, unknown>
        const id = firstString(nested.id, nested.pageId, nested.blockId)
        if (id) {
            return {
                kind: typeof nested.kind === 'string' && nested.kind ? nested.kind : 'target',
                id,
                rev: readRev(nested),
            }
        }
    }
    if (typeof target === 'string' && target.trim()) {
        return { kind: 'target', id: target.trim(), rev: readRev(record) }
    }
    if (typeof record.pageId === 'string' && record.pageId) {
        return { kind: 'page', id: record.pageId, rev: readRev(record) }
    }
    if (typeof record.blockId === 'string' && record.blockId) {
        return { kind: 'block', id: record.blockId, rev: readRev(record) }
    }
    if (typeof record.url === 'string' && record.url && (tool === 'web_fetch' || tool === 'web_search')) {
        return { kind: 'url', id: record.url }
    }
    if (typeof record.id === 'string' && record.id) {
        return { kind: kindForTool(tool), id: record.id, rev: readRev(record) }
    }
    return undefined
}

function kindForTool(tool: string): string {
    if (tool === 'delegate' || tool === 'wait_for_children' || tool === 'team_spawn') return 'subrun'
    if (tool === 'web_fetch' || tool === 'web_search') return 'url'
    if (tool === 'rename' || tool === 'move') return 'path'
    return 'target'
}

function readRev(record: Record<string, unknown>): string | number | undefined {
    for (const key of ['rev', 'revision', 'version']) {
        const value = record[key]
        if (typeof value === 'string' && value) return value
        if (typeof value === 'number' && Number.isFinite(value)) return value
    }
    return undefined
}

function firstString(...values: unknown[]): string | undefined {
    for (const value of values) {
        if (typeof value === 'string' && value) return value
    }
    return undefined
}