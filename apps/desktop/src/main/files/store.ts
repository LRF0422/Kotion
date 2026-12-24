/**
 * SQLite repository + on-disk blobs for the local file store.
 *
 * Every operation re-validates ids/names because the renderer is still input.
 * Folders are rows with `type = 'FOLDER'`; the root folder is the virtual id
 * `'0'` and has no row. Trash and purge operate on a whole subtree.
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type Database from 'better-sqlite3';

export type FileType = 'FILE' | 'FOLDER';

export interface FileRecord {
    id: string;
    parentId: string;
    name: string;
    type: FileType;
    mimeType: string | null;
    size: number;
    favorite: boolean;
    trashed: boolean;
    trashedAt: number | null;
    createdAt: number;
    updatedAt: number;
    lastAccessedAt: number | null;
    metadata: Record<string, unknown>;
}

export interface FileRow {
    id: string;
    parent_id: string;
    name: string;
    type: FileType;
    mime_type: string | null;
    size: number;
    favorite: number;
    trashed: number;
    trashed_at: number | null;
    created_at: number;
    updated_at: number;
    last_accessed_at: number | null;
    metadata: string;
}

export class FileStoreError extends Error {
    readonly code: 'FILE_NOT_FOUND' | 'FILE_INVALID' | 'FILE_IO';

    constructor(code: FileStoreError['code'], message: string) {
        super(message);
        this.name = 'FileStoreError';
        this.code = code;
    }
}

const ROOT = '0';
const MAX_NAME = 512;
const safeId = (value: unknown, label: string): string => {
    if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value)) {
        throw new FileStoreError('FILE_INVALID', `${label} is not a valid id`);
    }
    return value;
};
const cleanName = (value: unknown): string => {
    const name = typeof value === 'string' ? value.trim() : '';
    if (!name || name.length > MAX_NAME || /[\u0000-\u001f]/.test(name)) {
        throw new FileStoreError('FILE_INVALID', 'file name is invalid');
    }
    return name;
};
const parentIdOf = (value: unknown): string => {
    if (value == null || value === '' || value === 'root') return ROOT;
    return safeId(value, 'parentId');
};

const recordFromRow = (row: FileRow): FileRecord => ({
    id: row.id,
    parentId: row.parent_id,
    name: row.name,
    type: row.type,
    mimeType: row.mime_type,
    size: Number(row.size),
    favorite: row.favorite === 1,
    trashed: row.trashed === 1,
    trashedAt: row.trashed_at == null ? null : Number(row.trashed_at),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    lastAccessedAt: row.last_accessed_at == null ? null : Number(row.last_accessed_at),
    metadata: (() => {
        try {
            return JSON.parse(row.metadata) as Record<string, unknown>;
        } catch {
            return {};
        }
    })(),
});

export class LocalFileStore {
    private readonly db: Database.Database;
    private readonly blobsDir: string;
    private readonly now: () => number;

    constructor(db: Database.Database, options: { blobsDir: string; now?: () => number }) {
        this.db = db;
        this.blobsDir = options.blobsDir;
        this.now = options.now ?? (() => Date.now());
        mkdirSync(this.blobsDir, { recursive: true });
    }

    private blobPath(id: string): string {
        return join(this.blobsDir, id);
    }

    blobPathFor(id: string): string {
        return this.blobPath(safeId(id, 'fileId'));
    }

    private row(id: string): FileRow | undefined {
        return this.db.prepare('SELECT * FROM files WHERE id = ?').get(id) as FileRow | undefined;
    }

    get(id: unknown): FileRecord | null {
        const row = this.row(safeId(id, 'fileId'));
        return row ? recordFromRow(row) : null;
    }

    private require(id: unknown): FileRow {
        const row = this.row(safeId(id, 'fileId'));
        if (!row) throw new FileStoreError('FILE_NOT_FOUND', `file ${String(id)} does not exist`);
        return row;
    }

    private assertParent(parentId: string): void {
        if (parentId === ROOT) return;
        const parent = this.require(parentId);
        if (parent.type !== 'FOLDER' || parent.trashed === 1) {
            throw new FileStoreError('FILE_INVALID', 'the target folder is not available');
        }
    }

    listChildren(parentId: unknown = ROOT): FileRecord[] {
        const id = parentIdOf(parentId);
        // Listing a trashed folder is allowed and simply empty (its children are
        // trashed too); creating/moving into one is what must be refused.
        if (id !== ROOT) {
            const parent = this.require(id);
            if (parent.type !== 'FOLDER') throw new FileStoreError('FILE_INVALID', 'target is not a folder');
        }
        const rows = this.db
            .prepare(
                "SELECT * FROM files WHERE parent_id = ? AND trashed = 0 ORDER BY CASE type WHEN 'FOLDER' THEN 0 ELSE 1 END, name COLLATE NOCASE",
            )
            .all(id) as FileRow[];
        return rows.map(recordFromRow);
    }

    getRootFolders(): FileRecord[] {
        return this.listChildren(ROOT).filter((record) => record.type === 'FOLDER');
    }

    createFolder(name: unknown, parentId: unknown = ROOT): FileRecord {
        const clean = cleanName(name);
        const parent = parentIdOf(parentId);
        this.assertParent(parent);
        const id = `folder-${crypto.randomUUID()}`;
        const now = this.now();
        this.db
            .prepare(
                `INSERT INTO files (id, parent_id, name, type, mime_type, size, favorite, trashed, created_at, updated_at)
                 VALUES (?, ?, ?, 'FOLDER', NULL, 0, 0, 0, ?, ?)`,
            )
            .run(id, parent, clean, now, now);
        return recordFromRow(this.require(id));
    }

    saveFile(input: { name: unknown; parentId?: unknown; mimeType?: unknown; data: unknown }): FileRecord {
        const clean = cleanName(input.name);
        const parent = parentIdOf(input.parentId);
        this.assertParent(parent);
        const data = input.data instanceof Uint8Array
            ? input.data
            : input.data instanceof ArrayBuffer
              ? new Uint8Array(input.data)
              : null;
        if (!data) throw new FileStoreError('FILE_INVALID', 'file data must be bytes');
        const id = `file-${crypto.randomUUID()}`;
        const now = this.now();
        const target = this.blobPath(id);
        const temp = `${target}.tmp`;
        try {
            mkdirSync(this.blobsDir, { recursive: true });
            writeFileSync(temp, data);
            renameSync(temp, target);
        } catch (error) {
            try {
                rmSync(temp, { force: true });
            } catch {
                // ignore
            }
            throw new FileStoreError('FILE_IO', error instanceof Error ? error.message : String(error));
        }
        try {
            this.db
                .prepare(
                    `INSERT INTO files (id, parent_id, name, type, mime_type, size, favorite, trashed, created_at, updated_at, last_accessed_at)
                     VALUES (?, ?, ?, 'FILE', ?, ?, 0, 0, ?, ?, ?)`,
                )
                .run(
                    id,
                    parent,
                    clean,
                    typeof input.mimeType === 'string' && input.mimeType ? input.mimeType : null,
                    data.byteLength,
                    now,
                    now,
                    now,
                );
        } catch (error) {
            try {
                rmSync(target, { force: true });
            } catch {
                // ignore
            }
            throw new FileStoreError('FILE_IO', error instanceof Error ? error.message : String(error));
        }
        return recordFromRow(this.require(id));
    }

    read(id: unknown): Uint8Array {
        const row = this.require(id);
        if (row.type !== 'FILE') throw new FileStoreError('FILE_INVALID', 'folders have no bytes');
        try {
            return new Uint8Array(readFileSync(this.blobPath(row.id)));
        } catch (error) {
            throw new FileStoreError('FILE_IO', error instanceof Error ? error.message : String(error));
        }
    }

    touch(id: string): void {
        this.db.prepare('UPDATE files SET last_accessed_at = ? WHERE id = ?').run(this.now(), id);
    }

    rename(id: unknown, name: unknown): FileRecord {
        const row = this.require(id);
        const clean = cleanName(name);
        this.db.prepare('UPDATE files SET name = ?, updated_at = ? WHERE id = ?').run(clean, this.now(), row.id);
        return recordFromRow(this.require(row.id));
    }

    private descendantIds(id: string): string[] {
        const rows = this.db
            .prepare(
                `WITH RECURSIVE subtree(id) AS (
                    SELECT id FROM files WHERE id = ?
                    UNION ALL
                    SELECT f.id FROM files f JOIN subtree s ON f.parent_id = s.id
                ) SELECT id FROM subtree`,
            )
            .all(id) as Array<{ id: string }>;
        return rows.map((row) => row.id);
    }

    move(id: unknown, parentId: unknown): FileRecord {
        const row = this.require(id);
        const target = parentIdOf(parentId);
        if (target === row.id || this.descendantIds(row.id).includes(target)) {
            throw new FileStoreError('FILE_INVALID', 'cannot move a folder into itself');
        }
        this.assertParent(target);
        this.db.prepare('UPDATE files SET parent_id = ?, updated_at = ? WHERE id = ?').run(target, this.now(), row.id);
        return recordFromRow(this.require(row.id));
    }

    private copyTree(sourceId: string, parentId: string, now: number): string {
        const source = this.require(sourceId);
        const id = `${source.type === 'FOLDER' ? 'folder' : 'file'}-${crypto.randomUUID()}`;
        if (source.type === 'FILE') {
            const from = this.blobPath(source.id);
            if (!existsSync(from)) throw new FileStoreError('FILE_IO', `blob for ${source.id} is missing`);
            copyFileSync(from, this.blobPath(id));
        }
        this.db
            .prepare(
                `INSERT INTO files (id, parent_id, name, type, mime_type, size, favorite, trashed, created_at, updated_at, last_accessed_at, metadata)
                 VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)`,
            )
            .run(
                id,
                parentId,
                source.name,
                source.type,
                source.mime_type,
                source.size,
                source.favorite,
                now,
                now,
                now,
                source.metadata,
            );
        if (source.type === 'FOLDER') {
            const children = this.db.prepare('SELECT id FROM files WHERE parent_id = ?').all(source.id) as Array<{ id: string }>;
            for (const child of children) this.copyTree(child.id, id, now);
        }
        return id;
    }

    copy(id: unknown, parentId: unknown): FileRecord {
        const row = this.require(id);
        const target = parentIdOf(parentId);
        this.assertParent(target);
        const newId = this.db.transaction(() => this.copyTree(row.id, target, this.now()))();
        return recordFromRow(this.require(newId));
    }

    private removeBlob(id: string): void {
        try {
            rmSync(this.blobPath(id), { force: true });
            rmSync(`${this.blobPath(id)}.tmp`, { force: true });
        } catch {
            // best effort
        }
    }

    trash(id: unknown): FileRecord[] {
        const row = this.require(id);
        const ids = this.descendantIds(row.id);
        const now = this.now();
        const update = this.db.prepare('UPDATE files SET trashed = 1, trashed_at = ?, updated_at = ? WHERE id = ?');
        this.db.transaction(() => {
            for (const child of ids) update.run(now, now, child);
        })();
        return ids.map((child) => recordFromRow(this.require(child)));
    }

    restore(id: unknown): FileRecord[] {
        const row = this.require(id);
        const ids = this.descendantIds(row.id);
        const update = this.db.prepare('UPDATE files SET trashed = 0, trashed_at = NULL, updated_at = ? WHERE id = ?');
        this.db.transaction(() => {
            for (const child of ids) update.run(this.now(), child);
        })();
        return ids.map((child) => recordFromRow(this.require(child)));
    }

    listTrash(): FileRecord[] {
        // Only the top of a trashed subtree (a trashed folder owns its trashed
        // children); listing everything would show duplicates of one deletion.
        const rows = this.db
            .prepare(
                `SELECT f.* FROM files f LEFT JOIN files p ON p.id = f.parent_id
                 WHERE f.trashed = 1 AND (f.parent_id = '0' OR p.trashed = 0)
                 ORDER BY f.trashed_at DESC, f.name COLLATE NOCASE`,
            )
            .all() as FileRow[];
        return rows.map(recordFromRow);
    }

    purge(id: unknown): void {
        const row = this.require(id);
        const ids = this.descendantIds(row.id);
        const del = this.db.prepare('DELETE FROM files WHERE id = ?');
        this.db.transaction(() => {
            // Children first so the statement order never leaves an orphan if the
            // recursive CTE order changes.
            for (const child of [...ids].reverse()) del.run(child);
        })();
        for (const child of ids) this.removeBlob(child);
    }

    emptyTrash(): number {
        const top = this.listTrash();
        const count = top.reduce((total, record) => total + this.descendantIds(record.id).length, 0);
        for (const record of top) this.purge(record.id);
        return count;
    }

    toggleFavorite(id: unknown, favorite?: unknown): FileRecord {
        const row = this.require(id);
        const next = typeof favorite === 'boolean' ? favorite : row.favorite !== 1;
        this.db.prepare('UPDATE files SET favorite = ?, updated_at = ? WHERE id = ?').run(next ? 1 : 0, this.now(), row.id);
        return recordFromRow(this.require(row.id));
    }

    listFavorites(): FileRecord[] {
        const rows = this.db
            .prepare('SELECT * FROM files WHERE favorite = 1 AND trashed = 0 ORDER BY updated_at DESC')
            .all() as FileRow[];
        return rows.map(recordFromRow);
    }

    listRecent(limit?: unknown): FileRecord[] {
        const max = typeof limit === 'number' && Number.isFinite(limit) ? Math.max(1, Math.min(200, Math.floor(limit))) : 50;
        const rows = this.db
            .prepare(
                `SELECT * FROM files WHERE type = 'FILE' AND trashed = 0
                 ORDER BY COALESCE(last_accessed_at, updated_at) DESC LIMIT ?`,
            )
            .all(max) as FileRow[];
        return rows.map(recordFromRow);
    }

    search(keyword: unknown, folderId?: unknown): FileRecord[] {
        const term = typeof keyword === 'string' ? keyword.trim() : '';
        if (!term) return [];
        const pattern = `%${term.replace(/[\\%_]/g, (match) => `\\${match}`)}%`;
        const scope = parentIdOf(folderId);
        if (scope === ROOT) {
            const rows = this.db
                .prepare(
                    "SELECT * FROM files WHERE trashed = 0 AND name LIKE ? ESCAPE '\\' ORDER BY name COLLATE NOCASE",
                )
                .all(pattern) as FileRow[];
            return rows.map(recordFromRow);
        }
        this.assertParent(scope);
        const rows = this.db
            .prepare(
                `WITH RECURSIVE subtree(id) AS (
                    SELECT id FROM files WHERE id = ?
                    UNION ALL
                    SELECT f.id FROM files f JOIN subtree s ON f.parent_id = s.id
                 )
                 SELECT * FROM files WHERE trashed = 0 AND id IN (SELECT id FROM subtree) AND name LIKE ? ESCAPE '\\'
                 ORDER BY name COLLATE NOCASE`,
            )
            .all(scope, pattern) as FileRow[];
        return rows.map(recordFromRow);
    }

    info(): { fileCount: number; folderCount: number; trashedCount: number; totalBytes: number; root: string } {
        const count = (where: string): number =>
            Number((this.db.prepare(`SELECT COUNT(*) AS n FROM files WHERE ${where}`).get() as { n: number }).n);
        const bytes = Number(
            (this.db.prepare("SELECT COALESCE(SUM(size), 0) AS n FROM files WHERE type = 'FILE'").get() as { n: number }).n,
        );
        return {
            fileCount: count("type = 'FILE'"),
            folderCount: count("type = 'FOLDER'"),
            trashedCount: count('trashed = 1'),
            totalBytes: bytes,
            root: this.blobsDir,
        };
    }

    urlFor(id: unknown): string {
        const value = safeId(id, 'fileId');
        return `knfile://files/${encodeURIComponent(value)}`;
    }

    // Used by diagnostics / tests.
    blobExists(id: string): boolean {
        try {
            statSync(this.blobPath(id));
            return true;
        } catch {
            return false;
        }
    }
}
