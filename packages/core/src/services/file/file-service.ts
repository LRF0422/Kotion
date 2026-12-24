import {
    FileAccessUrls,
    FileDownloadOptions,
    FileDownloadOutcome,
    FILE_CENTER_APIS,
    FileService,
    UploadedFile,
    UploadOptions,
    FileSelectorOptions,
    SelectedFile,
    FileCover,
    FileCoverOptions,
    OfficePreviewHandle,
    OfficePreviewOptions,
    OfficePreviewSource,
    fileOpen,
    getAccessToken,
    getFileSelectorImpl,
    logger,
    resolveOptionalService,
} from "@kn/common";
import { request, useApi, APIS as CORE_APIS } from "@kn/common";
import { downloadTarget } from "./download";
import {
    DEFAULT_COVER_MAX_SOURCE_BYTES,
    captureVideoCover,
    clampCoverWidth,
    buildTextCover,
    extractOfficeCoverAssets,
    extractOfficeTextLines,
    isBlankCoverBlob,
    resolveFileCoverKind,
} from "./file-cover";
import { renderOfficePreviewBlob } from "./office-preview";

/**
 * Host-owned `FileService` implementation.
 *
 * The host registers this as a core service (see `App.tsx`), so every plugin
 * and the shell can consume file operations without depending on the
 * file-manager plugin being installed. The file manager only *calls* it.
 *
 * One piece of the contract stays plugin-owned: the in-app file selector is a
 * dialog built from the file manager's tree/preview UI, so `openFileSelector`
 * delegates to the implementation registered through `setFileSelectorImpl`
 * (see `@kn/common/services/file-service`). Without that plugin the selector
 * reports "no selection" instead of breaking the call.
 */
export class FileServiceImpl implements FileService {
    private downloadBaseUrl: string;

    constructor(config?: { downloadBaseUrl?: string }) {
        this.downloadBaseUrl = config?.downloadBaseUrl ||
            "https://kotion.top:888/api/knowledge-resource/oss/endpoint/download?fileName=";
    }

    /** Desktop bridge when the host has a local file store. */
    private localDesktop() {
        const desktop = resolveOptionalService('desktop');
        return desktop && desktop.has('file.info') ? desktop : undefined;
    }

    /** Files live on this device (no file-center network path). */
    get local(): boolean {
        return Boolean(this.localDesktop());
    }

    /**
     * Open file picker and upload selected file
     */
    async upload(options?: UploadOptions): Promise<UploadedFile> {
        const blob = await fileOpen({
            mimeTypes: options?.mimeTypes || ["*/*"],
            multiple: false,
        });
        return this.uploadFile(blob as File, options);
    }

    /**
     * Open the OS file picker and return selected File objects (no upload)
     */
    async pickFiles(options?: UploadOptions): Promise<File[]> {
        const blobs = await fileOpen({
            mimeTypes: options?.mimeTypes || ["*/*"],
            multiple: options?.multiple ?? true,
        });
        const arr = Array.isArray(blobs) ? blobs : [blobs];
        return arr as File[];
    }

    /**
     * Upload a single file to OSS (raw upload, returns uploaded file metadata).
     * Note: this does NOT create a file-center record — use uploadToFileCenter for that.
     */
    async uploadFile(file: File, options?: Omit<UploadOptions, 'mimeTypes' | 'multiple'>): Promise<UploadedFile> {
        const desktop = this.localDesktop();
        if (desktop) {
            // Local workspace: store the bytes on disk and return the record id as
            // the object key, exactly where callers expect `name`/`path`.
            const { record } = await desktop.invoke('file.save', {
                name: file.name,
                parentId: '0',
                mimeType: file.type || 'application/octet-stream',
                data: new Uint8Array(await file.arrayBuffer()),
            });
            return {
                name: record.id,
                originalName: file.name,
                path: record.id,
                size: file.size,
                type: file.type,
            };
        }
        // Use core's OSS upload API for basic file upload
        const res = await useApi(CORE_APIS.UPLOAD_FILE, null, {
            file: file
        }, { 'Content-Type': 'multipart/form-data' });

        return {
            name: res.data.name,
            originalName: res.data.originalName,
            path: res.data.path,
            size: file.size,
            type: file.type,
        };
    }

