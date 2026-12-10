/**
 * useCapabilityProviders
 *
 * Shared React wiring that builds and maintains the frontend capability
 * catalog (skills + tools) for the agent. Both the editor agent hook and the
 * system-agent provider consume this so the provider/plugin/skill-registry
 * plumbing lives in exactly one place.
 *
 * The frontend owns the whole catalog and decides per run what the model is
 * offered inline and what it must discover (see `buildAgentRunInputs`). This hook owns:
 *  - a {@link ToolProvider} (built-in + plugin tools, executable locally)
 *  - a {@link SkillProvider} (built-in + installed + plugin skills)
 *  - the skill-registry subscription and the **plugin-registry** subscription
 *    (`pluginManager.onChange`, via `useRegistryVersion` — never the global
 *    `PLUGIN_CHANGED`, which a plugin studio dev build deliberately omits)
 *  - a cached {@link CapabilityCatalog} and a `resolveTool` executor lookup
 *
 * Editor retargeting: the ToolProvider is created ONCE and rebound to whichever
 * editor is active via {@link rebindEditor}. That is the single source of truth
 * for the live tool map, so moving the conversation's off-screen edit target
 * (editPage) never recreates the catalog — it only swaps the editor the tools
 * act on, synchronously, for both built-in and plugin tools.
 *
 * `editor` may be null (e.g. the global system agent before an editor is
 * bound); built-in tools are still advertised, but their execution will fail
 * until a real editor is provided.
 */

import { AppContext } from "../core/AppContext"
import type { Editor } from "@tiptap/core"
import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"

import type { OnToolExecution, OnUserChoiceRequest, ToolsRecord, ToolDefinition } from "./types"
import { ToolProvider } from "./providers/ToolProvider"
import type { ResolvedPluginToolGroup } from "../core/PluginManager"
import { SkillProvider } from "./providers/SkillProvider"
import { syncPluginSkills } from "./providers/plugin-skill-sync"
import { useRegistryVersion } from "../hooks/use-plugin-state"
import { collectCapabilityCatalog, isReadOnlyTool, type CapabilityCatalog } from "./capabilities"
import {
    builtinSkills,
    createSkillToolSource,
    getSkillRegistry,
    registerSkillToolSource,
    releaseSkillToolSource,
} from "./skills"
import { wrapToolsWithCallback } from "./utils/tool-wrapper"
import { metadataNeedsEditor } from "./discovery/tool-metadata"
import { getSessionPageBinding, type SessionPageBinding } from "./session-page-binding"
import { isLiveEditor } from "./plugin-agent/live-editor"
import {
    documentTargetUnavailableMessage,
    isSamePage,
    noDocumentTargetMessage,
} from "./document-target"

/**
 * Progressive skill discovery (`VITE_KN_SKILL_DISCOVERY=false` opts out).
 *
 * On (default): the request carries the whole core page-editing baseline (every
 * built-in editor tool, schemas included) plus the skills, and a NON-CORE
 * capability's tool schemas are delivered by the `load_skill` tool result when the
 * model asks for them — see the bridge in skills/skill-tool-bridge. Page editing
 * therefore never depends on discovery.
 */
function skillDiscoveryEnabled(): boolean {
    return (import.meta as any)?.env?.KN_SKILL_DISCOVERY !== 'false'
}

/**
 * Host-configured ceiling on the client tools advertised in one request
 * (`VITE_KN_MAX_ADVERTISED_TOOLS`). Unset (the norm) means UNLIMITED: every
 * callable tool is advertised and nothing is deferred. Set it only when the
 * provider hard-caps its `tools` array (OpenAI-compatible: 128) — see
 * {@link DEFAULT_TOOL_BUDGET} for the cost and for what a cap drops first.
 */
function configuredToolBudget(): number | undefined {
    const raw = (import.meta as any)?.env?.KN_MAX_ADVERTISED_TOOLS
    if (raw === undefined || raw === null || raw === '') return undefined
    const parsed = Number(raw)
    return Number.isFinite(parsed) ? parsed : undefined
}

