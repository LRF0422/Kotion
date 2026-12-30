/**
 * EditorToolExecutor — executes frontend-dispatched editor tools with:
 *  - per-owner tool resolution (a delegated child gets tools bound to *its*
 *    editor, never the parent's document)
 *  - a per-document write lease so mutating calls from different agents on the
 *    same document cannot interleave (see document-write-lock.ts)
 *  - callId idempotency (event replay never re-executes an editor operation)
 *  - completion tracking without unsafe non-cancelling timeouts
 *  - execution callbacks for the UI (start/success/error)
 */

import type {
    OnToolExecution,
    ToolApprovalDecision,
    ToolApprovalRequest,
    ToolDefinition,
    ToolsRecord,
} from '../types'
import type { SessionPageBinding } from '../session-page-binding'
import { AGENT_IMAGES_KEY } from '../image/agent-image-contract'
import { documentLockSnapshot, withDocumentWrite } from './document-write-lock'
import { resolveToolName, unknownToolError } from './tool-name-recovery'

/**
 * The wire result is what the backend needs (base64 included so the model can
 * see the image); the UI tape must never hold megabytes of base64, so image
 * payloads are replaced with a small descriptor before the execution callback.
 */
function redactAgentImagesForDisplay(value: unknown): unknown {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value
    const record = value as Record<string, unknown>
    const images = record[AGENT_IMAGES_KEY]
    if (!Array.isArray(images)) return value
    return {
        ...record,
        [AGENT_IMAGES_KEY]: images.map(image => {
            if (!image || typeof image !== 'object') return image
            const { data: _data, ...rest } = image as Record<string, unknown>
            return { ...rest, dataOmitted: true }
        }),
    }
}

export interface ToolExecutionResult {
    ok: boolean
    result?: unknown
    error?: string
}

export function ensureSerializableToolResult(outcome: ToolExecutionResult): ToolExecutionResult {
    if (!outcome.ok || outcome.result === undefined) {
        return outcome
    }
    try {
        // Keep the wire representation, not the live object: the backend only
        // ever receives JSON, and holding the original reference in React state
        // let cyclic graphs (parent pointers, or a `toJSON` that hides a
        // back-reference from `JSON.stringify`) leak into the tool tape and
        // overflow the display-time sanitizer.
        return { ...outcome, result: JSON.parse(JSON.stringify(outcome.result)) }
    } catch (error: any) {
        return {
            ok: false,
            error: 'Tool result is not JSON serializable: ' + (error?.message ?? String(error)),
        }
    }
}

/** Default deadline for a read-only frontend tool call. */
const DEFAULT_READ_TOOL_TIMEOUT_MS = 90_000
/**
 * Default deadline for a mutating call: larger because a mutating operation may
 * legitimately take a while on a big document, but still finite — a tool that
 * never settles must not leave the run "Working…" forever.
 */
const DEFAULT_MUTATING_TOOL_TIMEOUT_MS = 180_000

/**
 * Race a frontend tool call against its deadline.
 *
 * The underlying promise cannot be cancelled: a mutating call may still commit
 * after the deadline. That is why the error tells the model not to retry blindly
 * (the journal also marks the call started, so a reload never re-executes it),
 * and why the default mutating deadline is generous. A surfaced timeout is still
 * strictly better than a conversation stuck at "Working…" with no server event.
 */
function raceToolDeadline<T>(
    promise: Promise<T>,
    ms: number,
    displayName: string,
    meta: { tool: string; callId: string; owner: string | null; mutating: boolean; documentId: string | null },
): Promise<T> {
    return new Promise<T>((resolve, reject) => {
        const startedAt = Date.now()
        // Heartbeat: a hung tool used to leave no trace until the deadline, so
        // the only symptom was "Working…" for three minutes. These lines let a
        // devtools/log capture identify the stuck phase (acquire, save, HTTP).
        const heartbeat = setInterval(() => {
            console.warn('[agent] tool still running', {
                ...meta,
                displayName,
                elapsedMs: Date.now() - startedAt,
                deadlineMs: ms,
                // Which document is wedged behind whose call: the only data
                // that turns "Working…" into a nameable culprit.
                documents: documentLockSnapshot(),
            })
        }, 20_000)
        const timer = setTimeout(() => {
            clearInterval(heartbeat)
            console.warn('[agent] tool execution deadline hit', {
                ...meta,
                timeoutMs: ms,
                documents: documentLockSnapshot(),
            })
            reject(new Error(
                `工具执行超时（${Math.round(ms / 1000)}s）：${displayName} 未返回结果。`
                + `可以换一种方式继续，或告知用户该操作暂时不可用；不要用相同参数反复重试。`
            ))
        }, ms)
        promise.then(
            value => { clearTimeout(timer); clearInterval(heartbeat); resolve(value) },
            error => { clearTimeout(timer); clearInterval(heartbeat); reject(error) },
        )
    })
}