    /**
     * Upload multiple files
     */
    async uploadFiles(files: File[], options?: Omit<UploadOptions, 'mimeTypes' | 'multiple'>): Promise<UploadedFile[]> {
        return Promise.all(files.map(file => this.uploadFile(file, options)));
    }

    /**
     * Get download URL for a file
     */
    getDownloadUrl(fileName: string): string {
        if (!fileName) {
            return '';
        }
        if (fileName.startsWith('http://') || fileName.startsWith('https://') || fileName.startsWith('knfile://')) {
            return fileName;
        }
        if (this.local) {
            return `knfile://files/${encodeURIComponent(fileName)}`;
        }
        return this.downloadBaseUrl + fileName + '&Authorization=' + getAccessToken();
    }

    /**
     * Create short-lived direct URLs so native media elements can use storage-level
     * byte-range requests without exposing the application's access token.
     */
    async getFileAccessUrls(fileId: string): Promise<FileAccessUrls> {
        const desktop = this.localDesktop();
        if (desktop) {
            const record = await desktop.invoke('file.get', { fileId });
            if (!record) throw new Error(`file ${fileId} does not exist locally`);
            const url = `knfile://files/${encodeURIComponent(record.id)}`;
            return { previewUrl: url, downloadUrl: url, expiresAt: '2099-12-31T23:59:59.000Z' };
        }
        const res = await useApi(FILE_CENTER_APIS.GET_FILE_ACCESS_URLS, { fileId });
        return res.data as FileAccessUrls;
    }

    /**
     * Download a file-center record as an authenticated Blob.
     */
    async getFileBlob(fileId: string): Promise<Blob> {
        const desktop = this.localDesktop();
        if (desktop) {
            const record = await desktop.invoke('file.get', { fileId });
            const bytes = await desktop.invoke('file.read', { fileId });
            return new Blob([bytes as BlobPart], {
                type: record?.mimeType || 'application/octet-stream',
            });
        }
        const blob = await request({
            url: `/knowledge-file-center/file/${encodeURIComponent(fileId)}/download`,
            method: 'GET',
            responseType: 'blob',
        }) as unknown as Blob;
        return blob;
    }

    /**
     * Fetch the first-page thumbnail of a PDF record as a Blob.
     */
    async getFileThumbnail(fileId: string): Promise<Blob> {
        // Local files have no server-generated first-page preview yet; the
        // original bytes are the best available source for renderers/covers.
        if (this.local) return this.getFileBlob(fileId);
        const blob = await request({
            url: `/knowledge-file-center/file/${encodeURIComponent(fileId)}/thumbnail`,
            method: 'GET',
            responseType: 'blob',
            // A missing/failed thumbnail is non-fatal: the caller keeps the type icon.
            silent: true,
        }) as unknown as Blob;
        return blob;
    }

    /**
     * Render a Word / Excel / PowerPoint record into a caller-owned element.
     *
     * This is the host-level capability behind every in-app Office preview:
     * file-manager dialogs, attachment previews and future plugins all go
     * through it. The renderers are loaded through dynamic imports, so
     * code-splitting hosts only pay for them on the first preview.
     */
    // Arrow field: the method is safe to pass around (e.g. `const render =
    // fileService.renderOfficePreview`) without losing `this`.
    renderOfficePreview = async (
        source: OfficePreviewSource,
        container: HTMLElement,
        options: OfficePreviewOptions,
    ): Promise<OfficePreviewHandle> => {
        const blob = await this.readOfficePreviewSource(source);
        return renderOfficePreviewBlob(blob, container, options);
    };

    /**
     * Resolve preview bytes: an explicit Blob wins, then the authenticated
     * file-center download, then a caller-supplied URL.
     */
    private async readOfficePreviewSource(source: OfficePreviewSource): Promise<Blob> {
        if (source.blob) {
            return this.requireNonEmptyBlob(source.blob);
        }

        if (source.fileId) {
            return this.requireNonEmptyBlob(await this.getFileBlob(source.fileId));
        }

        if (source.url) {
            const response = await fetch(source.url);
            if (!response.ok) {
                throw new Error(`Office preview download failed (${response.status})`);
            }
            return this.requireNonEmptyBlob(await response.blob());
        }

        throw new Error('Office preview needs a fileId, blob or url');
    }

