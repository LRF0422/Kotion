import type { SpaceCloudService, SpacePageService } from "../domain/space-page/operations";
import type { LocalFirstSyncControl } from "../domain/space-page/sync-control";
import type { DesktopBridge } from "./desktop-bridge";
import type { PluginHostService } from "./plugin-host";
import type { PluginDevHostService } from "./plugin-dev-host";
import type { PluginManagementService } from "./plugin-management";
import type { PluginMarketplaceService } from "./plugin-marketplace";
import type { PluginSandboxService } from "./plugin-sandbox";
import type { RuntimeMenuService } from "./runtime-menu";
import type { PinnedPagesService } from "./pinned-pages";
import type { StorageService } from "../storage/types";
import type { AgentRuntimeService } from "../ai/plugin-agent/runtime";

export type KeysWithTypeOf<T, Type> = { [P in keyof T]: T[P] extends Type ? P : never }[keyof T];
export type ValuesOf<T> = T[keyof T];

/**
 * Uploaded file information
 */
export interface UploadedFile {
    /** Server-side file name (usually UUID) */
    name: string;
    /** Original file name */
    originalName: string;
    /** File path on server */
    path?: string;
    /** File size in bytes */
    size?: number;
    /** MIME type */
    type?: string;
}

/**
 * Options for file upload
 */
export interface UploadOptions {
    /** Allowed MIME types for file picker */
    mimeTypes?: string[];
    /** Allow multiple file selection */
    multiple?: boolean;
    /** Progress callback */
    onProgress?: (progress: number) => void;
    /** Cancel an active upload */
    signal?: AbortSignal;
    /** Internal compatibility escape hatch for the bounded legacy multipart endpoint. */
    forceLegacy?: boolean;
}

export type UploadTaskStatus =
    | 'QUEUED'
    | 'CHECKSUMMING'
    | 'UPLOADING'
    | 'PAUSED'
    | 'WAITING_FOR_NETWORK'
    | 'NEEDS_PERMISSION'
    | 'NEEDS_RESELECT'
    | 'FINALIZING'
    | 'COMPLETED'
    | 'FAILED'
    | 'CANCELLING'
    | 'CANCELLED';

export interface UploadDestination {
    parentId: string;
    repositoryKey?: string;
    label?: string;
}

/** File System Access API-compatible handle that can be persisted in IndexedDB. */
export interface UploadFileHandle {
    kind: 'file';
    name: string;
    getFile(): Promise<File>;
    queryPermission?(descriptor?: { mode?: 'read' }): Promise<PermissionState>;
    requestPermission?(descriptor?: { mode?: 'read' }): Promise<PermissionState>;
}

export interface UploadSource {
    file: File;
    handle?: UploadFileHandle;
}

export interface UploadTask {
    id: string;
    batchId: string;
    clientUploadId: string;
    sessionId?: string;
    scopeKey: string;
    name: string;
    size: number;
    contentType: string;
    lastModified: number;
    sourceFingerprint?: string;
    destination: UploadDestination;
    status: UploadTaskStatus;
    uploadedBytes: number;
    confirmedBytes: number;
    progress: number;
    partSize?: number;
    partCount?: number;
    completedParts: number;
    retryCount: number;
    retryable: boolean;
    errorCode?: string;
    errorMessage?: string;
    result?: unknown;
    createdAt: number;
    updatedAt: number;
}

/** Transient progress for work that precedes enqueuing uploads (e.g. a folder tree). */
export interface UploadPreparation {
    /** Current step, e.g. `Creating folder “Design”`. */
    label: string;
    done: number;
    total: number;
    /** True while the caller has paused the preparation loop. */
    paused?: boolean;
    /** Pause the preparation. Omitted when pausing is not supported. */
    onPause?: () => void;
    /** Resume a paused preparation. */
    onResume?: () => void;
    /** Abandon the remaining preparation work. */
    onCancel?: () => void;
}

export interface UploadTaskSnapshot {
    tasks: readonly UploadTask[];
    totalBytes: number;
    uploadedBytes: number;
    progress: number;
    activeCount: number;
    completedCount: number;
    failedCount: number;
    initialized: boolean;
    /** Present while a folder tree is being prepared before uploads are queued. */
    preparation?: UploadPreparation | null;
}