export interface EditorToolExecutorOptions {
    /**
     * Resolve the live editor-bound tool definitions (factory output). The
     * optional owner is the delegated sub-run id: hosts that can bind a child to
     * its own editor must return tools for that editor.
     */
    resolveTools: (
        owner?: string | null,
        options?: {
            mutating?: boolean
            requiresEditor?: boolean
            toolName?: string
        }
    ) => ToolsRecord | Promise<ToolsRecord>
    /**
     * Whether a tool needs a live document editor. Passed through to
     * `resolveTools` so the host only acquires/validates an edit target for the
     * tools that actually use one — an editor-free tool must never be failed by
     * a missing document, and a document tool must never fall back to another
     * page's editor. Omitted → every tool is treated as editor-bound.
     */
    needsEditor?: (toolName: string) => boolean
    /**
     * Read-only classification for the write lease. Omitted → every tool is
     * treated as mutating (conservative: extra serialization, never skipped).
     */
    isReadOnlyTool?: (toolName: string) => boolean
    /**
     * Host veto for mutating calls, evaluated at call time against the editor /
     * page actually bound right now.
     *
     * A read-only surface is not merely non-interactive: the agent's document
     * tools drive the editor programmatically, which still writes the shared
     * Y.Doc — and an online collaborator host would persist those edits. A
     * read-only viewer (a READ collaboration invitation, a read-only page) must
     * therefore have its mutating calls refused here. Read-only tools are
     * unaffected, so the agent can still read/summarize the page.
     *
     * Absent → no veto (existing hosts stay unchanged).
     *
     * `owner` is the delegated child this call belongs to (null for the run
     * itself). A host that retargets children MUST evaluate the child's own
     * page: vetoing on the parent's target let a child write a read-only page,
     * and vetoing on it could also refuse a child whose own page is editable.
     */
    canMutate?: (owner?: string | null) => boolean
    /**
     * Per-call execution deadlines. A frontend tool that never settles leaves the
     * run parked forever ("Working…") with no server event; a deadline turns it
     * into a tool error the model can react to. Omitted → the defaults above.
     */
    executionTimeoutMs?: { mutating?: number; readOnly?: number }
    /** Document a call acts on, or null when nothing has to be serialized. */
    resolveDocumentId?: (owner: string | null) => string | null
    /** Execution notifications for the UI. */
    onExecution?: OnToolExecution
    /**
     * Host edit-target binding resolver. Injected into every tool execution
     * context so tools do not read the global registry themselves.
     */
    getSessionBinding?: () => SessionPageBinding | null
    /**
     * Whether this run can execute a tool right now (surface scope + live state).
     * Tools that discover capabilities on the model's behalf need it to answer for
     * the asking run rather than for the whole client.
     */
    isToolAvailable?: (name: string) => boolean
    /**
     * LIVE skill allow-list of this run (a custom agent's selection), or null for
     * every skill in the catalog. A getter, like the binding: switching agents
     * mid-conversation must take effect on the next call without rebuilding the
     * executor. Handed to `load_skill` so discovery cannot bypass it.
     */
    getAllowedSkills?: () => readonly string[] | null | undefined
    /**
     * Hard tool allow-list for THIS run (a custom agent's manual configuration),
     * read live so switching agents mid-conversation takes effect immediately.
     * Absent = every registered tool.
     *
     * The catalog is what the model is normally offered, but a transcript may
     * still contain a tool name from before the switch (or a delegated child may
     * ask for one), so execution itself has to refuse what the user switched off.
     */
    isToolAllowed?: (name: string) => boolean
    /**
     * Session-level shortcut for the prompt-injection host gate. When it
     * returns true, a host-required approval whose `meta.origin` is
     * `'untrusted-content'` is skipped at this layer. Other confirmations go
     * through the shared approval registry, which applies the same session
     * grant; `level: 'block'` declarations always deny.
     */
    autoApproveHostGate?: () => boolean
    /**
     * Conversation this executor's calls belong to. Discovery tools remember what
     * they loaded per conversation, so a skill loaded on one turn stays callable on
     * the next (a new run) instead of having to be loaded again.
     */
    conversationId?: string | null
    /**
     * Human-approval channel. Injected into every execution context so editor
     * tools and plugin tools get the capability from ONE place; the host decides
     * how the decision is surfaced (see `agent/tool-approval.ts` for the host
     * registry). The `callId` scopes the request so concurrent/replayed calls
     * never share an approval.
     *
     * Absent → tools that ask are denied ("no approval channel"), i.e. the
     * safe default rather than silently running an unconfirmed operation.
     */
    requestApproval?: (
        callId: string,
        request: ToolApprovalRequest,
    ) => Promise<ToolApprovalDecision>
}

