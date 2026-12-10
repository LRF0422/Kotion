import type { Editor, Node } from "@tiptap/core"
import type { SessionPageBinding } from "./session-page-binding"

// ============ Configuration Constants ============
export const MAX_CHUNK_SIZE = 2000
export const MAX_NODES_PER_READ = 50
export const CONTEXT_WINDOW = 500

// ============ Block Types ============
export interface BlockInfo {
    pos: number
    size: number
    contentStart: number
    contentEnd: number
    type: string
    /** Truncated preview text (<= 80 chars) for display/serialization */
    text: string
    /** Full text content of the block, used for accurate text-based matching */
    fullText?: string
    level?: number
}

// ============ Node Types ============
export interface NodeInfo {
    from: number
    to: number
    position: number
    type: string
    attrs: Record<string, any>
    marks: any
    textContent?: string
    nodeSize: number
    textStartPos?: number
    textEndPos?: number
    blockId?: string
}

// ============ Document Structure ============
export interface DocumentStructure {
    totalSize: number
    headings: Array<{
        level: number
        text: string
        pos: number
        textInsertPos: number
    }>
    /**
     * The page title (the leading `title` container), reported once and never
     * as an ordinary block. Change it with `updateTitle`; block-addressed tools
     * refuse to edit it.
     */
    title?: {
        /** Stable block id of the title container (may be absent on legacy docs) */
        blockId?: string
        text: string
    }
    blocks: Array<{
        type: string
        pos: number
        size: number
        textInsertPos?: number
        /** Stable block id — survives edits, preferred for addressing blocks */
        blockId?: string
        /** Truncated text preview (<= 60 chars) so the agent can identify blocks without extra reads */
        textPreview?: string
        /** Nesting depth: 1 = top-level block, 2+ = nested inside a container */
        depth?: number
        /** Heading level (only present for heading blocks) */
        level?: number
        /** Set on the pinned page-title container; edit it with `updateTitle` only */
        role?: 'title'
    }>
}

// ============ Tool Execution Types ============
export interface ToolExecutionEvent {
    toolName: string
    args: any
    status: 'start' | 'success' | 'error'
    result?: any
    error?: string
    timestamp: number
    duration?: number
    /**
     * Stable tool-call id from the LLM/backend (toolCallId). Lets consumers
     * correlate start/end events even when the same tool runs concurrently.
     */
    callId?: string
}

export type OnToolExecution = (event: ToolExecutionEvent) => void

// ============ User Choice Types ============
export interface UserChoiceOption {
    id: string
    label: string
    description?: string
}

export interface UserChoiceRequest {
    id: string
    question: string
    options: UserChoiceOption[]
    allowCustomInput?: boolean
    timestamp: number
}

export type OnUserChoiceRequest = (request: UserChoiceRequest) => Promise<string>

// ============ Tool Definition Type ============
// Make ToolDefinition more flexible to accommodate various AI tool types
export interface ToolDefinition {
    description: string
    inputSchema: any  // Using any to avoid conflicts with AI library's schema types
    /**
     * Execute the tool. The optional second argument is the stable tool-call
     * id assigned by the backend — executors that surface {@link OnToolExecution}
     * events should include it so start/end events correlate even when the
     * same tool runs concurrently. The third argument carries the owning agent
     * (see {@link ToolExecutionContext}).
     */
    execute: (args: any, callId?: string, context?: ToolExecutionContext) => Promise<any>
    /**
     * This tool blocks on a HUMAN and must never hit an execution deadline.
     *
     * A deadline here is the host deciding for the user: `askUserChoice` used to
     * be killed after 90s/180s, the tool returned "超时", and the model went on
     * to answer/act without the choice it had just asked for. Tools that park on
     * a person (choice cards, dynamic forms) set this; their own wait budget —
     * if they have one — is their business, not the executor's.
     */
    waitsForUser?: boolean
    // Allow additional properties that might be required by AI library
    [key: string]: any
}

// ============ Tool Approval Types ============

/**
 * A tool's request for explicit human confirmation before it runs.
 *
 * This is the ONLY approval contract a tool sees: whether the confirmation is
 * rendered as the host's generic card, a plugin's custom card, or not at all
 * (no approval channel) is the host's business. The executor injects
 * {@link ToolExecutionContext.requestApproval} on every call, so a tool encodes
 * "this operation is reversible?" next to the operation itself instead of
 * knowing how the surface asks.
 *
 * Tools should still self-reject when approval is impossible:
 *  - `level: 'block'` means the tool must refuse on its own (the request is a
 *    declaration, not something the user can approve); the host denies it
 *    immediately as a defensive default.
 *  - when `requestApproval` is absent, the host has no channel — the executor
 *    resolves with a denial, so the tool must handle that like a user refusal.
 */
export interface ToolApprovalRequest {
    /** Card title, e.g. "执行 shell 命令" */
    title: string
    /** Body: the command, the risk explanation — the thing being approved. */
    message: string
    /** Short risk reasons rendered as a list, e.g. ["会修改 3 个文件"]. */
    reasons?: string[]
    /**
     * `confirm` (default) asks the user; `block` declares the operation as
     * non-approvable — the tool itself must reject instead of relying on a card.
     */
    level?: 'confirm' | 'block'
    /** Structured, small, already-sanitized payload for custom renderers. */
    meta?: Record<string, unknown>
    /**
     * Renderer key for a plugin-defined approval card. The host falls back to
     * its generic card when nothing is registered for this kind.
     */
    kind?: string
    /** Auto-deny after this long; defaults to 5 minutes. */
    timeoutMs?: number
}