export interface UploadTaskService {
    initialize(): Promise<void>;
    enqueue(sources: UploadSource[], destination: UploadDestination): Promise<string[]>;
    getSnapshot(): UploadTaskSnapshot;
    subscribe(listener: () => void): () => void;
    /** Show or clear the transient preparation row in the upload panel. */
    setPreparation(preparation: UploadPreparation | null): void;
    pause(taskId: string): void;
    resume(taskId: string): Promise<void>;
    cancel(taskId: string): Promise<void>;
    retry(taskId: string): Promise<void>;
    reselect(taskId: string, source: UploadSource): Promise<void>;
    clear(taskId: string): void;
    clearTerminal(): void;
    waitForCompletion(taskId: string): Promise<unknown>;
}

/**
 * Options for file selector
 */
export interface FileSelectorOptions {
    /** Allow multiple file selection */
    multiple?: boolean;
    /** Target type: 'file', 'folder', or 'both' */
    target?: 'file' | 'folder' | 'both';
    /** Filter by file types (e.g., ['image/*', 'application/pdf']) */
    accept?: string[];
    /** Dialog title */
    title?: string;
}

/**
 * Selected file information from file manager
 */
export interface SelectedFile {
    id: string;
    name: string;
    path?: string;
    isFolder: boolean;
    /** Full download URL */
    url?: string;
}

export interface FileAccessUrls {
    previewUrl: string;
    downloadUrl: string;
    expiresAt: string;
}

/** Byte progress emitted while a file download runs. */
export interface FileDownloadProgress {
    loaded: number;
    total?: number;
}

/**
 * `saved` — written to local disk, `cancelled` — the user dismissed the save
 * dialog, `handed-off` — the browser owns the transfer (no local write).
 */
export type FileDownloadOutcome = 'saved' | 'cancelled' | 'handed-off';

/** Optional context that lets a download skip the storage URL round trip. */
export interface FileDownloadOptions {
    /** File-center record id — enables the authenticated API download path. */
    fileId?: string;
    /** Name used for the saved file; defaults to the last segment of the source. */
    fileName?: string;
    /** Size in bytes; drives progress and the large-file streaming strategy. */
    size?: number;
    /** Called as bytes arrive so callers can show download progress. */
    onProgress?: (progress: FileDownloadProgress) => void;
}

/**
 * Office renderer used for an inline preview.
 *
 * Kept intentionally coarse: callers only need to know which renderer to ask
 * for, not which library backs it.
 */
export type OfficePreviewKind = 'word' | 'excel' | 'ppt';

/**
 * Where an Office preview should read its bytes from.
 *
 * `fileId` is preferred because it goes through the authenticated file-center
 * download API. `blob` lets a caller preview bytes it already holds, and `url`
 * covers records without a file-center id (for example an OSS object key that
 * was expanded into a signed URL).
 */
export interface OfficePreviewSource {
    /** File-center record id. */
    fileId?: string;
    /** Already-loaded document bytes. */
    blob?: Blob;
    /** Absolute or same-origin URL to fetch when no id/blob is available. */
    url?: string;
}

/** Options accepted by `FileService.renderOfficePreview`. */
export interface OfficePreviewOptions {
    /** Original file name; used to infer the renderer when `kind` is omitted. */
    fileName: string;
    /** Explicit renderer, bypassing file-name inference. */
    kind?: OfficePreviewKind;
    /** Target width in CSS pixels; defaults to the container width. */
    width?: number;
    /** Viewport height in CSS pixels (PowerPoint `slide` mode only). */
    height?: number;
    /** PowerPoint display mode; `list` stacks all slides vertically. */
    mode?: 'list' | 'slide';
}

/** Renderer used for a file-card cover/thumbnail. */
export type FileCoverKind = OfficePreviewKind | 'pdf' | 'video';

/** Options accepted by `FileService.getFileCover`. */
export interface FileCoverOptions {
    /** Original file name; selects the cover generator. */
    fileName: string;
    /** Explicit cover kind, bypassing file-name inference. */
    kind?: FileCoverKind;
    /** Output width in CSS pixels; height follows the document/video aspect. */
    width?: number;
    /** Skip expensive client-side parsing above this many bytes. */
    maxSourceBytes?: number;
}

