/**
 * Plugin Studio — a plugin that builds plugins.
 *
 * Two surfaces, one plugin:
 *  - a standalone manager page (`StudioPage`) reached from the app rail's
 *    Plugin Studio menu entry, which manages the user's dev projects
 *    (start/stop, hot reload, publish);
 *  - a kernel agent surface — the tools that let the agent scaffold, build and
 *    hot-install a project on its own, plus the artifact contribution that makes
 *    a finished build a real, openable artifact in the conversation (see
 *    `./artifacts`).
 *
 * The plugin is desktop-only: `desktopOnly` is honest metadata here, because
 * bundling needs a Node child process, which only the Electron host provides.
 * On the web, and on desktop builds without the `dev.*` capabilities, both
 * surfaces render an explanation instead of failing.
 */
import React from 'react'
import {
    DESKTOP_CAPABILITY_CATALOG,
    DESKTOP_CAPABILITY_GROUPS,
    DESKTOP_CAPABILITY_GUARDS,
    KPlugin,
    backgroundToolRunner,
    desktopCapabilityCall,
    desktopCapabilityGuards,
    findDesktopCapabilityMeta,
    getBoundServiceRegistry,
    listAgentOperationTargetProviders,
    resolveAgentOperationTargets,
    serializeAgentOperationTargets,
    openAgentArtifact,
    resolveOptionalService,
    searchDesktopCapabilities,
    useTranslation,
    type AgentArtifact,
    type PluginConfig,
    type SessionPageBinding,
} from '@kn/common'
import { Wrench } from '@kn/icon'
import * as KN_ICONS from '@kn/icon'
import * as KN_UI from '@kn/ui'
import { StudioPage } from './StudioPage'
import {
    createStudioTools,
    type StudioDesktopCatalog,
    type StudioDesktopCatalogEntry,
    type StudioUiToolkit,
} from './studio-tools'
import * as iconArt from './icons/icon-art'
import * as uiCatalog from './ui/ui-catalog'
import { STUDIO_ARTIFACT_MAPPERS, backgroundArtifactForTool } from './artifacts/surface'
import { STUDIO_ARTIFACT_RENDERERS, STUDIO_TOOL_RENDERERS } from './artifacts'
import { pluginAuthoringSkill } from './skills/plugin-authoring'

/**
 * The rail menu's label. The plugin config is static, so the name is a node
 * that reads the live locale bundle at render time instead of a frozen string.
 */
const StudioMenuLabel: React.FC = () => {
    const { t } = useTranslation()
    return <>{t('pluginStudio.title')}</>
}

/**
 * The icon toolkit: deterministic SVG rendering + project wiring from
 * `./icons/icon-art`, plus the host's real icon component names from `@kn/icon`
 * (a host module, so this costs nothing in the bundle and never goes stale).
 */
const iconToolkit = {
    iconNames: () => Object.keys(KN_ICONS),
    filterIconNames: iconArt.filterIconNames,
    suggestGlyphs: iconArt.suggestGlyphs,
    railIconSnippets: iconArt.railIconSnippets,
    applyIcon: iconArt.applyPluginIcon,
    readDeclaredIcon: iconArt.readDeclaredIcon,
    iconMimeType: iconArt.iconMimeType,
    isUploadableIcon: iconArt.isUploadableIcon,
}

/**
 * The `@kn/ui` toolkit: the curated catalogue from `./ui/ui-catalog`, checked
 * against the host's real `@kn/ui` namespace. Same reasoning as the icons — the
 * namespace is a host module, so the export list is the running host's, and an
 * entry the catalogue describes but this host does not ship is reported as such
 * instead of being recommended.
 */
const uiToolkit: StudioUiToolkit = {
    exportNames: () => Object.keys(KN_UI),
    families: uiCatalog.UI_FAMILIES,
    rules: uiCatalog.UI_RULES,
    catalog: uiCatalog.UI_CATALOG,
    search: (catalog, options) =>
        uiCatalog.searchUiCatalog(catalog as readonly uiCatalog.UiCatalogEntry[], {
            query: options.query,
            family: options.family as uiCatalog.UiFamily | undefined,
        }),
    availability: (entry, exportNames) =>
        uiCatalog.entryAvailability(entry as uiCatalog.UiCatalogEntry, exportNames),
    uncatalogued: (catalog, exportNames) =>
        uiCatalog.uncataloguedUiExports(catalog as readonly uiCatalog.UiCatalogEntry[], exportNames),
    matchNames: uiCatalog.matchUiExportNames,
    importLine: uiCatalog.uiImportLine,
}

/**
 * Resolve through the globally bound resolver from @kn/common (bound in
 * App.tsx via bindServiceRegistry), not a local createServiceResolver()
 * instance. A fresh instance is never bound, so resolveOptional would always
 * return undefined and the agent tools would report 'no desktop dev
 * capability' even inside the desktop host.
 */