    private requireNonEmptyBlob(blob: Blob): Blob {
        if (!blob || blob.size === 0) throw new Error('Office preview source is empty');
        return blob;
    }

    /**
     * Produce a small file-card cover.
     *
     * PDFs reuse the server-rendered first page. Office documents use the
     * thumbnail embedded in the package; when it is missing or blank they get
     * a lightweight canvas title card (no document renderer on the card path).
     * Videos are captured as a poster frame. All failures are non-fatal: the
     * caller keeps the type icon.
     */
    getFileCover = async (
        source: OfficePreviewSource,
        options: FileCoverOptions,
    ): Promise<FileCover | null> => {
        const kind = options.kind ?? resolveFileCoverKind(options.fileName);
        if (!kind) return null;

        const width = clampCoverWidth(options.width);
        const maxSourceBytes = options.maxSourceBytes ?? DEFAULT_COVER_MAX_SOURCE_BYTES;

        if (kind === "pdf") {
            if (!source.fileId) return null;
            try {
                const blob = await this.getFileThumbnail(source.fileId);
                if (!blob || blob.size === 0 || await isBlankCoverBlob(blob)) return null;
                return { blob, kind, source: "server" };
            } catch {
                return null;
            }
        }

        if (kind === "video") {
            const objectUrl = source.blob ? URL.createObjectURL(source.blob) : null;
            try {
                const url = objectUrl ?? source.url ?? (source.fileId
                    ? (await this.getFileAccessUrls(source.fileId)).previewUrl
                    : null);
                if (!url) return null;
                const blob = await captureVideoCover(url, width);
                return blob ? { blob, kind, source: "video" } : null;
            } catch {
                return null;
            } finally {
                if (objectUrl) URL.revokeObjectURL(objectUrl);
            }
        }

        try {
            const blob = await this.readOfficePreviewSource(source);
            if (blob.size > maxSourceBytes) return null;

            const assets = await extractOfficeCoverAssets(blob);
            if (assets.thumbnail && !await isBlankCoverBlob(assets.thumbnail)) {
                return { blob: assets.thumbnail, kind, source: "embedded" };
            }

            // No usable embedded snapshot: draw a title card from the first
            // text lines. This is cheap (one canvas) and keeps document
            // renderers out of the card list, where they caused scroll jank.
            const text = assets.text.length ? assets.text : await extractOfficeTextLines(blob);
            const textCover = await buildTextCover(text, kind, options.fileName, width);
            return textCover ? { blob: textCover, kind, source: "text" } : null;
        } catch {
            return null;
        }
    };

    /**
     * Download a file to the local disk.
     *
     * Asks for the destination first (the save dialog needs the click's user
     * activation) and then streams the bytes into it, so large files neither
     * buffer in memory nor hit the API timeout. Never navigates to the raw OSS
     * URL, which would render the payload as garbled text.
     */
    async download(fileName: string, options?: FileDownloadOptions): Promise<FileDownloadOutcome> {
        return downloadTarget(this, {
            id: options?.fileId,
            name: options?.fileName,
            path: fileName,
            size: options?.size,
        }, options?.onProgress ? { onProgress: options.onProgress } : {});
    }

    /**
     * Delete a file by ID
     */
    async deleteFile(fileId: string): Promise<void> {
        await useApi(FILE_CENTER_APIS.DELETE_FILE, { fileId }, null);
    }

    /**
     * Create a folder in the file center
     */
    async createFolder(name: string, parentId?: string, repositoryKey?: string): Promise<any> {
        const res = await useApi(FILE_CENTER_APIS.CREATE_FILE, null, {
            name,
            parentId: parentId || '',
            type: 'FOLDER',
            repositoryKey,
        });
        return res.data;
    }

    /**
     * Rename a file or folder
     */
    async renameFile(fileId: string, newName: string): Promise<void> {
        await useApi(FILE_CENTER_APIS.RENAME_FILE, { fileId }, { newName });
    }