/** A generated file-card cover. */
export interface FileCover {
    blob: Blob;
    kind: FileCoverKind;
    /** How the cover was produced (useful for diagnostics). */
    source: 'embedded' | 'text' | 'video' | 'server';
}

/** Handle returned after an Office preview has been rendered. */
export interface OfficePreviewHandle {
    /** Renderer that was actually used. */
    kind: OfficePreviewKind;
    /** True when the document was too large and only a prefix was rendered. */
    truncated?: boolean;
    /** Remove the rendered DOM and release renderer resources. */
    destroy: () => void;
}

/**
 * FileService interface - centralized file operations for the entire application
 * All plugins must use this interface for file operations instead of direct API calls
 */
export interface FileService {
    /**
     * True when files live in the desktop's local store rather than the file
     * center. Callers can skip network-only upload paths (resumable tasks).
     */
    readonly local?: boolean;
    upload: (options?: UploadOptions) => Promise<UploadedFile>;
    uploadFile: (file: File, options?: Omit<UploadOptions, 'mimeTypes' | 'multiple'>) => Promise<UploadedFile>;
    uploadFiles: (files: File[], options?: Omit<UploadOptions, 'mimeTypes' | 'multiple'>) => Promise<UploadedFile[]>;
    getDownloadUrl: (fileName: string) => string;
    /** Create short-lived direct URLs for previewing and downloading a file-center record. */
    getFileAccessUrls?: (fileId: string) => Promise<FileAccessUrls>;
    /** Download a file-center record through the authenticated API. */
    getFileBlob?: (fileId: string) => Promise<Blob>;
    /** Fetch a PDF's first-page thumbnail through the authenticated API. */
    getFileThumbnail?: (fileId: string) => Promise<Blob>;
    /**
     * Download a file (`fileName` is an OSS object key or absolute URL).
     * `options.fileId` prefers the authenticated file-center download; the
     * returned outcome lets callers distinguish a saved file from a cancelled
     * dialog or a browser-owned transfer.
     */
    download: (fileName: string, options?: FileDownloadOptions) => Promise<FileDownloadOutcome | void>;
    deleteFile?: (fileId: string) => Promise<void>;
    createFolder?: (name: string, parentId?: string, repositoryKey?: string) => Promise<any>;
    renameFile?: (fileId: string, newName: string) => Promise<void>;
    moveFile?: (fileId: string, targetFolderId: string) => Promise<void>;
    /** Open file selector dialog to select files from file manager */
    openFileSelector?: (options?: FileSelectorOptions, editor?: any) => Promise<SelectedFile[] | null>;
    /** Open the OS file picker and return the selected File objects (no upload) */
    pickFiles?: (options?: UploadOptions) => Promise<File[]>;
    /** Upload a file to the file center (single-step: OSS + DB record) under a folder */
    uploadToFileCenter?: (
        file: File,
        parentId?: string,
        repositoryKey?: string,
        options?: Omit<UploadOptions, 'mimeTypes' | 'multiple'>,
    ) => Promise<any>;
    /**
     * Render a Word / Excel / PowerPoint record into `container` with a
     * client-side renderer.
     *
     * The service owns byte fetching (authenticated file-center download),
     * renderer selection, scaling and cleanup; the caller only owns the host
     * element and shows loading/error chrome. Resolves after the first paint
     * so callers can hide their spinner.
     */
    renderOfficePreview?: (
        source: OfficePreviewSource,
        container: HTMLElement,
        options: OfficePreviewOptions,
    ) => Promise<OfficePreviewHandle>;
    /**
     * Build a small cover image for a file-card.
     *
     * Office documents first use their embedded `docProps/thumbnail.*` (fast,
     * already a first-page snapshot); when it is missing or blank they get a
     * lightweight canvas title card. Videos get a first-frame poster, PDFs
     * reuse the server thumbnail. Returns `null` when no cover can be produced.
     */
    getFileCover?: (
        source: OfficePreviewSource,
        options: FileCoverOptions,
    ) => Promise<FileCover | null>;
}

/**
 * AIFoundation interface - Global AI service for the entire application
 * Provides unified access to AI capabilities across all plugins and components
 */
export interface AIFoundation {
    // Configuration
    getConfig(): any;
    setConfig(config: Partial<any>): void;

    // Tool Management
    getToolRegistry(): any;
    registerTool(name: string, tool: any, meta?: Partial<any>): void;
    unregisterTool(name: string): void;

