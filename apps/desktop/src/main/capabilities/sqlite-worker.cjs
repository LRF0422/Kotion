/**
 * One SQLite connection, one worker thread.
 *
 * `sqlite.*` runs every session in its own worker: a slow query or a huge
 * result can then delay only that session, never the Electron main thread (and
 * with it the whole window). The worker owns exactly one `better-sqlite3`
 * connection; `sqlite-runner.mjs` spawns it and `handlers.ts` gates the path,
 * mode and ownership before anything gets here.
 *
 * Protocol: `{ id, op: 'open' | 'query' | 'exec' | 'close', params }` in,
 * `{ id, ok, result }` or `{ id, ok: false, error: { message, code } }` out.
 * SQL text is validated in the main process (`sqlite-params.mjs`); this file
 * stays a thin engine.
 */
'use strict'

const { parentPort } = require('node:worker_threads')
const Database = require('better-sqlite3')

/** @type {{ db: import('better-sqlite3').Database, path: string, mode: string, openedAt: number } | null} */
let entry = null

const toBindable = (value) => {
    // Structured clone delivers a Buffer as Uint8Array; better-sqlite3 binds
    // blobs as Buffer. Convert without copying when it already has storage.
    if (value instanceof Uint8Array && !Buffer.isBuffer(value)) {
        return Buffer.from(value.buffer, value.byteOffset, value.byteLength)
    }
    return value
}

const bindArgs = (params) => {
    if (params === undefined || params === null) return []
    if (Array.isArray(params)) return params.map(toBindable)
    const named = {}
    for (const [key, value] of Object.entries(params)) named[key] = toBindable(value)
    return [named]
}

const cellBytes = (value) => {
    if (value === null || value === undefined) return 1
    if (typeof value === 'string') return Buffer.byteLength(value, 'utf8')
    if (value instanceof Uint8Array) return value.byteLength
    return 8
}

const open = (params) => {
    const mode = params.mode
    const db = new Database(params.path, {
        readonly: mode === 'readonly',
        // readonly/readwrite are for existing files; create may make a new one.
        fileMustExist: mode !== 'create',
    })
    db.pragma(`busy_timeout = ${Number(params.busyTimeoutMs) || 0}`)
    entry = { db, path: params.path, mode, openedAt: params.openedAt }
    return { readOnly: Boolean(db.readonly) }
}

const requireEntry = () => {
    if (!entry) throw new Error('sqlite: no open database connection')
    return entry
}

const query = (params) => {
    const { db } = requireEntry()
    const statement = db.prepare(params.sql)
    const args = bindArgs(params.params)
    if (!statement.reader) {
        const info = statement.run(...args)
        return {
            columns: [],
            rows: [],
            truncated: false,
            changes: Number(info.changes),
            lastInsertRowid: Number(info.lastInsertRowid),
        }
    }
    const columns = statement.columns().map((column) => column.name)
    const rows = []
    let bytes = 0
    let truncated = false
    // `iterate` + `raw` keeps only the rows we return in JS memory; breaking
    // out finalizes the statement, so the cap really stops work.
    for (const row of statement.raw(true).iterate(...args)) {
        if (rows.length >= params.maxRows) {
            truncated = true
            break
        }
        let size = 0
        for (const cell of row) size += cellBytes(cell)
        if (bytes + size > params.maxResultBytes) {
            truncated = true
            break
        }
        bytes += size
        rows.push(row)
    }
    return { columns, rows, truncated, changes: 0, lastInsertRowid: null }
}

const exec = (params) => {
    const { db } = requireEntry()
    const totalChanges = () => db.prepare('SELECT total_changes() AS n').get().n
    const before = totalChanges()
    db.exec(params.sql)
    const after = totalChanges()
    return { changes: Number(after) - Number(before) }
}

const close = () => {
    if (!entry) return false
    const { db } = entry
    entry = null
    db.close()
    return true
}

const run = (op, params) => {
    switch (op) {
        case 'open':
            return open(params)
        case 'query':
            return query(params)
        case 'exec':
            return exec(params)
        case 'close':
            return close()
        default:
            throw new Error(`sqlite: unknown worker operation "${String(op)}"`)
    }
}

parentPort.on('message', (message) => {
    const { id, op, params } = message || {}
    try {
        parentPort.postMessage({ id, ok: true, result: run(op, params) })
    } catch (error) {
        parentPort.postMessage({
            id,
            ok: false,
            error: {
                message: error instanceof Error ? error.message : String(error),
                ...(error && typeof error.code === 'string' ? { code: error.code } : {}),
            },
        })
    }
})
