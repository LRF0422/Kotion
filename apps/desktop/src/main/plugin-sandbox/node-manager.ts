/**
 * Main-process manager for the desktop plugin sandbox process lane.
 *
 * Deliberately Electron-free: `forkChild` is injected by the setup module
 * (`index.ts`) with `utilityProcess.fork`, and tests inject a Node-IPC child
 * wrapping `child_process.fork`. That keeps the lifecycle/protocol logic
 * testable without booting Electron.
 */

export interface SandboxNodeChild {
    on(event: 'message', listener: (message: any) => void): unknown
    on(event: 'exit', listener: (code: number) => void): unknown
    on(event: 'error', listener: (error: any) => void): unknown
    postMessage(message: any): void
    kill(): boolean | void
    /** Process id, when the platform exposes one (used for a SIGKILL fallback). */
    readonly pid?: number
}

export type SandboxNodeFork = () => SandboxNodeChild
export type SandboxNodeCapabilityInvoker = (capability: string, params: unknown) => Promise<unknown>

export interface SandboxNodeRequest {
    pluginKey: string
    pluginName?: string
    task: string
    handlerSource: string
    input?: unknown
    permissions?: string[]
    timeoutMs?: number
}

export interface SandboxNodeManagerOptions {
    forkChild: SandboxNodeFork
    /**
     * Main-process capability implementation. The manager itself enforces the
     * per-run permission list and the lane allowlist; this invoker is the narrow
     * host surface actually allowed to execute (currently `http.request`).
     */
    invokeCapability?: SandboxNodeCapabilityInvoker
    allowedCapabilities?: readonly string[]
    defaultTimeoutMs?: number
    maxTimeoutMs?: number
    log?: (line: string) => void
}

export interface SandboxNodeEnvelope {
    ok: boolean
    value?: unknown
    error?: { name?: string; message?: string; sandboxFault?: boolean }
}

interface PendingNodeRun {
    id: number
    task: string
    permissions: Set<string>
    resolve: (value: unknown) => void
    reject: (error: Error) => void
    timer: ReturnType<typeof setTimeout>
    settled: boolean
}

interface NodeChildHandle {
    pluginKey: string
    pluginName?: string
    child: SandboxNodeChild
    pending: Map<number, PendingNodeRun>
    nextId: number
    exited: boolean
}

const DEFAULT_TIMEOUT_MS = 30_000
const MAX_TIMEOUT_MS = 120_000
/** Keep the process-lane allowlist narrower than the Worker lane for now. */
const DEFAULT_ALLOWED_CAPABILITIES = ['http.request'] as const

type FaultError = Error & { sandboxFault?: boolean }

const abortError = (): FaultError => {
    const error = new Error('The plugin sandbox task was aborted') as FaultError
    error.name = 'AbortError'
    return error
}

const sandboxError = (name: string, message: string, fault: boolean): FaultError => {
    const error = new Error(message) as FaultError
    error.name = name
    if (fault) error.sandboxFault = true
    return error
}

const errorFromPayload = (payload: any, fallback: string): FaultError => {
    const error = new Error(
        payload && typeof payload.message === 'string' && payload.message ? payload.message : fallback,
    ) as FaultError
    if (payload && typeof payload.name === 'string' && payload.name) error.name = payload.name
    if (payload && payload.sandboxFault === true) error.sandboxFault = true
    return error
}

export class PluginSandboxNodeManager {
    private _forkChild: SandboxNodeFork
    private _invokeCapability?: SandboxNodeCapabilityInvoker
    private _allowedCapabilities: Set<string>
    private _defaultTimeoutMs: number
    private _maxTimeoutMs: number
    private _log: (line: string) => void
    private _children = new Map<string, NodeChildHandle>()

    constructor(options: SandboxNodeManagerOptions) {
        this._forkChild = options.forkChild
        this._invokeCapability = options.invokeCapability
        this._allowedCapabilities = new Set(
            options.allowedCapabilities ?? DEFAULT_ALLOWED_CAPABILITIES,
        )
        this._defaultTimeoutMs = this._positiveTimeout(options.defaultTimeoutMs, DEFAULT_TIMEOUT_MS)
        this._maxTimeoutMs = Math.max(
            this._defaultTimeoutMs,
            this._positiveTimeout(options.maxTimeoutMs, MAX_TIMEOUT_MS),
        )
        this._log = options.log ?? ((line) => console.log(`[plugin-sandbox-node] ${line}`))
    }

    private _positiveTimeout(value: number | undefined, fallback: number): number {
        return typeof value === 'number' && Number.isFinite(value) && value > 0
            ? Math.max(1, Math.floor(value))
            : fallback
    }

