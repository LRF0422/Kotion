import type { Editor } from "@kn/editor"
import { z } from "@kn/ui"
import type { ToolsRecord, ToolExecutionContext, SessionPageBinding, AgentArtifact, SpacePageService } from "@kn/common"
import {
    getPageNavigationBridge,
    getSessionPageBinding,
    isSamePage,
    resolveAgentPageTarget,
    resolveService,
} from "@kn/common"
import { discoverBlocks, findBlockByText, runWithAITransactionMeta } from "@kn/common"
import {
    flattenPageTree,
    formatPageTree,
    resolveCreatePlacement,
    toPageId,
    type CreatePosition,
} from "./page-tree"
import { applyDocumentTitle, asTitleEditor, titleBoundary } from "./document-title"

const BRIDGE_MISSING = '页面服务不可用（当前可能不在页面编辑器中）'

/** Bound a page-side await so a stuck bridge can never eat the tool's whole
 * 180s budget. The underlying work is still expected to settle on its own
 * (the off-screen session manager bounds acquisition); this only turns a
 * silent hang into a precise, actionable error. */
const withDeadline = <T>(work: Promise<T>, ms: number, message: string): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), ms)
    })
    return Promise.race([work, deadline]).finally(() => {
        if (timer) clearTimeout(timer)
    })
}

/**
 * Deadline for retargeting the off-screen editor. Must stay ABOVE the
 * acquisition layer's own worst case (two 15s readiness waits plus the retry
 * backoff, ~30.25s): at 30s this deadline fired first and replaced the host's
 * real reason with a generic "still loading" guess.
 */
const EDIT_TARGET_DEADLINE_MS = 35_000

/**
 * Map a successful `createSpace` result to a renderable artifact.
 *
 * Declared here rather than in workspace-tools (where the page mapper lives) on
 * purpose: workspace-tools imports `createPageTools` from this module, so
 * importing a mapper back from it would make the two files cyclic. The workspace
 * registration picks this up through the shared tool record, exactly like
 * `createPage` does.
 */
export function spaceArtifactFromResult(result: unknown): AgentArtifact | null {
    const value = (result ?? {}) as {
        success?: boolean
        spaceId?: unknown
        name?: unknown
        type?: unknown
    }
    if (value.success === false) return null
    const id = value.spaceId === undefined || value.spaceId === null ? '' : String(value.spaceId)
    // No id means the space was created but cannot be addressed (older backend,
    // ambiguous name). Offering an artifact we cannot open would be a dead card.
    if (!id) return null
    return {
        kind: 'space',
        id,
        title: typeof value.name === 'string' ? value.name : undefined,
        data: { type: typeof value.type === 'string' ? value.type : undefined },
    }
}

/** The page the agent is working on: the off-screen edit target wins over the open page. */
interface ActivePageContext {
    pageId?: string
    spaceId?: string
    title?: string
    parentId?: string
}

/**
 * The page the agent is working on: the edit target wins over the open page.
 * When the caller passes its editor, the target is resolved for *that* agent —
 * a delegated child bound to its own page must not see the parent's target.
 */
const resolveActivePage = (
    targetEditor?: Editor | null,
    binding?: SessionPageBinding | null,
): ActivePageContext => {
    const current = getPageNavigationBridge()?.getCurrentPage()
    const openPage: ActivePageContext = {
        pageId: current?.pageId === undefined ? undefined : String(current.pageId),
        spaceId: current?.spaceId === undefined ? undefined : String(current.spaceId),
        title: current?.title,
        parentId: current?.parentId === undefined || current.parentId === null
            ? undefined
            : String(current.parentId),
    }
    const resolvedBinding = binding ?? getSessionPageBinding()
    const bound = (targetEditor ? resolvedBinding?.getPageForEditor?.(targetEditor) : null)
        ?? resolvedBinding?.getBoundPage()
    if (bound?.pageId) {
        return {
            pageId: toPageId(bound.pageId) ?? openPage.pageId,
            // The edit target may be built from a partial record (e.g. a
            // just-created page without a space): fall back to the open page's
            // space so tree operations still resolve the right space.
            spaceId: bound.spaceId ?? openPage.spaceId,
            title: bound.title ?? openPage.title,
            parentId: openPage.parentId,
        }
    }
    return openPage
}

const readMetadata = async (pageId: string) => {
    // One model for both authorities: a normal page resolves through the
    // tenant-scoped service, an invited collaboration page through its
    // invitation capability. The visible page's context is already published,
    // so use it as a synchronous fast path — an editPage call against the page
    // the user has open must not depend on an extra metadata round-trip.
    const current = getPageNavigationBridge()?.getCurrentPage()
    if (current?.pageId != null && String(current.pageId) === String(pageId)) {
        return {
            id: current.pageId,
            spaceId: current.spaceId,
            parentId: current.parentId,
            title: current.title ?? '',
            // The page surface publishes its declared page type, so a target
            // that has no document body is known synchronously. Without this
            // the "page the user has open" fast path looked like a plain
            // document and editPage failed late with a generic message.
            pageType: current.pageType,
        } as Awaited<ReturnType<SpacePageService['pages']['getPageMetadata']>>
    }
    const target = resolveAgentPageTarget(pageId)
    if (target) {
        const metadata = await target.loadMetadata()
        return {
            id: metadata.id,
            spaceId: metadata.spaceId,
            parentId: metadata.parentId,
            title: metadata.title,
            pageType: metadata.pageType,
        } as Awaited<ReturnType<SpacePageService['pages']['getPageMetadata']>>
    }
    return resolveService('spacePageService').pages.getPageMetadata(pageId)
}

