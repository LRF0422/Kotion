/**
 * @kn/plugin-api — the versioned contract between the host application and
 * remotely-loaded plugins.
 *
 * Dependency direction is strictly `plugin-api -> common` (type-only), so the
 * host (@kn/common) never depends on this package at runtime; the host API
 * version is injected into PluginManager by the App entry instead.
 */

/**
 * The plugin API contract version.
 *
 * Single source of truth is this package's `package.json` version — keep the
 * two in sync (the rollup build reads `package.json`, the host reads this
 * constant). Bump the MAJOR part on breaking contract changes; plugins built
 * against a different major version are skipped by the host at load time.
 */
export const PLUGIN_API_VERSION = "2.3.0"

/**
 * Desktop capability bridge contract version (Electron only).
 *
 * Independent from PLUGIN_API_VERSION so the desktop surface can evolve on its
 * own. Bump the MAJOR part on breaking changes; plugins should disable desktop
 * features when the host reports a different major.
 */
export const DESKTOP_BRIDGE_VERSION = "1.0.0"

/**
 * Metadata a plugin bundle registers alongside its exports.
 * Legacy bundles (built before the __KN__ namespace) have no meta at all.
 */
export interface PluginMeta {
    /** The @kn/plugin-api version the plugin was built against. */
    apiVersion?: string
    /** The plugin's package name (UMD bundle name). */
    packageName?: string
}

/**
 * What `window.__KN__.definePlugin` records and
 * `window.__KN__.getPlugin` returns for a loaded plugin bundle.
 */
export interface PluginRegistration {
    /** The UMD module exports of the plugin bundle. */
    exports: Record<string, unknown>
    /** Build-time metadata (empty object for legacy bundles). */
    meta: PluginMeta
}

// Contract types re-exported (type-only) from @kn/common so plugin authors
// can depend on @kn/plugin-api alone for typings.
//
// The AGENT half is part of this list on purpose. A plugin that shows results in
// the conversation has two contributions — the tools the model may call
// (`PluginConfig.tools`) and the UI that renders what they produce
// (`PluginConfig.agent.toolRenderers` / `.artifactRenderers`) — and the artifact
// contract (`AgentArtifact` + the props of each renderer) is the wire between
// them. Leaving it out of this file made "my plugin produces a renderable
// result" undiscoverable from the contract list plugin authors are told to read.
export type {
    // ── Agent capability: tools, skills, context ──────────────────────────
    AgentScope,
    AgentToolContext,
    AgentToolExecutor,
    AgentToolDefinition,
    AgentSkillDefinition,
    AgentContextProviderDefinition,
    AgentActionDefinition,
    AgentToolInclude,
    AgentContribution,
    // ── Approval: ask the user before a side-effecting call ───────────────
    /** What a tool passes to `context.requestApproval` before running. */
    ToolApprovalRequest,
    /** The host's answer; `allowed: false` must be handled like a refusal. */
    ToolApprovalDecision,
    // ── Current operation target (what the agent is acting on) ────────────
    /**
     * Kind-agnostic description of the object a surface is currently operating
     * on: a page, a file, a bitable row, a chart, a selection… Register it with
     * `registerAgentOperationTargetProvider` (or the React hook
     * `useAgentOperationTargetProvider`) from `@kn/common`; the agent reads it
     * through the built-in `getCurrentTarget` tool.
     *
     * Runtime functions are NOT re-exported here (this package is type-only and
     * dependency-free): import them from the host-injected `@kn/common`.
     */
    AgentOperationTarget,
    AgentOperationTargetContext,
    AgentOperationTargetProvider,
    AgentOperationTargetView,
    AgentTargetOperation,
    AgentTargetSelection,
    ResolvedAgentOperationTarget,
    // ── Artifacts (产物): the result a plugin makes openable ──────────────
    /** What a tool result / `focusArtifact` turns into: a `kind:id` the host can render. */
    AgentArtifact,
    /** Props of a plugin's side-pane preview, registered per `kind`. */
    AgentArtifactProps,
    /** Props of a plugin's conversation card, registered per tool. */
    AgentToolResultProps,
    /** Register a card for a tool (and optionally the result→artifact mapper). */
    AgentToolRendererContribution,
    /** Register a side-pane preview for an artifact kind. */
    AgentArtifactRendererContribution,
} from "@kn/common"