    // Skill Management
    getSkillRegistry(): any;
    installSkill(skill: any): Promise<{ success: boolean; message: string }>;

    // Context Management
    setEditorContext(editor: any, documentId?: string): void;
    getEditorContext(): any;
    setContext<T>(context: any): void;
    getContext<T = any>(id: string): any;
    getActiveContext(): any;

    // Agent Management
    createAgent(options?: any): any;
    getDefaultAgent(): any;
    getAgent(id: string): any;
    destroyAgent(id: string): void;

    // Events
    subscribe(listener: (event: any) => void): () => void;
    emit(event: any): void;

    // Lifecycle
    initialize(): Promise<void>;
    isInitialized(): boolean;
    dispose(): void;
}

/**
 * Plugin services registry
 * Plugins can register their services here to be accessed via useService hook
 * Use module augmentation to add new services:
 *
 * @example
 * ```typescript
 * declare module '@kn/common' {
 *     interface Services {
 *         myService: MyServiceType;
 *     }
 * }
 * ```
 */
export interface Services {
    fileService?: FileService;
    uploadTaskService?: UploadTaskService;
    aiFoundation?: AIFoundation;
    spacePageService?: SpacePageService;
    /** Optional cloud collaboration module (members, invitations, shares). */
    spaceCloudService?: SpaceCloudService;
    /**
     * Desktop (Electron) capability bridge. Registered by the host on desktop
     * only; on the web the service is absent — use useOptionalService("desktop").
     */
    desktop?: DesktopBridge;
    /**
     * Desktop local-first store + sync control. Registered by the host on
     * Electron only; the local database is always the source of truth and cloud
     * sync is opt-in (`enable()`), so a settings panel uses this to show the
     * local state and to turn syncing on or off.
     */
    localFirst?: LocalFirstSyncControl;
    /**
     * Host-side plugin lifecycle surface (install from source, uninstall,
     * change notifications). Registered by the host; the plugin studio uses it
     * to hot-install a locally built bundle.
     */
    pluginHost?: PluginHostService;
    /**
     * Dev-session binding: which project's builds are the code of which registry
     * entry. Registered by the host application (see `plugin-dev-host.ts`); it is
     * what makes a plugin studio hot reload independent of the studio page.
     */
    pluginDevHost?: PluginDevHostService;
    /**
     * Full plugin-management surface (list active plugins with source/version,
     * install from URL or in-memory source, uninstall). Registered by the host;
     * the plugin studio manages installed plugins through it.
     */
    pluginManagement?: PluginManagementService;
    /**
     * Plugin catalogue lifecycle (submit for review, publish a version,
     * upgrade an installed plugin). Registered by the host; the plugin studio
     * drives 上架/发布/升级 through it.
     */
    pluginMarketplace?: PluginMarketplaceService;
    /**
     * Sandboxed headless plugin tasks (Web Worker). Registered by the host on
     * every platform; capability calls inside a task are brokered by the host.
     * Plugins call `run(handler, input)` with a handler they declared in
     * `PluginConfig.sandbox.tasks`.
     */
    pluginSandbox?: PluginSandboxService;
    /**
     * Durable key-value storage. Registered by the host application on every
     * platform: SQLite via the desktop capability bridge on Electron (session
     * memory if the database is unavailable — desktop never uses `localStorage`),
     * `localStorage` on the web. Plugins should use `usePluginStorage(pluginKey)`,
     * which binds their own `plugin.<key>` namespace.
     */
    storage?: StorageService;
    /**
     * Host-owned Agent runtime. Plugins call `forPlugin(pluginKey)` to get a
     * scoped facade for runs / direct capability invocation. Registered by the
     * host on every platform that can execute a client-hosted run.
     */
    agentRuntime?: AgentRuntimeService;
    /**
     * Rail entries that may appear and disappear while the app runs (pages the
     * user pinned, session shortcuts). Merged next to the plugin menus by the
     * shell rail; read through `useRuntimeMenus()`. Registered by the host.
     */
    runtimeMenus?: RuntimeMenuService;
    /**
     * Pages pinned to the main rail and the page the app opens at `/` on.
     * Registered by the host; the page surfaces (`plugin-main`) use it to pin,
     * unpin and choose the startup page.
     */
    pinnedPages?: PinnedPagesService;
}
