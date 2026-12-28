
import { SiderMenu } from "./components/SiderMenu"
import { useContext, useEffect, useState } from "react"
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogTitle, AlertDialogTrigger, Badge, Item, ItemContent, ItemDescription, ItemTitle, Rate, SparklesText, cn, useIsMobile, useVirtualKeyboard, Button, bootSplashDismiss, bootSplashReady, setBootPhase } from "@kn/ui"
import { TourHost } from "./components/Tour/TourHost"
import { ChevronLeft } from "@kn/icon"
import { MobileTabBar } from "./components/mobile/MobileTabBar"
import { useApi, APIS, useAsyncEffect, useLocation, useMatches, useNavigator, usePluginRoutes, useUploadFile, matchPath, getAccessToken, getRefreshToken, getTokenContextState, clearContextSensitiveClientState, clearTokens, normalizeTokenResponse, notifyContextChanged, saveTokens, useDispatch, AppContext, event, PLUGIN_CHANGED, PLUGIN_INIT_SUCCESS, REMOTE_PLUGIN_CHANGE_SOURCES, type PluginChangeSource, TOGGLE_AI_ASSISTANT, TOGGLE_DOCK_PANEL, dockRuntime, logger, useDesktop, i18n, pluginRuntimeHealth, type PluginQuarantineRecord } from "@kn/common"
import { toast } from "@kn/ui"
import React from "react"
import { MobilePageHeaderProvider, useMobilePageHeader } from "@kn/common"
import { resolvePluginBootOutcome, summarizePluginBootFailures, type PluginBootFailure } from "./plugin-boot"
import { OffscreenEditorHost } from "./ai/offscreen"
import { CaptureTitleButton } from "./capture/CaptureTitleButton"
import { AppMenuButton } from "./components/AppMenuButton"
import { DockHost } from "./components/Dock"
import { AgentDocumentHost } from "./ai/agentdoc"
import { UploadTaskHost } from "./components/UploadTasks/UploadTaskHost"
import { SettingsHost } from "./components/settings/SettingsHost"
import { toRemotePluginDescriptor, type PluginRecord } from "./components/Shop/plugin-model"
import { RouteCacheOutlet } from "./routing/RouteCacheOutlet"
import { isRouteCacheDisabledByFlag } from "./routing/route-cache"

interface LayoutProps {
    onPluginsReady: (ready: boolean) => void
}

/**
 * Normalize the installed-plugin response into descriptors.
 *
 * A record missing its runtime metadata is a *plugin-level* problem: skip it and
 * keep the rest, the boot degrades (see `plugin-boot.ts`). A response that is not
 * a list at all is a *discovery* problem: the shell has no idea which plugins the
 * account has — an empty list looks exactly like "no plugins installed" — so it
 * must not mount editable documents. That case returns `discoveryFailed` and
 * `Layout` turns it into the retry screen instead of a toast.
 */
const normalizeInstalledPlugins = (value: unknown) => {
    if (!Array.isArray(value)) {
        logger.warn('Installed plugin response is not an array; treating the installed set as unknown')
        return {
            plugins: [],
            invalidPlugins: [] as string[],
            discoveryFailed: true,
        }
    }

    const plugins: NonNullable<ReturnType<typeof toRemotePluginDescriptor>>[] = []
    const invalidPlugins: string[] = []
    value.forEach((entry: unknown) => {
        const record = entry && typeof entry === 'object'
            ? entry as PluginRecord
            : null
        const plugin = toRemotePluginDescriptor(record)
        if (plugin) {
            plugins.push(plugin)
            return
        }

        const name = record?.name || record?.pluginKey || 'unknown'
        invalidPlugins.push(name)
        logger.warn('Skipping installed plugin with incomplete runtime metadata', {
            name: record?.name,
            pluginKey: record?.pluginKey,
            currentVersionId: record?.currentVersionId,
        })
    })

    return { plugins, invalidPlugins, discoveryFailed: false }
}

