import { Button } from "@kn/ui";
import { DropdownMenu, DropdownMenuContent, DropdownMenuGroup, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuSub, DropdownMenuSubContent, DropdownMenuSubTrigger, DropdownMenuTrigger, DropdownMenuPortal } from "@kn/ui";
import { Separator } from "@kn/ui";
import { Switch } from "@kn/ui";
import { Skeleton } from "@kn/ui";
import {
    AlertDialog, AlertDialogAction, AlertDialogContent,
    AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@kn/ui";
import {
    CollaborationEditor, exportToPDF, usePageSave, useHostPresence, presentCollaborators, readPageIdentity,
    HOST_AWARENESS_FIELD, HOST_AWARENESS_HOST, TiptapCollabProvider, chooseSeed, toRev,
} from "@kn/editor";
import type { BlockStoreRead } from "@kn/editor";
import { deepEqual, useUploadFile, parseMarkdownToNodes, useTranslation, getAccessToken, getAppEnv, useSpacePageService, useEntitlements, ENTITLEMENT_CODES } from "@kn/common";
import type { PageRecord, PageDocumentOperations } from "@kn/common";
import { useNavigator, usePageTabs, useRouteCacheActive } from "@kn/common";
import { setActiveEditor, clearActiveEditor } from "@kn/common";
// Host-wide UI events remain separate from Space/Page domain changes.
import { event as hostEvent, TOGGLE_DOCK_PANEL } from "@kn/common";
import { GlobalState } from "@kn/common";
import { Editor } from "@kn/editor";
import * as Y from "@kn/editor";
import { useKeyPress, useToggle } from "@kn/common";
import {
    BookTemplate, Check, Pencil,
    Download, FileIcon, FileText,
    Link, LoaderCircle,
    MoreHorizontal, Trash2, Upload, List,
    CloudOff, UserPlus, Star, Network, MoveHorizontal, History, Presentation
} from "@kn/icon";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useSelector } from "@kn/common";
import { useParams } from "@kn/common";
import { toast } from "@kn/ui";
import { SharePanel } from "../../components/SharePanel";
import { PageBreadcrumb } from "../../../components/PageBreadcrumb";
import { TemplateCreator } from "../TemplateCreator";
import { readTemplateCoverContent } from "../TemplateCreator/template-cover";
import { PageVersionHistory } from "./PageVersionHistory";
import { PresentationMode } from "./PresentationMode";
import { resolveUserBrief } from "../../../utils/userBrief";

// Status display configuration for save state
const getStatusDisplay = (
    saving: boolean,
    dirty: boolean,
    error: Error | null,
    progress?: { done: number; total: number } | null,
    // Why this client is not the one saving, when that is the case. A
    // collaborator showing "Saved" would be claiming credit for a write it never
    // makes, and "Editing" forever would look broken.
    notWriting?:
        | { reason: 'collaborator'; hostName: string | null }
        | { reason: 'behind' }
        | { reason: 'waitingForHost'; hostName: string | null }
        | { reason: 'noSession' }
        | { reason: 'notSynced' }
        | null,
) => {
    if (saving) {
        const text = progress ? `Saving ${progress.done}/${progress.total}` : 'Saving';
        return { text, icon: <LoaderCircle className="h-3 w-3 animate-spin text-muted-foreground" />, className: 'text-muted-foreground' };
    }
    if (error) {
        return { text: 'Save failed', icon: <CloudOff className="h-3 w-3 text-destructive" />, className: 'text-destructive' };
    }
    if (notWriting?.reason === 'waitingForHost') {
        // The host's connection is gone and the grace period is running. Ranked
        // above 'collaborator' because "Saved by X" would be a promise nobody is
        // currently keeping: with the host away, nothing is being persisted.
        return { text: 'Host disconnected', icon: <CloudOff className="h-3 w-3 text-amber-500" />, className: 'text-amber-600 dark:text-amber-500' };
    }
    if (notWriting?.reason === 'noSession') {
        // The write lease is not held and the last claim did not land (a guest
        // before its first claim, or any client whose claim request was dropped).
        // The edits live in the shared document but nothing has persisted them
        // yet — not a failure, and emphatically not "Saved".
        return { text: 'Not saved yet', icon: <CloudOff className="h-3 w-3 text-amber-500" />, className: 'text-amber-600 dark:text-amber-500' };
    }
    if (notWriting?.reason === 'notSynced') {
        // The collaboration server never delivered the document. Any write from
        // this state would be a whole-document reconcile of a placeholder, so the
        // writer stays off and the user must know their edits are not being saved.
        return { text: 'Not synced', icon: <CloudOff className="h-3 w-3 text-amber-500" />, className: 'text-amber-600 dark:text-amber-500' };
    }
    if (notWriting?.reason === 'behind') {
        // Writing is suspended because the page moved on without us. Not an
        // error, but it is emphatically not "Saved" either.
        return { text: 'Catching up', icon: <CloudOff className="h-3 w-3 text-muted-foreground" />, className: 'text-muted-foreground' };
    }
    if (notWriting?.reason === 'collaborator') {
        const text = notWriting.hostName ? `Saved by ${notWriting.hostName}` : 'Saved by host';
        return { text, icon: <Check className="h-3 w-3 text-muted-foreground" />, className: 'text-muted-foreground' };
    }
    if (dirty) {
        return { text: 'Editing', icon: <Pencil className="h-3 w-3 text-muted-foreground" />, className: 'text-muted-foreground' };
    }
    return { text: 'Saved', icon: <Check className="h-3 w-3 text-muted-foreground" />, className: 'text-muted-foreground' };
};

const toEditorPage = (record: PageRecord) => ({
    ...(record.metadata ?? {}),
    ...record,
})

export interface PageEditorProps {
    /** Explicit page id (tab mode). Falls back to the route `:pageId`. */
    pageId?: string
    /** Explicit space id (tab mode). Falls back to the route `:id`. */
    spaceId?: string
    /** Whether this editor is the visible/active tab. Inactive tabs skip auto-focus. */
    active?: boolean
    /** Page metadata already loaded by PageHost; avoids a duplicate detail request. */
    initialPage?: PageRecord
    /** Component pages keep collaboration but hide generic document chrome. */
    presentation?: 'document' | 'component'
    /** Prevent local edits and persistence for read-only page permissions. */
    readOnly?: boolean
    /**
     * Document capability to use instead of the space-scoped service. Collaborative
     * invitation guests pass a token-bound implementation because the page lives in
     * a different identity context.
     */
    documentOps?: PageDocumentOperations
    /** Collab provider token. Defaults to the current OAuth access token. */
    collabToken?: string
    /**
     * Invited collaborator mode: this client persists the page through the
     * invitation's token-bound document capability, and may take the page's
     * write lease when nobody holds it — an accepted invitation with write
     * access is a legitimate host. When the real host opens the page the
     * backend preempts this client's lease; from then on it is a collaborator
     * and its edits reach the database through the host's shared Y.Doc. Either
     * way the editor is usable immediately: it no longer waits for the inviter.
     */
    guestMode?: boolean
    /**
     * The inviter's user id. Retained for callers that already pass it; no
     * editor behaviour depends on it — the session lease, not presence
     * matching, decides who writes.
     */
    hostUserId?: string
    /** Display name of the inviter. Retained; the save indicator names whoever holds the lease. */
    guestHostName?: string
    /** Leave the guest editor. Retained for callers; the invitation header owns the exit action. */
    onGuestExit?: () => void
}

