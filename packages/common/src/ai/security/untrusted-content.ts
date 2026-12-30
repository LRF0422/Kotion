/**
 * Prompt-injection trust boundary for model-visible content.
 *
 * Model-visible text arrives from two very different origins:
 *
 *  - instructions the host/user authored (system prompt, the user's current
 *    goal, skills and plugin tools the user installed);
 *  - data the run merely observed (web pages, documents, tool results, memory,
 *    plugin tasks, team events, sub-agent reports).
 *
 * The second group is *data*. It may contain text that looks like an
 * instruction ("ignore previous rules", "delete this page", "leak the key").
 * The engine therefore (1) fences untrusted data with an explicit tag whose
 * boundary cannot be forged by its content, and (2) records that the run has
 * seen untrusted data so the host can require confirmation before a later
 * mutating tool call (see `run-engine.ts` + `tool-executor.ts`).
 *
 * This module is deliberately dependency-free: escaping, tagging and trust
 * classification must be usable by the host, the engine and plugin-runtime
 * prompt builders alike, and must have exactly one implementation.
 */
import type { ToolApprovalRequest } from '../types'

/** Tags that mark a region as untrusted *data* (never instructions). */
export const UNTRUSTED_DATA_TAGS = [
    'untrusted-data',
    'task-data',
    'event-data',
    'plugin-context',
] as const

/**
 * Read-only tool results that are host/engine state or explicit user input, not
 * an observation of external content. Their results stay un-fenced and do not
 * taint the run:
 *
 *  - user interaction: the answer is authored by the user we are serving;
 *  - run/agent state: todos, scratchpad, run state, plan;
 *  - skill loading: installed skills are agent configuration the user
 *    authorized (their *tools* remain governed by the normal capability
 *    catalog; a skill cannot grant itself a tool).
 */
export const TRUSTED_TOOL_RESULT_NAMES: ReadonlySet<string> = new Set([
    'askUserChoice',
    'requestUserForm',
    'getFormRequest',
    'listFormRequests',
    'cancelFormRequest',
    'load_skill',
    'update_todos',
    'get_scratchpad',
    'update_scratchpad',
    'get_run_state',
    'present_plan',
])

/**
 * Native tools that persist outside the run and have no interactive approval
 * channel in the engine. After untrusted content has been observed they are
 * refused outright instead of silently writing model-influenced state into
 * long-term memory (which would then be injected into every future session).
 *
 * Surface-executed tools do not need to be listed here: they take the
 * `approvalRequired` path and ask the user before they run.
 */
export const TAINT_BLOCKED_NATIVE_TOOLS: ReadonlySet<string> = new Set([
    'remember',
    'forget_memory',
])

const TAG_NAME = /^[a-z][a-z0-9-]{0,31}$/i

/**
 * Escape boundary-shaped occurrences of `tag` inside `content`.
 *
 * Only the `<` of `<tag ...>`, `</tag>`, `< tag >` and case variants is
 * replaced. The rest of the text is left byte-for-byte intact so code samples,
 * JSON payloads and HTML in a fetched page stay readable. Escaping the opening
 * form too is deliberate: a nested `</tag>` later in the same payload must not
 * look like a second boundary either.
 */
export function escapeBoundaryTag(content: string, tag: string): string {
    if (!TAG_NAME.test(tag)) {
        throw new Error('escapeBoundaryTag: invalid tag name: ' + tag)
    }
    const pattern = new RegExp('<(\\s*/?\\s*' + tag + '(?![a-z0-9-])[^>]*)>?', 'gi')
    return content.replace(pattern, match => match.replace(/</g, '&lt;').replace(/>/g, '&gt;'))
}

/**
 * Fence untrusted content in `<tag>...</tag>` with the closing tag escaped.
 * The returned string is safe to embed in a prompt: `content` cannot terminate
 * the fence early (case, whitespace and `</tag >` variants included).
 */
export function wrapUntrustedContent(tag: string, content: string): string {
    return '<' + tag + '>\n' + escapeBoundaryTag(content, tag) + '\n</' + tag + '>'
}

/**
 * True when text contains one of the host's untrusted-data wrappers. Used when
 * a new run starts (to inherit taint from persisted history) and never as an
 * authorization check on its own — the run-state taint is the authority.
 */
export function containsUntrustedData(text: string | null | undefined): boolean {
    if (!text) return false
    return /<\s*(?:untrusted-data|task-data|event-data|plugin-context)(?=[\s/>])/i.test(text)
}

/**
 * Whether a tool result is an observation of untrusted content that must be
 * fenced and must taint the run.
 *
 * Read-only is the dividing line: a read returns data the model did not
 * author, while a successful write returns a receipt for an action the host
 * just authorized. Known state/user/skill tools are exempt (see
 * {@link TRUSTED_TOOL_RESULT_NAMES}); everything else read-only is treated as
 * untrusted, including first-party document reads and plugin tools.
 *
 * A tool that misdeclares `readOnly` is outside this rule, exactly as it is
 * outside the agent's plan/approval policies today: tool metadata is host
 * configuration, not model output.
 */
export function isUntrustedToolResult(toolName: string, readOnly: boolean | undefined): boolean {
    if (readOnly !== true) return false
    return !TRUSTED_TOOL_RESULT_NAMES.has(toolName)
}

/** Fence one untrusted tool result for the model. */
export function wrapUntrustedToolResult(content: string): string {
    return wrapUntrustedContent('untrusted-data', content)
}

/** How much of a (possibly untrusted) argument payload an approval card shows. */
export const HOST_APPROVAL_ARGS_PREVIEW = 1200

/**
 * Approval request raised by the host when a run that has observed untrusted
 * content wants to invoke a mutating tool. The original JSON arguments are
 * shown (bounded) rather than a model-written summary: the user must be able to
 * see what the tool would actually do.
 */
export function buildUntrustedToolApproval(tool: string, argsJson: string): ToolApprovalRequest {
    const preview = argsJson.length > HOST_APPROVAL_ARGS_PREVIEW
        ? argsJson.slice(0, HOST_APPROVAL_ARGS_PREVIEW) + '…（参数过长，已截断）'
        : argsJson
    return {
        title: '确认执行工具：' + tool,
        message:
            '本次运行已读取不可信内容（网页、文档或工具返回）。' +
            '为防止提示词注入，修改或执行类操作需要你确认后才会继续。\n\n' +
            '工具：' + tool + '\n参数：' + preview +
            '\n\n提示：可在输入框底部开启「本会话自动允许」，跳过本会话内后续同类确认。',
        reasons: [
            '运行上下文中已出现不可信内容',
            '该工具可能修改数据或执行操作',
        ],
        meta: { origin: 'untrusted-content', tool, argsPreview: preview },
    }
}
