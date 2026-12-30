/**
 * Localize a tool approval request for display.
 *
 * Tool-owned approvals carry whatever prose the tool wrote (usually already
 * user-facing). The generic untrusted-content host gate is generated in the
 * locale-agnostic engine, so it carries stable i18n keys in `meta` and a
 * Chinese fallback in its title/message. Surfaces call this helper with their
 * translation function before rendering the card; the stored request/ledger
 * stays language-neutral and can be re-rendered in another locale.
 */
import type { ToolApprovalRequest } from '../types'

/** Minimal translator shape of `useTranslation().t`. */
export type ApprovalTranslate = (key: string, options?: Record<string, unknown>) => string

interface HostGateMeta {
    origin?: unknown
    tool?: unknown
    argsPreview?: unknown
}

export function localizeToolApprovalRequest(
    request: ToolApprovalRequest,
    t: ApprovalTranslate,
): ToolApprovalRequest {
    const meta = request.meta as HostGateMeta | undefined
    if (meta?.origin !== 'untrusted-content' || typeof meta.tool !== 'string') return request
    const tool = meta.tool
    const args = typeof meta.argsPreview === 'string' ? meta.argsPreview : ''
    return {
        ...request,
        title: t('ai.chat.hostApproval.title', { tool, defaultValue: '确认执行工具：{{tool}}' }),
        message: [
            t('ai.chat.hostApproval.body', {
                defaultValue:
                    '本次运行已读取不可信内容（网页、文档或工具返回）。' +
                    '为防止提示词注入，修改或执行类操作需要你确认后才会继续。',
            }),
            '',
            t('ai.chat.hostApproval.toolLabel', { tool, defaultValue: '工具：{{tool}}' }),
            t('ai.chat.hostApproval.argsLabel', { args, defaultValue: '参数：{{args}}' }),
            '',
            t('ai.chat.hostApproval.hint', {
                defaultValue: '提示：可在输入框底部开启「本会话自动允许」，跳过本会话内后续同类确认。',
            }),
        ].join('\n'),
        reasons: [
            t('ai.chat.hostApproval.reasonUntrusted', {
                defaultValue: '运行上下文中已出现不可信内容',
            }),
            t('ai.chat.hostApproval.reasonMutating', {
                defaultValue: '该工具可能修改数据或执行操作',
            }),
        ],
    }
}