/**
 * The host's capability catalogue (`@kn/common`'s `desktop/catalog.ts`),
 * adapted for the dependency-free tool layer.
 *
 * `@kn/common` is host-injected, so this is the catalogue of the *running*
 * host, not a copy frozen into the studio bundle: a capability added to the
 * contract ships with its metadata. A host older than the studio does not
 * publish the catalogue at all; the adapter is then `undefined` and the tools
 * degrade to prefix grouping (still honest about which names exist).
 */
const toCatalogEntry = (
    meta: Parameters<typeof desktopCapabilityCall>[0],
): StudioDesktopCatalogEntry => ({
    name: meta.name,
    group: meta.group,
    summary: meta.summary,
    call: desktopCapabilityCall(meta),
    guards: [...desktopCapabilityGuards(meta)],
    ...(meta.example ? { example: meta.example } : {}),
    ...(meta.notes ? { notes: meta.notes } : {}),
    ...(meta.availability ? { availability: meta.availability } : {}),
})

const desktopCatalog: StudioDesktopCatalog | undefined = Array.isArray(DESKTOP_CAPABILITY_CATALOG)
    ? {
          groups: DESKTOP_CAPABILITY_GROUPS.map((group) => ({
              id: group.id,
              title: group.title,
              summary: group.summary,
              guards: [...(group.guards ?? [])],
              typesAt: group.typesAt,
          })),
          entries: DESKTOP_CAPABILITY_CATALOG.map(toCatalogEntry),
          guardNotes: { ...DESKTOP_CAPABILITY_GUARDS },
          find: (name) => {
              const meta = findDesktopCapabilityMeta(name)
              return meta ? toCatalogEntry(meta) : undefined
          },
          search: ({ query, group }) =>
              searchDesktopCapabilities({ query, group }).map(toCatalogEntry),
      }
    : undefined

const studioTools = createStudioTools({
    getDev: () => resolveOptionalService('desktop')?.dev,
    /**
     * The whole desktop bridge, for capability discovery: an agent authoring a
     * plugin needs to know which host capabilities this build actually exposes
     * (`desktop.ssh`, `desktop.dev`, `fs.*`, …), and the live bridge is the only
     * honest source — the service registry only shows the name `desktop`.
     */
    getDesktop: () =>
        resolveOptionalService('desktop') as ReturnType<
            NonNullable<Parameters<typeof createStudioTools>[0]['getDesktop']>
        >,
    /** The live capability catalogue, so discovery carries summaries + guards. */
    getDesktopCatalog: () => desktopCatalog,
    getPluginHost: () =>
        resolveOptionalService('pluginHost') as ReturnType<
            Parameters<typeof createStudioTools>[0]['getPluginHost']
        >,
    getMarketplace: () =>
        resolveOptionalService('pluginMarketplace') as ReturnType<
            NonNullable<Parameters<typeof createStudioTools>[0]['getMarketplace']>
        >,
    /**
     * The live service registry (bound by App.tsx). This is what lets the agent
     * answer "what can I call from here": every service name the host and the
     * installed plugins registered, with its owner.
     */
    getServiceRegistry: () => {
        const registry = getBoundServiceRegistry()
        return registry ? (registry as unknown as ReturnType<
            NonNullable<Parameters<typeof createStudioTools>[0]['getServiceRegistry']>
        >) : undefined
    },
    /**
     * The generic operation-target registry. The studio's agent can verify a
     * provider it just wrote: providers list + the exact object `getCurrentTarget`
     * would hand the model. Resolved against the CALLING conversation so the
     * page provider reports that conversation's edit target, not another tab's.
     */
    getOperationTargets: () => {
        // An older host's @kn/common may not export the registry yet: degrade to
        // "not available" rather than throwing inside the tool.
        if (typeof listAgentOperationTargetProviders !== 'function'
            || typeof resolveAgentOperationTargets !== 'function'
            || typeof serializeAgentOperationTargets !== 'function') {
            return undefined
        }
        return {
            listProviders: () => listAgentOperationTargetProviders().map(provider => ({
                id: provider.id,
                label: provider.label,
                priority: provider.priority,
            })),
            resolve: (context) => serializeAgentOperationTargets(resolveAgentOperationTargets({
                conversationId: context.conversationId ?? null,
                owner: context.owner ?? null,
                sessionBinding: (context.sessionBinding ?? null) as SessionPageBinding | null,
            })),
        }
    },
    /** Icon art + the host's icon namespace; see `./icons/icon-art`. */
    getIconToolkit: () => iconToolkit,
    getUiToolkit: () => uiToolkit,
    /**
     * A finished build becomes the conversation's working target, so the side
     * pane shows the artifact the agent just produced. `openAgentArtifact` is
     * the kernel's imperative entry for agent tools and returns false when no
     * surface has the pane mounted — a silent no-op, never an error.
     */
    focusArtifactResult: (tool, result, args) => {
        const artifact = STUDIO_ARTIFACT_MAPPERS[tool]?.(result, args)
        if (!artifact) return false
        return openAgentArtifact(artifact as AgentArtifact)
    },
    /**
     * Background tasks (the kernel's task board). A build, an install and a
     * release are the longest calls the agent can make; `background: true` hands
     * them to the kernel, which owns waiting, cancellation and the completion
     * note. Injected here (not imported in studio-tools) because the tool layer
     * stays dependency-free.
     */
    getBackgroundRunner: () => backgroundToolRunner,
    /**
     * What a background build IS while it runs: the task board holds the
     * artifact, so "the plugin I am building" is already the conversation's
     * working target (and the artifacts shelf entry) instead of only appearing
     * once the long tool finally returns.
     */
    backgroundArtifact: ({ tool, args, status, result, error }) =>
        backgroundArtifactForTool({ tool, args, status, result, error }),
})

