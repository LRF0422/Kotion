/** Types for `sqlite-params.mjs`. Keep in step with the implementation. */

export type SqliteMode = 'readonly' | 'readwrite' | 'create'
export type SqliteBindValue = null | number | bigint | string | Uint8Array
export type SqliteBindings = SqliteBindValue[] | Record<string, SqliteBindValue>

export interface NormalizedSqliteOpenOptions {
    path: string
    mode: SqliteMode
    busyTimeoutMs: number
}

export interface NormalizedSqliteQueryOptions {
    sessionId: string
    sql: string
    params: SqliteBindings | undefined
    maxRows: number
}

export interface NormalizedSqliteExecOptions {
    sessionId: string
    sql: string
}

export const SQLITE_MAX_SESSIONS: number
export const SQLITE_MAX_SQL_BYTES: number
export const SQLITE_MAX_PARAMS: number
export const SQLITE_MAX_BOUND_BYTES: number
export const SQLITE_DEFAULT_MAX_ROWS: number
export const SQLITE_MAX_ROWS: number
export const SQLITE_MAX_RESULT_BYTES: number
export const SQLITE_DEFAULT_BUSY_TIMEOUT_MS: number
export const SQLITE_MAX_BUSY_TIMEOUT_MS: number
export const SQLITE_ERROR: Record<string, string>
export class SqliteParamError extends Error {
    code: string
}
export function normalizeSqliteSessionId(value: unknown): string
export function normalizeSqlitePath(value: unknown): string
export function normalizeSqliteMode(value: unknown, path: string): SqliteMode
export function normalizeSqliteOpenOptions(raw: unknown): NormalizedSqliteOpenOptions
export function normalizeSqliteSql(value: unknown, field?: string): string
export function assertSqliteSqlAllowed(sql: string): string
export function normalizeSqliteParams(value: unknown): SqliteBindings | undefined
export function normalizeSqliteQueryOptions(raw: unknown): NormalizedSqliteQueryOptions
export function normalizeSqliteExecOptions(raw: unknown): NormalizedSqliteExecOptions
export function normalizeSqliteCloseOptions(raw: unknown): { sessionId: string }
