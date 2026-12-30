/**
 * Parameter normalization for the `sqlite.*` capability group.
 *
 * Pure functions over plain values — no `electron`, no SQLite — so the rules a
 * plugin's payload has to satisfy are testable without a database. The path
 * allowlist lives in ./handlers.ts (it needs the shared fs gate); this module
 * only answers "is this payload well-formed, and what bounds apply".
 */

/** Live SQLite sessions per window (each session owns a worker + connection). */
export const SQLITE_MAX_SESSIONS = 8
/** SQL text cap per call (query or script). */
export const SQLITE_MAX_SQL_BYTES = 2 * 1024 * 1024
/** Bound parameters per statement. */
export const SQLITE_MAX_PARAMS = 1000
/** Total bytes of bound string/blob values per call. */
export const SQLITE_MAX_BOUND_BYTES = 8 * 1024 * 1024
/** Returned rows before truncating. */
export const SQLITE_DEFAULT_MAX_ROWS = 1000
export const SQLITE_MAX_ROWS = 10_000
/** Approximate byte budget for returned cell values. */
export const SQLITE_MAX_RESULT_BYTES = 8 * 1024 * 1024
/** Busy timeout bounds, in ms. */
export const SQLITE_DEFAULT_BUSY_TIMEOUT_MS = 5000
export const SQLITE_MAX_BUSY_TIMEOUT_MS = 60_000

export const SQLITE_ERROR = {
    OPTIONS: 'SQLITE_INVALID_OPTIONS',
    PAYLOAD: 'SQLITE_INVALID_PAYLOAD',
    LIMIT: 'SQLITE_LIMIT_REACHED',
    FORBIDDEN: 'SQLITE_FORBIDDEN_SQL',
}

/** A validation failure that travels to the renderer as a rejected invoke. */
export class SqliteParamError extends Error {
    constructor(code, message) {
        super(message)
        this.name = 'SqliteParamError'
        this.code = code
    }
}

const asRecord = (value) => (value && typeof value === 'object' ? value : {})

const clampNumber = (value, min, max, fallback) => {
    const parsed = Number(value)
    if (!Number.isFinite(parsed)) return fallback
    return Math.min(Math.max(Math.trunc(parsed), min), max)
}

const isPlainObject = (value) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false
    const proto = Object.getPrototypeOf(value)
    return proto === Object.prototype || proto === null
}

/** Validate a session id (the host generates them; a caller just echoes one). */
export function normalizeSqliteSessionId(value) {
    if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(value)) {
        throw new SqliteParamError(SQLITE_ERROR.PAYLOAD, 'sqlite: "sessionId" is malformed')
    }
    return value
}

/** Validate a local path or the special `:memory:` token. */
export function normalizeSqlitePath(value) {
    if (typeof value !== 'string' || !value.trim()) {
        throw new SqliteParamError(SQLITE_ERROR.OPTIONS, 'sqlite.open: "path" must be a non-empty string')
    }
    if (value.includes('\u0000')) {
        throw new SqliteParamError(SQLITE_ERROR.OPTIONS, 'sqlite.open: "path" contains a NUL byte')
    }
    if (value.length > 4096) {
        throw new SqliteParamError(SQLITE_ERROR.OPTIONS, 'sqlite.open: "path" is too long')
    }
    return value
}

/** `readonly` (default for files), `readwrite`, or `create`. */
export function normalizeSqliteMode(value, path) {
    if (value === undefined || value === null || value === '') {
        return path === ':memory:' ? 'create' : 'readonly'
    }
    if (value === 'readonly' || value === 'readwrite' || value === 'create') return value
    throw new SqliteParamError(
        SQLITE_ERROR.OPTIONS,
        'sqlite.open: "mode" must be "readonly", "readwrite" or "create"',
    )
}

