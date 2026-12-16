import { useEffect, useRef, useState, type RefObject } from 'react';
import { useFileService, type FileCoverKind } from '@kn/common';
import { getPreviewKind, isVideoFile, type MediaTypeHint } from '../utils/fileUtils';

/**
 * Covers are kept as object URLs for the session so scrolling a folder back
 * and forth doesn't re-read the document or re-request the server thumbnail.
 */
const coverCache = new Map<string, string>();
const failedCovers = new Set<string>();
const MAX_CACHE_ENTRIES = 200;

const rememberCover = (fileId: string, url: string) => {
    coverCache.set(fileId, url);
    if (coverCache.size <= MAX_CACHE_ENTRIES) return;
    const oldestKey = coverCache.keys().next().value as string | undefined;
    if (oldestKey === undefined) return;
    const oldestUrl = coverCache.get(oldestKey);
    if (oldestUrl) URL.revokeObjectURL(oldestUrl);
    coverCache.delete(oldestKey);
};

const rememberFailure = (fileId: string) => {
    failedCovers.add(fileId);
    if (failedCovers.size <= 500) return;
    const oldest = failedCovers.values().next().value as string | undefined;
    if (oldest) failedCovers.delete(oldest);
};

/**
 * Reads are intentionally serialised: even the light path (download + unzip +
 * text extraction) touches the main thread, and a folder can hold dozens of
 * files. One at a time keeps scrolling responsive.
 */
const MAX_CONCURRENT_COVERS = 1;
let activeCovers = 0;
const coverWaiters: Array<() => void> = [];

const withCoverSlot = async <T>(task: () => Promise<T>): Promise<T> => {
    if (activeCovers >= MAX_CONCURRENT_COVERS) {
        await new Promise<void>((resolve) => coverWaiters.push(resolve));
    }
    activeCovers += 1;
    try {
        return await task();
    } finally {
        activeCovers -= 1;
        coverWaiters.shift()?.();
    }
};

interface CoverFile {
    id: string;
    name: string;
    size?: number;
    mediaType?: MediaTypeHint;
}

interface CoverEntry {
    fileId: string;
    url: string;
}

export interface FileThumbnailState {
    /** Attach to the placeholder so rendering starts only once visible. */
    containerRef: RefObject<HTMLDivElement>;
    /** Object URL once ready; empty while loading, unsupported, or on failure. */
    url: string;
}

const MAX_OFFICE_COVER_BYTES = 16 * 1024 * 1024;

const coverKindOf = (file: CoverFile): FileCoverKind | null => {
    const kind = getPreviewKind(file.name, file.mediaType);
    if (kind === 'pdf') return 'pdf';
    if (kind === 'word' || kind === 'excel' || kind === 'ppt') return kind;
    if (isVideoFile(file.name)) return 'video';
    return null;
};

/**
 * Lazily resolve a file-card cover (Office first page, video poster, PDF
 * first page). Requests only fire when the card scrolls into view and are
 * cached per file id. Returns an empty url when no cover can be produced.
 */
export const useFileThumbnail = (file: CoverFile, enabled: boolean): FileThumbnailState => {
    const fileService = useFileService();
    const containerRef = useRef<HTMLDivElement>(null);
    const [entry, setEntry] = useState<CoverEntry>(() => ({
        fileId: file.id,
        url: enabled ? coverCache.get(file.id) ?? '' : '',
    }));
    const [visibleFileId, setVisibleFileId] = useState<string | null>(null);

    const coverKind = coverKindOf(file);
    const tooLargeForClientCover = coverKind === 'word' || coverKind === 'excel' || coverKind === 'ppt'
        ? (file.size ?? 0) > MAX_OFFICE_COVER_BYTES
        : false;

    const url = entry.fileId === file.id
        ? entry.url
        : (enabled ? coverCache.get(file.id) ?? '' : '');

    useEffect(() => {
        if (!enabled || !coverKind) return;
        const node = containerRef.current;
        if (!node || typeof IntersectionObserver === 'undefined') {
            setVisibleFileId(file.id);
            return;
        }
        const observer = new IntersectionObserver((entries) => {
            if (entries.some((candidate) => candidate.isIntersecting)) {
                setVisibleFileId(file.id);
                observer.disconnect();
            }
        }, { rootMargin: '300px 0px' });
        observer.observe(node);
        return () => observer.disconnect();
    }, [coverKind, enabled, file.id]);

    useEffect(() => {
        if (!enabled || !coverKind || visibleFileId !== file.id || url) return;
        if (tooLargeForClientCover || failedCovers.has(file.id)) return;

        const cached = coverCache.get(file.id);
        if (cached) {
            setEntry({ fileId: file.id, url: cached });
            return;
        }

        const getCover = fileService.getFileCover?.bind(fileService);
        const getThumbnail = fileService.getFileThumbnail?.bind(fileService);
        if (!getCover && !(coverKind === 'pdf' && getThumbnail)) return;

        let disposed = false;
        const load = async () => {
            try {
                const cover = getCover
                    ? await withCoverSlot(() => getCover(
                        { fileId: file.id },
                        {
                            fileName: file.name,
                            kind: coverKind,
                            width: 480,
                            maxSourceBytes: MAX_OFFICE_COVER_BYTES,
                        },
                    ))
                    : null;

                let blob = cover?.blob ?? null;
                if (!blob && coverKind === 'pdf' && !getCover && getThumbnail) {
                    blob = await withCoverSlot(() => getThumbnail(file.id));
                }

                if (disposed) return;
                if (!blob || blob.size === 0) {
                    rememberFailure(file.id);
                    return;
                }
                const objectUrl = URL.createObjectURL(blob);
                rememberCover(file.id, objectUrl);
                setEntry({ fileId: file.id, url: objectUrl });
            } catch {
                if (!disposed) rememberFailure(file.id);
            }
        };

        // Start only when the browser is idle. This keeps initial folder
        // scrolling free of cover work; the timeout guarantees covers still
        // appear in a busy app.
        const idleWindow = typeof window === "undefined"
            ? null
            : window as Window & {
                requestIdleCallback?: (callback: () => void, options?: { timeout?: number }) => number;
                cancelIdleCallback?: (handle: number) => void;
            };
        let handle: number | undefined;
        const run = () => {
            if (!disposed) void load();
        };
        if (idleWindow?.requestIdleCallback) {
            handle = idleWindow.requestIdleCallback(run, { timeout: 1500 });
        } else if (idleWindow) {
            handle = idleWindow.setTimeout(run, 160);
        }

        return () => {
            disposed = true;
            if (handle === undefined || !idleWindow) return;
            if (idleWindow.cancelIdleCallback) idleWindow.cancelIdleCallback(handle);
            else idleWindow.clearTimeout(handle);
        };
    }, [
        coverKind,
        enabled,
        file.id,
        file.name,
        fileService,
        tooLargeForClientCover,
        url,
        visibleFileId,
    ]);

    return { containerRef, url };
};