class PluginStudio extends KPlugin<PluginConfig> {}

export const pluginStudio = new PluginStudio({
    name: 'PluginStudio',
    status: '',
    desktopOnly: true,
    /**
     * The studio's tools + the authoring skill, declared at the top level of the
     * plugin config.
     *
     * They are editor-independent — they drive the desktop dev capabilities, not
     * the document — so every tool declares `scope: 'any'` and reads no editor
     * from the tool context.
     */
    tools: Object.entries(studioTools).map(([name, tool]) => ({
        name,
        description: tool.description,
        inputSchema: tool.inputSchema,
        readOnly: Boolean((tool as { readOnly?: boolean }).readOnly),
        scope: 'any' as const,
        // Result → artifact mapping for the tools that PRODUCE something (a
        // build, a scaffolded project). The kernel keys this by the tool's wire
        // name, so the mapper reaches the artifacts shelf and the side pane.
        artifactFromResult: STUDIO_ARTIFACT_MAPPERS[name],
        create: () => tool.execute as (params: unknown) => unknown,
    })),
    // Teach the agent *how* to author a plugin. The skill names its tools, which
    // is also what lets their schemas be delivered on demand.
    skills: [pluginAuthoringSkill],
    /**
     * The presentation half of the artifact pipeline: conversation cards for the
     * producing tools, and the side-pane preview for the studio's artifact
     * kinds. Declared here (not nested under `tools`) because these are kernel
     * contributions, not tool definitions.
     */
    agent: {
        toolRenderers: STUDIO_TOOL_RENDERERS,
        artifactRenderers: STUDIO_ARTIFACT_RENDERERS,
    },
    /**
     * The human surface: a standalone menu page, not a dock panel — the
     * manager is a place you go to, not a tool that rides along inside the
     * document. Installing the plugin adds the rail entry and the route;
     * uninstalling removes both.
     */
    routes: [
        { name: 'pluginStudio', path: '/plugin-studio', element: <StudioPage /> },
    ],
    menus: [
        {
            name: <StudioMenuLabel />,
            key: '/plugin-studio',
            id: '/plugin-studio',
            icon: <Wrench className="h-5 w-5" />,
            activePaths: ['/plugin-studio'],
            attachTabs: true,
        },
    ],
    locales: {
        en: {
            translation: {
                pluginStudio: {
                    title: 'Plugin Studio',
                    subtitle:
                        'Pick a local plugin project; saving hot-reloads it into the current window, then package when ready',
                    settingsDesc: 'Develop, hot-reload and package plugins on the desktop',
                    desktopOnlyTitle: 'Plugin Studio needs the desktop app',
                    desktopOnly:
                        'Bundling and hot reload need the desktop app\'s child process and filesystem. Open this page in the KN desktop client.',
                    missingDevTitle: 'This desktop build does not support Plugin Studio yet',
                    missingDev:
                        'This client lacks the dev.* capabilities (dev.start / dev.build / dev.scaffold). Update the desktop app to develop plugins here; other features are unaffected.',
                    refresh: 'Refresh',
                    newProject: 'New',
                    newProjectLong: 'New project',
                    addFolder: 'Add',
                    addExisting: 'Add existing folder',
                    status: 'Status',
                    output: 'Output',
                    stop: 'Stop',
                    watch: 'Watch',
                    stopWatching: 'Stop watching',
                    startWatching: 'Start watching',
                    hotReload: 'Hot reload',
                    buildOnce: 'Build once',
                    installNow: 'Hot reload into window',
                    uninstall: 'Uninstall',
                    uninstallHint: 'Uninstall the running dev plugin from the host',
                    shellTitle: 'In the window',
                    shellNotRunning: 'not running',
                    shellContributions: 'This plugin contributes',
                    shellMenus: 'menus',
                    shellRoutes: 'routes',
                    shellPanels: 'panels',
                    remove: 'Remove',
                    removeHint: 'Remove from the list only; files on disk are kept',
                    deleteProjectHint: 'Stop watching and delete this project folder and its files from disk',
                    deleteConfirmTitle: 'Delete plugin project?',
                    deleteConfirmDesc:
                        'This permanently deletes {{path}} and everything inside it. This cannot be undone.',
                    deleteConfirmAction: 'Delete',
                    noProjects: 'No plugin projects yet. Create or add one below.',
                    selectOrCreate: 'Select or create a plugin project.',
                    emptyTitle: 'No plugin projects yet',
                    emptyHint:
                        'Create a template project, let the agent create one, or add an existing folder from disk',
                    managedGroup: 'Managed directory (agent-ready)',
                    addedGroup: 'Added folders',
                    buildLogs: 'Build log',
                    noLogs: 'No logs yet',
                    files: 'Files',
                    data: 'Data',
                    dataKeys: '{{n}} keys',
                    dataEmpty: 'This plugin has not stored anything yet.',
                    dataNoPlugin: 'This project does not declare a pluginKey yet, so it has no data namespace.',
                    dataUnavailable: 'Local storage is not available in this host build.',
                    dataInspect: 'Show value',
                    dataDeleteKey: 'Delete this key',
                    dataReadFailed: 'Could not read the plugin data',
                    dataLoading: 'Loading…',
                    dataTruncated: 'Only the first {{n}} keys are shown.',
                    dataClear: 'Clear',
                    dataClearTitle: 'Clear plugin data?',
                    dataClearDesc: 'Deletes every key in {{namespace}}. This cannot be undone.',
                    dataClearAction: 'Clear',
                    dataSessionOnly:
                        'The local database is unavailable; writes live in memory for this session only.',
                    filesEmpty: 'No source files found',
                    filesLoading: 'Loading files…',
                    filesTruncated: 'Only the first {{n}} files are shown',
                    filesUnavailable: 'This desktop build cannot list project files; update the desktop app',
                    selectFile: 'Select a file to view its contents',
                    projects: 'Projects',
                    createTitle: 'New plugin project',
                    packageName: 'Package name',
                    displayName: 'Display name',
                    templateLabel: 'Starting point',
                    template: {
                        panel: 'Side dock panel',
                        page: 'Full page (pageType)',
                        settings: 'Settings panel',
                        command: 'Editor slash command',
                        blank: 'Blank plugin',
                    },
                    templateHint: {
                        panel: 'A panel in the left/right dock. Edit src/DevPanel.tsx for its content.',
                        page: 'A whole-page renderer registered as a page type. Edit src/CanvasPage.tsx.',
                        settings: 'A section in the host settings dialog. Edit src/SettingsPanel.tsx.',
                        command: 'An entry in the editor "/" menu. Edit src/slash-command.ts.',
                        blank: 'A valid plugin with no contributions yet — add the points you need.',
                    },
                    cancel: 'Cancel',
                    createAndWatch: 'Create & watch',
                    createAndStart: 'Create & start watching',
                    pickFolderTitle: 'Select an existing plugin project folder',
                    nameRequired: 'Project name is required',
                    autoInstall: 'Auto hot-reload on save',
                    generateIcon: 'Generate icon',
                    generateIconHint:
                        'Generate assets/icon.svg from the project name and swap the scaffold rail icon to the same glyph',
                    iconGenerated: 'Icon generated: {{glyph}} · rail {{rail}}',
                    aiIcon: 'AI icon',
                    aiIconHint: 'Design the icon with the host AI model from a short brief',
                    aiIconIntro:
                        'The host model designs a 512×512 SVG for “{{name}}”: flat rounded tile, gradient, centered symbol, no text.',
                    aiIconBriefLabel: 'Design brief (optional)',
                    aiIconBriefPlaceholder: 'e.g. a data-sync plugin — two circular arrows, teal on dark',
                    aiIconGenerate: 'Generate',
                    aiIconGenerating: 'Designing… {{size}} received',
                    aiIconApply: 'Use this icon',
                    aiIconRegenerate: 'Regenerate',
                    aiIconReviewHint:
                        'Nothing has been written yet. “Use this icon” writes this artwork into the project; regenerate to ask for another design.',
                    aiIconProgress: 'round {{round}} · {{size}} received',
                    aiIconStage: {
                        designing: 'Designing the artwork…',
                        validating: 'Checking the SVG…',
                        repairing: 'Asking the model to fix the SVG…',
                    },
                    aiIconErrorHint: {
                        cancelled: 'Cancelled.',
                        timeout: 'The model took too long. Try again, or use the offline renderer.',
                        unavailable:
                            'The AI channel is not available in this window. Sign in to the desktop app, or use the offline renderer.',
                        auth: 'Your session is signed out or expired. Sign in again, or use the offline renderer.',
                        network: 'The AI service could not be reached. Check the network, or use the offline renderer.',
                        server: 'The AI service returned an error. Try again in a moment, or use the offline renderer.',
                        invalid:
                            'The model could not produce a valid SVG. Try a simpler brief, or use the offline renderer.',
                        unknown: 'Unexpected error. Try again, or use the offline renderer.',
                    },
                    aiIconFallback: 'Use offline icon',
                    aiIconProjectChanged:
                        'The selected project changed while the icon was open, so nothing was written. Generate again for this project.',
                    aiIconFailed: 'Icon generation failed: {{error}}',
                    aiIconNoSvg: 'the reply contained no complete SVG document',
                    aiIconTooLong: 'the model reply grew past the size limit',
                    aiIconNote:
                        'The artwork is only a preview until you press “Use this icon”. Applying it validates and writes assets/icon.svg and knPluginStudio.icon, so the preview, publishing and the marketplace upload stay unchanged; the rail icon is left as is.',
                    iconGeneratedAi: 'AI icon written to assets/icon.svg',
                    iconOpen: 'View file',
                    iconOpenInFiles: 'Open assets/icon.svg in the Files tab',
                    iconUndo: 'Undo',
                    iconUndoHint: 'Put the previous icon file and manifest pointer back',
                    iconUndoIncomplete:
                        'The previous icon file could not be read back, so the manifest points at it again but its old contents could not be restored.',
                    iconRail: {
                        updated: 'updated',
                        'no-match': 'left as is',
                        'no-entry': 'no entry file',
                        disabled: 'skipped',
                        unreadable: 'unreadable',
                    },
                    pluginKeyLabel: 'pluginKey: ',
                    modulesLabel: 'Modules: ',
                    conventionsTitle: 'Project conventions',
                    conventions:
                        'The <code>knPluginStudio</code> block in <code>package.json</code> describes the project: <code>pluginKey</code> (registry key), <code>entry</code> (entry file, defaults to src/index.tsx) and <code>displayName</code>.<br /><code>react</code>, <code>@kn/common</code>, <code>@kn/ui</code>, <code>@kn/icon</code>, <code>@kn/editor</code> and <code>@kn/plugin-api</code> are injected by the host and are not bundled.',
                    noBuildYet: 'No build output to install yet',
                    installRejected: 'The host refused activation: check the plugin version or name conflicts',
                    autoInstallFailed: 'Auto-install failed: {{message}}',
                    selectFirst: 'Select a plugin project first',
                    unsupported: 'This host does not support plugin development',
                    publishTitle: 'Publish to marketplace',
                    publishDesc: 'Build this project, upload the artifact, then submit it for review or publish a new version.',
                    publishListed: 'Listed',
                    publishNew: 'New plugin',
                    publishSelectProject: 'Select a plugin project first.',
                    publishNoBuild: 'Build failed; nothing to publish.',
                    publishSubmitAction: 'Submit for review',
                    publishVersionAction: 'Publish version',
                    publishSubmitDone: 'Submitted for review.',
                    publishVersionDone: 'Published version {{version}}.',
                    marketplaceUnavailable: 'This host does not expose the plugin marketplace service.',
                    upgradeTitle: 'Plugin updates',
                    upgradeDesc: 'Installed plugins with a newer version available.',
                    upgradeAction: 'Upgrade',
                    upgradeEmpty: 'Everything is up to date.',
                    version: 'Version',
                    category: 'Category',
                    descriptionLabel: 'Description',
                    descriptionPlaceholder: 'What does this plugin do? (at least 10 characters)',
                    tagsLabel: 'Tags (comma separated)',
                    tabPublish: 'Publish',
                    versionDescTitle: 'Version notes',
                    versionDescFeature: 'Feature (what it does)',
                    versionDescDetail: 'Detail (how it works)',
                    versionDescChangeLog: 'Change log (what changed in this version)',
                    versionDescRequired: 'Add at least one version note (Feature / Detail / ChangeLog).',
                    publishAction: 'Publish',
                    artifact: {
                        buildFailed: 'Build failed: {{name}}',
                        installed: 'hot-reloaded',
                        backgroundRunning: 'Building in background…',
                        backgroundCancelled: 'Background task cancelled',
                        backgroundDetached: 'Background build (no task handle after reload)',
                        openBeside: 'Preview',
                        moduleCount: '{{n}} modules',
                        fileCount: '{{n}} files',
                        publishedVersion: 'Published v{{version}}',
                        submitted: 'Submitted for review',
                        noSession: 'No dev session yet',
                        watching: 'watched',
                        build: 'Build',
                        size: 'Size',
                        time: 'Duration',
                        modules: 'Modules',
                        moduleList: 'Bundled modules',
                        hotReload: 'Preview',
                        files: 'Files',
                        managed: 'Directory',
                        managedBadge: 'Managed',
                        path: 'Path',
                        published: 'Published',
                        desktopOnlyHint: 'Live state comes from the desktop dev bridge; this host has none.',
                        paneHint: 'Watch, build and hot-reload from the Plugin Studio page (app sidebar menu).',
                    },
                    preview: {
                        liveHint: 'Live preview of what this plugin contributes — updates on hot reload.',
                        notRunning:
                            'This plugin is not running in the window yet. Build and hot-reload it first (runPluginProject / buildPluginProject), then reopen this preview.',
                        left: 'left dock',
                        right: 'right dock',
                        crashed: '{{name}} failed to render',
                        editorComponent:
                            'This page type renders through an editor node, so it needs a real page — it cannot be mounted in the preview.',
                        page: 'page type',
                        settings: 'settings',
                        slash: 'slash command {{list}}',
                        toolbar: 'toolbar button',
                        bubble: 'bubble menu',
                        footer: 'page footer',
                        floating: 'floating panel',
                        editor: 'Editor',
                        tools: 'Agent tools',
                        skills: 'Skills',
                        services: 'Services',
                        menus: 'Menus',
                        routes: 'Routes',
                        desktop: 'Platform',
                        desktopOnly: 'desktop only',
                        nothing: 'This plugin contributes no UI and no capabilities yet (blank plugin / background logic only).',
                    },
                    services: {
                        title: 'Callable services',
                        summary: '· {{core}} from the host · {{plugins}} from plugins',
                        core: 'host (core)',
                        unavailable: 'This host exposed no service registry.',
                        hint:
                            'Services are the only formal channel between a plugin and the host / another plugin: call one with resolveOptionalService(name) (plain code) or useOptionalService(name) (inside a component). Signatures live in @kn/common src/core/types.ts → Services.',
                    },
                    icon: {
                        glyph: 'Glyph',
                        initial: 'initial',
                        manifest: 'Manifest',
                        rail: 'Rail icon',
                        railApplied: 'The app rail icon uses the same glyph.',
                        railSkipped: 'The rail icon was left alone ({{status}}).',
                        snippetHint: 'Paste this into src/index.tsx to use the same glyph in the rail:',
                        publishHint:
                            'The marketplace icon is this SVG file; publishing uploads it automatically.',
                    },
                    state: {
                        watching: 'Watching',
                        starting: 'Building',
                        failed: 'Build failed',
                        stopped: 'Stopped',
                        idle: 'Idle',
                    },
                },
            },
        },
        zh: {
            translation: {
                pluginStudio: {
                    title: '插件开发台',
                    subtitle: '选择本地插件工程，保存即热更到当前窗口，满意后一键打包',
                    settingsDesc: '在桌面端开发、热更、打包插件',
                    desktopOnlyTitle: '插件开发台需要桌面客户端',
                    desktopOnly: '打包与热更依赖桌面端的子进程与文件系统能力。请在 KN 桌面客户端中打开本页面。',
                    missingDevTitle: '当前桌面版本还不支持插件开发台',
                    missingDev:
                        '这个客户端缺少 dev.* 能力（dev.start / dev.build / dev.scaffold）。升级桌面客户端后即可在这里开发插件；其余功能不受影响。',
                    refresh: '刷新',
                    newProject: '新建',
                    newProjectLong: '新建工程',
                    addFolder: '添加',
                    addExisting: '添加已有目录',
                    status: '状态',
                    output: '产物',
                    stop: '停止',
                    watch: '监听',
                    stopWatching: '停止监听',
                    startWatching: '开始监听',
                    hotReload: '热更',
                    buildOnce: '构建一次',
                    installNow: '热更到当前窗口',
                    uninstall: '卸载',
                    uninstallHint: '从宿主卸载正在运行的开发插件',
                    shellTitle: '窗口内状态',
                    shellNotRunning: '未运行',
                    shellContributions: '本插件贡献',
                    shellMenus: '菜单',
                    shellRoutes: '路由',
                    shellPanels: '面板',
                    remove: '移除',
                    removeHint: '仅从列表移除，不删除磁盘文件',
                    deleteProjectHint: '停止监听并删除该工程目录及磁盘文件（不可恢复）',
                    deleteConfirmTitle: '删除插件工程？',
                    deleteConfirmDesc: '将永久删除 {{path}} 及其中的全部文件，此操作不可撤销。',
                    deleteConfirmAction: '删除',
                    noProjects: '还没有插件工程，用下面的按钮新建或添加。',
                    selectOrCreate: '选择或新建一个插件工程。',
                    emptyTitle: '还没有插件工程',
                    emptyHint: '新建一个模板工程，或让 agent 直接创建；也可以添加磁盘上已有的插件目录',
                    managedGroup: '内置目录（可直接让 agent 开发）',
                    addedGroup: '已添加的目录',
                    buildLogs: '构建日志',
                    noLogs: '暂无日志',
                    files: '文件',
                    data: '数据',
                    dataKeys: '{{n}} 个键',
                    dataEmpty: '这个插件还没有写入任何数据。',
                    dataNoPlugin: '工程还没有声明 pluginKey，因此没有对应的数据命名空间。',
                    dataUnavailable: '当前宿主版本没有可用的本地存储。',
                    dataInspect: '查看值',
                    dataDeleteKey: '删除该键',
                    dataReadFailed: '读取插件数据失败',
                    dataLoading: '读取中…',
                    dataTruncated: '仅显示前 {{n}} 个键。',
                    dataClear: '清空',
                    dataClearTitle: '清空插件数据？',
                    dataClearDesc: '将删除 {{namespace}} 下的所有键，此操作不可撤销。',
                    dataClearAction: '清空',
                    dataSessionOnly: '本地数据库不可用；本次会话的写入只存在内存里。',
                    filesEmpty: '没有找到源码文件',
                    filesLoading: '正在读取文件…',
                    filesTruncated: '仅显示前 {{n}} 个文件',
                    filesUnavailable: '当前桌面版本不支持读取工程文件，请升级桌面客户端',
                    selectFile: '选择左侧文件查看内容',
                    projects: '插件工程',
                    createTitle: '新建插件工程',
                    packageName: '包名',
                    displayName: '显示名',
                    templateLabel: '工程模板',
                    template: {
                        panel: '侧边停靠面板',
                        page: '整页视图（pageType）',
                        settings: '设置面板',
                        command: '编辑器斜杠命令',
                        blank: '空白插件',
                    },
                    templateHint: {
                        panel: '在左右侧边栏里停靠的面板，内容改 src/DevPanel.tsx。',
                        page: '注册成 pageType 的整页渲染器，内容改 src/CanvasPage.tsx。',
                        settings: '出现在宿主设置对话框里的分组，改 src/SettingsPanel.tsx。',
                        command: '编辑器 “/” 菜单里的一项，改 src/slash-command.ts。',
                        blank: '一个能装上的空插件，按需自己加贡献点。',
                    },
                    cancel: '取消',
                    createAndWatch: '创建并监听',
                    createAndStart: '创建并开始监听',
                    pickFolderTitle: '选择已有插件工程目录',
                    nameRequired: '工程名不能为空',
                    autoInstall: '保存后自动热更',
                    generateIcon: '生成图标',
                    generateIconHint: '按工程名生成 assets/icon.svg，并把脚手架那个 emoji 栏位图标换成同一字形',
                    iconGenerated: '已生成图标：{{glyph}} · 栏位 {{rail}}',
                    aiIcon: 'AI 生成图标',
                    aiIconHint: '用宿主 AI 模型按简短描述设计图标',
                    aiIconIntro: '宿主模型会为「{{name}}」设计一个 512×512 的 SVG：扁平圆角底、渐变、居中符号、不含文字。',
                    aiIconBriefLabel: '设计要求（可选）',
                    aiIconBriefPlaceholder: '例如：数据同步插件，深色底上的青绿色双向循环箭头',
                    aiIconGenerate: '开始生成',
                    aiIconGenerating: '正在设计… 已接收 {{size}}',
                    aiIconApply: '使用这张图标',
                    aiIconRegenerate: '重新生成',
                    aiIconReviewHint: '这时还没有写入工程。点「使用这张图标」才会落盘；不满意可以重新生成。',
                    aiIconProgress: '第 {{round}} 轮 · 已接收 {{size}}',
                    aiIconStage: {
                        designing: '正在设计图形…',
                        validating: '正在校验 SVG…',
                        repairing: '正在让模型修正 SVG…',
                    },
                    aiIconErrorHint: {
                        cancelled: '已取消。',
                        timeout: '模型响应超时。可以重试，或改用离线生成器。',
                        unavailable: '当前窗口没有可用的 AI 通道。请登录桌面端，或改用离线生成器。',
                        auth: '登录状态已失效。请重新登录，或改用离线生成器。',
                        network: '连不上 AI 服务。请检查网络，或改用离线生成器。',
                        server: 'AI 服务返回了错误。稍后重试，或改用离线生成器。',
                        invalid: '模型没能给出合法 SVG。可以换更简单的描述，或改用离线生成器。',
                        unknown: '出现了意外错误。可以重试，或改用离线生成器。',
                    },
                    aiIconFallback: '改用离线生成',
                    aiIconProjectChanged: '打开图标期间切换了工程，这次没有写入任何文件；请为当前工程重新生成。',
                    aiIconFailed: '图标生成失败：{{error}}',
                    aiIconNoSvg: '回复里没有完整的 SVG 文档',
                    aiIconTooLong: '模型回复超出长度上限',
                    aiIconNote: '生成结果只是预览，点「使用这张图标」才会校验并写入 assets/icon.svg 与 knPluginStudio.icon；预览、发布与市场上传流程均不变，栏位图标保持原样。',
                    iconGeneratedAi: 'AI 图标已写入 assets/icon.svg',
                    iconOpen: '查看文件',
                    iconOpenInFiles: '在「文件」页签打开 assets/icon.svg',
                    iconUndo: '撤销',
                    iconUndoHint: '把上一张图标文件与清单指针恢复回去',
                    iconUndoIncomplete: '上一张图标文件读不出来：清单指针已恢复，但旧文件内容无法写回。',
                    iconRail: {
                        updated: '已同步',
                        'no-match': '保留原样',
                        'no-entry': '找不到入口文件',
                        disabled: '未处理',
                        unreadable: '入口文件读不到',
                    },
                    pluginKeyLabel: 'pluginKey：',
                    modulesLabel: '模块：',
                    conventionsTitle: '工程约定',
                    conventions:
                        '<code>package.json</code> 里的 <code>knPluginStudio</code> 字段描述这个工程：<code>pluginKey</code>（注册键）、<code>entry</code>（入口文件，默认按 src/index.tsx 查找）、<code>displayName</code>。<br /><code>react</code>、<code>@kn/common</code>、<code>@kn/ui</code>、<code>@kn/icon</code>、<code>@kn/editor</code>、<code>@kn/plugin-api</code> 由宿主注入，不会打进产物。',
                    noBuildYet: '还没有可安装的构建产物',
                    installRejected: '宿主拒绝激活：请查看插件版本或名称冲突',
                    autoInstallFailed: '自动安装失败：{{message}}',
                    selectFirst: '请先选择一个插件工程',
                    unsupported: '当前宿主不支持插件开发',
                    publishTitle: '发布到插件市场',
                    publishDesc: '构建当前工程、上传产物，然后提交审核（上架）或发布新版本。',
                    publishListed: '已上架',
                    publishNew: '新插件',
                    publishSelectProject: '请先选择一个插件工程。',
                    publishNoBuild: '构建失败，没有可发布的产物。',
                    publishSubmitAction: '上架（提交审核）',
                    publishVersionAction: '发布新版本',
                    publishSubmitDone: '已提交审核。',
                    publishVersionDone: '已发布版本 {{version}}。',
                    marketplaceUnavailable: '当前宿主没有提供插件市场服务。',
                    upgradeTitle: '插件更新',
                    upgradeDesc: '有更新版本可用的已安装插件。',
                    upgradeAction: '升级',
                    upgradeEmpty: '全部已是最新。',
                    version: '版本',
                    category: '分类',
                    descriptionLabel: '描述',
                    descriptionPlaceholder: '这个插件是做什么的？（至少 10 字）',
                    tagsLabel: '标签（逗号分隔）',
                    tabPublish: '发布',
                    versionDescTitle: '版本说明',
                    versionDescFeature: '功能（这个插件是做什么的）',
                    versionDescDetail: '细节（如何使用/实现）',
                    versionDescChangeLog: '更新日志（这个版本改了什么）',
                    versionDescRequired: '至少填写一段版本说明（功能/细节/更新日志）。',
                    publishAction: '发布',
                    artifact: {
                        buildFailed: '构建失败：{{name}}',
                        installed: '已热更',
                        backgroundRunning: '后台构建中…',
                        backgroundCancelled: '后台任务已取消',
                        backgroundDetached: '后台构建（刷新后已拿不到任务句柄）',
                        openBeside: '预览',
                        moduleCount: '{{n}} 个模块',
                        fileCount: '{{n}} 个文件',
                        publishedVersion: '已发布 v{{version}}',
                        submitted: '已提交审核',
                        noSession: '还没有开发会话',
                        watching: '监听中',
                        build: '构建',
                        size: '产物大小',
                        time: '耗时',
                        modules: '模块数',
                        moduleList: '包含模块',
                        hotReload: '预览',
                        files: '文件',
                        managed: '目录',
                        managedBadge: '内置目录',
                        path: '路径',
                        published: '发布',
                        desktopOnlyHint: '实时状态来自桌面端的开发能力；当前宿主没有。',
                        paneHint: '监听、构建与热更在「插件开发台」页面里操作（侧边菜单进入）。',
                    },
                    preview: {
                        liveHint: '实时预览这个插件做了什么——热更后自动更新。',
                        notRunning:
                            '这个插件当前没有在窗口里运行。先构建并热更（runPluginProject / buildPluginProject），再打开本预览。',
                        left: '左栏',
                        right: '右栏',
                        crashed: '{{name}} 渲染失败',
                        editorComponent: '这个整页视图由编辑器节点渲染，需要真实页面数据，无法在预览里直接挂载。',
                        page: '整页视图',
                        settings: '设置面板',
                        slash: '斜杠命令 {{list}}',
                        toolbar: '工具栏按钮',
                        bubble: '气泡菜单',
                        footer: '页脚面板',
                        floating: '浮动窗口',
                        editor: '编辑器扩展',
                        tools: 'Agent 工具',
                        skills: '技能',
                        menus: '菜单',
                        routes: '路由',
                        desktop: '平台',
                        desktopOnly: '仅桌面端',
                        nothing: '这个插件当前没有贡献任何 UI 或能力（空插件/仅后台逻辑）。',
                    },
                    services: {
                        title: '可调用的服务',
                        summary: '· 宿主 {{core}} 个 · 插件 {{plugins}} 个',
                        core: '宿主（core）',
                        unavailable: '当前宿主没有暴露服务注册表。',
                        hint:
                            '服务是插件与宿主/其他插件互调的唯一正式通道：非 React 代码用 resolveOptionalService(name)，组件里用 useOptionalService(name)。签名在 @kn/common 的 src/core/types.ts → Services。',
                    },
                    icon: {
                        glyph: '字形',
                        initial: '首字母兜底',
                        manifest: '清单',
                        rail: '栏位图标',
                        railApplied: '应用里的栏位图标已用同一个字形。',
                        railSkipped: '栏位图标未自动替换（{{status}}）。',
                        snippetHint: '把这段粘进 src/index.tsx，栏位就用同一个字形：',
                        publishHint: '市场图标就是这张 SVG；上架时 publishPluginProject 会自动上传它。',
                    },
                    state: {
                        watching: '监听中',
                        starting: '构建中',
                        failed: '构建失败',
                        stopped: '已停止',
                        idle: '未启动',
                    },
                },
            },
        },
    },
})