/**
 * Refuse SQL that could escape the one allowlisted database file.
 *
 * better-sqlite3 does not expose `sqlite3_set_authorizer`, so the host keeps a
 * conservative tokenizer instead: comments and single-quoted strings are
 * skipped, quoted identifiers keep their text (so `"load_extension"` is still
 * caught), and the dangerous forms are refused:
 *   - `ATTACH` / `DETACH` (open or create another database file);
 *   - `VACUUM … INTO` (writes a new database file);
 *   - `load_extension` / `PRAGMA temp_store_directory` /
 *     `PRAGMA data_store_directory` / `PRAGMA writable_schema` (path or schema
 *     escapes).
 *
 * This is a guardrail on top of the fs allowlist, not a sandbox: plugins are
 * trusted code. It errs on the side of rejecting an unusual identifier.
 */
export function assertSqliteSqlAllowed(sql) {
    let text = ''
    let index = 0
    while (index < sql.length) {
        const ch = sql[index]
        const next = sql[index + 1]
        if (ch === '-' && next === '-') {
            index += 2
            while (index < sql.length && sql[index] !== '\n' && sql[index] !== '\r') index += 1
            text += ' '
            continue
        }
        if (ch === '/' && next === '*') {
            index += 2
            while (index < sql.length && !(sql[index] === '*' && sql[index + 1] === '/')) index += 1
            index = Math.min(index + 2, sql.length)
            text += ' '
            continue
        }
        if (ch === "'") {
            index += 1
            while (index < sql.length) {
                if (sql[index] === "'") {
                    if (sql[index + 1] === "'") {
                        index += 2
                        continue
                    }
                    index += 1
                    break
                }
                index += 1
            }
            text += ' '
            continue
        }
        if (ch === '"' || ch === '`' || ch === '[') {
            const close = ch === '[' ? ']' : ch
            index += 1
            while (index < sql.length) {
                if (sql[index] === close) {
                    if (close !== ']' && sql[index + 1] === close) {
                        text += close
                        index += 2
                        continue
                    }
                    index += 1
                    break
                }
                text += sql[index]
                index += 1
            }
            text += ' '
            continue
        }
        text += ch
        index += 1
    }
    const tokens = text.toUpperCase().match(/[A-Z_][A-Z0-9_]*/g) || []
    const forbidden = (detail) =>
        new SqliteParamError(
            SQLITE_ERROR.FORBIDDEN,
            `sqlite: ${detail} is not allowed (the capability only reaches the opened database file)`,
        )
    const deniedPragmas = new Set([
        'TEMP_STORE_DIRECTORY',
        'DATA_STORE_DIRECTORY',
        'WRITABLE_SCHEMA',
    ])
    for (let i = 0; i < tokens.length; i += 1) {
        const token = tokens[i]
        if (token === 'ATTACH' || token === 'DETACH') throw forbidden(token)
        if (token === 'LOAD_EXTENSION') throw forbidden('load_extension')
        if (token === 'PRAGMA') {
            const first = tokens[i + 1] || ''
            const second = tokens[i + 2] || ''
            if (deniedPragmas.has(first) || deniedPragmas.has(second)) {
                throw forbidden('that PRAGMA')
            }
        }
        if (token === 'VACUUM' && tokens.slice(i + 1, i + 4).includes('INTO')) {
            throw forbidden('VACUUM INTO')
        }
    }
    return sql
}

/**
 * Normalize an open request.
 *
 * @param {unknown} raw
 * @returns {{ path: string, mode: 'readonly'|'readwrite'|'create', busyTimeoutMs: number }}
 */
export function normalizeSqliteOpenOptions(raw) {
    const params = asRecord(raw)
    const path = normalizeSqlitePath(params.path)
    return {
        path,
        mode: normalizeSqliteMode(params.mode, path),
        busyTimeoutMs: clampNumber(
            params.busyTimeoutMs,
            0,
            SQLITE_MAX_BUSY_TIMEOUT_MS,
            SQLITE_DEFAULT_BUSY_TIMEOUT_MS,
        ),
    }
}