export interface CapabilityProviders {
    toolProvider: ToolProvider
    skillProvider: SkillProvider
    skillRegistry: ReturnType<typeof getSkillRegistry>
    /** Bumped whenever the catalog changes; use to trigger re-renders. */
    version: number
    /**
     * Build (or return cached) capability catalog for the current providers.
     * Pass an optional active-skill set to ship only the skills the user has
     * toggled on (the catalog is the activation surface).
     */
    getCatalog: (activeSkills?: Set<string>) => CapabilityCatalog
    /** Resolve a tool executor (wrapped with execution tracking) by name. */
    resolveTool: (name: string) => ToolDefinition | undefined
    /** All executable tools (unwrapped) for the current editor. */
    allTools: ToolsRecord
    /**
     * Rebind every tool (built-in AND plugin) to `nextEditor` synchronously
     * and return the live tool map. This is the one entry point for
     * retargeting: React calls it when the active editor changes, and the chat
     * calls it before an editPage tool returns so later calls in the same
     * backend batch already act on the new page.
     */
    rebindEditor: (nextEditor: Editor | null) => ToolsRecord
    /**
     * Stable executor resolver. Without an owner it returns the tools bound to
     * the conversation's current editor (identity never changes, so a tool that
     * switches the target mid-batch is honoured by the next call). With an owner
     * (a delegated sub-run id) it returns tools bound to **that agent's** editor
     * when the host exposes one, so a child can never edit the parent's document.
     */
    resolveTools: (
        owner?: string | null,
        options?: {
            mutating?: boolean
            /**
             * Whether the tool being resolved needs a document editor. The
             * executor passes this so an editor-free tool is never held behind,
             * or failed by, an edit target it does not use.
             */
            requiresEditor?: boolean
            /** Wire name of the tool about to run (diagnostics/unknown-tool path). */
            toolName?: string
        }
    ) => ToolsRecord | Promise<ToolsRecord>
    /**
     * Build (or return the cached) tool record bound to an arbitrary editor,
     * without touching the active catalog. Exposed for hosts that manage
     * per-agent editors themselves.
     */
    buildToolsForEditor: (targetEditor: any) => ToolsRecord
    /** Read-only classification of a tool (write-lease decision). */
    isReadOnlyTool: (name: string) => boolean
    /**
     * Whether a tool needs a live editor to run. Built-ins follow their metadata
     * scope (absent/document-scoped → yes); plugin tools carry the flag their
     * declaration produced (`scope: 'any'`/`workspace` → no). The chat uses it so
     * an editor-independent batch is never blocked while the edit target is not
     * ready; unknown tools default to "needs one".
     */
    needsEditor: (name: string) => boolean
    /** The editor the active catalog is bound to. */
    getEditor: () => any
}