    /** Execute one task in the plugin's utility process (creating it lazily). */
    run(request: SandboxNodeRequest): Promise<unknown> {
        if (!request.pluginKey) return Promise.reject(new Error('pluginKey is required'))
        if (!request.handlerSource || typeof request.handlerSource !== 'string') {
            return Promise.reject(new Error('Sandbox task handler source is missing'))
        }
        const permissions = Array.isArray(request.permissions) ? request.permissions : []
        const denied = permissions.filter(capability => !this._allowedCapabilities.has(capability))
        if (denied.length > 0) {
            return Promise.reject(new Error(
                `Sandbox task "${request.task}" requests capabilities unavailable in the process lane: ${denied.join(', ')}`,
            ))
        }
        const timeoutMs = Math.min(
            this._positiveTimeout(request.timeoutMs, this._defaultTimeoutMs),
            this._maxTimeoutMs,
        )

        let handle: NodeChildHandle
        try {
            handle = this._childFor(request.pluginKey, request.pluginName)
        } catch (error) {
            return Promise.reject(error instanceof Error ? error : new Error(String(error)))
        }

        return new Promise<unknown>((resolve, reject) => {
            const id = handle.nextId++
            const pending: PendingNodeRun = {
                id,
                task: request.task,
                permissions: new Set(permissions),
                resolve,
                reject,
                timer: undefined as unknown as ReturnType<typeof setTimeout>,
                settled: false,
            }
            handle.pending.set(id, pending)
            pending.timer = setTimeout(() => {
                const error = sandboxError(
                    'TimeoutError',
                    `Sandbox task "${request.task}" timed out after ${timeoutMs}ms`,
                    true,
                )
                // A task spinning synchronously in the child can only be stopped
                // reliably by terminating the whole plugin process.
                this._kill(handle, error)
            }, timeoutMs)

            try {
                handle.child.postMessage({
                    type: 'run',
                    id,
                    handlerSource: request.handlerSource,
                    input: request.input,
                    permissions,
                    timeoutMs,
                    fetchTimeoutMs: Math.min(timeoutMs, 15_000),
                })
            } catch (error) {
                if (!this._takePending(handle, pending)) return
                pending.reject(error instanceof Error ? error : new Error(String(error)))
            }
        })
    }

    /** Abort every task in one plugin process (the host cancels by killing it). */
    cancel(pluginKey: string): void {
        const handle = this._children.get(pluginKey)
        if (!handle) return
        this._kill(handle, abortError())
    }

    /** Stop one plugin process without treating it as a fault (uninstall/quarantine). */
    dispose(pluginKey: string): void {
        const handle = this._children.get(pluginKey)
        if (!handle) return
        this._kill(handle, new Error('Plugin sandbox process was stopped'))
    }

    disposeAll(): void {
        for (const pluginKey of [...this._children.keys()]) this.dispose(pluginKey)
    }

    /** IPC-facing wrappers: always resolve with an envelope, never leak thrown Errors. */
    async ipcRun(raw: unknown): Promise<SandboxNodeEnvelope> {
        const input = raw && typeof raw === 'object' ? raw as Record<string, any> : {}
        const request: SandboxNodeRequest = {
            pluginKey: String(input.pluginKey || ''),
            task: String(input.task || ''),
            handlerSource: String(input.handlerSource || ''),
            ...(typeof input.pluginName === 'string' ? { pluginName: input.pluginName } : {}),
            ...('input' in input ? { input: input.input } : {}),
            ...(Array.isArray(input.permissions) ? { permissions: input.permissions.map(String) } : {}),
            ...(typeof input.timeoutMs === 'number' ? { timeoutMs: input.timeoutMs } : {}),
        }
        try {
            const value = await this.run(request)
            return { ok: true, value }
        } catch (error) {
            const normalized = error instanceof Error ? error : new Error(String(error))
            return {
                ok: false,
                error: {
                    name: normalized.name,
                    message: normalized.message,
                    sandboxFault: (normalized as FaultError).sandboxFault === true,
                },
            }
        }
    }

    ipcCancel(raw: unknown): boolean {
        const pluginKey = raw && typeof raw === 'object' ? (raw as Record<string, unknown>).pluginKey : undefined
        if (typeof pluginKey === 'string' && pluginKey) this.cancel(pluginKey)
        return true
    }

    ipcDispose(raw: unknown): boolean {
        const pluginKey = raw && typeof raw === 'object' ? (raw as Record<string, unknown>).pluginKey : undefined
        if (typeof pluginKey === 'string' && pluginKey) this.dispose(pluginKey)
        return true
    }

    ipcDisposeAll(): boolean {
        this.disposeAll()
        return true
    }

    /** Diagnostics/tests: live process count and whether one plugin has one. */
    size(): number {
        return this._children.size
    }

    hasChild(pluginKey: string): boolean {
        return this._children.has(pluginKey)
    }