export class EditorToolExecutor {
    private readonly resolveTools: EditorToolExecutorOptions['resolveTools']
    private readonly needsEditor?: EditorToolExecutorOptions['needsEditor']
    private readonly isReadOnlyTool?: EditorToolExecutorOptions['isReadOnlyTool']
    private readonly canMutate?: EditorToolExecutorOptions['canMutate']
    private readonly executionTimeoutMs?: EditorToolExecutorOptions['executionTimeoutMs']
    private readonly resolveDocumentId?: EditorToolExecutorOptions['resolveDocumentId']
    private readonly onExecution?: OnToolExecution
    private readonly getSessionBinding?: EditorToolExecutorOptions['getSessionBinding']
    private readonly isToolAvailable?: EditorToolExecutorOptions['isToolAvailable']
    private readonly getAllowedSkills?: EditorToolExecutorOptions['getAllowedSkills']
    private readonly isToolAllowed?: EditorToolExecutorOptions['isToolAllowed']
    private readonly autoApproveHostGate?: EditorToolExecutorOptions['autoApproveHostGate']
    private readonly conversationId?: string | null
    private readonly requestApproval?: EditorToolExecutorOptions['requestApproval']
    /** Idempotency cache: callId → result (replays/reconnects reuse it). */
    private readonly cache = new Map<string, ToolExecutionResult>()
    /** In-flight calls share one promise so rerenders cannot repeat side effects. */
    private readonly inFlight = new Map<string, Promise<ToolExecutionResult>>()

    constructor(options: EditorToolExecutorOptions) {
        this.resolveTools = options.resolveTools
        this.needsEditor = options.needsEditor
        this.isReadOnlyTool = options.isReadOnlyTool
        this.canMutate = options.canMutate
        this.executionTimeoutMs = options.executionTimeoutMs
        this.resolveDocumentId = options.resolveDocumentId
        this.onExecution = options.onExecution
        this.getSessionBinding = options.getSessionBinding
        this.isToolAvailable = options.isToolAvailable
        this.getAllowedSkills = options.getAllowedSkills
        this.isToolAllowed = options.isToolAllowed
        this.autoApproveHostGate = options.autoApproveHostGate
        this.conversationId = options.conversationId
        this.requestApproval = options.requestApproval
    }

    /** Execute a frontend tool call; cached/in-flight results are shared by callId. */
    async execute(
        callId: string,
        toolName: string,
        args: Record<string, any>,
        owner?: string | null,
        /**
         * Host-required approval for this call (prompt-injection gate). When
         * present the executor asks through the same fail-closed approval
         * channel a self-approving tool uses, BEFORE any tool code runs.
         */
        requiredApproval?: ToolApprovalRequest,
    ): Promise<ToolExecutionResult> {
        const cached = this.cache.get(callId)
        if (cached) {
            return cached
        }
        const running = this.inFlight.get(callId)
        if (running) {
            return running
        }
        const execution = this.executeOnce(callId, toolName, args, owner ?? null, requiredApproval)
            .finally(() => this.inFlight.delete(callId))
        this.inFlight.set(callId, execution)
        return execution
    }