/** Validate one SQL string. */
export function normalizeSqliteSql(value, field = 'sql') {
    if (typeof value !== 'string' || !value.trim()) {
        throw new SqliteParamError(SQLITE_ERROR.PAYLOAD, `sqlite: "${field}" must be a non-empty string`)
    }
    if (Buffer.byteLength(value, 'utf8') > SQLITE_MAX_SQL_BYTES) {
        throw new SqliteParamError(
            SQLITE_ERROR.LIMIT,
            `sqlite: "${field}" is larger than ${SQLITE_MAX_SQL_BYTES} bytes`,
        )
    }
    return assertSqliteSqlAllowed(value)
}

/** One bound value: null, finite number, bigint, string, or bytes. */
function validateValue(value, where, budget) {
    if (value === null) return value
    if (typeof value === 'number') {
        if (!Number.isFinite(value)) {
            throw new SqliteParamError(SQLITE_ERROR.PAYLOAD, `sqlite: ${where} must be a finite number`)
        }
        return value
    }
    if (typeof value === 'bigint') return value
    if (typeof value === 'string') {
        budget.bytes += Buffer.byteLength(value, 'utf8')
    } else if (value instanceof Uint8Array) {
        budget.bytes += value.byteLength
    } else {
        throw new SqliteParamError(
            SQLITE_ERROR.PAYLOAD,
            `sqlite: ${where} must be null, number, bigint, string or Uint8Array`,
        )
    }
    if (budget.bytes > SQLITE_MAX_BOUND_BYTES) {
        throw new SqliteParamError(
            SQLITE_ERROR.LIMIT,
            `sqlite: bound values exceed ${SQLITE_MAX_BOUND_BYTES} bytes`,
        )
    }
    return value
}

/** Positional array or named object; values are validated, not rewritten. */
export function normalizeSqliteParams(value) {
    if (value === undefined || value === null) return undefined
    const budget = { bytes: 0 }
    if (Array.isArray(value)) {
        if (value.length > SQLITE_MAX_PARAMS) {
            throw new SqliteParamError(SQLITE_ERROR.LIMIT, `sqlite: at most ${SQLITE_MAX_PARAMS} parameters`)
        }
        return value.map((item, index) => validateValue(item, `"params[${index}]"`, budget))
    }
    if (isPlainObject(value)) {
        const entries = Object.entries(value)
        if (entries.length > SQLITE_MAX_PARAMS) {
            throw new SqliteParamError(SQLITE_ERROR.LIMIT, `sqlite: at most ${SQLITE_MAX_PARAMS} parameters`)
        }
        const normalized = {}
        for (const [key, item] of entries) {
            if (!key) {
                throw new SqliteParamError(SQLITE_ERROR.PAYLOAD, 'sqlite: parameter names must be non-empty')
            }
            normalized[key] = validateValue(item, `"params.${key}"`, budget)
        }
        return normalized
    }
    throw new SqliteParamError(
        SQLITE_ERROR.PAYLOAD,
        'sqlite: "params" must be an array (positional) or an object (named)',
    )
}

/**
 * Normalize a single-statement query request.
 *
 * @param {unknown} raw
 * @returns {{ sessionId: string, sql: string, params: unknown, maxRows: number }}
 */
export function normalizeSqliteQueryOptions(raw) {
    const params = asRecord(raw)
    return {
        sessionId: normalizeSqliteSessionId(params.sessionId),
        sql: normalizeSqliteSql(params.sql),
        params: normalizeSqliteParams(params.params),
        maxRows: clampNumber(params.maxRows, 1, SQLITE_MAX_ROWS, SQLITE_DEFAULT_MAX_ROWS),
    }
}

/**
 * Normalize a multi-statement script request.
 *
 * @param {unknown} raw
 * @returns {{ sessionId: string, sql: string }}
 */
export function normalizeSqliteExecOptions(raw) {
    const params = asRecord(raw)
    return {
        sessionId: normalizeSqliteSessionId(params.sessionId),
        sql: normalizeSqliteSql(params.sql),
    }
}

/** Normalize a close request. */
export function normalizeSqliteCloseOptions(raw) {
    return { sessionId: normalizeSqliteSessionId(asRecord(raw).sessionId) }
}
