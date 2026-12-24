/**
 * Local file store capability contract (`file.*`).
 *
 * The desktop app keeps its own file records and blobs on disk so documents,
 * images and attachments work without a file-center server. Records are flat
 * (a folder is a `type: 'FOLDER'` row) and blobs live next to the database.
 */

/** One local file/folder record. */
export interface LocalFileRecord {
    id: string;
    /** Parent folder id; the virtual root is `'0'`. */
    parentId: string;
    name: string;
    type: "FILE" | "FOLDER";
    mimeType?: string | null;
    size: number;
    favorite: boolean;
    trashed: boolean;
    trashedAt?: number | null;
    createdAt: number;
    updatedAt: number;
    lastAccessedAt?: number | null;
    metadata?: Record<string, unknown>;
}

/** Aggregate state of the local file store (diagnostics / settings). */
export interface LocalFileInfo {
    fileCount: number;
    folderCount: number;
    trashedCount: number;
    totalBytes: number;
    root: string;
}

/** Payload of `file.save` (bytes travel as a structured-cloned Uint8Array). */
export interface LocalFileSaveInput {
    name: string;
    parentId?: string;
    mimeType?: string;
    data: Uint8Array;
}

export interface LocalFileSaveResult {
    record: LocalFileRecord;
}