    /**
     * Move a file to another folder
     */
    async moveFile(fileId: string, targetFolderId: string): Promise<void> {
        await useApi(FILE_CENTER_APIS.MOVE_FILE, null, {
            sourceId: fileId,
            targetId: targetFolderId,
        });
    }

    /**
     * Open the in-app file selector dialog (owned by the file-manager plugin).
     *
     * The dialog needs an editor for its ReactRenderer host, so callers from a
     * document context pass one; without it (or without the plugin) this
     * reports "no selection".
     */
    async openFileSelector(options?: FileSelectorOptions, editor?: any): Promise<SelectedFile[] | null> {
        if (!editor) {
            logger.warn('Editor is required for file selector');
            return null;
        }

        const openSelector = getFileSelectorImpl();
        if (!openSelector) {
            logger.warn('fileService: no file selector is registered (file-manager plugin not installed)');
            return null;
        }

        const selectedFiles = await openSelector(options, editor);

        // Add download URLs to selected files
        if (selectedFiles) {
            return selectedFiles.map(file => ({
                ...file,
                url: file.path ? this.getDownloadUrl(file.path) : undefined,
            }));
        }

        return null;
    }

    /**
     * Upload file to file center in a single step.
     * Backend /file/upload handles OSS upload + DB record creation together.
     */
    async uploadToFileCenter(
        file: File,
        parentId?: string,
        repositoryKey?: string,
        options?: Omit<UploadOptions, 'mimeTypes' | 'multiple'>,
    ): Promise<any> {
        const desktop = this.localDesktop();
        if (desktop) {
            options?.onProgress?.(1);
            const { record } = await desktop.invoke('file.save', {
                name: file.name,
                parentId: parentId || '0',
                mimeType: file.type || 'application/octet-stream',
                data: new Uint8Array(await file.arrayBuffer()),
            });
            return record;
        }
        const uploadTasks = resolveOptionalService('uploadTaskService');
        if (uploadTasks && !options?.forceLegacy) {
            const [taskId] = await uploadTasks.enqueue([{ file }], {
                parentId: parentId || '0',
                repositoryKey,
            });
            const unsubscribe = options?.onProgress
                ? uploadTasks.subscribe(() => {
                    const task = uploadTasks.getSnapshot().tasks.find((candidate) => candidate.id === taskId);
                    if (task) options.onProgress?.(task.progress);
                })
                : undefined;
            let rejectAbort: ((reason: unknown) => void) | undefined;
            const abortPromise = options?.signal
                ? new Promise<never>((_, reject) => { rejectAbort = reject; })
                : undefined;
            const abort = () => {
                void uploadTasks.cancel(taskId);
                rejectAbort?.(new DOMException('Upload aborted', 'AbortError'));
            };
            options?.signal?.addEventListener('abort', abort, { once: true });
            try {
                if (options?.signal?.aborted) abort();
                const completion = uploadTasks.waitForCompletion(taskId);
                return await (abortPromise ? Promise.race([completion, abortPromise]) : completion);
            } finally {
                unsubscribe?.();
                options?.signal?.removeEventListener('abort', abort);
            }
        }

        const formData = new FormData();
        formData.append('file', file);
        if (parentId) formData.append('parentId', parentId);
        if (repositoryKey) formData.append('repositoryKey', repositoryKey);
        const res = await useApi(FILE_CENTER_APIS.UPLOAD_FILE, null, formData, {
            'Content-Type': 'multipart/form-data',
        });
        return res.data;
    }
}

// Singleton instance — the host registers this object as the `fileService`
// core service, so every consumer shares one implementation.
let fileServiceInstance: FileServiceImpl | null = null;

/**
 * Get the FileService singleton instance
 */
export const getFileService = (config?: { downloadBaseUrl?: string }): FileService => {
    if (!fileServiceInstance) {
        fileServiceInstance = new FileServiceImpl(config);
    }
    return fileServiceInstance;
};

/**
 * Reset the FileService instance (useful for testing)
 */
export const resetFileService = (): void => {
    fileServiceInstance = null;
};

/** Registered as a core service in `App.tsx` (see `coreServices`). */
export const fileService = getFileService();
