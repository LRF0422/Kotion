/** Types for `sqlite-runner.mjs`. Keep in step with the implementation. */

import type { SqliteBindings } from './sqlite-params.mjs'

export interface SqliteRunner {
    open(
        sessionId: string,
        params: { path: string; mode: 'readonly' | 'readwrite' | 'create'; busyTimeoutMs: number; openedAt: number },
    ): Promise<{ readOnly: boolean }>
    query(
        sessionId: string,
        params: {
            sql: string
            params: SqliteBindings | undefined
            maxRows: number
            maxResultBytes: number
        },
    ): Promise<{
        columns: string[]
        rows: unknown[][]
        truncated: boolean
        changes: number
        lastInsertRowid: number | null
    }>
    exec(sessionId: string, params: { sql: string }): Promise<{ changes: number }>
    close(sessionId: string): Promise<boolean>
    dispose(): void
}

export function createSqliteRunner(options: {
    workerPath: string
    onExit?: (sessionId: string) => void
}): SqliteRunner