/**
 * Page-scoped collaboration state must not outlive the page it describes.
 *
 * The standalone `/page/:spaceId/:pageId` route reuses one PageEditor subtree
 * across pinned-page navigation — only the route params change. The Y.Doc and
 * provider are recreated for the new page, but the hooks' state (the write
 * lease, the rev watermark, the autosave queue and its flushed closures) would
 * survive the switch: the old page's last edits get flushed to the new page's
 * endpoint, the old lease leaks until its TTL, and the destination page inherits
 * a baseRev the backend can never accept — so it silently stops saving.
 * Keying the session on the page id makes every one of those page-scoped.
 */
export const PageEditor: React.FC<PageEditorProps> = (props) => {
    const params = useParams()
    const pageId = props.pageId ?? params.pageId
    return <PageEditorSession key={pageId ? String(pageId) : 'no-page'} {...props} />
}

const PageEditorSession: React.FC<PageEditorProps> = (props) => {
    const { t } = useTranslation()
    const { hasFeature } = useEntitlements()
    const [showToc, setShowToc] = useState(true)
    // 宽窄模式：持久化在 title 节点的 fullWidth attr 上（随 PATCH 入库、随 Yjs 协作同步）。
    const [fullWidth, setFullWidth] = useState(false)
    const [page, setPage] = useState<any>()
    const params = useParams()
    // Prefer explicit props (rendered inside the tab container) and fall back to
    // the route params (legacy / direct route render). Everything below uses
    // these locals — never `params.*` directly — so a backgrounded tab keeps
    // editing its own page even though the URL points at the active tab.
    const pageId = props.pageId ?? params.pageId
    const spaceId = props.spaceId ?? params.id
    const componentPresentation = props.presentation === 'component'
    // A kept-alive workspace stays mounted while the user is on another route.
    // "Current editing page" is a *visible* page concept: a backgrounded editor
    // must not keep publishing itself as the app's active editor / navigation
    // bridge (an AI panel on /home would otherwise edit the hidden page), and a
    // cached editor must republish when its route comes back to the foreground —
    // that is what makes it retain the page after another route (e.g. a pinned
    // `/page/...` view) published and then cleared the global state.
    const routeCacheActive = useRouteCacheActive()
    // Whether this editor is the one the user is looking at. A keep-alive tab
    // pool keeps up to two editors mounted, so a backgrounded page must not put
    // a modal over (or navigate away from) the page in the foreground.
    const editorVisible = routeCacheActive && props.active !== false
    const { updateMeta } = usePageTabs(spaceId)
    const { userInfo } = useSelector((state: GlobalState) => state)
    const [pageLoading, { toggle: toggleLoading }] = useToggle(false)
    const [syncStatus, setSyncStatus] = useState(false)
    // Fallback so the editor still renders if the collab server never syncs
    // (offline / WS unreachable). CollaborationEditor waits for sync internally
    // before seeding, so rendering on timeout is safe and avoids a blank page.
    const [syncTimedOut, setSyncTimedOut] = useState(false)
    const lastAwarenessRef = useRef<any[]>([])
    const [users, setUsers] = useState<any[]>([])
    const [connectionStatus, setConnectionStatus] = useState<'connecting' | 'connected' | 'disconnected'>('connecting')
    const editor = useRef<Editor>(null)
    const navigator = useNavigator()
    const service = useSpacePageService()
    // Local-first pages live only in the local database: there is no collaboration
    // room to join and no server-side op reducer. The editor renders immediately
    // and saves whole documents (reconcile), which is all this medium supports.
    const localFirst = service.localFirst === true
    // Invitation guests inject a token-bound capability because the page is in a
    // different identity context than the caller.
    const documentOps = props.documentOps ?? service.documents
    // A getter, not the value: the room re-authenticates on every (re)connect, so
    // a token captured at mount would be refused once refreshed, and rebuilding
    // the provider on every token change would discard the live Y.Doc (and the
    // user's unsaved typing) mid-session.
    const getCollabToken = React.useCallback(() => {
        if (!props.collabToken) return getAccessToken() ?? ''
        // Invitation envelope: keep the page-scoped invitation token, refresh the
        // OAuth access token that authorizes the invitee.
        try {
            const parsed = JSON.parse(props.collabToken)
            if (parsed && typeof parsed === 'object') {
                return JSON.stringify({ ...parsed, accessToken: getAccessToken() ?? '' })
            }
        } catch {
            // Not our envelope — send it verbatim.
        }
        return props.collabToken
    }, [props.collabToken])
    const { usePath } = useUploadFile();
    const [editorContentReady, setEditorContentReady] = useState(false)
    const [versionHistoryOpen, setVersionHistoryOpen] = useState(false)
    const [presentationOpen, setPresentationOpen] = useState(false)
    const checkpointInFlightRef = useRef(false)

    // Generate stable user color based on user ID
    const userColor = useMemo(() => {
        const colors = [
            '#3b82f6', '#ef4444', '#10b981', '#f59e0b', '#8b5cf6',
            '#ec4899', '#06b6d4', '#84cc16', '#f97316', '#6366f1'
        ];
        const id = userInfo?.id || userInfo?.name || 'anonymous';
        const hash = String(id).split('').reduce((acc, char) => acc + char.charCodeAt(0), 0);
        return colors[hash % colors.length];
    }, [userInfo?.id, userInfo?.name]);

    // Memoize user object to prevent infinite loop in CollaborationEditor
    const collaborationUser = useMemo(() => ({
        name: userInfo?.name || 'Anonymous',
        color: userColor,
        id: userInfo?.id,
        avatar: userInfo?.avatar ? usePath(userInfo.avatar) : undefined,
    }), [userInfo?.name, userInfo?.id, userColor, userInfo?.avatar, usePath]);

    // Create collaboration provider - deferred to avoid blocking on page switch
    const [deferredPageId, setDeferredPageId] = useState<string | undefined>(undefined);

    // Identity of this editing client, for the page's write lease. Deliberately
    // regenerated per mount rather than derived from the user: a reload or a
    // second tab is a different document, and the lease has to sit on the
    // document the user is actually typing into.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    const clientId = useMemo(
        () => `${userInfo?.id ?? 'anon'}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`,
        [pageId],
    );

    // Delay provider creation to next tick to avoid blocking UI
    React.useEffect(() => {
        const timer = setTimeout(() => {
            setDeferredPageId(pageId);
        }, 50);
        return () => clearTimeout(timer);
    }, [pageId]);

    // Provider is created in an effect (not useMemo) because it has side effects
    // (WebSocket connection, awareness setup). The effect cleanup tears down the
    // previous provider when deferredPageId changes or the component unmounts.
    const [provider, setProvider] = useState<TiptapCollabProvider | undefined>(undefined);

    React.useEffect(() => {
        if (!deferredPageId || localFirst) {
            setProvider(undefined);
            return;
        }

        // A disposed provider's late callbacks must not feed the next room's
        // state (a `synced` from the old socket would mark the new, unsynced room
        // as writable).
        let disposed = false;
        const doc = new Y.Doc();
        const collabProvider = new TiptapCollabProvider({
            // Env-configurable collab endpoint. The token is the user's OAuth2
            // access token, or — for an invited collaborator from another
            // tenant — a JSON envelope carrying both that access token and the
            // page-scoped invitation token. Never the bare pageId.
            baseUrl: getAppEnv('VITE_COLLABORATION_WS_URL') || 'wss://kotion.top:8877/ws',
            name: `page:${deferredPageId}`,
            token: getCollabToken,
            document: doc,
            onAwarenessUpdate: ({ states }) => {
                // The room also contains clients that are not people — above all
                // the AI agent's hidden off-screen editor, which joins with THIS
                // user's identity. Mapping raw states would show that user twice
                // and make an agent-touched page read as if it were being
                // co-edited; `presentCollaborators` drops those sessions and
                // keeps one avatar per person.
                const updatedUsers = presentCollaborators(states);

                if (!deepEqual(updatedUsers, lastAwarenessRef.current)) {
                    setUsers(updatedUsers);
                    lastAwarenessRef.current = updatedUsers;
                }
            },
            onSynced: () => {
                if (disposed) return;
                setSyncStatus(true);
                setConnectionStatus('connected');
            },
            onStatus: (status: any) => {
                if (disposed) return;
                if (status.status === 'connected') {
                    setConnectionStatus('connected');
                } else if (status.status === 'disconnected') {
                    setConnectionStatus('disconnected');
                } else {
                    setConnectionStatus('connecting');
                }
            }
        });

        setProvider(collabProvider);

        return () => {
            disposed = true;
            collabProvider.awareness?.destroy();
            collabProvider.disconnect();
            collabProvider.destroy();
        };
    }, [deferredPageId, getCollabToken, localFirst]);

    useEffect(() => {
        // Both flags describe *this* room's sync. A provider is recreated when
        // the page changes, and (defensively) should it ever be recreated for any
        // other reason, the previous room's success must not be carried into the
        // new one — "we synced" is exactly what decides whether this client may
        // write. Reset on `provider` as well as `pageId`. Seed from the
        // provider's own flag: `onSynced` can fire before this effect runs, and
        // clearing that would leave the writer off for a room that is synced.
        if (localFirst) {
            // No room to wait for: the local document is the authority.
            setSyncStatus(true)
            setSyncTimedOut(false)
            return
        }
        setSyncStatus(provider?.synced === true)
        setSyncTimedOut(false)
        const t = setTimeout(() => setSyncTimedOut(true), 8000)
        return () => clearTimeout(t)
    }, [pageId, provider, localFirst])

    useEffect(() => {
        let cancelled = false
        const applyRecord = (record: PageRecord) => {
            if (cancelled) return
            const res = toEditorPage(record)
            setPage(res)
            // Backfill the tab title + icon now that the page has loaded.
            // IMAGE icons store a file name; only emoji text is usable as a tab icon.
            if (pageId) updateMeta(pageId, { title: res?.title, icon: (res?.icon as any)?.type === 'IMAGE' ? undefined : (res?.icon as any)?.icon })
            // Enrich with author display info (name/avatar) for the PageHeader
            // metadata row. Non-blocking: the page renders first, names fill in.
            Promise.all([
                resolveUserBrief((res as any)?.createUser ?? res.createdById),
                resolveUserBrief((res as any)?.updateUser ?? res.updatedById),
            ]).then(([creator, updater]) => {
                if (cancelled || (!creator && !updater)) return
                setPage((prev: any) => prev && prev.id === res.id ? {
                    ...prev,
                    createUserName: creator?.name,
                    createUserAvatar: creator?.avatar,
                    updateUserName: updater?.name,
                } : prev)
            })
        }

        const initialPage = props.initialPage && String(props.initialPage.id) === String(pageId)
            ? props.initialPage
            : undefined
        if (initialPage) {
            applyRecord(initialPage)
        } else {
            toggleLoading()
            service.pages.getPage(pageId!).then(applyRecord).catch((err: any) => {
                if (cancelled) return
                console.error('Failed to load page:', err)
                toast.error('Failed to load page content')
            }).finally(() => {
                if (!cancelled) toggleLoading()
            })
        }

        return () => {
            cancelled = true
            setPage(null)
            setEditorContentReady(false)
        }
    }, [pageId, props.initialPage, service, toggleLoading, updateMeta])

    // ---- Seed content: read from the block store, which is the authority ----

    // `undefined` while the read is in flight, `null` once it has failed.
    const [blockDoc, setBlockDoc] = useState<BlockStoreRead | null | undefined>(undefined)

    useEffect(() => {
        setBlockDoc(undefined)
        if (!pageId) return
        let cancelled = false
        documentOps.getPageDocument(pageId)
            .then((document) => {
                if (cancelled) return
                setBlockDoc({
                    doc: document.doc ?? document.content ?? null,
                    rev: toRev(document.rev),
                })
            })
            .catch((err: any) => {
                if (cancelled) return
                console.error('Failed to read the page from the block store:', err)
                setBlockDoc(null)
            })
        return () => { cancelled = true }
    }, [pageId, service, documentOps])

    // The legacy content column, parsed and HTML-unescaped off the render path.
    // No longer the authority — it survives only as the migration bridge below.
    const legacyContent = React.useMemo(() => {
        const content = page?.legacyContent as PageRecord['legacyContent']
        if (content == null) return undefined
        if (typeof content !== 'string') return content
        try {
            return JSON.parse(content.replaceAll("&lt;", "<").replaceAll("&gt;", ">"));
        } catch {
            return undefined;
        }
    }, [page?.legacyContent]);

    /**
     * What to seed a fresh Y.Doc from, and whether the block store produced it.
     *
     * `null` means "not decided yet", and it holds the editor back from mounting.
     * `CollaborationEditor` reads its `content` once, at seed time, so mounting
     * before this read lands would seed nothing into a page that has content — and
     * the host's first reconcile would then persist that emptiness.
     *
     * The rule itself lives in `chooseSeed`, where it is covered by
     * `check:seed`; the extra `!page` guard is this component's own, because the
     * legacy fallback cannot be evaluated before the page row arrives.
     */
    const seed = React.useMemo(
        () => (page ? chooseSeed(blockDoc, legacyContent) : null),
        [blockDoc, page, legacyContent],
    )

    // Favorite state for the current page
    const [isFavorited, setIsFavorited] = useState(false)
    const [favoriteToggling, setFavoriteToggling] = useState(false)

    const refreshFavoriteState = useCallback(async () => {
        if (!pageId) return
        try {
            const { records } = await service.pages.queryFavoritePages({ pageSize: 1000 })
            const pid = String(pageId)
            setIsFavorited(records.some((item) => String(item.id) === pid))
        } catch (err) {
            console.error('Failed to load favorite state:', err)
        }
    }, [pageId, service])

    useEffect(() => {
        refreshFavoriteState()
    }, [refreshFavoriteState])

    useEffect(() => service.changes.subscribe("page.favorite.changed", ({ payload }) => {
        if (payload.pageId === pageId) refreshFavoriteState()
    }), [pageId, refreshFavoriteState, service])

    // Publish this tab's editor for views living outside the editor subtree —
    // dock panels such as the outline, and the agent's document tools. The
    // *page* the user is looking at is published one level up by `PageHost` (it
    // also covers pages with no editor at all); this effect only contributes the
    // live editor instance, and only for the active, visible tab.
    //
    // `componentPresentation` is a page whose type declares an
    // `editor-component` renderer (a mind-map page seeds the document with its
    // canvas node). That page IS a document — the flag only hides the editor
    // chrome — so withholding its editor here left the agent with no editor at
    // all: editPage reported "无法取得编辑目标…的编辑器" on the page the user was
    // literally looking at. Publish it like any other document.
    useEffect(() => {
        if (!routeCacheActive || props.active === false || !pageId || !editorContentReady) return
        const instance = editor.current
        if (!instance) return

        setActiveEditor(instance, { pageId: String(pageId), spaceId: spaceId ? String(spaceId) : undefined })
        // Pass the instance too: the same page may also be open in a standalone
        // view, and its cleanup must not clear this publication.
        return () => clearActiveEditor(String(pageId), instance)
    }, [routeCacheActive, pageId, spaceId, props.active, editorContentReady])

    const toggleFavorite = useCallback(async () => {
        if (!pageId || favoriteToggling) return
        setFavoriteToggling(true)
        const prev = isFavorited
        // Optimistic update
        setIsFavorited(!prev)
        try {
            if (prev) {
                await service.pages.unfavoritePage(pageId)
                toast.success('Removed from favorites')
            } else {
                await service.pages.favoritePage(pageId)
                toast.success('Added to favorites')
            }
        } catch (err) {
            // Revert on failure
            setIsFavorited(prev)
            console.error('Failed to toggle favorite:', err)
            toast.error(prev ? 'Failed to remove favorite' : 'Failed to add favorite')
        } finally {
            setFavoriteToggling(false)
        }
    }, [pageId, isFavorited, favoriteToggling, service])

    // Keep the wide/narrow toggle in sync with the document.
    //
    // The title node's `fullWidth` attr is the persisted source of truth (it rides
    // the existing PATCH + Yjs sync chain), and this state is what feeds *both*
    // columns: `StyledEditor` ($fullWidth) and `PageHeader` (fullWidth prop). So it
    // must not be seeded once and then forgotten — a remote collaborator flipping
    // the toggle, a version restore, or the collaboration doc replacing our seed
    // rewrites the attr after mount. A stale state here renders the body column and
    // the header column at different widths, which looks exactly like
    // "标题/元信息缩进了，跟下方内容没对齐". Subscribe to doc changes instead,
    // mirroring the tab-strip title/icon sync below.
    useEffect(() => {
        if (!editorContentReady) return
        const ed = editor.current
        if (!ed) return

        const read = () => {
            const node = ed.state.doc.firstChild
            if (node && node.type.name === 'title') {
                setFullWidth(!!node.attrs.fullWidth)
            }
        }
        read()

        const onTransaction = ({ transaction }: { transaction: { docChanged: boolean } }) => {
            if (!transaction.docChanged) return
            read()
        }
        ed.on('transaction', onTransaction)
        return () => { ed.off('transaction', onTransaction) }
    }, [editorContentReady, pageId])

    // Keep the tab strip's icon (and title) in sync with the editor doc.
    //
    // The definitive source of truth for a page's emoji + title is the title
    // node inside the editor (see PageHeader — icon is stored under
    // `firstChild.attrs.icon`; the display title is the node's text content).
    // `getPage()` returns the last persisted values, but between the initial
    // fetch and every subsequent local/remote edit the tab strip would
    // otherwise show a stale (or missing) icon until page reload.
    //
    // Subscribe once the editor is content-ready and push updates on every
    // `docChanged` transaction (Tiptap's focus/blur meta transactions are
    // filtered out — see `Tiptap transaction listener filtering practice`).
    // Shallow-diff before dispatching so we don't churn Redux for unrelated
    // block edits, which fire many transactions per keystroke.
    useEffect(() => {
        if (!editorContentReady || !pageId) return
        const ed = editor.current
        if (!ed) return

        let lastIcon: string | undefined
        let lastTitle: string | undefined

        const readAndPush = () => {
            const node = ed.state.doc.firstChild
            if (!node || node.type.name !== 'title') return
            const iconAttr = (node.attrs as any)?.icon
            // IMAGE icons store a file name; only emoji text is usable as a tab icon.
            const icon = iconAttr?.type === 'IMAGE' ? undefined : iconAttr?.icon ?? undefined
            const title = node.textContent || undefined
            if (icon === lastIcon && title === lastTitle) return
            lastIcon = icon
            lastTitle = title
            updateMeta(pageId, { title, icon })
        }

        readAndPush()

        const onTx = ({ transaction }: { transaction: any }) => {
            if (!transaction.docChanged) return
            readAndPush()
        }
        ed.on('transaction', onTx)
        return () => { ed.off('transaction', onTx) }
    }, [editorContentReady, pageId, updateMeta])

    // Toggle wide/narrow mode. Persists by writing the `fullWidth` attr onto the
    // title node, which marks it dirty and rides the existing PATCH + Yjs sync
    // chain (same path as cover/icon). Store `null` for the default narrow mode
    // to match the attr's default and avoid persisting a redundant `false`.
    const toggleFullWidth = useCallback((next: boolean) => {
        setFullWidth(next)
        const ed = editor.current
        if (!ed) return
        const node = ed.state.doc.firstChild
        if (!node || node.type.name !== 'title') return
        ed.chain().command(({ tr }) => {
            tr.setNodeMarkup(0, undefined, { ...node.attrs, fullWidth: next || null })
            return true
        }).run()
    }, [])


    // Op-based auto-save via the shared page-save hook.
    // After each successful save, mirror the backend's update stamp locally so
    // the PageHeader metadata row shows a fresh "updated at" without a reload.
    const handleSaved = useCallback(() => {
        const now = new Date()
        const pad = (n: number) => String(n).padStart(2, '0')
        const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`
        setPage((prev: any) => prev ? {
            ...prev,
            updateTime: stamp,
            updateUser: userInfo?.id ?? prev.updateUser,
            updateUserName: userInfo?.name ?? prev.updateUserName,
        } : prev)
    }, [userInfo?.id, userInfo?.name])

    // Throttle page-tree invalidation caused by rapid title typing.
    const titleRefreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
    useEffect(() => {
        return () => {
            if (titleRefreshTimerRef.current) {
                clearTimeout(titleRefreshTimerRef.current)
                titleRefreshTimerRef.current = null
            }
        }
    }, [])

    const notifySaved = useCallback(({ titleChanged }: { titleChanged: boolean }) => {
        if (titleChanged) {
            if (titleRefreshTimerRef.current) {
                clearTimeout(titleRefreshTimerRef.current)
            }
            titleRefreshTimerRef.current = setTimeout(() => {
                if (spaceId && pageId) {
                    service.changes.emit("page.tree.changed", { spaceId, pageId })
                }
                titleRefreshTimerRef.current = null
            }, 400)
        }
        handleSaved()
    }, [handleSaved, pageId, service, spaceId])

    // Watch awareness for the host's presence. This is the fast half of noticing
    // a host leaving; the server still decides whether the session is over.
    // A guest uses the same signal, but never the countdown: it persists the
    // page itself when nobody holds the lease.
    const { hostPresent, hostSeen } = useHostPresence(provider?.awareness as any)

    const pageSave = usePageSave({
        editor: editor.current,
        pageId: pageId || null,
        // NOT gated on `active`: backgrounded tabs must keep auto-saving.
        // `seed.trusted` is part of the gate rather than a warning: the one thing
        // worse than not saving is saving content we could not verify.
        enabled: !props.readOnly && !!page && !!pageId && editorContentReady && !!seed?.trusted,
        // An editor mounted after the sync timeout is holding a placeholder, not
        // the page; persist nothing until the room has answered at least once.
        collaborationSynced: localFirst || syncStatus,
        clientId,
        // An invited guest may host the page itself when nobody holds the lease
        // (the inviter may not have opened it yet); the server preempts the
        // guest's lease once the real host claims it, so no `canHost: false`
        // here — writers are still gated on `session.isHost` below.
        guest: !!props.guestMode,
        presence: {
            connected: connectionStatus === 'connected',
            hostPresent,
            hostSeen,
        },
        // Sync never completed, so this client cannot claim its document matches
        // the server's; only a whole-document reconcile is safe from here.
        reconcileOnly: localFirst || (syncTimedOut && !syncStatus),
        documents: documentOps,
        // Title/icon/cover/tags live on the document's `title` node. Describing
        // them on every write is what lets a store that has no server-side
        // derivation (the local SQLite medium) keep the page row in step with
        // the body the user just saved.
        pageIdentity: () => readPageIdentity(editor.current),
        onSaved: notifySaved,
    })
    const { saving, dirty, error: saveError, progress: saveProgress, behindServer, session, saveNow } = pageSave
    const getTemplateCoverContent = useCallback(
        () => readTemplateCoverContent(editor.current, page?.title),
        [page?.title],
    )
    const adoptRev = (pageSave as typeof pageSave & {
        adoptRev: (rev: number | string | null | undefined) => void
    }).adoptRev

    // Declare the host role in awareness. Hocuspocus drops an awareness entry the
    // moment its connection goes, so this is what lets collaborators notice the
    // host leaving in under a second instead of waiting out the lease. The field
    // and value come from the reader's own module so the two cannot drift.
    useEffect(() => {
        const awareness = provider?.awareness
        if (!awareness) return
        awareness.setLocalStateField(
            HOST_AWARENESS_FIELD,
            session.isHost ? HOST_AWARENESS_HOST : 'collaborator',
        )
    }, [provider, session.isHost])

    // The session is over: this client may no longer edit. Going read-only is the
    // first thing that happens, before any dialog — the user must not be able to
    // keep typing into a document nobody is persisting.
    useEffect(() => {
        if (!session.sessionEnded) return
        editor.current?.setEditable(false)
        // The inner editor can be recreated (schema migration, provider change)
        // after the session ended; its editable state is seeded from props, so
        // re-apply whenever a new editor instance becomes ready.
    }, [session.sessionEnded, editorContentReady])

    // ...then leave. Automatic so an unattended tab does not sit on a dead
    // session, with a button for anyone who would rather not wait.
    const leaveEndedSession = useCallback(() => {
        navigator.go({ to: `/space-detail/${spaceId}` })
    }, [navigator, spaceId])

    useEffect(() => {
        if (!session.sessionEnded || !editorVisible) return
        const timer = setTimeout(leaveEndedSession, 6000)
        return () => clearTimeout(timer)
    }, [session.sessionEnded, editorVisible, leaveEndedSession])

    // Copy a shareable link to the current page to the clipboard
    const handleCopyLink = useCallback(async () => {
        const url = `${window.location.origin}/space-detail/${spaceId}/page/edit/${pageId}`
        try {
            await window.navigator.clipboard.writeText(url)
            toast.success(t('editor.linkCopied', 'Link copied'))
        } catch (err) {
            console.error('Failed to copy link:', err)
            toast.error(t('editor.linkCopyFailed', 'Failed to copy link'))
        }
    }, [spaceId, pageId, t])

    // Move the current page to trash, then return to the space
    const handleMoveToTrash = useCallback(async () => {
        if (!pageId) return
        try {
            await service.pages.movePageToTrash(pageId)
            toast.success(t('editor.movedToTrash', 'Moved to trash'))
            navigator.go({ to: `/space-detail/${spaceId}` })
        } catch (err) {
            console.error('Failed to move page to trash:', err)
            toast.error(t('editor.moveToTrashFailed', 'Failed to move to trash'))
        }
    }, [pageId, spaceId, navigator, service, t])

    // After a server-side rollback the editor's collab doc still holds the
    // pre-rollback content. Re-read the restored document from the block store and
    // push it into the editor (updates the Y.Doc so peers converge too), then
    // re-baseline the op tracker so autosave doesn't immediately push the restored
    // content back out as a fresh set of ops.
    //
    // Read from `/doc` rather than the page row: a restore lands in the block store
    // as a reconcile forward to a new rev, and the legacy content column is no
    // longer what that write updates. Reading it here would push the pre-rollback
    // content back over the restore.
    const handleVersionRestored = useCallback(async (restoredRev?: number | string | null) => {
        if (!pageId) return
        try {
            const [pageRecord, document] = await Promise.all([
                service.pages.getPage(pageId),
                documentOps.getPageDocument(pageId),
            ])
            setPage(toEditorPage(pageRecord))
            const restored = document.doc ?? document.content
            const ed = editor.current
            if (ed && restored) {
                ed.commands.setContent(restored)
                // The server already holds exactly this content, so re-baseline
                // rather than reconcile: the tracker must not turn the restore
                // into a fresh set of ops and push the page forward again.
                const opTracker = (ed.storage as any)?.opTracker
                opTracker?.resetBaseline?.()
                adoptRev(restoredRev ?? document.rev)
            }
            if (spaceId) {
                service.changes.emit("page.tree.changed", { spaceId, pageId })
            }
        } catch (err) {
            console.error('Failed to refresh page after restore:', err)
            toast.error(t('editor.version.refreshFailed', 'Restored on server — reload the page to see it'))
        }
    }, [pageId, service, documentOps, spaceId, t, adoptRev])

    // Markdown import handler
    const handleImportMarkdown = useCallback(() => {
        const input = document.createElement('input');
        input.type = 'file';
        input.accept = '.md,.markdown,.txt';
        input.style.display = 'none';

        input.onchange = async (e) => {
            const file = (e.target as HTMLInputElement).files?.[0];
            if (!file) return;

            try {
                const text = await file.text();
                const editorInstance = editor.current;
                if (!editorInstance) return;

                // Parse the markdown to extract title and body
                const normalizedText = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
                const lines = normalizedText.split('\n');
                let title = file.name.replace(/\.(md|markdown|txt)$/i, '');
                let bodyStartIndex = 0;

                // Extract first H1 as title
                for (let i = 0; i < lines.length; i++) {
                    const trimmed = lines[i].trim();
                    if (trimmed === '') continue;
                    if (trimmed.startsWith('# ')) {
                        title = trimmed.substring(2).trim();
                        bodyStartIndex = i + 1;
                    }
                    break;
                }

                const bodyMarkdown = lines.slice(bodyStartIndex).join('\n').trim();

                // Parse body markdown to ProseMirror-compatible nodes
                const contentNodes = bodyMarkdown ? parseMarkdownToNodes(bodyMarkdown) : [];

                // Construct proper document JSON with title + content
                const docContent = {
                    type: 'doc',
                    content: [
                        {
                            type: 'title',
                            content: [{
                                type: 'heading',
                                content: [{ type: 'text', text: title }]
                            }]
                        },
                        ...(contentNodes.length > 0 ? contentNodes : [{ type: 'paragraph' }])
                    ]
                };

                editorInstance.commands.setContent(docContent);
                toast.success(`Imported "${file.name}" successfully`);
            } catch (err) {
                console.error('Error importing markdown:', err);
                toast.error('Failed to import markdown file');
            }
        };

        document.body.appendChild(input);
        input.click();
        document.body.removeChild(input);
    }, [editor]);

    const createUserCheckpoint = useCallback(async () => {
        // Ctrl+S is a document-level shortcut: a hidden, cached workspace must
        // not checkpoint a page the user cannot see.
        if (!routeCacheActive || props.active === false || !pageId || checkpointInFlightRef.current) return
        checkpointInFlightRef.current = true
        try {
            // A checkpoint must describe everything visible in the editor. Do not
            // materialize it until the pending op/reconcile write has completed.
            try {
                await saveNow()
            } catch (err) {
                console.error('Failed to flush page before checkpoint:', err)
                toast.error(t('editor.version.checkpointSaveFailed', 'Save failed — checkpoint was not created'))
                return
            }

            try {
                // The medium decides what to do with the snapshot: the cloud
                // already holds the document, the local store needs it to make
                // the checkpoint self-contained (and to work offline).
                await documentOps.createPageCheckpoint(pageId, clientId, undefined, {
                    doc: editor.current?.state.doc.toJSON(),
                    metadata: readPageIdentity(editor.current),
                })
                toast.success(t('editor.version.checkpointSuccess', 'Checkpoint created'))
            } catch (err) {
                console.error('Failed to create page checkpoint:', err)
                toast.error(t('editor.version.checkpointFailed', 'Failed to create checkpoint'))
            }
        } finally {
            checkpointInFlightRef.current = false
        }
    }, [routeCacheActive, props.active, pageId, saveNow, clientId, service, t])

    useKeyPress(["ctrl.s"], (e) => {
        e.preventDefault()
        if (e.repeat || checkpointInFlightRef.current) return
        void createUserCheckpoint()
    })

    // Markdown export: serialize the doc via the built-in tiptap-markdown
    // extension and download it as a .md file. The custom `title` node is
    // stripped from the serialized body and re-emitted as a proper H1 so the
    // output round-trips with `handleImportMarkdown` above.
    const handleExportMarkdown = useCallback(() => {
        const ed = editor.current
        if (!ed) return
        try {
            const markdownStorage = (ed.storage as any)?.markdown
            const doc = ed.state.doc
            const first = doc.firstChild
            const title = (first?.type.name === 'title' && first.textContent) || page?.title || 'document'

            let bodyMd: string
            if (markdownStorage?.serializer && first?.type.name === 'title') {
                // Serialize everything after the title node
                const bodyDoc = doc.type.create(doc.attrs, doc.content.cut(first.nodeSize, doc.content.size))
                bodyMd = markdownStorage.serializer.serialize(bodyDoc)
            } else {
                bodyMd = markdownStorage?.getMarkdown?.() ?? ed.getText()
            }

            const md = `# ${title}\n\n${bodyMd}`.trimEnd() + '\n'
            const blob = new Blob([md], { type: 'text/markdown;charset=utf-8' })
            const url = URL.createObjectURL(blob)
            const a = document.createElement('a')
            a.href = url
            a.download = `${title}.md`
            document.body.appendChild(a)
            a.click()
            document.body.removeChild(a)
            URL.revokeObjectURL(url)
        } catch (err) {
            console.error('Failed to export markdown:', err)
            toast.error(t('editor.exportMarkdownFailed', 'Failed to export as Markdown'))
        }
    }, [page?.title, t])

    // Get current status display
    const statusDisplay = getStatusDisplay(saving, dirty, saveError, saveProgress,
        // A guest never shows the disconnected-host countdown: it hosts the page
        // itself when the lease is free, and before that its changes are simply
        // not persisted yet.
        session.hostDisconnected && !props.guestMode
            ? { reason: 'waitingForHost' as const, hostName: session.lastHostName }
            : !props.readOnly && syncTimedOut && !syncStatus
                ? { reason: 'notSynced' as const }
                : !props.readOnly && !session.isHost && !session.alive && (session.claimFailed || props.guestMode)
                    ? { reason: 'noSession' as const }
                    : behindServer
                        ? { reason: 'behind' as const }
                        : session.alive && !session.isHost
                            ? { reason: 'collaborator' as const, hostName: session.hostName }
                            : null)


    return pageLoading ? <div className="w-full h-full">
        <header className="h-11 w-full flex flex-row justify-between px-1 border-b relative">
            <div className="flex flex-row items-center gap-2 px-1">
                <Skeleton className="h-5 w-48" />
            </div>
            <div className="flex flex-row items-center gap-1 px-1">
                <Skeleton className="h-8 w-20" />
                <Skeleton className="h-8 w-10" />
                <Skeleton className="h-8 w-10" />
                <Separator orientation="vertical" />
                <Skeleton className="h-8 w-10" />
                <Skeleton className="h-8 w-10" />
                <Skeleton className="h-8 w-10" />
            </div>
        </header>
        <main className="w-full flex flex-row justify-center p-8">
            <div className="w-full max-w-[900px] flex flex-col gap-6">
                {/* Title Skeleton */}
                <div className="flex flex-col gap-3">
                    <Skeleton className="h-12 w-3/4" />
                    <Skeleton className="h-4 w-1/2" />
                </div>
                {/* Content Skeleton */}
                <div className="flex flex-col gap-4">
                    <Skeleton className="h-6 w-full" />
                    <Skeleton className="h-6 w-full" />
                    <Skeleton className="h-6 w-5/6" />
                    <Skeleton className="h-32 w-full rounded-lg" />
                    <Skeleton className="h-6 w-full" />
                    <Skeleton className="h-6 w-4/5" />
                    <Skeleton className="h-6 w-full" />
                    <Skeleton className="h-24 w-full rounded-lg" />
                </div>
            </div>
        </main>
    </div> : (page && <div className="w-full h-full flex flex-col">
        <header className="h-11 flex-shrink-0 w-full flex flex-row justify-between px-1 border-b relative">
            <div className="flex flex-row items-center gap-2 px-1 text-sm flex-1 min-w-0 overflow-hidden">
                <PageBreadcrumb
                    currentPageId={pageId!}
                    pageTree={page.parents}
                    spaceId={spaceId!}
                    currentTitle={page.title}
                />
            </div>
            <div className="flex flex-row items-center gap-1 px-1 flex-shrink-0">
                {/* Collaboration Status and Users */}
                {provider && (
                    <>
                        {/* Connection Status - minimal dot indicator */}
                        <div className="flex items-center gap-1.5 px-2 py-1 rounded-md hover:bg-muted/50 transition-colors cursor-default">
                            <div className={`
                                h-2 w-2 rounded-full transition-colors
                                ${connectionStatus === 'connected'
                                    ? 'bg-emerald-500 shadow-[0_0_6px_rgba(16,185,129,0.5)]'
                                    : connectionStatus === 'connecting'
                                        ? 'bg-amber-500 animate-pulse'
                                        : 'bg-red-500'}
                            `} />
                            <span className="text-xs text-muted-foreground">
                                {connectionStatus === 'connected' ? 'Synced'
                                    : connectionStatus === 'connecting' ? 'Syncing...'
                                        : 'Offline'}
                            </span>
                        </div>

                        {/* Active Users - cleaner avatar group */}
                        {users.length > 0 && (
                            <>
                                <div className="h-5 w-px bg-border" />
                                <div className="flex -space-x-2">
                                    {users.slice(0, 3).map((u) => (
                                        <div
                                            key={u.clientId}
                                            className="relative h-6 w-6 rounded-full ring-2 ring-background flex items-center justify-center text-[10px] font-semibold text-white cursor-default transition-transform hover:scale-110 hover:z-10 shadow-sm"
                                            style={{ backgroundColor: u.user?.color || '#6366f1' }}
                                            title={u.user?.name || 'Anonymous'}
                                        >
                                            {(u.user?.name || 'A').charAt(0).toUpperCase()}
                                            <div className="absolute -bottom-0.5 -right-0.5 h-2 w-2 rounded-full bg-emerald-500 ring-[1.5px] ring-background" />
                                        </div>
                                    ))}
                                    {users.length > 3 && (
                                        <div className="h-6 w-6 rounded-full ring-2 ring-background bg-muted flex items-center justify-center text-[10px] font-medium text-muted-foreground transition-transform hover:scale-110 hover:z-10">
                                            +{users.length - 3}
                                        </div>
                                    )}
                                </div>
                            </>
                        )}

                        {/* Share Button — cloud-only: hidden for invitation guests and
                            the signed-out local workspace. */}
                        {!props.guestMode && Boolean(getAccessToken()) && (
                            <>
                                <SharePanel pageTitle={page?.title}>
                                    <Button variant="ghost" size="sm" className="h-7 px-2 gap-1 text-muted-foreground hover:text-foreground">
                                        <UserPlus className="h-3.5 w-3.5" />
                                        <span className="hidden sm:inline text-xs">Share</span>
                                    </Button>
                                </SharePanel>
                                <Separator orientation="vertical" className="h-5" />
                            </>
                        )}
                    </>
                )}

                {/* Auto-save Status — always visible */}
                <div className={`flex items-center gap-1 px-2 py-1 text-xs ${statusDisplay.className}`}>
                    {statusDisplay.icon}
                    <span>{statusDisplay.text}</span>
                </div>
                <Separator orientation="vertical" className="h-5" />
                {/* Favorite — hidden for guests: favorites belong to a space identity. */}
                {!props.guestMode && <Button
                    variant="ghost"
                    size="icon"
                    className="h-7 w-7"
                    onClick={toggleFavorite}
                    disabled={favoriteToggling || !pageId}
                    aria-label={isFavorited ? 'Remove from favorites' : 'Add to favorites'}
                    title={isFavorited ? 'Remove from favorites' : 'Add to favorites'}
                >
                    <Star className={`h-3.5 w-3.5 ${isFavorited ? 'fill-yellow-400 text-yellow-400' : ''}`} />
                </Button>}
                <DropdownMenu>
                    <DropdownMenuTrigger><Button variant="ghost" size="icon" className="h-7 w-7"><MoreHorizontal className="h-3.5 w-3.5" /></Button></DropdownMenuTrigger>
                    <DropdownMenuContent className="w-[260px]">
                        <DropdownMenuGroup className={componentPresentation ? "hidden" : undefined}>
                            <DropdownMenuItem
                                className="flex flex-row justify-between"
                                onSelect={(e) => e.preventDefault()}
                            >
                                <div className="flex flex-row items-center gap-2">
                                    <List className="h-4 w-4" />
                                    <span>{t('editor.showToc', '显示目录')}</span>
                                </div>
                                <Switch checked={showToc} onCheckedChange={setShowToc} />
                            </DropdownMenuItem>
                            <DropdownMenuItem
                                className="flex flex-row justify-between"
                                onSelect={(e) => e.preventDefault()}
                            >
                                <div className="flex flex-row items-center gap-2">
                                    <MoveHorizontal className="h-4 w-4" />
                                    <span>{t('editor.fullWidth', '全宽模式')}</span>
                                </div>
                                <Switch checked={fullWidth} onCheckedChange={toggleFullWidth} />
                            </DropdownMenuItem>
                        </DropdownMenuGroup>
                        <DropdownMenuSeparator className={componentPresentation ? "hidden" : undefined} />
                        <DropdownMenuGroup>
                            {!componentPresentation && !props.guestMode && <TemplateCreator mode="page" pageId={pageId!} defaultName={page?.title} beforeSave={saveNow} getCoverContent={getTemplateCoverContent} className="flex flex-row items-center gap-2 w-full relative select-none rounded-sm px-2 py-1.5 text-sm outline-none cursor-default hover:bg-accent hover:text-accent-foreground">
                                <BookTemplate className="h-4 w-4" />
                                <span>{t('editor.saveAsTemplate', 'Save as template')}</span>
                            </TemplateCreator>}
                            <DropdownMenuItem onClick={handleCopyLink}>
                                <div className="flex flex-row items-center gap-2">
                                    <Link className="h-4 w-4" />
                                    <span>{t('editor.copyLink', 'Copy link')}</span>
                                </div>
                            </DropdownMenuItem>
                            {/* Relation graph — a space-level dock panel, not part of the guest workspace. */}
                            {!props.guestMode && <DropdownMenuItem
                                onClick={() => hostEvent.emit(TOGGLE_DOCK_PANEL, { id: 'graph' })}
                                disabled={!pageId || !spaceId}
                            >
                                <div className="flex flex-row items-center gap-2">
                                    <Network className="h-4 w-4" />
                                    <span>{t('editor.relationGraph', 'Relation graph')}</span>
                                </div>
                            </DropdownMenuItem>}
                            <DropdownMenuItem
                                className={componentPresentation ? "hidden" : undefined}
                                onClick={() => setPresentationOpen(true)}
                                disabled={!editorContentReady}
                            >
                                <div className="flex flex-row items-center gap-2">
                                    <Presentation className="h-4 w-4" />
                                    <span>{t('editor.presentation', '演示模式')}</span>
                                </div>
                            </DropdownMenuItem>
                            {/* Version history — not offered in the guest workspace. */}
                            {!props.guestMode && <DropdownMenuItem
                                className={componentPresentation ? "hidden" : undefined}
                                onClick={() => setVersionHistoryOpen(true)}
                                disabled={!pageId}
                            >
                                <div className="flex flex-row items-center gap-2">
                                    <History className="h-4 w-4" />
                                    <span>{t('editor.versionHistory', 'Version history')}</span>
                                </div>
                            </DropdownMenuItem>}
                            {/* Move to trash — destructive, and the guest's capability is invitation-scoped. */}
                            {!props.guestMode && <DropdownMenuItem
                                className="text-destructive focus:text-destructive"
                                onClick={handleMoveToTrash}
                            >
                                <div className="flex flex-row items-center gap-2">
                                    <Trash2 className="h-4 w-4" />
                                    <span>{t('editor.moveToTrash', 'Move to trash')}</span>
                                </div>
                            </DropdownMenuItem>}
                        </DropdownMenuGroup>
                        <DropdownMenuSeparator className={componentPresentation ? "hidden" : undefined} />
                        <DropdownMenuGroup className={componentPresentation ? "hidden" : undefined}>
                            <DropdownMenuSub>
                                <DropdownMenuSubTrigger>
                                    <div className="flex flex-row items-center gap-2">
                                        <Download className="h-4 w-4" />
                                        <span>{t('editor.import', 'Import')}</span>
                                    </div>
                                </DropdownMenuSubTrigger>
                                <DropdownMenuPortal>
                                    <DropdownMenuSubContent>
                                        <DropdownMenuItem onClick={handleImportMarkdown}>
                                            <div className="flex flex-row items-center gap-2">
                                                <FileText className="h-4 w-4" />
                                                <span>{t('editor.fromMarkdown', 'From Markdown')}</span>
                                            </div>
                                        </DropdownMenuItem>
                                    </DropdownMenuSubContent>
                                </DropdownMenuPortal>
                            </DropdownMenuSub>
                            <DropdownMenuSub>
                                <DropdownMenuSubTrigger>
                                    <div className="flex flex-row items-center gap-2">
                                        <Upload className="h-4 w-4" />
                                        <span>{t('editor.export', 'Export')}</span>
                                    </div>
                                </DropdownMenuSubTrigger>
                                <DropdownMenuPortal>
                                    <DropdownMenuSubContent>
                                        <DropdownMenuItem onClick={async () => {
                                            if (!hasFeature(ENTITLEMENT_CODES.EXPORT_PDF)) {
                                                toast.error(t('settings.subscription.locked', '需升级'))
                                                return
                                            }
                                            if (editor.current) {
                                                exportToPDF(editor.current.view, {
                                                    filename: `${page.title || 'document'}.pdf`,
                                                    format: 'a4',
                                                    orientation: 'portrait',
                                                    margin: 10
                                                });
                                            }
                                        }}>
                                            <div className="flex flex-row items-center gap-2">
                                                <FileIcon className="h-4 w-4" />
                                                <span>{t('editor.asPdf', 'As PDF')}{!hasFeature(ENTITLEMENT_CODES.EXPORT_PDF) ? ' · ' + t('settings.subscription.locked', '需升级') : ''}</span>
                                            </div>
                                        </DropdownMenuItem>
                                        <DropdownMenuItem onClick={handleExportMarkdown}>
                                            <div className="flex flex-row items-center gap-2">
                                                <FileText className="h-4 w-4" />
                                                <span>{t('editor.asMarkdown', 'As Markdown')}</span>
                                            </div>
                                        </DropdownMenuItem>
                                    </DropdownMenuSubContent>
                                </DropdownMenuPortal>
                            </DropdownMenuSub>
                        </DropdownMenuGroup>
                    </DropdownMenuContent>
                </DropdownMenu>
            </div>
        </header>
        <main className="w-full flex-1 min-h-0">
            {
                page && seed && (localFirst || syncStatus || syncTimedOut) && <CollaborationEditor
                    pageInfo={page}
                    ref={editor}
                    synced={localFirst || syncStatus}
                    provider={provider}
                    pageDocuments={documentOps}
                    className="h-full"
                    id={pageId as string}
                    user={collaborationUser}
                    token={getAccessToken() || ''}
                    toc={!componentPresentation && showToc}
                    fullWidth={componentPresentation || fullWidth}
                    withTitle={true}
                    isEditable={!props.readOnly}
                    toolbar={!componentPresentation}
                    statusBar={!componentPresentation}
                    extensionPageFooters={!componentPresentation}
                    changeTrackerBar={!componentPresentation}
                    mobileToolbar={!componentPresentation}
                    width="w-full"
                    content={seed.doc as any}
                    onContentReady={() => setEditorContentReady(true)}
                />
            }
        </main>
        {!componentPresentation && <PageVersionHistory
            open={versionHistoryOpen}
            onOpenChange={setVersionHistoryOpen}
            pageId={pageId}
            clientId={clientId}
            saveNow={saveNow}
            onRestored={handleVersionRestored}
        />}
        {/* 放映模式：挂载即打开（内部自行请求浏览器全屏），关闭即卸载 */}
        {!componentPresentation && presentationOpen && (
            <PresentationMode
                editor={editor.current}
                onClose={() => setPresentationOpen(false)}
            />
        )}
        {/* The host left and its lease expired, so nothing is persisting this page
            any more. The editor is already read-only by this point; this only
            explains why and gets the user out. Intentionally not dismissible:
            staying would mean looking at a document that cannot be edited. */}
        <AlertDialog open={session.sessionEnded && editorVisible}>
            <AlertDialogContent>
                <AlertDialogHeader>
                    <AlertDialogTitle>
                        {t('inviteCollaboration.sessionEnded.title', 'Session Ended')}
                    </AlertDialogTitle>
                    <AlertDialogDescription>
                        {t('inviteCollaboration.sessionEnded.message', {
                            defaultValue: 'The collaboration host ({{name}}) has left the session. You will be redirected shortly.',
                            name: session.lastHostName ?? t('inviteCollaboration.header.host', 'Host'),
                        })}
                    </AlertDialogDescription>
                </AlertDialogHeader>
                <AlertDialogFooter>
                    <AlertDialogAction onClick={leaveEndedSession}>
                        {t('inviteCollaboration.sessionEnded.exitNow', 'Exit Now')}
                    </AlertDialogAction>
                </AlertDialogFooter>
            </AlertDialogContent>
        </AlertDialog>
    </div>)
}