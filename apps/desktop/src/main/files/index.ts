/**
 * Local file store capabilities (`file.*`) and the `knfile://` protocol.
 *
 * The file database has its own file (`files.db`) and schema version, so a
 * broken/migrated file layout never costs the page database. Blobs sit under
 * `files/<id>`; the protocol handler serves them to `<img>`, `<video>` and fetch.
 */
import { createReadStream, mkdirSync } from 'node:fs';
import { Readable } from 'node:stream';
import { extname, join } from 'node:path';
import { ipcMain, protocol } from 'electron';
import { openStorageDatabase } from '../storage/sqlite-store';
import { FILE_MIGRATIONS } from './schema';
import { FileStoreError, LocalFileStore } from './store';

export interface FileRuntime {
    readonly store: LocalFileStore | null;
    readonly location: string;
    readonly failure?: string;
    dispose(): void;
}

const MIME_BY_EXT: Record<string, string> = {
    '.apng': 'image/apng',
    '.avif': 'image/avif',
    '.bmp': 'image/bmp',
    '.css': 'text/css',
    '.csv': 'text/csv',
    '.gif': 'image/gif',
    '.html': 'text/html; charset=utf-8',
    '.jpeg': 'image/jpeg',
    '.jpg': 'image/jpeg',
    '.js': 'text/javascript; charset=utf-8',
    '.json': 'application/json',
    '.md': 'text/markdown; charset=utf-8',
    '.mjs': 'text/javascript; charset=utf-8',
    '.mov': 'video/quicktime',
    '.mp3': 'audio/mpeg',
    '.mp4': 'video/mp4',
    '.pdf': 'application/pdf',
    '.png': 'image/png',
    '.svg': 'image/svg+xml',
    '.txt': 'text/plain; charset=utf-8',
    '.wav': 'audio/wav',
    '.webm': 'video/webm',
    '.webp': 'image/webp',
    '.xml': 'application/xml',
    '.zip': 'application/zip',
    '.doc': 'application/msword',
    '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    '.xls': 'application/vnd.ms-excel',
    '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    '.ppt': 'application/vnd.ms-powerpoint',
    '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};

const contentTypeFor = (name: string, mimeType?: string | null): string =>
    mimeType || MIME_BY_EXT[extname(name).toLowerCase()] || 'application/octet-stream';

function attachProtocol(store: LocalFileStore): void {
    protocol.handle('knfile', async (request) => {
        try {
            const url = new URL(request.url);
            if (url.hostname !== 'files') return new Response('Not found', { status: 404 });
            const id = decodeURIComponent(url.pathname.replace(/^\/+/, ''));
            const record = store.get(id);
            if (!record || record.type !== 'FILE') return new Response('Not found', { status: 404 });
            store.touch(record.id);
            const path = store.blobPathFor(record.id);
            const contentType = contentTypeFor(record.name, record.mimeType);
            const baseHeaders: Record<string, string> = {
                'Content-Type': contentType,
                'Accept-Ranges': 'bytes',
                'Cache-Control': 'private, max-age=31536000, immutable',
            };
            // <video>/<audio> seek with byte ranges; without 206 support a local
            // media file would only play from the start.
            const range = request.headers.get('range');
            if (range) {
                const match = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
                if (match) {
                    const start = match[1] ? Number(match[1]) : 0;
                    const end = match[2] ? Math.min(Number(match[2]), record.size - 1) : record.size - 1;
                    if (Number.isFinite(start) && Number.isFinite(end) && start <= end && start < record.size) {
                        const length = end - start + 1;
                        const nodeStream = Readable.toWeb(createReadStream(path, { start, end }) as never);
                        return new Response(nodeStream as unknown as ReadableStream, {
                            status: 206,
                            headers: {
                                ...baseHeaders,
                                'Content-Length': String(length),
                                'Content-Range': `bytes ${start}-${end}/${record.size}`,
                            },
                        });
                    }
                }
            }
            const nodeStream = Readable.toWeb(createReadStream(path) as never);
            return new Response(nodeStream as unknown as ReadableStream, {
                headers: { ...baseHeaders, 'Content-Length': String(record.size) },
            });
        } catch {
            return new Response('Not found', { status: 404 });
        }
    });
}

export function setupFileHandlers(
    storageRoot: string,
    options: { log?: (message: string) => void; installProtocol?: boolean } = {},
): FileRuntime {
    const log = options.log ?? (() => {});
    const installProtocol = options.installProtocol !== false;
    const inMemory = storageRoot === ':memory:';
    const location = inMemory ? ':memory:' : join(storageRoot, 'files.db');
    const blobsDir = inMemory ? join(process.cwd(), '.tmp-files') : join(storageRoot, 'files');

    let opened: ReturnType<typeof openStorageDatabase>;
    try {
        // Creating the blob directory is part of opening the store: if the
        // storage root is unwritable, fail closed here instead of throwing out
        // of setupIpcHandlers and preventing the window from ever being created.
        mkdirSync(blobsDir, { recursive: true });
        opened = openStorageDatabase(location, log, { migrations: FILE_MIGRATIONS, label: 'files' });
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const failure = `local file store unavailable: ${message}`;
        const unavailable = (): never => {
            throw new FileStoreError('FILE_IO', failure);
        };
        const handle = (capability: string): void => {
            ipcMain.handle('desktop:' + capability, () => unavailable());
        };
        for (const capability of FILE_CAPABILITIES) handle(capability);
        if (installProtocol) attachProtocolFailClosed();
        return { store: null, location, failure, dispose: () => {} };
    }

    const store = new LocalFileStore(opened.db, { blobsDir });
    if (installProtocol) attachProtocol(store);

    const handle = <T>(capability: string, fn: (params: Record<string, unknown>) => T): void => {
        ipcMain.handle('desktop:' + capability, (_event, raw) => {
            const params = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
            try {
                return fn(params);
            } catch (error) {
                if (error instanceof FileStoreError) throw new Error(error.message);
                const message = error instanceof Error ? error.message : String(error);
                console.warn(`[files] ${capability} failed:`, message);
                throw new Error(`${capability}: ${message}`);
            }
        });
    };

    handle('file.info', () => store.info());
    handle('file.listChildren', (params) => store.listChildren(params.parentId ?? '0'));
    handle('file.get', (params) => store.get(params.fileId));
    handle('file.search', (params) => store.search(params.keyword, params.folderId));
    handle('file.createFolder', (params) => store.createFolder(params.name, params.parentId));
    handle('file.save', (params) => ({
        record: store.saveFile({
            name: params.name,
            parentId: params.parentId,
            mimeType: params.mimeType,
            data: params.data,
        }),
    }));
    handle('file.read', (params) => store.read(params.fileId));
    handle('file.rename', (params) => store.rename(params.fileId, params.name));
    handle('file.move', (params) => store.move(params.fileId, params.parentId));
    handle('file.copy', (params) => store.copy(params.fileId, params.parentId));
    handle('file.trash', (params) => store.trash(params.fileId));
    handle('file.restore', (params) => store.restore(params.fileId));
    handle('file.listTrash', () => store.listTrash());
    handle('file.purge', (params) => store.purge(params.fileId));
    handle('file.emptyTrash', () => store.emptyTrash());
    handle('file.toggleFavorite', (params) => store.toggleFavorite(params.fileId, params.favorite));
    handle('file.listFavorites', () => store.listFavorites());
    handle('file.listRecent', (params) => store.listRecent(params.limit));

    log(`[files] local store ready at ${location}`);
    return {
        store,
        location,
        dispose: () => {
            try {
                opened.db.close();
            } catch {
                // already closed
            }
        },
    };
}

/** When the store could not open, still answer every capability and protocol. */
function attachProtocolFailClosed(): void {
    try {
        protocol.handle('knfile', async () => new Response('Local file store unavailable', { status: 503 }));
    } catch {
        // handler already registered
    }
}

export const FILE_CAPABILITIES = [
    'file.info',
    'file.listChildren',
    'file.get',
    'file.search',
    'file.createFolder',
    'file.save',
    'file.read',
    'file.rename',
    'file.move',
    'file.copy',
    'file.trash',
    'file.restore',
    'file.listTrash',
    'file.purge',
    'file.emptyTrash',
    'file.toggleFavorite',
    'file.listFavorites',
    'file.listRecent',
] as const;