// Mobile top app bar. Navigation lives in the bottom MobileTabBar; this bar is
// purely contextual — back button + page title/icon + page-contributed actions
// (e.g. a space's page-tree trigger), all driven by MobilePageHeaderContext.
const MobileAppBar: React.FC = () => {
    const { headerInfo } = useMobilePageHeader();

    const handleBack = () => {
        window.history.back();
    };

    return (
        <header className="sticky top-0 z-40 border-b bg-background/95 backdrop-blur pt-safe">
            <div className="flex items-center justify-between gap-2 px-2 h-14">
                {/* Left side - back button + title, or brand on top-level pages */}
                <div className="flex items-center gap-1 flex-1 min-w-0">
                    {headerInfo ? (
                        <>
                            <Button variant="ghost" size="icon" onClick={handleBack} className="flex-shrink-0">
                                <ChevronLeft className="h-5 w-5" />
                            </Button>
                            <div className="flex items-center gap-2 min-w-0 overflow-hidden">
                                {headerInfo.icon && <span className="text-lg flex-shrink-0">{headerInfo.icon}</span>}
                                <span className="text-sm font-medium truncate">{headerInfo.title}</span>
                            </div>
                        </>
                    ) : (
                        <div className="px-2">
                            <SparklesText className="text-[24px]" sparklesCount={3} text="KN" />
                        </div>
                    )}
                </div>

                {/* Right side - page-contributed actions (e.g. page-tree drawer trigger) */}
                <div className="flex items-center gap-1 flex-shrink-0">
                    {headerInfo?.actions}
                </div>
            </div>
        </header>
    );
};

