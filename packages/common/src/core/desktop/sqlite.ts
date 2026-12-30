/* ------------------------------------------------------------------ *
 * sqlite.* — a real SQLite engine for plugin-owned database files
 *
 * The host already runs SQLite for its own key-value store, but that store is
 * not a general SQL surface: a plugin cannot open an arbitrary `.db` file with
 * it. This group fills that gap. The host stays a *primitive* provider: it
 * opens a connection, executes SQL and returns rows — schema discovery,
 * migrations, result formatting and the whole product layer stay in the plugin.
 *
 * Security posture:
 *   - `open` takes a local path and goes through the same fs allowlist as
 *     `fs.*`; `:memory:` is the only path that skips it (it touches no file);
 *   - `readonly` is the default mode; writes require `readwrite` or `create`;
 *   - connections belong to the window that opened them and are closed when
 *     that window goes away;
 *   - SQL runs in a worker thread, so a slow query cannot freeze the UI/main
 *     thread, and SQL that could reach other files (`ATTACH`, `VACUUM INTO`,
 *     extension loading) is refused by the connection's authorizer.
 * ------------------------------------------------------------------ */

export type DesktopSqliteMode = 'readonly' | 'readwrite' | 'create'

/**
 * A value that can be bound or returned. BLOBs cross the bridge as
 * `Uint8Array` (structured clone turns a Node `Buffer` into one).
 */
export type DesktopSqliteValue = null | number | bigint | string | Uint8Array

export interface DesktopSqliteOpenOptions {
    /**
     * Local path to the `.db` file, or `:memory:` for an ephemeral database.
     * A file path must sit inside the fs allowlist (standard user directories
     * or a directory the user picked in a native dialog).
     */
    path: string
    /**
     * `readonly` (default for files) opens without write access and requires
     * the file to exist. `readwrite` writes to an existing file. `create`
     * creates the file when missing. `:memory:` defaults to `create`.
     */
    mode?: DesktopSqliteMode
    /** Busy timeout for locked databases, in ms (default 5000, max 60000). */
    busyTimeoutMs?: number
}

export interface DesktopSqliteSession {
    sessionId: string
    /** Canonical path (or `:memory:`). */
    path: string
    mode: DesktopSqliteMode
    /** Epoch ms. */
    openedAt: number
}

export interface DesktopSqliteQueryOptions {
    sessionId: string
    /** A single SQL statement. Use `sqlite.exec` for multi-statement scripts. */
    sql: string
    /** Positional (`?`) array or named (`@name` / `:name` / `$name`) object. */
    params?: DesktopSqliteValue[] | Record<string, DesktopSqliteValue>
    /**
     * Rows to return before truncating (default 1000, max 10000). The result
     * also stops at 8 MiB of estimated cell bytes and reports `truncated`.
     */
    maxRows?: number
}

export interface DesktopSqliteQueryResult {
    /** Column names, in result order. Empty for statements that return no rows. */
    columns: string[]
    /** Rows as arrays aligned with {@link columns}. */
    rows: DesktopSqliteValue[][]
    /** True when the row/byte cap cut the result short. */
    truncated: boolean
    /** Rows changed by an INSERT/UPDATE/DELETE (0 for readers). */
    changes: number
    /** Rowid of the last inserted row, or null. */
    lastInsertRowid: number | null
}

export interface DesktopSqliteExecOptions {
    sessionId: string
    /** One or more SQL statements (no bound parameters). */
    sql: string
}

export interface DesktopSqliteExecResult {
    /** Rows changed across the script (`total_changes()` delta). */
    changes: number
}

/** The SQLite surface on the desktop bridge (feature-detect `desktop.sqlite`). */
export interface SqliteBridge {
    open(options: DesktopSqliteOpenOptions): Promise<DesktopSqliteSession>
    query(options: DesktopSqliteQueryOptions): Promise<DesktopSqliteQueryResult>
    exec(options: DesktopSqliteExecOptions): Promise<DesktopSqliteExecResult>
    /** Close one session owned by this window; `false` when it is not open. */
    close(options: { sessionId: string }): Promise<boolean>
    /** Sessions currently open in this window. */
    sessions(): Promise<DesktopSqliteSession[]>
}
