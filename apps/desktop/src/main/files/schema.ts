/**
 * Schema for the local file store (`files.db`).
 *
 * A file is a row; a folder is a row with `type = 'FOLDER'`. Blobs live next to
 * the database under `files/<id>`. The virtual root folder is `'0'`.
 */
import type { Database } from 'better-sqlite3';
import type { Migration } from '../storage/schema';

export const FILE_MIGRATIONS: Migration[] = [
    {
        version: 1,
        name: 'files',
        up: (db) => {
            db.exec(`
                CREATE TABLE IF NOT EXISTS files (
                    id                TEXT    PRIMARY KEY,
                    parent_id         TEXT    NOT NULL DEFAULT '0',
                    name              TEXT    NOT NULL,
                    type              TEXT    NOT NULL,
                    mime_type         TEXT,
                    size              INTEGER NOT NULL DEFAULT 0,
                    favorite          INTEGER NOT NULL DEFAULT 0,
                    trashed           INTEGER NOT NULL DEFAULT 0,
                    trashed_at        INTEGER,
                    created_at        INTEGER NOT NULL,
                    updated_at        INTEGER NOT NULL,
                    last_accessed_at  INTEGER,
                    metadata          TEXT    NOT NULL DEFAULT '{}'
                );
                CREATE INDEX IF NOT EXISTS files_parent ON files (parent_id, trashed);
                CREATE INDEX IF NOT EXISTS files_name ON files (name);
                CREATE INDEX IF NOT EXISTS files_trash ON files (trashed, trashed_at);
            `);
        },
    },
];

export const FILE_SCHEMA_VERSION = FILE_MIGRATIONS[FILE_MIGRATIONS.length - 1].version;

export function openFileDatabase(db: Database): void {
    const version = Number(db.pragma('user_version', { simple: true }) ?? 0);
    if (version < FILE_SCHEMA_VERSION) {
        for (const migration of FILE_MIGRATIONS) {
            if (migration.version <= version) continue;
            db.transaction(() => {
                migration.up(db);
                db.pragma(`user_version = ${migration.version}`);
            })();
        }
    }
}