/** Insert a [[page]] link into a specific editor instance. */
const insertPageLinkInto = async (
    editorInstance: Editor | null | undefined,
    pageId: string,
    title: string,
    nearText?: string,
): Promise<{ success: boolean; insertPos?: number; anchor?: string; error?: string }> => {
    if (!editorInstance) return { success: false, error: '没有可用的编辑器' }
    if (!editorInstance.schema.nodes.pageLinkNode) {
        return { success: false, error: '当前编辑器不支持页面链接（pageLinkNode 扩展未加载）' }
    }
    let insertPos = editorInstance.state.doc.content.size
    let anchor = '文档末尾'
    if (nearText) {
        const blocks = discoverBlocks(editorInstance)
        const found = findBlockByText(blocks, nearText)
        if (!found) return { success: false, error: `未找到包含 "${nearText}" 的块` }
        // The title is not a body anchor: an inline link at the title boundary
        // has no textblock to live in (and a link inside the page name is not
        // what "insert a link near this text" means).
        const boundary = titleBoundary(editorInstance.state.doc)
        if (boundary && found.pos < boundary.to) {
            return { success: false, error: `不能在页面标题里插入页面链接，请用正文中的文本定位` }
        }
        insertPos = found.contentEnd
        anchor = `"${found.text}" 所在块的末尾`
    }
    // setPageLink is declared by the block-reference plugin, which core does not
    // depend on — invoke it dynamically. Tag the transaction as AI-origin on the
    // *target* editor: the tool-level wrapper patches only the editor that was
    // active when the tool was built, which is wrong for cross-page inserts.
    return runWithAITransactionMeta(editorInstance, () => {
        const ok = (editorInstance.chain().setTextSelection(insertPos) as any)
            .setPageLink({ pageId: String(pageId), title })
            .scrollIntoView()
            .run()
        return ok ? { success: true, insertPos, anchor } : { success: false, error: '插入页面链接失败' }
    })
}

/**
 * Create page-level tools for the AI agent.
 *
 * These operate ACROSS pages:
 *  - tree reads/mutations (getSpacePageTree / createPage / renamePage / movePage / deletePage)
 *    go through SpacePageService and need no editor at all;
 *  - editPage switches the conversation's off-screen edit target so every
 *    document tool can then edit that page without navigating the user away.
 */
