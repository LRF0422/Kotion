/**
 * Schema and migrations for the local-first domain database (`domain.db`).
 *
 * Deliberately separate from the key-value storage database(s): the domain
 * layout has its own `user_version`, is rebuilt on its own when this build
 * cannot read it, and a migration here can never stop the shell's storage
 * channel (or a plugin's) from opening.
 *
 * Migrations are append-only; add a new `{ version: n + 1, name, up }` and
 * never edit an existing one — shipped databases have already run it.
 */

import type { Database } from 'better-sqlite3';
import type { Migration } from '../storage/schema';

export const DOMAIN_MIGRATIONS: Migration[] = [
    {
        version: 1,
        name: 'space-page-block-document',
        up: (db) => {
            // `data` holds the normalized contract record (Space / PageMetadata
            // / BlockSummary) exactly as the renderer knows it; the extracted
            // columns exist only so list and tree queries — the app's hot path
            // — are index scans.
            //
            // `deleted` is a tombstone so a trashed page stays out of the
            // sidebar without losing its row.
            db.exec(`
                CREATE TABLE IF NOT EXISTS spaces (
                    id                TEXT    PRIMARY KEY,
                    name              TEXT    NOT NULL DEFAULT '',
                    type              TEXT,
                    archived          INTEGER NOT NULL DEFAULT 0,
                    favorite          INTEGER NOT NULL DEFAULT 0,
                    personal          INTEGER NOT NULL DEFAULT 0,
                    data              TEXT    NOT NULL,
                    updated_at        INTEGER NOT NULL,
                    remote_updated_at INTEGER,
                    deleted           INTEGER NOT NULL DEFAULT 0,
                    dirty             INTEGER NOT NULL DEFAULT 0
                );
                CREATE INDEX IF NOT EXISTS spaces_order ON spaces (deleted, archived, name);

                CREATE TABLE IF NOT EXISTS pages (
                    id                TEXT    PRIMARY KEY,
                    space_id          TEXT,
                    parent_id         TEXT,
                    title             TEXT    NOT NULL DEFAULT '',
                    page_type         TEXT,
                    status            TEXT,
                    favorite          INTEGER NOT NULL DEFAULT 0,
                    pinned            INTEGER NOT NULL DEFAULT 0,
                    rank              INTEGER NOT NULL DEFAULT 0,
                    data              TEXT    NOT NULL,
                    updated_at        INTEGER NOT NULL,
                    remote_updated_at INTEGER,
                    deleted           INTEGER NOT NULL DEFAULT 0,
                    dirty             INTEGER NOT NULL DEFAULT 0
                );
                CREATE INDEX IF NOT EXISTS pages_space ON pages (space_id, deleted, parent_id, rank);
                CREATE INDEX IF NOT EXISTS pages_recent ON pages (deleted, remote_updated_at, updated_at);

                CREATE TABLE IF NOT EXISTS blocks (
                    id                TEXT    PRIMARY KEY,
                    page_id           TEXT,
                    space_id          TEXT,
                    parent_id         TEXT,
                    type              TEXT,
                    text              TEXT,
                    data              TEXT    NOT NULL,
                    updated_at        INTEGER NOT NULL,
                    remote_updated_at INTEGER,
                    deleted           INTEGER NOT NULL DEFAULT 0,
                    dirty             INTEGER NOT NULL DEFAULT 0
                );
                CREATE INDEX IF NOT EXISTS blocks_page ON blocks (page_id, deleted);
                CREATE INDEX IF NOT EXISTS blocks_space ON blocks (space_id, deleted);

                CREATE TABLE IF NOT EXISTS page_documents (
                    page_id           TEXT    PRIMARY KEY,
                    doc               TEXT,
                    rev               TEXT,
                    data              TEXT    NOT NULL,
                    updated_at        INTEGER NOT NULL,
                    remote_updated_at INTEGER,
                    dirty             INTEGER NOT NULL DEFAULT 0
                );

                CREATE TABLE IF NOT EXISTS outbox (
                    id           INTEGER PRIMARY KEY AUTOINCREMENT,
                    kind         TEXT    NOT NULL,
                    entity       TEXT    NOT NULL,
                    entity_id    TEXT    NOT NULL,
                    coalesce_key TEXT,
                    payload      TEXT    NOT NULL,
                    state        TEXT    NOT NULL DEFAULT 'pending',
                    attempts     INTEGER NOT NULL DEFAULT 0,
                    last_error   TEXT,
                    created_at   INTEGER NOT NULL,
                    updated_at   INTEGER NOT NULL
                );
                CREATE INDEX IF NOT EXISTS outbox_state ON outbox (state, id);
                CREATE UNIQUE INDEX IF NOT EXISTS outbox_coalesce
                    ON outbox (coalesce_key) WHERE coalesce_key IS NOT NULL;

                CREATE TABLE IF NOT EXISTS sync_state (
                    key        TEXT    PRIMARY KEY,
                    value      TEXT    NOT NULL,
                    updated_at INTEGER NOT NULL
                ) WITHOUT ROWID;
            `);
        },
    },
    {
        version: 2,
        name: 'outbox-coalesce-pending-only',
        up: (db) => {
            // Coalescing must only ever replace a mutation that has not left
            // the device yet. An entry being pushed is `inflight` (see
            // `claimOutbox`) and is never coalesced.
            db.exec(`
                DROP INDEX IF EXISTS outbox_coalesce;
                -- Deliberately NOT unique: releasing an entry that failed
                -- mid-push can legitimately put two entries with the same key
                -- back in the queue, and the order is what keeps the final
                -- state right.
                CREATE INDEX IF NOT EXISTS outbox_coalesce
                    ON outbox (coalesce_key) WHERE coalesce_key IS NOT NULL AND state = 'pending';
                CREATE INDEX IF NOT EXISTS outbox_entity ON outbox (entity_id, state);
            `);
        },
    },
    {
        version: 3,
        name: 'page-history',
        up: (db) => {
            // Local checkpoints/history: a device that only writes locally
            // needs to answer Ctrl+S and the version panel. Each row is a
            // self-contained snapshot of the page document at `rev`.
            db.exec(`
                CREATE TABLE IF NOT EXISTS page_history (
                    page_id    TEXT    NOT NULL,
                    rev        TEXT    NOT NULL,
                    kind       TEXT    NOT NULL DEFAULT 'USER',
                    label      TEXT,
                    client_id  TEXT,
                    doc        TEXT,
                    data       TEXT    NOT NULL,
                    remote_rev TEXT,
                    current    INTEGER NOT NULL DEFAULT 0,
                    created_at INTEGER NOT NULL,
                    PRIMARY KEY (page_id, rev)
                ) WITHOUT ROWID;
                CREATE INDEX IF NOT EXISTS page_history_recent ON page_history (page_id, created_at DESC);
            `);
        },
    },
];

export const DOMAIN_SCHEMA_VERSION = DOMAIN_MIGRATIONS[DOMAIN_MIGRATIONS.length - 1].version;