export type {
    DesktopBridge,
    DesktopCapability,
    DesktopCapabilityContract,
    DesktopPlatform,
    DesktopAppInfo,
    DesktopPaths,
    DesktopFileFilter,
    DesktopOpenFileOptions,
    DesktopOpenFolderOptions,
    DesktopSaveFileOptions,
    DesktopMessageOptions,
    DesktopDirEntry,
    DesktopFileStat,
    DesktopDialogFileResult,
    DesktopDialogFolderResult,
    DesktopDialogSaveResult,
    DesktopFileResult,
    DesktopTrafficLightPosition,
    DesktopHttpRequest,
    DesktopHttpRedirect,
    DesktopHttpResponse,
    DesktopHttpResponseType,
    DesktopNetPolicy,
    // ── Desktop capability groups: raw transport, browser/OAuth, secrets,
    // notifications, host-driven timers ────────────────────────────────────
    BackgroundBridge,
    BrowserBridge,
    DesktopBackgroundScheduleOptions,
    DesktopBackgroundTask,
    DesktopBackgroundTickEvent,
    DesktopBrowserOpenOptions,
    DesktopBrowserOpenResult,
    DesktopNetSocketCloseOptions,
    DesktopNetSocketEvent,
    DesktopNetSocketOpenOptions,
    DesktopNetSocketProtocol,
    DesktopNetSocketSession,
    DesktopNetSocketStartTlsOptions,
    DesktopNetSocketTlsMode,
    DesktopNetSocketWriteOptions,
    DesktopSqliteMode,
    DesktopSqliteValue,
    DesktopSqliteOpenOptions,
    DesktopSqliteSession,
    DesktopSqliteQueryOptions,
    DesktopSqliteQueryResult,
    DesktopSqliteExecOptions,
    DesktopSqliteExecResult,
    SqliteBridge,
    DesktopNotificationOptions,
    DesktopNotificationResult,
    DesktopOAuthAuthorizeOptions,
    DesktopOAuthCallbackResult,
    DesktopOAuthCallbackSession,
    DesktopOAuthStartOptions,
    DesktopSecretEntry,
    DesktopSecretKeyOptions,
    DesktopSecretMetadata,
    DesktopSecretMutationResult,
    DesktopSecretNamespaceInfo,
    DesktopSecretSetOptions,
    NetBridge,
    NotificationBridge,
    SecretBridge,
    DesktopCaptureSource,
    DesktopCaptureSourceType,
    DesktopCaptureRect,
    DesktopRegionContext,
    DesktopRegionResult,
    PluginConfig,
    KPlugin,
    ExtensionWrapper,
    Services,
    RouteConfig,
    PluginSettingsConfig,
    RemotePluginDescriptor,
    RemotePluginInput,
    PluginApiIncompatibility,
    PluginInitResult,
    PluginFailure,
    PluginFailureStage,
    TourConfig,
    DockPanelConfig,
    DockPanelContext,
    DockPanelProps,
    DockPosition,
    PageRenderMode,
    PageRendererPage,
    PageRendererProps,
    PageInitialDocumentContext,
    PageInitialDocumentFactory,
    DirectPageRenderer,
    EditorComponentPageRenderer,
    PageTypeRenderer,
    PageTypeConfig,
    ResolvedPageType,
    SpacePageService,
    SpaceOperations,
    PageOperations,
    TemplateOperations,
    MemberPermissionOperations,
    CollaborationOperations,
    ShareOperations,
    CommentOperations,
    TagOperations,
    ActivityOperations,
    RelationOperations,
    PageHistoryOperations,
    PageSessionOperations,
    PageOperationOperations,
    PageDocumentOperations,
    SpaceId,
    PageId,
    BlockId,
    UserId,
    PagedResult,
    Space,
    UserSummary,
    PageMetadata,
    PageRecord,
    PageSummary,
    PageTreeNode,
    SharedPage,
    CreatePageRequest,
    UpdatePageTitleRequest,
    PageDocument,
    PageDocumentSnapshot,
    SpacePageChange,
    SpacePageChangeStream,
    CurrentPageContext,
    PageNavigationBridge,
} from "@kn/common"