export const createPageTools = (editor: Editor): ToolsRecord => ({
    listSpaces: {
        description: '列出当前用户可访问的空间（知识库），返回 spaceId、名称和是否为当前空间。用于确定要操作的页面树属于哪个空间',
        readOnly: true,
        inputSchema: z.object({
            keyword: z.string().optional().describe("按名称过滤空间，不填则返回全部")
        }),
        execute: async ({ keyword }: { keyword?: string }, _callId?: string, context?: ToolExecutionContext) => {
            try {
                const result = await resolveService('spacePageService').spaces.querySpaces(
                    keyword ? { keyword } : undefined
                )
                const active = resolveActivePage(editor, context?.sessionBinding)
                return {
                    success: true,
                    currentSpaceId: active.spaceId,
                    spaces: result.records.map((space) => ({
                        spaceId: String(space.id),
                        name: space.name,
                        isCurrent: active.spaceId !== undefined && String(space.id) === active.spaceId,
                    })),
                }
            } catch (error) {
                return { error: `列出空间失败: ${error instanceof Error ? error.message : '未知错误'}` }
            }
        }
    },

    /**
     * Create a space (knowledge base). Editor-free and `any`-scoped via
     * `WORKSPACE_PAGE_TOOLS`: it is the entry point for "把这些内容单独归档到一个新空间",
     * which a workbench run (no document yet) must be able to do.
     */
    createSpace: {
        description: '新建一个空间（知识库），可指定名称、描述与类型（SPACE 普通空间 / COLLABORATION 团队协作空间）。用于把内容单独归档成新空间；创建后可用 createPage 指定 spaceId 往里面写页面',
        inputSchema: z.object({
            name: z.string().describe("空间名称（必填，不能为空）"),
            description: z.string().optional().describe("空间描述（可选）"),
            type: z.enum(['SPACE', 'COLLABORATION']).optional().describe("空间类型：SPACE 普通空间（默认）、COLLABORATION 团队协作空间")
        }),
        // The created space reaches the conversation card and the side pane.
        artifactFromResult: spaceArtifactFromResult,
        execute: async ({ name, description, type }: { name: string; description?: string; type?: 'SPACE' | 'COLLABORATION' }) => {
            const trimmedName = typeof name === 'string' ? name.trim() : ''
            if (!trimmedName) return { error: '空间名称不能为空' }
            const spaceType = type ?? 'SPACE'
            try {
                const service = resolveService('spacePageService')
                const created = await service.spaces.createSpace({
                    name: trimmedName,
                    ...(description ? { description } : {}),
                    type: spaceType,
                })

                // `POST /space` answers with the new id, which the service turns
                // back into the record. If an older backend returns no body, fall
                // back to a name lookup and report the id as unknown rather than
                // inventing one.
                let spaceId = created?.id === undefined || created?.id === null
                    ? undefined
                    : String(created.id)
                if (!spaceId) {
                    try {
                        const result = await service.spaces.querySpaces({ keyword: trimmedName })
                        const matches = result.records.filter((space) => space.name === trimmedName)
                        if (matches.length === 1) spaceId = String(matches[0].id)
                    } catch {
                        /* the space exists; only its id is unknown */
                    }
                }

                return {
                    success: true,
                    created: true,
                    name: trimmedName,
                    type: spaceType,
                    spaceId,
                    ...(spaceId
                        ? {}
                        : { note: '空间已创建，但接口未返回其 id。需要往里面写页面时，先用 listSpaces 按名称查询 spaceId' }),
                }
            } catch (error) {
                return { error: `新建空间失败: ${error instanceof Error ? error.message : '未知错误'}` }
            }
        }
    },

    getSpacePageTree: {
        description: '获取某个空间的完整页面树（层级、父子关系、标题、pageId）。默认使用当前空间。配合 createPage(relativeTo/parentId)、movePage、editPage 操作任意页面',
        readOnly: true,
        inputSchema: z.object({
            spaceId: z.string().optional().describe("空间 id，不填则使用当前空间"),
            searchValue: z.string().optional().describe("按标题过滤，返回匹配页面"),
            maxNodes: z.number().optional().describe("最多返回多少个节点，默认 200")
        }),
        execute: async ({ spaceId, searchValue, maxNodes }: { spaceId?: string; searchValue?: string; maxNodes?: number }, _callId?: string, context?: ToolExecutionContext) => {
            const active = resolveActivePage(editor, context?.sessionBinding)
            const resolvedSpaceId = toPageId(spaceId) ?? active.spaceId
            if (!resolvedSpaceId) {
                return { error: '无法确定空间，请传入 spaceId（可先用 listSpaces 查询）' }
            }
            try {
                const tree = await resolveService('spacePageService').pages.getPageTree({
                    spaceId: resolvedSpaceId,
                    ...(searchValue ? { searchValue } : {}),
                })
                const flat = flattenPageTree(tree)
                const limit = typeof maxNodes === 'number' && maxNodes > 0 ? Math.floor(maxNodes) : 200
                const formatted = formatPageTree(flat, { maxNodes: limit })
                return {
                    success: true,
                    spaceId: resolvedSpaceId,
                    total: flat.length,
                    pages: flat.slice(0, limit),
                    treeText: formatted.text,
                    truncated: formatted.truncated,
                }
            } catch (error) {
                return { error: `获取页面树失败: ${error instanceof Error ? error.message : '未知错误'}` }
            }
        }
    },

    searchPages: {
        description: '按关键词搜索知识库中的页面（跨空间）。返回页面 id、标题和所属空间，可用于插入页面链接或跳转',
        readOnly: true,
        inputSchema: z.object({
            query: z.string().optional().describe("搜索关键词，不填则返回最近的页面")
        }),
        execute: async ({ query }: { query?: string }, _callId?: string, context?: ToolExecutionContext) => {
            try {
                const result = await resolveService('spacePageService').pages.queryPages({
                    searchValue: query,
                    pageSize: 30,
                })
                const current = resolveActivePage(editor, context?.sessionBinding)
                return {
                    success: true,
                    pages: result.records.map((page) => ({
                        pageId: String(page.id),
                        title: page.title,
                        spaceId: page.spaceId,
                        spaceName: page.spaceName,
                        parentId: page.parentId == null ? null : String(page.parentId),
                        isCurrent: current.pageId !== undefined && String(page.id) === current.pageId
                    })),
                    total: result.records.length,
                    currentPageId: current.pageId
                }
            } catch (error) {
                return { error: `搜索页面失败: ${error instanceof Error ? error.message : '未知错误'}` }
            }
        }
    },

    createPage: {
        description: '创建新页面，可指定空间与位置：作为某个页面(relativeTo)的子页面(position=child)、同级页面(position=sibling)，或直接用 parentId 指定父页面（parentId=null 表示空间根层级）。默认创建在当前空间。创建后可选择把新页面设为离屏编辑目标(bindToSession，默认 true)并/或在锚点页面插入链接(linkInDocument)。只在用户确认要新建页面后调用：用户只是提问、或没有指定写到哪里时，先用 askUserChoice 问清，不要为了“落地”而建页',
        inputSchema: z.object({
            title: z.string().describe("新页面的标题"),
            spaceId: z.string().optional().describe("目标空间 id，不填则使用当前空间"),
            parentId: z.string().nullable().optional().describe("显式父页面 id；null 表示根层级。优先级最高"),
            relativeTo: z.string().optional().describe("相对哪个页面创建（配合 position 使用）"),
            position: z.enum(['child', 'sibling', 'root']).optional().describe("相对位置：child 子页面 / sibling 同级页面 / root 根层级。默认 child"),
            asSubPage: z.boolean().optional().describe("(兼容) 是否创建为当前页面的子页面，默认 false"),
            linkInDocument: z.boolean().optional().describe("是否在锚点页面插入指向新页面的链接，默认 false"),
            bindToSession: z.boolean().optional().describe("是否把新页面设为本会话的离屏编辑目标，默认 true")
        }),
        execute: async ({ title, spaceId, parentId, relativeTo, position, asSubPage = false, linkInDocument = false, bindToSession = true }: {
            title: string
            spaceId?: string
            parentId?: string | null
            relativeTo?: string
            position?: CreatePosition
            asSubPage?: boolean
            linkInDocument?: boolean
            bindToSession?: boolean
        }, _callId?: string, context?: ToolExecutionContext) => {
            if (!title || title.trim().length === 0) {
                return { error: '页面标题不能为空' }
            }
            const active = resolveActivePage(editor, context?.sessionBinding)
            const resolvedSpaceId = toPageId(spaceId) ?? active.spaceId
            if (!resolvedSpaceId) {
                return { error: '无法确定当前空间，无法创建页面；请传入 spaceId' }
            }

            const service = resolveService('spacePageService')
            const relativeToId = toPageId(relativeTo)
            const explicitParent = parentId === undefined ? undefined : toPageId(parentId)

            // Sibling placement needs the reference page's parent.
            let relativeParentId: string | null | undefined
            if (position === 'sibling') {
                if (!relativeToId) {
                    return { error: 'position=sibling 需要同时提供 relativeTo（要与之同级的页面）' }
                }
                try {
                    const meta = await readMetadata(relativeToId)
                    relativeParentId = meta.parentId == null ? null : String(meta.parentId)
                } catch (error) {
                    return { error: `无法读取页面 ${relativeToId} 的父页面: ${error instanceof Error ? error.message : '未知错误'}` }
                }
            }

            const placement = resolveCreatePlacement({
                position,
                relativeTo: relativeToId,
                parentId: explicitParent,
                asSubPage,
                currentPageId: active.pageId ?? null,
                relativeParentId,
            })

            try {
                const page = await service.pages.createPage({
                    spaceId: resolvedSpaceId,
                    title: title.trim(),
                    parentId: placement.parentId,
                })
                const created = {
                    pageId: String(page.id),
                    title: page.title || title.trim(),
                    spaceId: page.spaceId ? String(page.spaceId) : resolvedSpaceId,
                    parentId: page.parentId == null ? placement.parentId : String(page.parentId),
                }

                // Where a link should land: the parent for a child, the reference
                // page for a sibling, otherwise the active page.
                const anchorPageId = (position === 'sibling' ? relativeToId : placement.parentId)
                    ?? active.pageId
                    ?? undefined

                let linked = false
                let linkAnchor: string | undefined
                let linkError: string | undefined
                if (linkInDocument && anchorPageId) {
                    const anchorEditor = await resolveEditorForPage(editor, anchorPageId, active.pageId, context?.sessionBinding)
                    if (anchorEditor.editor) {
                        const result = await insertPageLinkInto(anchorEditor.editor, created.pageId, created.title)
                        linked = result.success
                        linkAnchor = result.anchor
                        linkError = result.error
                    } else {
                        linkError = anchorEditor.error
                    }
                }

                // Bind the new page to the active conversation (off-screen edit
                // target) so document tools keep working without navigation.
                let boundToSession = false
                let bindError: string | undefined
                if (bindToSession) {
                    // Binding is a convenience, not part of creating the page. A
                    // missing off-screen editor used to await forever, so the
                    // executor killed the whole call at 180s and the page (already
                    // created) looked like a failure. Bound it and report the
                    // binding error in the result instead.
                    const bound = await withTimeout(
                        resolveEditorForPage(editor, created.pageId, active.pageId, context?.sessionBinding),
                        BIND_EDITOR_TIMEOUT_MS,
                        { editor: null, switched: false, error: '绑定编辑器超时（10s），页面已创建但未设为编辑目标' }
                    )
                    // Only claim the page became the edit target when the switch
                    // actually happened (hosts without the binding cannot).
                    boundToSession = bound.switched
                    bindError = bound.error
                }

                return {
                    success: true,
                    ...created,
                    placement: placement.description,
                    linkedInDocument: linked,
                    linkAnchor,
                    linkError,
                    boundToSession,
                    bindError,
                    message: [
                        `已创建页面 "${created.title}"（${placement.description}）`,
                        boundToSession ? '，已将其设为本会话的编辑目标；后续文档工具会直接编辑该页面' : '',
                        linked ? '。已同时在锚点页面插入链接' : '',
                        linkError ? `。插入链接失败: ${linkError}` : '',
                        bindError ? `。设为编辑目标失败: ${bindError}` : '',
                    ].join(''),
                }
            } catch (error) {
                return { error: `创建页面失败: ${error instanceof Error ? error.message : '未知错误'}` }
            }
        }
    },

    renamePage: {
        description: '重命名任意页面（修改标题），不离开当前页面。目标若是本会话正在编辑的页面，会直接改文档标题（与 updateTitle 等价）；其他页面走页面服务更新。不要用块编辑工具改标题',
        inputSchema: z.object({
            pageId: z.string().describe("要重命名的页面 id"),
            title: z.string().describe("新标题")
        }),
        execute: async (
            { pageId, title }: { pageId: string; title: string },
            _callId?: string,
            context?: ToolExecutionContext,
        ) => {
            const id = toPageId(pageId)
            if (!id) return { error: 'pageId 不能为空' }
            if (!title || !title.trim()) return { error: '标题不能为空' }
            try {
                // Renaming the page this agent is EDITING must go through the
                // live document. The API path writes the authoritative doc
                // behind this editor's back: the open editor keeps the old
                // title, and its next save can write that old title back — the
                // "rename it and it flips back" loop. For any other page the
                // API is the right authority (nothing here has it open).
                //
                // Only an EXPLICIT editor→page binding counts: resolving via
                // "the session's bound page" could point at a document this
                // editor does not hold, and writing the wrong page's title is
                // worse than the API path.
                const binding = context?.sessionBinding ?? getSessionPageBinding()
                const editorPageId = editor
                    ? toPageId(binding?.getPageForEditor?.(editor)?.pageId)
                    : null
                if (editorPageId && editorPageId === id) {
                    const applied = applyDocumentTitle(asTitleEditor(editor), title)
                    if (!applied.success) return { error: applied.error }
                    return {
                        success: true,
                        pageId: id,
                        title: applied.newTitle,
                        changed: applied.changed,
                        viaDocument: true,
                        message: applied.changed
                            ? `已把当前页面标题从 "${applied.previousTitle}" 改为 "${applied.newTitle}"（随文档保存同步到页面列表）`
                            : `当前页面标题已经是 "${applied.newTitle}"，无需修改`,
                    }
                }

                await resolveService('spacePageService').pages.updatePageTitle({ pageId: id, title: title.trim() })
                return { success: true, pageId: id, title: title.trim(), message: `已重命名为 "${title.trim()}"` }
            } catch (error) {
                return { error: `重命名失败: ${error instanceof Error ? error.message : '未知错误'}` }
            }
        }
    },

    movePage: {
        description: '移动页面到新的父页面或空间根层级（调整页面树结构）。不传 targetParentId 保持当前父页面；targetParentId=null 移到根层级。可跨空间移动（传 targetSpaceId）',
        inputSchema: z.object({
            pageId: z.string().describe("要移动的页面 id"),
            targetParentId: z.string().nullable().optional().describe("目标父页面 id；null 表示根层级；不填保持原父页面"),
            targetSpaceId: z.string().optional().describe("目标空间 id，不填则用页面当前空间")
        }),
        execute: async ({ pageId, targetParentId, targetSpaceId }: {
            pageId: string
            targetParentId?: string | null
            targetSpaceId?: string
        }) => {
            const id = toPageId(pageId)
            if (!id) return { error: 'pageId 不能为空' }
            try {
                const meta = await readMetadata(id)
                const spaceId = toPageId(targetSpaceId) ?? (meta.spaceId == null ? undefined : String(meta.spaceId))
                if (!spaceId) return { error: '无法确定目标空间，请传入 targetSpaceId' }
                const parentId = targetParentId === undefined
                    ? (meta.parentId == null ? null : String(meta.parentId))
                    : toPageId(targetParentId)
                if (id === parentId) return { error: '不能把页面移动到它自己下面' }
                await resolveService('spacePageService').pages.movePage({
                    pageId: id,
                    targetParentId: parentId,
                    targetSpaceId: spaceId,
                })
                return {
                    success: true,
                    pageId: id,
                    targetParentId: parentId,
                    targetSpaceId: spaceId,
                    message: parentId ? `已移动到页面 ${parentId} 下` : '已移动到空间根层级',
                }
            } catch (error) {
                return { error: `移动页面失败: ${error instanceof Error ? error.message : '未知错误'}` }
            }
        }
    },

    deletePage: {
        description: '删除页面（移入回收站，可恢复）。删除后可用 restorePage 恢复',
        inputSchema: z.object({
            pageId: z.string().describe("要删除的页面 id")
        }),
        execute: async ({ pageId }: { pageId: string }) => {
            const id = toPageId(pageId)
            if (!id) return { error: 'pageId 不能为空' }
            try {
                await resolveService('spacePageService').pages.movePageToTrash(id)
                return { success: true, pageId: id, message: `页面 ${id} 已移入回收站（可用 restorePage 恢复）` }
            } catch (error) {
                return { error: `删除页面失败: ${error instanceof Error ? error.message : '未知错误'}` }
            }
        }
    },

    restorePage: {
        description: '从回收站恢复页面',
        inputSchema: z.object({
            pageId: z.string().describe("要恢复的页面 id")
        }),
        execute: async ({ pageId }: { pageId: string }) => {
            const id = toPageId(pageId)
            if (!id) return { error: 'pageId 不能为空' }
            try {
                await resolveService('spacePageService').pages.restorePageFromTrash(id)
                return { success: true, pageId: id, message: `已从回收站恢复页面 ${id}` }
            } catch (error) {
                return { error: `恢复页面失败: ${error instanceof Error ? error.message : '未知错误'}` }
            }
        }
    },

    editPage: {
        description: '把本会话的离屏编辑目标切换到指定页面：不离开用户当前页面，即可用文档工具（getDocumentStructure/applyEdits/replaceBlockById 等）读取和编辑该页面。要编辑任何不是当前目标的页面前，必须先调用它。切换后所有文档工具都作用于该页面，直到再次调用 editPage。只在用户确认“写进这个已有页面”后调用；没有目标时先问清写到哪里。只有文档页面可编辑：整页由插件组件渲染的页面（画布/看板之类）没有文档正文，调用会返回明确错误，此时不要重试',
        // Retargeting mutates no document: it must not take the CURRENT page's
        // write lease (a wedged tool on that page then blocked every retarget
        // for up to the acquire timeout) and a read-only current page must not
        // veto it — switching to an editable page is exactly the way out.
        readOnly: true,
        inputSchema: z.object({
            pageId: z.string().describe("要离屏编辑的页面 id（可用 getSpacePageTree/searchPages 获取）")
        }),
        execute: async (
            { pageId }: { pageId: string },
            _callId?: string,
            context?: ToolExecutionContext,
        ) => {
            const id = toPageId(pageId)
            if (!id) return { error: 'pageId 不能为空' }

            let title: string | undefined
            let spaceId: string | undefined
            let pageType: string | undefined
            try {
                const meta = await withDeadline(
                    readMetadata(id),
                    15_000,
                    `读取页面 ${id} 的元数据超时（15s）。页面服务可能仍在加载；不要用相同参数立即重试，先确认页面可正常打开，或告知用户该操作暂时不可用。`,
                )
                title = meta.title
                spaceId = meta.spaceId == null ? undefined : String(meta.spaceId)
                // Passed to the surface so it can refuse a page that has no
                // document body (a full-page plugin component) with the real
                // reason, before trying to acquire an editor that never comes.
                pageType = meta.pageType
            } catch (error) {
                return { error: `无法读取页面 ${id}: ${error instanceof Error ? error.message : '未知错误'}` }
            }

            // A page whose space was deleted can never produce a collaboration
            // session: the off-screen editor waits for a room that will never
            // sync, then every later tool call piles up behind it. Detect it here
            // and fail fast with an actionable reason instead of burning 30s.
            //
            // Skipped for a collaboration guest page: its space lives in the
            // INVITER's tenant, which this tenant's space service can never see —
            // the lookup would 404 and report a perfectly good shared page as
            // "space deleted". Guest editability is decided by the invitation
            // capability instead (`canEdit`).
            const guestPage = resolveAgentPageTarget(id)
            if (spaceId && !guestPage?.isGuest) {
                try {
                    const space = await withDeadline(
                        resolveService('spacePageService').spaces.getSpace(spaceId),
                        5_000,
                        'space lookup timed out',
                    )
                    if (!space) {
                        return {
                            error: `页面 ${id} 所属空间 ${spaceId} 不存在或已被删除，无法建立编辑会话。请把页面移动到正常空间，或新建一个页面后再编辑。`,
                        }
                    }
                } catch (error) {
                    const known = error as { status?: number; code?: number | string } | null
                    const message = error instanceof Error ? error.message : String(error)
                    // The gateway may express "missing space" as HTTP 404, a
                    // business code, or a localized 400. All three mean the same
                    // thing here: no collaboration room can ever be created.
                    const missing = known?.status === 404
                        || String(known?.code) === '404'
                        || /不存在|not\s*found|NOT_FOUND/i.test(message)
                    if (missing) {
                        return {
                            error: `页面 ${id} 所属空间 ${spaceId} 不存在或已被删除，无法建立编辑会话。请把页面移动到正常空间，或新建一个页面后再编辑。`,
                        }
                    }
                    // Space lookup is a guard, not a prerequisite: a transient
                    // failure must not block a page that may still be editable.
                }
            }

            const binding = context?.sessionBinding ?? getSessionPageBinding()
            const owner = context?.owner ?? null

            // A delegated child retargets only itself: the parent keeps editing
            // its own document, so parallel agents stop fighting over one target.
            if (owner && binding?.editPageFor) {
                try {
                    const target = await withDeadline(
                        binding.editPageFor(owner, { pageId: id, title, spaceId, pageType }),
                        EDIT_TARGET_DEADLINE_MS,
                        `切换子 agent 编辑目标超时（${EDIT_TARGET_DEADLINE_MS / 1000}s）：页面 ${id} 可能仍在加载或同步。不要用相同参数立即重试，先确认页面可正常打开，或告知用户该操作暂时不可用。`,
                    )
                    return {
                        success: true,
                        pageId: id,
                        title: target.title ?? title,
                        spaceId: target.spaceId ?? spaceId,
                        message: `已为本子 agent 切换到页面 "${target.title ?? title ?? id}"，此后本子 agent 的文档工具作用于它`,
                    }
                } catch (error) {
                    return { error: `切换子 agent 编辑目标失败: ${error instanceof Error ? error.message : '未知错误'}` }
                }
            }

            if (binding?.editPage) {
                try {
                    const target = await withDeadline(
                        binding.editPage({ pageId: id, title, spaceId, pageType }),
                        EDIT_TARGET_DEADLINE_MS,
                        `切换编辑目标超时（${EDIT_TARGET_DEADLINE_MS / 1000}s）：页面 ${id} 可能仍在加载或同步。不要用相同参数立即重试，先确认页面可正常打开，或告知用户该操作暂时不可用。`,
                    )
                    return {
                        success: true,
                        pageId: id,
                        title: target.title ?? title,
                        spaceId: target.spaceId ?? spaceId,
                        message: `已切换到页面 "${target.title ?? title ?? id}"，现在可以直接用文档工具编辑它`,
                    }
                } catch (error) {
                    return { error: `切换编辑目标失败: ${error instanceof Error ? error.message : '未知错误'}` }
                }
            }

            // Fallback for hosts without the off-screen bridge: at least bind the
            // page so createPage/openPage keep steering the conversation.
            if (binding) {
                binding.bindPage({ pageId: id, title, spaceId, pageType })
                return {
                    success: true,
                    pageId: id,
                    title,
                    spaceId,
                    message: '已记录编辑目标，但当前环境不支持离屏编辑，文档工具可能仍作用于当前页面',
                }
            }
            return { error: BRIDGE_MISSING }
        }
    },

    insertPageLink: {
        description: '在指定页面（默认当前编辑目标）的文档中插入指向另一个页面的双向链接（[[页面]]）。先用 searchPages/getSpacePageTree 找到目标页面。可用 nearText 定位插入位置，不填则插入到文档末尾',
        inputSchema: z.object({
            pageId: z.string().describe("目标页面 pageId（从 searchPages 或 createPage 获取）"),
            title: z.string().describe("目标页面的标题（用于显示）"),
            inPageId: z.string().optional().describe("要插入链接的页面 id，默认当前编辑目标"),
            nearText: z.string().optional().describe("在包含此文本的块内末尾插入链接，不填则插入到文档末尾")
        }),
        execute: async ({ pageId, title, inPageId, nearText }: {
            pageId: string
            title: string
            inPageId?: string
            nearText?: string
        }, _callId?: string, context?: ToolExecutionContext) => {
            const target = toPageId(pageId)
            if (!target) return { error: 'pageId 不能为空' }
            const active = resolveActivePage(editor, context?.sessionBinding)
            const hostPageId = toPageId(inPageId) ?? active.pageId
            const resolved = await resolveEditorForPage(editor, hostPageId, active.pageId, context?.sessionBinding)
            if (!resolved.editor) {
                return { error: resolved.error ?? '没有可用的编辑器' }
            }
            const result = await insertPageLinkInto(resolved.editor, target, title, nearText)
            if (!result.success) return { error: result.error }
            return {
                success: true,
                pageId: target,
                title,
                inPageId: hostPageId,
                insertedAt: result.insertPos,
                message: `已在${resolved.switched ? '页面 ' + hostPageId : '当前文档'}的${result.anchor}插入指向 "${title}" 的页面链接`,
            }
        }
    },

    openPage: {
        description: '在用户界面中打开指定页面（会离开当前页面，未保存的编辑会自动保存）。仅当用户明确要求跳转时使用；要离屏编辑页面请改用 editPage',
        // Navigation mutates no document: it must not take the write lease, and a
        // read-only page (a READ collaboration invitation) must still be
        // openable — without this the executor vetoed it as a "modification".
        readOnly: true,
        inputSchema: z.object({
            pageId: z.string().describe("要打开的页面 pageId"),
            spaceId: z.string().optional().describe("页面所属空间 id（searchPages 结果中有），不填则自动解析")
        }),
        execute: async ({ pageId, spaceId }: { pageId: string; spaceId?: string }, _callId?: string, context?: ToolExecutionContext) => {
            const navigation = getPageNavigationBridge()
            if (!navigation) return { error: BRIDGE_MISSING }

            const target = String(pageId)
            // Already on screen: there is nothing to open, and saying exactly that
            // is the honest answer. A host whose only "window" is the route itself
            // used to fall into the floating-window branch below and report a
            // window that never appeared.
            const current = navigation.getCurrentPage()
            if (current?.pageId != null && isSamePage(current.pageId, target)) {
                return {
                    success: true,
                    pageId: target,
                    alreadyOpen: true,
                    message: `页面 ${target} 已经在当前界面中打开`
                }
            }
            // A page already being edited by this conversation opens in the
            // floating window — navigating away would drop the chat's context.
            // Only a host that HAS such a window implements `openPageWindow`; a
            // surface without one (the workbench) must navigate for real instead
            // of being told a no-op succeeded.
            const binding = context?.sessionBinding ?? getSessionPageBinding()
            if (binding?.openPageWindow && isSamePage(binding.getBoundPage()?.pageId, target)) {
                binding.openPageWindow(target)
                return {
                    success: true,
                    pageId: target,
                    openedInWindow: true,
                    message: `页面 ${target} 已是本会话的编辑目标，已在浮动编辑窗口中打开`
                }
            }
            // A surface that cannot survive navigation must refuse, not navigate:
            // leaving an exclusive route destroys the running agent, its stream
            // ends with no terminal event, and the user is told the run "没有返回
            // 终态" instead of getting an answer.
            if (binding?.allowPageNavigation === false) {
                return {
                    error: `当前界面无法在不中断本次运行的情况下打开页面 ${target}（跳转离开会结束正在进行的 agent 会话）。要编辑它请改用 editPage（离屏编辑，不离开当前界面），要展示它请用 focusArtifact 在分栏中打开；如果用户确实想跳转，请让用户自己打开该页面。`
                }
            }

            try {
                await navigation.openPage(target, spaceId)
                return {
                    success: true,
                    pageId: target,
                    message: `已跳转到页面 ${target}`
                }
            } catch (error) {
                return { error: `打开页面失败: ${error instanceof Error ? error.message : '未知错误'}` }
            }
        }
    }
})