/** The user's answer to a {@link ToolApprovalRequest}. */
export type ToolApprovalDecision =
    | { allowed: true; note?: string }
    | { allowed: false; reason?: string }

/**
 * Who a tool call belongs to. `owner` is the delegated sub-run id when a child
 * agent issued the call, and null/undefined for the main agent of the run.
 * Tools that act on a per-agent target (e.g. `editPage`) must use it instead of
 * assuming the conversation-wide target.
 */
export interface ToolExecutionContext {
    owner?: string | null
    /**
     * The conversation this call belongs to, when the surface has one. Discovery
     * tools use it to remember what they loaded for the SESSION: a skill loaded on
     * one turn stays callable on the next, which is a new run (see
     * `skills/loaded-skill-cache`).
     */
    conversationId?: string | null
    /**
     * Host edit-target binding for this call. Injected by the executor so tools
     * do not have to read the module-level registry; tools fall back to the
     * global for callers that predate the injection.
     */
    sessionBinding?: SessionPageBinding | null
    /**
     * Whether the CALLING run can execute a tool right now — the surface's scope
     * plus its live state. Capability-discovery tools answer for the asking run
     * with it: a workbench run without a document is not offered document tools it
     * could not execute, and one that just acquired a document sees what appeared.
     */
    isToolAvailable?: (name: string) => boolean
    /**
     * Skill names THIS run may load, when the active custom agent configured an
     * explicit skill list. Absent (the norm) means every skill in the catalog is
     * loadable. `load_skill` enforces it: a per-agent restriction that discovery
     * could bypass would not be a restriction at all.
     */
    allowedSkills?: readonly string[] | null
    /**
     * Ask the user to confirm THIS call. Injected by the executor on every
     * execution, so tools never talk to an approval channel directly (there is
     * exactly one execution point — see `agent/tool-executor.ts`).
     *
     * Resolves with the decision and never rejects. Absent means the host has
     * no approval channel: the executor answers with a denial, so the tool must
     * fail closed exactly as it would for a user refusal.
     */
    requestApproval?: (req: ToolApprovalRequest) => Promise<ToolApprovalDecision>
}

export type ToolsRecord = Record<string, ToolDefinition>

// ============ Tool Context ============
export interface ToolContext {
    editor: Editor
    onUserChoiceRequest?: OnUserChoiceRequest
}

// ============ Tool Discovery Types ============
export type ToolCategory =
    | 'document-read'      // 文档读取
    | 'document-write'     // 文档写入
    | 'document-delete'    // 文档删除
    | 'document-structure' // 文档结构操作
    | 'layout'             // 布局操作
    | 'interaction'        // 用户交互
    | 'web'                // 网络操作
    | 'page'               // 页面级操作（跨页面）
    | 'plugin'             // 插件工具
    | 'discovery'          // 发现工具

export interface ToolMetadata {
    name: string
    category: ToolCategory
    description: string
    priority: number      // 1-10, 越高越重要
    tags: string[]
    loaded: boolean
    source: 'builtin' | 'plugin'
    pluginName?: string   // 来源插件名称
    /**
     * @deprecated The deferred channel was cancelled: a tool withheld from the
     * model's tool list is a tool the model does not call. Every executable tool
     * is now advertised with its schema, regardless of this flag.
     */
    deferred?: boolean
    /**
     * Which run scopes may offer this tool. Absent means document-scoped (it needs
     * a live editor). `any` marks a protocol-level tool — e.g. the discovery tool —
     * that has to survive scope filtering on every surface, because a surface that
     * drops it has no way left to reach anything.
     */
    scope?: 'any' | 'page' | 'workspace'
    /**
     * Whether executing this tool requires a live editor. Explicit for plugin
     * tools (carried down from their declared contribution scope); absent for
     * built-ins, where it follows {@link scope} (absent/document-scoped → needs
     * one). The chat's frontend-tool gate reads it so an editor-independent tool
     * (file / studio / host tools) is never blocked behind an editor that is not
     * ready — which used to freeze the whole batch until the server's tool
     * timeout.
     */
    requiresEditor?: boolean
}

export interface CategoryInfo {
    category: ToolCategory
    description: string
    toolCount: number
    loadedCount: number
}

// ============ Skill Types ============
export interface Skill {
    name: string
    description: string
    requiredTools: string[]      // 必需工具
    optionalTools?: string[]     // 可选工具
    systemPromptFragment?: string // 专用 System Prompt 片段
    tags?: string[]
    domain?: string
    source: 'builtin' | 'plugin'
    pluginName?: string
}

export interface SkillActivationResult {
    success: boolean
    skillName: string
    loadedTools: string[]
    failedTools: string[]
    message: string
}

// ============ Provider Types ============
export type ReloadCallback = () => void

export interface ToolProviderState {
    version: number
    loadedTools: string[]
    categories: CategoryInfo[]
}

// ============ Chat Mode / Model Params ============

/** Chat mode: "ask" = Q&A only (read-only), "agent" = can operate the page. */
export type ChatMode = 'ask' | 'agent'

/**
 * User-tunable model parameters that ride along with every chat request.
 * Fields are all optional — an unset value falls back to the backend default.
 */
export type ChatModelParams = {
    /** Sampling temperature (typical range 0.0 – 2.0). */
    temperature?: number
    /** Cap on the response length in tokens. */
    maxTokens?: number
}
