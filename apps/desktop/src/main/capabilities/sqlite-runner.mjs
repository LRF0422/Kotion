/**
 * Main-process side of the worker-per-session SQLite engine.
 *
 * `handlers.ts` owns the capability surface (fs gate, mode, ownership); this
 * module owns the lifecycle of one `node:worker_threads` worker per open
 * database. Keeping SQL in workers is a host-safety property: a long recursive
 * query or a large table scan delays only its own session, never the Electron
 * main thread (which would freeze every window and every IPC channel).
 *
 * Failures (SQL errors, a crashed worker, a terminated worker) reject the
 * pending call and call `onExit(sessionId)` so the handler can drop metadata.
 */

import { Worker } from 'node:worker_threads'

const noop = () => {}

/**
 * @param {{
 *   workerPath: string,
 *   onExit?: (sessionId: string) => void,
 * }} options
 */
export function createSqliteRunner({ workerPath, onExit = noop }) {
    /** @type {Map<string, { worker: Worker, pending: Map<number, { resolve: (value: any) => void, reject: (error: Error) => void }>, nextId: number, closing: boolean, exited: boolean, closePromise?: Promise<void> }>} */
    const sessions = new Map()
    let disposed = false

    const sqliteError = (message) => {
        const error = new Error(message)
        error.name = 'SqliteError'
        return error
    }

    const toError = (raw) => {
        const error = new Error((raw && raw.message) || 'sqlite: operation failed')
        if (raw && typeof raw.code === 'string') error.code = raw.code
        return error
    }

    const finalize = (sessionId, entry, error) => {
        if (entry.exited) return
        entry.exited = true
        if (sessions.get(sessionId) === entry) sessions.delete(sessionId)
        for (const pending of entry.pending.values()) pending.reject(error)
        entry.pending.clear()
        onExit(sessionId)
    }

    const request = (entry, op, params) =>
        new Promise((resolve, reject) => {
            if (entry.exited) {
                reject(sqliteError('sqlite: the session worker has exited'))
                return
            }
            const id = entry.nextId++
            entry.pending.set(id, { resolve, reject })
            try {
                entry.worker.postMessage({ id, op, params })
            } catch (error) {
                entry.pending.delete(id)
                reject(error instanceof Error ? error : new Error(String(error)))
            }
        })

    const spawn = (sessionId) => {
        const worker = new Worker(workerPath)
        const entry = {
            worker,
            pending: new Map(),
            nextId: 1,
            closing: false,
            exited: false,
        }
        sessions.set(sessionId, entry)
        worker.on('message', (message) => {
            const pending = entry.pending.get(message && message.id)
            if (!pending) return
            entry.pending.delete(message.id)
            if (message.ok) pending.resolve(message.result)
            else pending.reject(toError(message.error))
        })
        worker.on('error', (error) => {
            finalize(
                sessionId,
                entry,
                error instanceof Error ? error : new Error(String(error)),
            )
        })
        worker.on('exit', (code) => {
            finalize(
                sessionId,
                entry,
                sqliteError(`sqlite: the session worker exited with code ${code}`),
            )
        })
        return entry
    }

    const open = async (sessionId, params) => {
        if (disposed) throw sqliteError('sqlite: the host is shutting down')
        const entry = spawn(sessionId)
        try {
            return await request(entry, 'open', params)
        } catch (error) {
            // The worker may have died before the open reply; make sure it is
            // not left running and that the handler's onExit is not called for
            // a session it never registered.
            entry.exited = true
            if (sessions.get(sessionId) === entry) sessions.delete(sessionId)
            for (const pending of entry.pending.values()) {
                pending.reject(error instanceof Error ? error : new Error(String(error)))
            }
            entry.pending.clear()
            try {
                await entry.worker.terminate()
            } catch {
                /* already gone */
            }
            throw error
        }
    }

    const query = async (sessionId, params) => {
        const entry = sessions.get(sessionId)
        if (!entry || entry.closing) throw sqliteError('sqlite: no such session')
        return request(entry, 'query', params)
    }

    const exec = async (sessionId, params) => {
        const entry = sessions.get(sessionId)
        if (!entry || entry.closing) throw sqliteError('sqlite: no such session')
        return request(entry, 'exec', params)
    }

    const close = async (sessionId) => {
        const entry = sessions.get(sessionId)
        if (!entry) return false
        if (entry.closePromise) {
            await entry.closePromise
            return true
        }
        entry.closing = true
        entry.closePromise = (async () => {
            // Give SQLite a moment to close cleanly; a worker stuck in a long
            // query is then terminated rather than keeping the window waiting.
            let timer
            try {
                await Promise.race([
                    request(entry, 'close'),
                    new Promise((resolve) => {
                        timer = setTimeout(resolve, 2000)
                        timer.unref?.()
                    }),
                ])
            } catch {
                /* the exit path reports / cleans up */
            } finally {
                clearTimeout(timer)
            }
            try {
                await entry.worker.terminate()
            } catch {
                /* already gone */
            }
            finalize(sessionId, entry, sqliteError('sqlite: session closed'))
        })()
        await entry.closePromise
        return true
    }

    const dispose = () => {
        disposed = true
        for (const [sessionId, entry] of [...sessions]) {
            finalize(sessionId, entry, sqliteError('sqlite: the host is shutting down'))
            void entry.worker.terminate().catch(() => {})
        }
        sessions.clear()
    }

    return { open, query, exec, close, dispose }
}