/**
 * Obtain an editor bound to `pageId` for a tool-internal cross-page action.
 *
 * When the page is already the active target (or the open page), the tool's own
 * editor is used and nothing is switched. Otherwise this asks the binding for
 * that page's editor WITHOUT moving the conversation's edit target: inserting a
 * link into the parent page is not a reason to start writing there. `switched`
 * only means "not the editor this call was instantiated with", for messaging.
 *
 * `editPage` is a FALLBACK for hosts that predate `getEditorForPage`; using it
 * here was a real target-loss bug (the conversation silently followed whichever
 * page a cross-page tool touched).
 */
const BIND_EDITOR_TIMEOUT_MS = 10_000

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, fallback: T): Promise<T> {
    return new Promise<T>(resolve => {
        const timer = setTimeout(() => resolve(fallback), timeoutMs)
        promise.then(
            value => {
                clearTimeout(timer)
                resolve(value)
            },
            () => {
                clearTimeout(timer)
                resolve(fallback)
            }
        )
    })
}

const resolveEditorForPage = async (
    currentEditor: Editor,
    pageId: string | undefined,
    activePageId: string | undefined,
    binding?: SessionPageBinding | null,
): Promise<{ editor: Editor | null; switched: boolean; error?: string }> => {
    // `editor: null` WITHOUT an `error` used to mean "silently inserted nothing":
    // createPage reported success and dropped the anchor link. Every null editor
    // below must therefore carry the reason the caller can put in its result.
    if (!pageId) {
        return currentEditor
            ? { editor: currentEditor, switched: false }
            : { editor: null, switched: false, error: '当前没有可用的编辑器，无法定位插入位置' }
    }
    if (activePageId && String(activePageId) === String(pageId)) {
        return currentEditor
            ? { editor: currentEditor, switched: false }
            : {
                editor: null,
                switched: false,
                error: `页面 ${pageId} 就是当前编辑目标，但当前没有可用的编辑器（文档可能仍在加载）`,
            }
    }
    const resolvedBinding = binding ?? getSessionPageBinding()
    if (resolvedBinding?.getEditorForPage) {
        try {
            const editor = await resolvedBinding.getEditorForPage({ pageId: String(pageId) })
            if (editor) return { editor: editor as Editor, switched: true }
            return {
                editor: null,
                switched: false,
                error: `页面 ${pageId} 的编辑器不可用`,
            }
        } catch (error) {
            return {
                editor: null,
                switched: false,
                error: `无法取得页面 ${pageId} 的编辑器: ${error instanceof Error ? error.message : '未知错误'}`,
            }
        }
    }
    if (resolvedBinding?.editPage) {
        try {
            const target = await resolvedBinding.editPage({ pageId: String(pageId) })
            return { editor: target.editor as Editor, switched: true }
        } catch (error) {
            return {
                editor: null,
                switched: false,
                error: `无法切换到页面 ${pageId}: ${error instanceof Error ? error.message : '未知错误'}`,
            }
        }
    }
    return currentEditor
        ? { editor: currentEditor, switched: false }
        : {
            editor: null,
            switched: false,
            error: `当前界面不支持取得页面 ${pageId} 的编辑器（宿主未提供跨页编辑能力），也没有可用的当前编辑器`,
        }
}