    private _childFor(pluginKey: string, pluginName?: string): NodeChildHandle {
        const existing = this._children.get(pluginKey)
        if (existing) return existing

        let child: SandboxNodeChild
        try {
            child = this._forkChild()
        } catch (error) {
            this._log(`Could not fork plugin sandbox process for ${pluginName ?? pluginKey}: ${error instanceof Error ? error.message : String(error)}`)
            throw new Error(`Could not start the plugin sandbox process: ${error instanceof Error ? error.message : String(error)}`)
        }
        const handle: NodeChildHandle = {
            pluginKey,
            ...(pluginName ? { pluginName } : {}),
            child,
            pending: new Map(),
            nextId: 1,
            exited: false,
        }
        child.on('message', (message) => this._onMessage(handle, message))
        child.on('exit', (code) => this._onExit(handle, code))
        child.on('error', (error) => {
            this._log(`Process error for ${pluginName ?? pluginKey}: ${error instanceof Error ? error.message : String(error)}`)
        })
        this._children.set(pluginKey, handle)
        return handle
    }

    private _onExit(handle: NodeChildHandle, code: number): void {
        handle.exited = true
        if (this._children.get(handle.pluginKey) !== handle) return
        this._children.delete(handle.pluginKey)
        const error = sandboxError(
            'WorkerError',
            `Plugin sandbox process exited unexpectedly (code ${code})`,
            true,
        )
        this._rejectPending(handle, error)
    }

    private _onMessage(handle: NodeChildHandle, message: any): void {
        if (!message || typeof message !== 'object') return
        if (message.type === 'log') {
            const args = Array.isArray(message.args) ? message.args.map(String) : []
            this._log(`[${handle.pluginKey}] ${args.join(' ')}`)
            return
        }
        if (message.type === 'capability') {
            void this._handleCapability(handle, message)
            return
        }
        if (message.type !== 'result') return

        const pending = handle.pending.get(message.id)
        if (!pending || !this._takePending(handle, pending)) return
        if (message.ok) {
            pending.resolve(message.value)
            return
        }
        const error = errorFromPayload(
            message.error,
            `Sandbox task "${pending.task}" failed`,
        )
        const errorName = error.name
        if (message.fault === true || errorName === 'ReferenceError' || errorName === 'SyntaxError') {
            error.sandboxFault = true
        }
        pending.reject(error)
    }

    private async _handleCapability(handle: NodeChildHandle, message: any): Promise<void> {
        const pending = handle.pending.get(message.runId)
        const respond = (payload: Record<string, unknown>): void => {
            if (this._children.get(handle.pluginKey) !== handle) return
            try {
                handle.child.postMessage({
                    type: 'capability-result',
                    runId: message.runId,
                    callId: message.callId,
                    ...payload,
                })
            } catch {
                /* the child is gone; pending calls are already being rejected */
            }
        }
        if (!pending) {
            respond({ ok: false, error: { message: 'The sandbox task is no longer running' } })
            return
        }
        const capability = typeof message.capability === 'string' ? message.capability : ''
        if (!capability || !pending.permissions.has(capability) || !this._allowedCapabilities.has(capability)) {
            const error = sandboxError(
                'SandboxPermissionError',
                `Sandbox task "${pending.task}" attempted an undeclared capability "${capability || 'unknown'}"`,
                true,
            )
            respond({ ok: false, error: { name: error.name, message: error.message } })
            this._kill(handle, error)
            return
        }
        if (!this._invokeCapability) {
            respond({
                ok: false,
                error: {
                    name: 'CapabilityUnavailable',
                    message: `Host capability "${capability}" is not available in the process lane`,
                },
            })
            return
        }
        try {
            const value = await this._invokeCapability(capability, message.params)
            respond({ ok: true, value })
        } catch (error) {
            respond({
                ok: false,
                error: {
                    name: error instanceof Error ? error.name : 'Error',
                    message: error instanceof Error ? error.message : String(error),
                },
            })
        }
    }

    private _takePending(handle: NodeChildHandle, pending: PendingNodeRun): boolean {
        if (pending.settled) return false
        pending.settled = true
        handle.pending.delete(pending.id)
        clearTimeout(pending.timer)
        return true
    }

    private _rejectPending(handle: NodeChildHandle, error: Error): void {
        for (const pending of [...handle.pending.values()]) {
            if (!this._takePending(handle, pending)) continue
            pending.reject(error)
        }
    }

    /** Kill the child, drop the handle, and reject everything that was running. */
    private _kill(handle: NodeChildHandle, error: FaultError): void {
        if (this._children.get(handle.pluginKey) !== handle) return
        this._children.delete(handle.pluginKey)
        try {
            handle.child.kill()
        } catch {
            /* the process may already have exited */
        }
        // UtilityProcess.kill() terminates gracefully (SIGTERM). A child stuck in
        // a synchronous loop may not reach its signal handler, so force-kill it
        // if it is still alive shortly afterwards.
        const pid = handle.child.pid
        if (typeof pid === 'number') {
            const fallback = setTimeout(() => {
                if (handle.exited) return
                try {
                    process.kill(pid, 'SIGKILL')
                } catch {
                    /* already gone */
                }
            }, 1_000)
            ;(fallback as unknown as { unref?: () => void }).unref?.()
        }
        this._rejectPending(handle, error)
    }
}