    private async executeOnce(
        callId: string,
        toolName: string,
        args: Record<string, any>,
        owner: string | null,
        requiredApproval?: ToolApprovalRequest,
    ): Promise<ToolExecutionResult> {
        const started = Date.now()
        this.onExecution?.({
            toolName,
            args,
            status: 'start',
            timestamp: started,
            callId,
        })

        let outcome: ToolExecutionResult
        // Diagnostics for the "agent hangs while editing" class: a tool that never
        // settles leaves the run parked with no server event, which looks exactly
        // like a transport stall. Name the tool that is actually stuck so the
        // next reproduction is attributable instead of guessed at.
        const startedAt = Date.now()
        let slowDocumentId: string | null = null
        const slowTimer = setTimeout(() => {
            console.warn('[agent] tool still running after 8s', {
                tool: toolName,
                owner: owner ?? null,
                callId,
                documentId: slowDocumentId,
                elapsedMs: Date.now() - startedAt,
            })
        }, 8000)
        try {
            // Read-only classification is decided before resolving tools: the host
            // needs it to know whether the owner is about to *write* (and must
            // therefore fork a private document) or only read the live page.
            const mutating = this.isReadOnlyTool ? !this.isReadOnlyTool(toolName) : true
            // Host-imposed confirmation comes first and is fail-closed: a run
            // that has observed untrusted content must not reach the tool
            // unless a human approved this exact call. `askForApproval` also
            // resolves through the durable approval registry, so a reload can
            // restore the same card/decision.
            let approvalDeniedReason: string | undefined
            const autoApproved = requiredApproval?.meta?.origin === 'untrusted-content'
                && this.autoApproveHostGate?.() === true
            if (requiredApproval && !autoApproved) {
                const decision = await this.askForApproval(callId, requiredApproval)
                if (decision.allowed !== true) {
                    approvalDeniedReason = (decision as { reason?: string }).reason || '用户未批准该操作'
                }
            }
            if (approvalDeniedReason) {
                outcome = {
                    ok: false,
                    error: 'HOST_APPROVAL_DENIED: ' + approvalDeniedReason
                        + '。当前运行已读取不可信内容，该操作需要用户确认；不要自动重试，先向用户说明需要做什么。',
                }
            } else if (mutating && this.canMutate && !this.canMutate(owner)) {
                // The bound surface is read-only (READ collaboration invitation,
                // read-only page). Refuse before resolving/executing: letting the
                // tool mutate the editor locally would write the shared Y.Doc and
                // an online host would persist it. Reads are still allowed.
                outcome = {
                    ok: false,
                    error: '当前页面为只读，无法执行修改操作（只读协作邀请或只读页面）。如需编辑，请让邀请人授予编辑权限后重新进入。',
                }
            } else {
            // Resolving tools may acquire an editor for the target page. That
            // path had no deadline of its own: a stuck off-screen flush or a
            // room that never synced left the call pending forever, so the
            // model saw neither a result nor the 90s/180s tool deadline. Bound
            // it here, before the tool-level deadline starts.
            const resolvedTools = this.resolveTools(owner, {
                mutating,
                // Unknown tools stay editor-bound (conservative): acquiring
                // the target is how we avoid running a document tool against
                // the wrong page, and the resolver reports a missing target
                // clearly.
                requiresEditor: this.needsEditor ? this.needsEditor(toolName) : true,
                toolName,
            })
            // Keep the synchronous path synchronous: adding a Promise.race
            // there changes microtask timing that the single-flight contract
            // (two calls in the same tick) depends on.
            let tools: ToolsRecord
            if (resolvedTools && typeof (resolvedTools as Promise<ToolsRecord>).then === 'function') {
                let resolveTimer: ReturnType<typeof setTimeout> | undefined
                tools = await Promise.race([
                    resolvedTools as Promise<ToolsRecord>,
                    new Promise<never>((_, reject) => {
                        resolveTimer = setTimeout(() => reject(new Error(
                            `编辑目标准备超时（15s）：${toolName} 需要的页面编辑器尚未就绪。`
                            + '页面可能仍在打开或同步；不要用相同参数立即重试，'
                            + '先确认页面可正常打开，或告知用户该操作暂时不可用。'
                        )), 15_000)
                    }),
                ]).finally(() => {
                    if (resolveTimer) clearTimeout(resolveTimer)
                })
            } else {
                tools = resolvedTools as ToolsRecord
            }
            // The backend routes names loosely (a namespaced plugin tool may
            // arrive by its bare local name, or with an invented namespace), so
            // resolve the same way before declaring the tool unavailable.
            const name = resolveToolName(toolName, tools) ?? toolName
            const definition: ToolDefinition | undefined = tools[name]
            if (this.isToolAllowed && !this.isToolAllowed(name) && !this.isToolAllowed(toolName)) {
                // The selected custom agent does not grant this tool. The catalog
                // no longer advertises it, but the transcript may: refuse with the
                // reason instead of quietly running it.
                outcome = {
                    ok: false,
                    error: `工具 ${name} 没有被当前 Agent 启用（自定义能力配置只允许已勾选的技能/工具），不能调用。`,
                }
            } else if (!definition || typeof definition.execute !== 'function') {
                // The model invented a name (usually a made-up namespace prefix
                // plus a semantic suffix). Name the closest real tools so the
                // next call lands, instead of letting it guess another prefix.
                outcome = { ok: false, error: unknownToolError(toolName, tools) }
            } else {
                // Mutating calls take the document's write lease so two agents
                // bound to the same document cannot interleave (lost updates).
                const run = () => definition.execute(args, callId, {
                    owner,
                    conversationId: this.conversationId ?? null,
                    sessionBinding: this.getSessionBinding?.() ?? null,
                    isToolAvailable: this.isToolAvailable,
                    allowedSkills: this.getAllowedSkills?.() ?? undefined,
                    requestApproval: (request: ToolApprovalRequest) =>
                        this.askForApproval(callId, request),
                })
                const documentId = mutating ? (this.resolveDocumentId?.(owner) ?? null) : null
                slowDocumentId = documentId
                const work = documentId
                    ? withDocumentWrite(documentId, run, { label: name })
                    : run()
                // A tool waiting on a person has no deadline. Timing it out does
                // not "unstick" the run — it answers the question on the user's
                // behalf with an error, and the model then continues without the
                // choice/form it explicitly asked for. The tool owns any wait
                // budget it wants (dynamic forms do); the executor does not.
                const deadline = definition.waitsForUser === true
                    ? 0
                    : mutating
                        ? (this.executionTimeoutMs?.mutating ?? DEFAULT_MUTATING_TOOL_TIMEOUT_MS)
                        : (this.executionTimeoutMs?.readOnly ?? DEFAULT_READ_TOOL_TIMEOUT_MS)
                const result = deadline > 0
                    ? await raceToolDeadline(work, deadline, name, {
                        tool: toolName,
                        callId,
                        owner,
                        mutating,
                        documentId,
                    })
                    : await work
                // Tools that report failure in-band (e.g. `{ error: '…' }`)
                // must not be recorded as success: the model and the grounding
                // ledger otherwise treat a broken bridge as a completed step.
                const inBandError = result && typeof result === 'object'
                    ? (result as { error?: unknown }).error
                    : undefined
                if (typeof inBandError === 'string' && inBandError.length > 0) {
                    outcome = { ok: false, error: inBandError }
                } else {
                    outcome = { ok: true, result }
                }
            }
            }
        } catch (error: any) {
            outcome = { ok: false, error: error?.message ?? String(error) }
        }

        clearTimeout(slowTimer)
        const elapsedMs = Date.now() - startedAt
        if (elapsedMs >= 2000) {
            console.warn('[agent] slow tool', {
                tool: toolName,
                owner: owner ?? null,
                callId,
                elapsedMs,
                ok: outcome.ok,
            })
        }
        outcome = ensureSerializableToolResult(outcome)
        this.cache.set(callId, outcome)
        this.onExecution?.({
            toolName,
            args,
            status: outcome.ok ? 'success' : 'error',
            // Redacted for the UI tape; the full result rides the resume payload.
            result: redactAgentImagesForDisplay(outcome.result),
            error: outcome.error,
            timestamp: Date.now(),
            duration: Date.now() - started,
            callId,
        })
        return outcome
    }

    /**
     * Resolve one approval request for a call. Fails CLOSED: a missing channel
     * or a throwing channel both become a denial, so a tool can never proceed
     * unconfirmed by accident.
     */
    private async askForApproval(
        callId: string,
        request: ToolApprovalRequest,
    ): Promise<ToolApprovalDecision> {
        if (!this.requestApproval) {
            return { allowed: false, reason: '当前环境不支持人工审批，已拒绝该操作' }
        }
        try {
            return await this.requestApproval(callId, request)
        } catch (error: any) {
            return {
                allowed: false,
                reason: '审批通道失败，已拒绝该操作: ' + (error?.message ?? String(error)),
            }
        }
    }

    /** Drop cached results (a new run with fresh call ids is safe to reset). */
    clearCache(): void {
        this.cache.clear()
    }
}