export function Layout({ onPluginsReady }: LayoutProps) {

    const dispatch = useDispatch()
    const navigator = useNavigator()
    const location = useLocation()
    const isWorkspaceRoute = location.pathname.startsWith('/space-detail/')
    /**
     * Public share viewer: no agent, so no dock — a visitor must not get the
     * workspace's side panels (or its running conversations) injected.
     */
    const isShareRoute = location.pathname.startsWith('/share/')
    // Space / page the shell dock renders against. Parsed from the route so the
    // dock can live in the app shell instead of the workspace page subtree.
    //
    // Two page surfaces exist: the workspace editor
    // (`/space-detail/:id[/page/edit/:pageId]`) and the standalone page a pinned
    // shortcut / startup page opens (`/page/:spaceId/:pageId`). Both must hand
    // the dock a page context, or its panels lose the editor on pinned pages.
    const workspaceMatch = location.pathname.match(
        /^\/(?:space-detail\/([^/]+)(?:\/page\/edit\/([^/]+))?|page\/([^/]+)\/([^/]+))/
    )
    const workspaceSpaceId = workspaceMatch?.[1] ?? workspaceMatch?.[3]
    const workspacePageId = workspaceMatch?.[2] ?? workspaceMatch?.[4]
    // A page can opt out of the shell's single route card and lay out its own
    // panes (workspace-style). Baked routes carry the flag on their route
    // `handle`; a route registered after the router was built (plugin studio's
    // dev build) is only known to the live registry, so fall back to matching it.
    const matches = useMatches()
    const pluginRoutes = usePluginRoutes()
    // `matches[0]` is the shell layout route, `matches[1]` the page route inside
    // it — the same index `resolveRouteCachePolicy` reads, so a full-bleed page
    // with nested children keeps the flag on every child path.
    const pageHandle = matches[1]?.handle as { fullBleed?: boolean } | undefined
    const routeFullBleed = pageHandle?.fullBleed === true
        || pluginRoutes.some((route) => (
            route.fullBleed === true
            && Boolean(route.path)
            && Boolean(matchPath(route.path as string, location.pathname))
        ))
    const { pluginManager } = useContext(AppContext)
    /** Host-triggered recovery mode: only the system plugin set is active. */
    const safeMode = React.useMemo(() => {
        try {
            return new URLSearchParams(window.location.search).get('knSafeMode') === '1'
        } catch {
            return false
        }
    }, [])
    const [pluginsLoaded, setPluginsLoaded] = useState(false)
    const [pluginLoadError, setPluginLoadError] = useState<unknown>(null)
    const [refreshFlag, setRefreshFlag] = useState(0)
    /** Id of the current degraded-boot toast, so a retry/report can dismiss it. */
    const bootFailureToastRef = React.useRef<string | number | null>(null)
    /** Per-plugin quarantine notices, so a repeated report replaces its own toast. */
    const healthToastRefs = React.useRef(new Map<string, string | number>())

    /**
     * Report plugins that failed to load without stopping the boot.
     *
     * One broken artifact used to throw right after `pluginManager.init()`, which
     * put the whole application behind a retry-only screen ("Failed to load
     * required plugins: <name>"): installing any plugin that later broke made the
     * workspace unreachable, including the plugin manager needed to remove it. A
     * failed plugin is a missing feature, not a broken app, so the shell boots with
     * what did load, logs every failure with its reason, and shows one non-blocking
     * toast — with a retry, because a transient fetch/404 is the common case.
     *
     * The report is best-effort: a broken toast/i18n must not turn a degraded boot
     * into a fatal one, so the whole notification path is guarded.
     *
     * Only a failure to *discover* the installed set is still fatal; see
     * `plugin-boot.ts` for the policy and the catch block below for the reason.
     */
    const reportPluginBootFailures = React.useCallback(
        (failedPlugins: string[], failures: PluginBootFailure[]) => {
            const report = summarizePluginBootFailures(failedPlugins, failures)
            if (report.total === 0) return

            logger.warn(
                `Booting without ${report.total} plugin(s) that failed to load: ${report.summary}`,
                { failedPlugins, failures },
            )

            try {
                const more = report.hidden > 0
                    ? i18n.t('pluginBoot.moreFailed', {
                        count: report.hidden,
                        defaultValue: '(+{{count}} more)',
                    })
                    : ''
                const description = i18n.t('pluginBoot.failedDescription', {
                    count: report.total,
                    details: report.summary,
                    defaultValue: 'Skipped {{count}} plugin(s): {{details}}. The workspace started without them.',
                })
                // Replace a previous degraded-boot toast instead of stacking stale
                // ones when a re-init (or a retry) fails the same plugins again.
                if (bootFailureToastRef.current !== null) {
                    toast.dismiss(bootFailureToastRef.current)
                }
                bootFailureToastRef.current = toast.warning(
                    i18n.t('pluginBoot.failedTitle', { defaultValue: 'Some plugins failed to load' }),
                    {
                        description: more ? `${description} ${more}` : description,
                        duration: 12000,
                        action: {
                            label: i18n.t('pluginBoot.retry', { defaultValue: 'Retry' }),
                            onClick: () => {
                                if (bootFailureToastRef.current !== null) {
                                    toast.dismiss(bootFailureToastRef.current)
                                    bootFailureToastRef.current = null
                                }
                                setRefreshFlag(flag => flag + 1)
                            },
                        },
                    },
                )
            } catch (error) {
                logger.warn('Failed to show the degraded-boot notice; continuing without it', error)
            }
        },
        [],
    )

    /**
     * Tell the user a plugin was disabled for repeated runtime failures, with a
     * one-click re-enable. Best-effort like the boot notice above: a broken
     * toast/i18n must never turn fault isolation into a new failure path.
     *
     * Host-owned plugins are never removed from the active registry, so they are
     * skipped here (their failure belongs to the app, not to an installable
     * plugin the user can disable).
     */
    const showQuarantineNotice = React.useCallback(
        (record: PluginQuarantineRecord) => {
            if (!pluginManager) return
            try {
                if (
                    pluginManager.hasPlugin(record.pluginKey)
                    || (record.pluginName ? pluginManager.hasPlugin(record.pluginName) : false)
                ) return

                const name = record.pluginName || record.pluginKey
                const previous = healthToastRefs.current.get(record.pluginKey)
                if (previous !== undefined) toast.dismiss(previous)
                const id = toast.warning(
                    i18n.t('pluginHealth.quarantinedTitle', {
                        name,
                        defaultValue: 'Plugin disabled: {{name}}',
                    }),
                    {
                        description: i18n.t('pluginHealth.quarantinedDescription', {
                            defaultValue: 'It failed repeatedly and was disabled to keep the workspace usable. Your settings are kept.',
                        }),
                        duration: 20000,
                        action: {
                            label: i18n.t('pluginHealth.reenable', { defaultValue: 'Re-enable' }),
                            onClick: () => {
                                void (async () => {
                                    try {
                                        const active = await pluginManager.retryPlugin(record.pluginKey)
                                        if (active) {
                                            toast.success(i18n.t('pluginHealth.reenabled', {
                                                name,
                                                defaultValue: '{{name}} was re-enabled',
                                            }))
                                        } else {
                                            toast.error(i18n.t('pluginHealth.reenableFailed', {
                                                name,
                                                defaultValue: '{{name}} could not be re-enabled; try reinstalling it',
                                            }))
                                        }
                                    } catch (error) {
                                        logger.warn('Failed to re-enable a quarantined plugin', error)
                                        toast.error(i18n.t('pluginHealth.reenableFailed', {
                                            name,
                                            defaultValue: '{{name}} could not be re-enabled; try reinstalling it',
                                        }))
                                    }
                                })()
                            },
                        },
                    },
                )
                healthToastRefs.current.set(record.pluginKey, id)
            } catch (error) {
                logger.warn('Failed to show the plugin quarantine notice; continuing without it', error)
            }
        },
        [pluginManager],
    )

    // A quarantine can happen any time a plugin renders, runs a command or
    // executes an Agent tool. The PluginManager has already dropped it from the
    // active set by the time this listener runs; this only surfaces the notice.
    useEffect(() => {
        if (!pluginManager) return
        const unsubscribe = pluginRuntimeHealth.subscribe((healthEvent) => {
            if (healthEvent.type === 'quarantined') {
                showQuarantineNotice(healthEvent.record)
            }
        })
        return unsubscribe
    }, [pluginManager, showQuarantineNotice])

    // Quarantine decisions restored from a previous session were skipped during
    // boot, so there is no live event for them — surface them once the workspace
    // is up.
    useEffect(() => {
        if (!pluginManager || !pluginsLoaded) return
        for (const record of pluginRuntimeHealth.listQuarantined()) {
            showQuarantineNotice(record)
        }
    }, [pluginManager, pluginsLoaded, showQuarantineNotice])

    // The native recovery dialog can boot the renderer in safe mode. Make the
    // state visible and give the user a deliberate way back without editing the URL.
    useEffect(() => {
        if (!safeMode || !pluginsLoaded) return
        try {
            toast.warning(i18n.t('pluginHealth.safeModeTitle', {
                defaultValue: 'Safe mode',
            }), {
                description: i18n.t('pluginHealth.safeModeDescription', {
                    defaultValue: 'Third-party plugins are disabled for this session. Core features still work.',
                }),
                duration: 30000,
                action: {
                    label: i18n.t('pluginHealth.exitSafeMode', { defaultValue: 'Exit safe mode' }),
                    onClick: () => {
                        try {
                            const url = new URL(window.location.href)
                            url.searchParams.delete('knSafeMode')
                            window.history.replaceState(
                                null,
                                '',
                                `${url.pathname}${url.search}${url.hash}`,
                            )
                        } finally {
                            window.location.reload()
                        }
                    },
                },
            })
        } catch (error) {
            logger.warn('Failed to show the safe-mode notice; continuing in safe mode', error)
        }
    }, [safeMode, pluginsLoaded])

    // The pre-mount boot splash (static HTML injected into index.html) is the
    // only loading screen the user should see: this keeps its copy in sync with
    // what the shell is doing, fades it out the moment the workspace is ready,
    // and gets it out of the way when the plugin load fails and the retry card
    // needs the viewport.
    useEffect(() => {
        if (pluginLoadError) {
            bootSplashDismiss()
            return
        }
        if (pluginsLoaded) {
            bootSplashReady()
        } else {
            setBootPhase('workspace')
        }
    }, [pluginsLoaded, pluginLoadError])
    // Keep-alive is on by default; the localStorage escape hatch only needs to be
    // read once because toggling it requires a reload anyway (see route-cache.ts).
    const routeCacheDisabled = React.useMemo(() => isRouteCacheDisabledByFlag(), [])
    const webBootMode = (window as any).__KN_WEB_BOOT_MODE__ as 'development' | 'share' | 'main' | undefined

    // App's initial plugin set is immutable. Crossing the share boundary must
    // bootstrap again so the correct bundled/remote plugin policy is selected.
    useEffect(() => {
        if (!webBootMode || webBootMode === 'development') return
        const isShareRoute = location.pathname.startsWith('/share/')
        if (isShareRoute === (webBootMode === 'share')) return
        logger.info('Reloading application after crossing public share boundary')
        window.location.assign(`${location.pathname}${location.search}${location.hash}`)
    }, [location.hash, location.pathname, location.search, webBootMode])

    // The agent now lives in the workspace side dock. Entry points outside the
    // workspace (sidebar menu, mobile tab bar, Home quick actions) still emit
    // TOGGLE_AI_ASSISTANT; forward it to the dock when one is mounted, and fall
    // back to the standalone page when there isn't (e.g. on /home).
    const openAgent = React.useCallback(() => {
        const hasAgentPanel = pluginManager
            ?.resolveDockPanels('right')
            .some(panel => panel.id === 'agent') ?? false

        if (dockRuntime.isMounted('right') && hasAgentPanel) {
            event.emit(TOGGLE_DOCK_PANEL, { id: 'agent' })
        } else {
            navigator.go({ to: '/ai-assistant' })
        }
    }, [navigator, pluginManager])

    useEffect(() => {
        event.on(TOGGLE_AI_ASSISTANT, openAgent)
        return () => { event.off(TOGGLE_AI_ASSISTANT, openAgent) }
    }, [openAgent])

    // Ctrl+Shift+A opens the agent. (Ctrl+K is already the space-level global
    // search, so the old Ctrl+K binding is gone.)
    useEffect(() => {
        const handleKeyDown = (e: KeyboardEvent) => {
            if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'a') {
                e.preventDefault()
                openAgent()
            }
        }
        document.addEventListener('keydown', handleKeyDown)
        return () => document.removeEventListener('keydown', handleKeyDown)
    }, [openAgent])

    const searchParams = new URLSearchParams(window.location.search);
    const requestPluginId = searchParams.get('requestPluginId');
    const [open, setOpen] = useState(false)
    const [requestPlugin, setRequestPlugin] = useState<any>()
    const { usePath } = useUploadFile()

    // Plugin loading logic: re-init only when the server's installed list may
    // have changed (install / uninstall / update / …). Every other
    // PLUGIN_CHANGED — the marketplace re-reading its own list, a plugin
    // announcing it finished registering itself — is a UI-only change that
    // SiderMenu and App already pick up from this same event. Re-initing there
    // rebuilt the whole registry from the server list and dropped the plugins
    // that list can never contain: the plugin studio's hot-reloaded dev builds.
    useEffect(() => {
        const handlePluginChange = (payload?: { source?: PluginChangeSource }) => {
            const source = payload?.source
            if (source && !REMOTE_PLUGIN_CHANGE_SOURCES.includes(source)) {
                logger.debug(`PLUGIN_CHANGED(${source}) does not change the installed list; skipping plugin re-init`)
                return
            }
            setRefreshFlag(f => f + 1)
        }
        event.on(PLUGIN_CHANGED, handlePluginChange)
        return () => {
            event.off(PLUGIN_CHANGED, handlePluginChange)
        }
    }, [])

    // Load plugins asynchronously in Layout
    useAsyncEffect(async () => {
        if (!pluginManager) return

        // Skip plugin loading on login page
        if (window.location.pathname === '/login' || window.location.pathname === '/sign-up') {
            return
        }

        setPluginLoadError(null)
        console.log('enter layout');

        if (safeMode) {
            // Initial plugins were filtered to the host-owned system set when the
            // window booted with `knSafeMode=1`. Do not restore persisted bundles
            // or load the remote installed list while safe mode is active.
            setPluginsLoaded(true)
            onPluginsReady(true)
            event.emit(PLUGIN_INIT_SUCCESS)
            return
        }

        try {
            const token = getAccessToken()

            // Public shares always have the bundled compatibility set. Authenticated
            // viewers may additionally load remote-only plugins; duplicates are filtered.
            if (window.location.pathname.startsWith('/share/')) {
                let installedPlugins: unknown = []
                if (token) {
                    try {
                        installedPlugins = (await useApi(APIS.GET_INSTALLED_PLUGINS)).data
                    } catch (error) {
                        logger.warn('Failed to load viewer plugins for public share; using compatibility plugins only', error)
                    }
                }
                // Public shares are read-only viewers: a non-list response simply
                // means "compatibility plugins only" here. There is no document to
                // corrupt and no plugin manager to reach, so this branch always
                // degrades instead of blocking (unchanged behaviour).
                const { plugins: runtimePlugins, invalidPlugins } = normalizeInstalledPlugins(installedPlugins)
                const { failedPlugins, failures, incompatiblePlugins } = await pluginManager.init(runtimePlugins)
                const restored = await pluginManager.restoreBundles()
                const allFailedPlugins = [
                    ...invalidPlugins,
                    ...failedPlugins,
                    ...restored.failed.map((entry) => entry.key),
                ]
                const allFailures = [...failures, ...restored.failed]
                if (allFailedPlugins.length > 0) {
                    logger.warn('Some viewer plugins failed on public share:', allFailedPlugins, allFailures)
                }
                if (resolvePluginBootOutcome({ failedPlugins: allFailedPlugins.length }) === 'degraded') {
                    reportPluginBootFailures(allFailedPlugins, allFailures)
                }
                if (incompatiblePlugins.length > 0) {
                    logger.warn('Some viewer plugins were skipped on public share because their API versions are incompatible:', incompatiblePlugins)
                }
                setPluginsLoaded(true)
                onPluginsReady(true)
                event.emit(PLUGIN_INIT_SUCCESS)
                return
            }

            // Local-first: the app boots with its bundled plugins. No account is
            // required and no server "installed list" is consulted; this
            // runtime's locally installed bundles are restored from the durable
            // bundle store after the host plugins are in place.
            const boot = await pluginManager.init([])
            const restored = await pluginManager.restoreBundles()
            const allFailedPlugins = [
                ...boot.failedPlugins,
                ...restored.failed.map((entry) => entry.key),
            ]
            const allFailures = [...boot.failures, ...restored.failed]
            if (resolvePluginBootOutcome({ failedPlugins: allFailedPlugins.length }) === 'degraded') {
                reportPluginBootFailures(allFailedPlugins, allFailures)
            }
            setPluginsLoaded(true)
            onPluginsReady(true)
            event.emit(PLUGIN_INIT_SUCCESS)
        } catch (error) {
            logger.error('Failed to load plugins:', error)

            const boot = await pluginManager.init([])
            const restored = await pluginManager.restoreBundles()
            const allFailedPlugins = [
                ...boot.failedPlugins,
                ...restored.failed.map((entry) => entry.key),
            ]
            const allFailures = [...boot.failures, ...restored.failed]
            if (resolvePluginBootOutcome({ failedPlugins: allFailedPlugins.length }) === 'degraded') {
                reportPluginBootFailures(allFailedPlugins, allFailures)
            }
            setPluginsLoaded(true)
            onPluginsReady(true)
        }
    }, [pluginManager, refreshFlag, reportPluginBootFailures, safeMode])

    useEffect(() => {
        if (requestPluginId) {
            useApi(APIS.GET_PLUGIN, { id: requestPluginId }).then(res => {
                setRequestPlugin(res.data)
            })
            setOpen(true)
        }
    }, [requestPluginId])

    useEffect(() => {
        // Skip user info fetch on login/signup pages
        if (window.location.pathname === '/login' || window.location.pathname === '/sign-up') {
            return
        }

        const token = getAccessToken()
        if (!token) {
            logger.info('No token for user info, skipping')
            return
        }

        const tokenContext = getTokenContextState(token)
        const clearOptionalCloudIdentity = () => {
            clearTokens()
            dispatch({ type: 'UPDATE_USER', payload: undefined })
            dispatch({ type: 'UPDATE_CONTEXTS', payload: { availableContexts: [], currentContextId: undefined } })
        }
        const handleIdentityError = (e: any) => {
            if (e?.response?.status === 401 || e?.code === 401) {
                // Account cloud is optional: an expired/stale token must not
                // replace the local workspace with the login page.
                logger.info('Optional cloud session expired; staying in the local workspace')
                clearOptionalCloudIdentity()
                return
            }
            logger.error('Failed to load current account context', e)
        }
        useApi(APIS.GET_ME).then(meRes => {
            dispatch({ type: 'UPDATE_USER', payload: meRes.data })
        }).catch(handleIdentityError)
        useApi(APIS.GET_CONTEXTS).then(async contextsRes => {
            const contexts = contextsRes.data ?? []
            const tokenContextMatch = contexts.find(context => context.id === tokenContext.contextId)
            if (tokenContext.contextId && !tokenContextMatch && contexts[0]) {
                try {
                    const switched = await useApi(APIS.SWITCH_CONTEXT, { contextId: contexts[0].id }, {
                        refreshToken: getRefreshToken() || ''
                    })
                    const tokens = normalizeTokenResponse(switched.data)
                    if (!tokens.accessToken || !tokens.refreshToken) throw new Error('Missing fallback context tokens')
                    saveTokens(tokens.accessToken, tokens.refreshToken)
                    clearContextSensitiveClientState()
                    notifyContextChanged(contexts[0].id)
                    window.location.assign('/')
                } catch (error) {
                    logger.error('Unable to recover an unavailable authorization context', error)
                    clearOptionalCloudIdentity()
                }
                return
            }
            const currentContext = tokenContextMatch
                ?? contexts.find(context => context.type === tokenContext.contextType)
                ?? contexts[0]
            dispatch({ type: 'UPDATE_CONTEXTS', payload: { availableContexts: contexts, currentContextId: currentContext?.id } })
        }).catch(handleIdentityError)
    }, [])

    const install = (versionId: string) => {
        useApi(APIS.INSTALL_PLUGIN, {
            versionId
        }).then(res => {
            toast.success('安装成功')
            // Invalidate plugin cache and trigger reinit to load the new plugin into runtime
            pluginManager?.clearPluginCache()
            event.emit(PLUGIN_CHANGED, { source: 'install' })
            setOpen(false)
        })
    }


    const isMobile = useIsMobile()
    // Hide the bottom tab bar while the soft keyboard is open so it doesn't
    // collide with the editor's keyboard-docked toolbar.
    const { isOpen: keyboardOpen } = useVirtualKeyboard()
    // Frameless-window drag regions only work in the Electron shell (their CSS
    // lives in the desktop app); in the browser they'd be invisible click blockers.
    const isDesktopShell = typeof window !== 'undefined' && typeof (window as any).knDesktop !== 'undefined'
    const desktopBridge = useDesktop()
    // Native fullscreen hides the macOS traffic lights, so the band must drop
    // the left gap and align its actions with the window edge.
    const [isFullScreen, setIsFullScreen] = useState(
        () => typeof document !== 'undefined' && document.documentElement.dataset.fullscreen === 'true'
    )

    useEffect(() => {
        if (!desktopBridge) return
        let alive = true
        desktopBridge.invoke('window.isFullScreen')
            .then((value) => { if (alive) setIsFullScreen(Boolean(value)) })
            .catch(() => undefined)
        const unsubscribe = desktopBridge.onFullScreenChange((value) => setIsFullScreen(value))
        return () => {
            alive = false
            unsubscribe()
        }
    }, [desktopBridge])

    // macOS reserves the left edge of the band for the native traffic lights;
    // every other host — and fullscreen, where the lights are hidden — starts
    // the actions at the box corner.
    // Fall back to the raw preload platform so the first paint already knows
    // where the actions go, before the desktop service finishes registering.
    const desktopPlatform = desktopBridge?.platform
        ?? (isDesktopShell ? (window as any).knDesktop?.platform : undefined)
    const hasTrafficLights = isDesktopShell && desktopPlatform === 'darwin' && !isFullScreen

    return (
        <MobilePageHeaderProvider>
            <div>
                    {/* Onboarding / feature tours */}
                    <TourHost />

                    {/* Hidden collaborative editors for off-screen page editing (Chat @-page) */}
                    <OffscreenEditorHost />
                    <AgentDocumentHost />

                    {/* App-lifetime resumable upload runtime and global progress panel. */}
                    <UploadTaskHost />

                    {/* Settings deep links from plugins (e.g. the chat's agent
                        picker → custom-agent editor). */}
                    <SettingsHost />

                    {/* Show loading overlay while plugins are loading */}
                    {(!pluginsLoaded || Boolean(pluginLoadError)) && (
                        <div className="fixed inset-0 z-50 flex items-center justify-center bg-background">
                            {pluginLoadError ? (
                                <div className="flex max-w-sm flex-col items-center gap-4 px-6 text-center">
                                    <SparklesText className="text-[48px]" sparklesCount={6} text="KN" />
                                    <p className="text-sm text-muted-foreground">
                                        Failed to load the installed plugins. Retry before opening the workspace to avoid editing with an incomplete document schema.
                                    </p>
                                    <Button onClick={() => setRefreshFlag(flag => flag + 1)}>Retry</Button>
                                </div>
                            ) : (
                                <div className="flex flex-col items-center gap-4">
                                    <SparklesText className="text-[60px]" sparklesCount={8} text="KN" />
                                    <div className="flex items-center gap-2 text-lg text-muted-foreground">
                                        <div className="h-2 w-2 rounded-full bg-primary animate-bounce" style={{ animationDelay: '0ms' }} />
                                        <div className="h-2 w-2 rounded-full bg-primary animate-bounce" style={{ animationDelay: '150ms' }} />
                                        <div className="h-2 w-2 rounded-full bg-primary animate-bounce" style={{ animationDelay: '300ms' }} />
                                    </div>
                                    <p className="text-sm text-muted-foreground">Loading workspace...</p>
                                </div>
                            )}
                        </div>
                    )}

                    <div className={cn(
                        "grid w-full transition-opacity",
                        isMobile
                            ? "min-h-screen grid-cols-1"
                            : "kn-app-shell relative h-screen min-h-0 grid-cols-[var(--kn-global-rail-width)_minmax(0,1fr)_auto] grid-rows-[minmax(0,1fr)] overflow-hidden [--kn-global-rail-width:48px] [--kn-app-shell-padding:0px] [--kn-workspace-gap:0px] [--kn-workspace-radius:0px] md:[--kn-app-shell-padding:6px] md:[--kn-workspace-gap:4px] md:[--kn-workspace-radius:10px] lg:[--kn-app-shell-padding:8px] lg:[--kn-workspace-gap:6px] lg:[--kn-workspace-radius:12px]",
                        !pluginsLoaded && "opacity-0"
                    )} >
                        {/* Shared top shell band. It stays mounted on the web too, so the
                            app menu is always reachable; only the desktop-only controls
                            (drag chrome + capture) depend on the Electron shell. */}
                        {!isMobile && (
                            <div className="kn-shell-top-drag-region titlebar-drag-region absolute inset-x-0 top-0 z-50">
                                <div className={cn(
                                    "titlebar-no-drag absolute bottom-0 top-0 flex items-center gap-2",
                                    // Slide between the traffic-light gap and the window
                                    // corner when fullscreen toggles.
                                    "transition-[left] duration-300 ease-out motion-reduce:transition-none",
                                    hasTrafficLights ? "left-[90px]" : "left-3"
                                )}>
                                    <AppMenuButton />
                                    {isDesktopShell && (
                                        <>
                                            {/* The capture control is separated by a hairline
                                                so it reads as its own desktop-only action. */}
                                            <span className="h-4 w-px bg-border/70" aria-hidden="true" />
                                            <CaptureTitleButton />
                                        </>
                                    )}
                                </div>
                            </div>
                        )}
                        {/* Desktop Sidebar: SiYuan-style compact icon rail */}
                        {!isMobile && (
                            <div className="kn-app-rail min-h-0 overflow-hidden border-r bg-muted/40">
                                <div className="relative flex h-full min-h-0 flex-col items-center pt-3">
                                    {/* Draggable area for window movement (Electron only) */}
                                    {isDesktopShell && <div className="absolute top-0 left-0 right-0 h-10 titlebar-drag-region" />}
                                    <div className="flex-1 w-full px-1">
                                        <SiderMenu />
                                    </div>
                                </div>
                            </div>
                        )}

                        {/* Mobile Header + Content + bottom Tab Bar */}
                        <div className={cn(
                            "relative flex w-full min-w-0 flex-col",
                            isMobile ? "h-[100dvh]" : "h-full min-h-0"
                        )}>
                            {/* No drag overlay here. This column hosts interactive top
                                content (document tab bar, breadcrumb, share/save actions)
                                and an overlay swallows their clicks. Dragging is provided
                                by the rail's top strip and, in modern mode, by
                                .kn-shell-top-drag-region. */}
                            {/* Mobile top app bar */}
                            {isMobile && <MobileAppBar />}

                            <main className={cn(
                                "w-full overflow-hidden",
                                isMobile ? "flex-1 min-h-0" : "h-full min-h-0",
                                !isMobile && !isWorkspaceRoute && !routeFullBleed && "kn-route-pane"
                            )}>
                                {/* `<Outlet />` with Vue-`<keep-alive>` semantics: the
                                    last few page routes stay mounted while the user is
                                    elsewhere, so returning to a space/editor restores
                                    its tree, editors and scroll instead of remounting
                                    them. See RouteCacheOutlet for the contract and
                                    docs/ROUTE_CACHE.md for the page-side rules. */}
                                {pluginsLoaded ? <RouteCacheOutlet disabled={routeCacheDisabled} /> : null}
                            </main>

                            {/* Mobile bottom navigation (hidden while typing) */}
                            {isMobile && !keyboardOpen && <MobileTabBar />}
                        </div>
                        {/* Right dock — a core shell feature. Rendered by the app
                            shell (not the workspace page) so it spans full height
                            and meets the top shell; mobile uses DockHost's own
                            sheet branch. Mounted on EVERY app route, not just the
                            workspace: navigating away (Home, the AI page, the
                            plugin hub, …) used to unmount the host and tear an
                            in-flight agent run down. The panels tolerate a missing
                            page context (no editor bound, workspace-scope tools),
                            and the running panel pins itself open on top of that. */}
                        {!isShareRoute && (
                            <DockHost
                                position="right"
                                spaceId={workspaceSpaceId}
                                pageId={workspacePageId}
                                className={isMobile ? undefined : "kn-workspace-dock"}
                            />
                        )}
                        <AlertDialog open={open} onOpenChange={setOpen}>
                            <AlertDialogTrigger />
                            <AlertDialogContent>
                                <AlertDialogTitle>Sure to install ?</AlertDialogTitle>
                                <AlertDialogDescription className=" hidden" />
                                {requestPlugin &&
                                    <Item variant="muted" className=" hover:shadow-sm transition-shadow duration-300">
                                        <ItemContent>
                                            <ItemTitle className="flex gap-2">
                                                <img src={usePath(requestPlugin.icon)} className="w-10 h-10" />
                                                <div>
                                                    <div>
                                                        {requestPlugin.name}
                                                        <Badge className=" ml-2">{requestPlugin.category.value}</Badge>
                                                    </div>

                                                    <div className="text-xs italic text-gray-400">
                                                        {requestPlugin.developer} / {requestPlugin.maintainer}
                                                    </div>
                                                    <Rate rating={requestPlugin.rating} disabled variant="yellow" />
                                                </div>
                                            </ItemTitle>
                                            <ItemDescription>{requestPlugin.description}</ItemDescription>
                                        </ItemContent>
                                    </Item>
                                }
                                <AlertDialogFooter>
                                    <AlertDialogAction onClick={() => {
                                        install(requestPlugin.currentVersion.id)
                                    }}>Confirm</AlertDialogAction>
                                    <AlertDialogCancel>Cancel</AlertDialogCancel>
                                </AlertDialogFooter>
                            </AlertDialogContent>
                        </AlertDialog>
                    </div>
                </div>
        </MobilePageHeaderProvider>
    )
}