export function useCapabilityProviders(
    editor: Editor | null,
    options?: {
        onToolExecution?: OnToolExecution
        onUserChoiceRequest?: OnUserChoiceRequest
        /**
         * Host edit-target binding. Defaults to the global registry for
         * backward compatibility; hosts should pass their own so this hook no
         * longer depends on a module-level singleton.
         */
        sessionBinding?: () => SessionPageBinding | null
        /**
         * READ-ONLY mount: build the catalog but do not touch the app-global
         * wiring around it.
         *
         * A configuration UI (the custom-agent editor) only needs the list of
         * skills/tools. Without this it would (a) take over the `load_skill`
         * discovery source and drop it on unmount, leaving a live chat unable to
         * discover anything, and (b) replace the plugin manager's agent-binding
         * resolver with a null one, breaking page-scoped plugin tools while the
         * settings dialog is open. Running surfaces never set this.
         */
        passive?: boolean
    }
): CapabilityProviders {
    const { pluginManager } = useContext(AppContext)
    const onToolExecution = options?.onToolExecution
    const onUserChoiceRequest = options?.onUserChoiceRequest

    // Resolved through a ref so an identity-unstable getter (or a host that
    // registers its binding after mount) never recreates callbacks.
    const sessionBindingRef = useRef(options?.sessionBinding ?? getSessionPageBinding)
    sessionBindingRef.current = options?.sessionBinding ?? getSessionPageBinding

    // Version state for reactive updates when the catalog changes.
    const [version, setVersion] = useState(0)

    // Cached capability catalog; invalidated whenever providers change.
    const catalogRef = useRef<CapabilityCatalog | null>(null)

    // Reload callback — invalidates the catalog and triggers re-render.
    const handleReload = useCallback(() => {
        catalogRef.current = null
        setVersion(v => v + 1)
    }, [])

    // The choice callback is read through a ref so an inline (identity-unstable)
    // callback can never recreate the provider — which would otherwise loop with
    // the rebind layout effect. The provider itself is created once and rebound
    // to the active editor by the layout effect below.
    const onUserChoiceRequestRef = useRef(onUserChoiceRequest)
    onUserChoiceRequestRef.current = onUserChoiceRequest
    const toolProvider = useMemo(() => {
        return new ToolProvider({
            editor: null,
            // Delegate through a ref so an identity-unstable callback cannot
            // recreate the provider (which would loop with the rebind layout
            // effect). With no host handler, askUserChoice fails clearly.
            onUserChoiceRequest: (request: any) => {
                const handler = onUserChoiceRequestRef.current
                if (!handler) return Promise.reject(new Error('No user-choice handler available'))
                return handler(request)
            },
            onReload: handleReload
        })
    }, [handleReload])

    // Skill registry (singleton).
    const skillRegistry = useMemo(() => getSkillRegistry(), [])

    // Create SkillProvider instance (pure catalog — no pluginManager needed).
    const skillProvider = useMemo(() => {
        const provider = new SkillProvider({ onReload: handleReload })
        provider.registerSkills(builtinSkills)
        return provider
    }, [handleReload])

    // Latest editor for callbacks that fire outside a React render (plugin
    // change events). Updated during render, read lazily.
    const editorRef = useRef<Editor | null>(editor)
    editorRef.current = editor

    /**
     * The conversation's LIVE editor for a rebind.
     *
     * The editor React publishes is the visible one; between two renders it can
     * be gone (page route left, tab closed) while the conversation still has an
     * edit target — a claimed pane or an off-screen session. Resolving through
     * the binding keeps exactly ONE editor resident for the tools, built-ins
     * and plugin tools alike, instead of a map half-bound to a dead instance.
     */
    const resolveBoundEditor = useCallback((nextEditor: Editor | null): Editor | null => {
        if (isLiveEditor(nextEditor)) return nextEditor
        const bound = sessionBindingRef.current?.()?.getEditor?.()
        return isLiveEditor(bound) ? (bound as Editor) : null
    }, [])

    /**
     * Tool records built for delegated agents' editors, keyed by editor instance.
     * Building one runs every tool factory plus plugin resolution, and an agent's
     * editor is stable for the life of its target, so cache per instance.
     */
    const perEditorToolsRef = useRef<WeakMap<object, ToolsRecord>>(new WeakMap())

    /**
     * Names this hook last registered from the plugin registry. The registry is
     * authoritative: a name missing from the next resolution has to leave the
     * provider, or a renamed skill keeps answering next to its replacement.
     */
    const pluginSkillNamesRef = useRef<ReadonlySet<string>>(new Set())

    /**
     * Plugin skills (top-level `skills`, plus the auto-generated `<plugin>-default`
     * ones) are editor-independent, so sync them whenever the registry changes.
     *
     * The sync — not a plain `registerSkills` — is what makes a hot reload's
     * *removed/renamed* skills disappear; see providers/plugin-skill-sync.
     */
    const syncPluginSkillCatalog = useCallback(() => {
        if (!pluginManager) return
        const result = syncPluginSkills({
            provider: skillProvider,
            next: pluginManager.resolveSkills?.() ?? [],
            previous: pluginSkillNamesRef.current,
            // Only read when a plugin drops a name: a user-installed skill it
            // shadowed must come back, not vanish.
            fallback: () => skillRegistry.toSkillFormat(),
        })
        pluginSkillNamesRef.current = result.names
        if (result.added.length > 0) {
            console.log('[Agent] Registering plugin skills:', result.added)
        }
        if (result.updated.length > 0) {
            console.log('[Agent] Updated plugin skills:', result.updated)
        }
        if (result.removed.length > 0) {
            console.log('[Agent] Removed plugin skills:', result.removed)
        }
    }, [pluginManager, skillProvider, skillRegistry])

    /**
     * Plugin tools grouped by the plugin that contributes them.
     *
     * Resolution goes through PluginManager#resolvePluginToolGroups — the same
     * path `resolveTools` uses — so a plugin contributing via `agent.tools`
     * (M0) is attributed to the plugin itself and can never be advertised in
     * one place and missing in the other.
     *
     * Resolved even with NO active editor: plugin tools are editor-INDEPENDENT
     * in general (they may drive the desktop host or the workspace, not the
     * document). Page-scoped tools that truly need an editor are skipped per
     * tool inside resolvePluginToolGroups; the ones that do register resolve the
     * editor at CALL time (see `plugin-agent/live-editor`), so an editor swap
     * neither drops them from the provider nor leaves them bound to a dead
     * instance.
     *
     * `null` means "the resolution could not be trusted" (no manager yet, or it
     * threw) — NOT "no plugin contributes tools". The caller must keep the
     * previous set: an empty array here is authoritative and drops everything,
     * which is exactly how a transient startup failure used to make every plugin
     * tool vanish for the rest of the session.
     */
    const collectPluginToolsByPlugin = useCallback(
        (targetEditor: Editor | null): ResolvedPluginToolGroup[] | null => {
            if (!pluginManager?.resolvePluginToolGroups) return null
            try {
                return (pluginManager.resolvePluginToolGroups(targetEditor) as ResolvedPluginToolGroup[]) || []
            } catch (error) {
                console.error('[Agent] Plugin tool resolution failed; keeping the previous tool set:', error)
                return null
            }
        }, [pluginManager])

    // A failed resolution is retried once shortly after: at startup a plugin's
    // services/contributions can settle a moment after the first pass, and a
    // chat with no document never rebinds again on its own.
    const pluginToolRetryRef = useRef<ReturnType<typeof setTimeout> | null>(null)
    const pluginToolRetryAttemptsRef = useRef(0)
    const rebindRef = useRef<(editor: Editor | null) => ToolsRecord>(() => ({}))

    /**
     * Rebind built-in + plugin tools to `nextEditor`, synchronously, and return
     * the resulting tool map. Plugin tools are resolved against the *new*
     * editor here rather than restored from the previous provider, so a stale
     * plugin tool can never mutate the previous page.
     */
    const rebindEditor = useCallback((nextEditor: Editor | null): ToolsRecord => {
        const target = resolveBoundEditor(nextEditor)
        toolProvider.updateEditor(target)
        syncPluginSkillCatalog()
        // A rebind may pick up different plugin tools; per-editor builds cached
        // for delegated agents must not keep serving the previous instances.
        perEditorToolsRef.current = new WeakMap()

        const groups = collectPluginToolsByPlugin(target)
        if (groups === null) {
            // Do NOT call syncPluginTools with an empty array: that would delete
            // every plugin tool and its metadata, and with them the agent's
            // access to that plugin for the whole session.
            if (pluginToolRetryRef.current === null
                && pluginToolRetryAttemptsRef.current < 2) {
                pluginToolRetryAttemptsRef.current += 1
                pluginToolRetryRef.current = setTimeout(() => {
                    pluginToolRetryRef.current = null
                    // Retry against the LIVE editor: the page may have changed
                    // while the timer ran.
                    rebindRef.current(editorRef.current)
                }, 400)
            }
            return toolProvider.getAllTools()
        }
        pluginToolRetryAttemptsRef.current = 0
        for (const group of groups) {
            const count = Object.keys(group.tools).length
            if (count > 0) {
                console.log(`[Agent] Registering ${count} tools from plugin "${group.pluginName}"`)
            }
        }
        // Sync (not just add): the provider keeps plugin tools across editor
        // swaps, so this is the only place that drops the ones a disabled or
        // no-longer-resolvable plugin stopped contributing.
        toolProvider.syncPluginTools(groups)
        return toolProvider.getAllTools()
    }, [toolProvider, syncPluginSkillCatalog, collectPluginToolsByPlugin, resolveBoundEditor])
    rebindRef.current = rebindEditor

    useEffect(() => () => {
        if (pluginToolRetryRef.current) clearTimeout(pluginToolRetryRef.current)
        pluginToolRetryRef.current = null
    }, [])

    /**
     * Build (or reuse) the tool record bound to an arbitrary editor: the same
     * sources as the active catalog (core factories + plugin extension tools),
     * but nothing is registered and no metadata/version is touched. This is what
     * gives a delegated agent its own editor binding.
     */
    const buildToolsForEditor = useCallback((targetEditor: any): ToolsRecord => {
        if (!targetEditor) return toolProvider.getAllTools()
        const cached = perEditorToolsRef.current.get(targetEditor)
        if (cached) return cached

        const record = toolProvider.buildToolsFor(targetEditor)
        // null = resolution failed: fall back to the built-ins for this editor
        // instead of caching a permanently tool-less record for it.
        for (const group of collectPluginToolsByPlugin(targetEditor) ?? []) {
            Object.assign(record, group.tools)
        }
        perEditorToolsRef.current.set(targetEditor, record)
        return record
    }, [toolProvider, collectPluginToolsByPlugin])

    /**
     * Read-only classification for the write lease: the tool's own flag wins,
     * otherwise its catalog category decides (same rule the run catalog uses).
     */
    const isReadOnlyToolName = useCallback((name: string): boolean => {
        return isReadOnlyTool(toolProvider.getToolMetadata(name), toolProvider.getToolExecutor(name))
    }, [toolProvider])

    /**
     * Editor dependency, read live so a plugin installed mid-session is covered.
     * Conservative on unknown tools: a tool we cannot classify might be
     * editor-bound, so it is treated as such (the batch gate then waits for the
     * target instead of running it against the wrong document). The rule itself
     * lives in the metadata module so the SDK's own fallback cannot drift from it.
     */
    const needsEditor = useCallback((name: string): boolean => {
        return metadataNeedsEditor(toolProvider.getToolMetadata(name))
    }, [toolProvider])

    /** The editor the active catalog is bound to. */
    const getEditor = useCallback(() => toolProvider.getEditor(), [toolProvider])

    // Rebind on every active-editor change. useLayoutEffect (not useEffect) so
    // the tools are already pointing at the new editor before the auto-execute
    // effect and the next paint — there is no window in which a tool call could
    // still target the previous editor.
    useLayoutEffect(() => {
        rebindEditor(editor)
    }, [rebindEditor, editor])
    // Hand the plugin manager THIS conversation's binding: agent tool contexts
    // resolve their edit target, its page and the switch operation through it,
    // instead of the app-global registry (another conversation's, in a host with
    // background tabs).
    useEffect(() => {
        if (options?.passive) return
        if (!pluginManager?.setAgentBindingResolver) return
        pluginManager.setAgentBindingResolver(() => sessionBindingRef.current())
        return () => pluginManager.setAgentBindingResolver(undefined)
    }, [pluginManager, options?.passive])
    // The plugin registry is the change stream for skills and tools: install,
    // uninstall, re-init AND the plugin studio's in-place hot reload (which
    // deliberately emits no `PLUGIN_CHANGED` — that would rebuild the router and
    // remount the window on every save). Subscribing through
    // `useSyncExternalStore` also closes the render→effect window, so a build
    // that lands while this hook is mounting cannot be missed.
    const registryVersion = useRegistryVersion(pluginManager)

    /**
     * Services can be registered AFTER the first plugin-tool resolution (a
     * plugin activating, a hot reload). A tool factory that captured
     * `resolveOptionalService(...)` at creation time then holds `undefined` for
     * the rest of the session — the tool is listed but cannot work. The registry
     * has no version, so count its notifications; a burst (plugin boot registers
     * several services) is coalesced into one rebind.
     */
    const [serviceEpoch, setServiceEpoch] = useState(0)
    useEffect(() => {
        const registry = pluginManager?.serviceRegistry
        if (!registry?.subscribe) return
        let scheduled = false
        return registry.subscribe(() => {
            if (scheduled) return
            scheduled = true
            Promise.resolve().then(() => {
                scheduled = false
                handleReload()
                setServiceEpoch(epoch => epoch + 1)
            })
        })
    }, [pluginManager, handleReload])

    useEffect(() => {
        rebindEditor(editorRef.current)
    }, [rebindEditor, registryVersion, serviceEpoch])

    // Initialize skill registry and load installed skills.
    useEffect(() => {
        let mounted = true

        const loadInstalledSkills = async () => {
            try {
                await skillRegistry.initialize()
                if (mounted) {
                    const installedSkills = skillRegistry.toSkillFormat()
                    if (installedSkills.length > 0) {
                        skillProvider.registerSkills(installedSkills)
                    }
                }
            } catch (error) {
                console.error('Failed to load installed skills:', error)
            }
        }

        loadInstalledSkills()

        const unsubscribe = skillRegistry.subscribe(() => {
            if (mounted) {
                const installedSkills = skillRegistry.toSkillFormat()
                skillProvider.registerSkills(installedSkills)
            }
        })

        return () => {
            mounted = false
            unsubscribe()
        }
    }, [skillRegistry, skillProvider])

    // Eagerly-instantiated tool catalog for local execution of backend tool calls.
    const allTools = useMemo(() => {
        return toolProvider.getAllTools()
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [toolProvider, version])

    // Wrap tools with callback (for frontend-side execution tracking).
    const wrappedTools = useMemo(() => {
        return wrapToolsWithCallback(allTools, onToolExecution)
    }, [allTools, onToolExecution])

    /**
     * The discovery source behind `load_skill`: given a skill the run was told
     * about, return its tools' full specs (schemas included). Reads the live
     * providers, so a plugin installed or removed mid-session is reflected at once.
     */
    useEffect(() => {
        if (options?.passive) return
        const source = createSkillToolSource(skillProvider, toolProvider)
        registerSkillToolSource(source)
        // Identity-matched release: an unrelated surface unmounting must not
        // unregister THIS one's discovery source.
        return () => releaseSkillToolSource(source)
    }, [skillProvider, toolProvider, version, options?.passive])

    // Rebuild the capability catalog whenever providers change (cached via ref).
    const getCatalog = useCallback((activeSkills?: Set<string>): CapabilityCatalog => {
        if (!catalogRef.current) {
            catalogRef.current = collectCapabilityCatalog(skillProvider, toolProvider, {
                toolBudget: configuredToolBudget(),
                skillDiscovery: skillDiscoveryEnabled(),
            })
        }
        if (!activeSkills || activeSkills.size === 0) {
            return catalogRef.current
        }
        // Skill activation lives in the catalog: only toggled-on skills (and
        // their tool payloads) are shipped to the backend.
        return {
            ...catalogRef.current,
            skills: catalogRef.current.skills.filter(s => activeSkills.has(s.name)),
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [skillProvider, toolProvider, version])

    const resolveTool = useCallback(
        (name: string): ToolDefinition | undefined => wrappedTools[name] || allTools[name],
        [wrappedTools, allTools]
    )

    /**
     * Stable tool resolver: reads the live provider map at call time, so a
     * target switch made earlier in the same backend tool batch is visible to
     * the next call.
     *
     * The rule this function enforces (and used to miss): when the caller has a
     * page target, its tools must close over THAT page's editor. Falling back to
     * the active editor because the target editor is not ready silently writes
     * the page the user happens to be looking at. So:
     *
     *  - exact target editor ready → use it (cached per-editor build);
     *  - target exists but editor not ready → ask the binding for the exact
     *    editor (acquiring/forking as needed), never substitute another one;
     *  - no target at all → the visible editor is the implicit target; a
     *    document tool with no live editor fails with a "create/editPage first"
     *    message instead of a raw null-editor crash.
     *
     * An `owner` (delegated sub-run) is resolved first and by editor identity,
     * because it may hold a private fork of the same page.
     */
    const resolveTools = useCallback((
        owner?: string | null,
        options?: {
            mutating?: boolean
            requiresEditor?: boolean
            toolName?: string
        }
    ): ToolsRecord | Promise<ToolsRecord> => {
        const binding = sessionBindingRef.current()
        if (!binding) return toolProvider.getAllTools()
        const activeEditor = toolProvider.getEditor()
        const activePageId = isLiveEditor(activeEditor)
            ? binding.getPageForEditor?.(activeEditor)?.pageId ?? null
            : null
        const requiresEditor = options?.requiresEditor !== false
        const ensureEditor = binding.getEditorForAsync

        /**
         * Resolve the exact target editor, then choose the matching tool map.
         *
         * The hidden-session lease can outlive its editor (HMR/remount/session
         * teardown): the host resolves a handle, but the Tiptap instance behind
         * it is already destroyed. Treating that as a hard failure made the
         * model re-run `editPage` over and over for a session the host could
         * have rebuilt itself. One transparent retry after a dead resolution
         * is enough: the acquisition layer drops the stale lease and mounts a
         * fresh generation, so the second attempt sees a live editor.
         *
         * A thrown acquisition error is NOT retried here — it carries the
         * host's reason (component page, trash, read-only, sync failure) and
         * most of those are permanent.
         */
        const bindTarget = async (
            target: { pageId: string; title?: string; spaceId?: string },
            acquire: () => Promise<any | null>,
        ): Promise<ToolsRecord> => {
            let lastError: unknown = new Error('编辑会话已失效（编辑器被关闭或页面正在切换）')
            for (let attempt = 0; attempt < 2; attempt += 1) {
                try {
                    const editor = await acquire()
                    if (isLiveEditor(editor)) {
                        return editor === activeEditor
                            ? toolProvider.getAllTools()
                            : buildToolsForEditor(editor)
                    }
                    lastError = new Error('编辑会话已失效（编辑器被关闭或页面正在切换）')
                    console.warn('[agent] target editor is gone; re-acquiring', {
                        pageId: target.pageId,
                        attempt,
                        tool: options?.toolName,
                    })
                } catch (error) {
                    lastError = error
                    break
                }
                if (attempt === 0) {
                    await new Promise<void>(resolve => setTimeout(resolve, 200))
                }
            }
            // Preserve the host's reason (session timeout, read-only, component
            // page) while naming the page the tool refused to write into.
            throw new Error(documentTargetUnavailableMessage(target, lastError))
        }

        if (owner) {
            const target = binding.getPageFor?.(owner) ?? null
            const ownerEditor = binding.getEditorFor?.(owner)
            if (isLiveEditor(ownerEditor)) {
                return ownerEditor === activeEditor
                    ? toolProvider.getAllTools()
                    : buildToolsForEditor(ownerEditor)
            }
            if (!target) return toolProvider.getAllTools()
            if (!requiresEditor) return toolProvider.getAllTools()
            if (!ensureEditor) {
                throw new Error(documentTargetUnavailableMessage(
                    target,
                    new Error('该界面没有提供编辑目标获取通道'),
                ))
            }
            return bindTarget(target, () => ensureEditor(owner, { mutating: options?.mutating }))
        }

        // Classification calls (`useEditorAgent.needsEditorTool`, legacy hosts)
        // pass no options: they only need a synchronous record, never an
        // acquisition. Acquisition is a side effect and must be opt-in.
        if (!options) return toolProvider.getAllTools()

        const target = binding.getBoundPage?.() ?? null
        if (!target) {
            if (requiresEditor && !isLiveEditor(activeEditor)) {
                throw new Error(noDocumentTargetMessage())
            }
            return toolProvider.getAllTools()
        }
        if (isSamePage(activePageId, target.pageId)) {
            return toolProvider.getAllTools()
        }
        if (!requiresEditor) return toolProvider.getAllTools()
        if (!ensureEditor) {
            // A binding that cannot acquire an editor must not let a document
            // tool fall through to the visible page: that is the wrong document.
            throw new Error(documentTargetUnavailableMessage(
                target,
                new Error('该界面没有提供编辑目标获取通道'),
            ))
        }
        return bindTarget(target, () => ensureEditor(null, { mutating: options?.mutating }))
    }, [toolProvider, buildToolsForEditor])

    return {
        toolProvider,
        skillProvider,
        skillRegistry,
        version,
        getCatalog,
        resolveTool,
        allTools,
        rebindEditor,
        resolveTools,
        buildToolsForEditor,
        isReadOnlyTool: isReadOnlyToolName,
        needsEditor,
        getEditor,
    }
}
