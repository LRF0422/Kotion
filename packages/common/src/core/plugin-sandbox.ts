/**
 * Plugin sandbox (P1) — headless plugin tasks in a terminable Web Worker.
 *
 * ## Why this exists
 *
 * P0 stops ordinary thrown errors from taking the window down, but plugin code
 * still runs in the host renderer: a synchronous infinite loop or a runaway
 * allocation freezes the whole app. This module adds an opt-in execution lane for
 * plugin logic that does not need the DOM:
 *
 *   - the plugin declares a task (`PluginConfig.sandbox.tasks`) whose handler is
 *     a **self-contained function**;
 *   - the host serializes that function into a dedicated Web Worker;
 *   - host capabilities are available only through `ctx.call` / `ctx.fetch`,
 *     which the host broker checks against the task's declared permissions;
 *   - a timeout, cancellation or worker crash terminates the Worker. The worker
 *     can be recreated by the next call, and repeated runtime faults feed the
 *     same `PluginRuntimeHealth` quarantine used by P0.
 *
 * ## What is isolated
 *
 * Same renderer process, different JS realm/thread: no DOM, no `window`, no
 * access to host module closures. Direct `fetch`/`XMLHttpRequest`/WebSocket in
 * the worker global are disabled; the only network path exposed to the handler
 * is the host-mediated `fetch`.
 *
 * ## What is NOT guaranteed (yet)
 *
 * This is a **fault-isolation boundary**, not a complete security sandbox.
 * Worker code can still allocate memory (no per-worker heap cap), and browser
 * storage APIs such as IndexedDB remain reachable. The function must not close
 * over module state — only its arguments, globals, and the supplied context are
 * available. Capability authorization is by declared task permission, not by a
 * cryptographic plugin identity, so a plugin that can reference another plugin's
 * handler function could execute that plugin's task. That hardening belongs with
 * the P2 message/identity layer.
 */

import { logger } from '../utils/logger'
import type { PluginRuntimeHealth } from './plugin-runtime-health'

/** Capabilities the host broker is willing to proxy into a plugin Worker. */
export const PLUGIN_SANDBOX_ALLOWED_CAPABILITIES = [
    'http.request',
    'storage.get',
    'storage.set',
    'storage.delete',
] as const

/**
 * Capabilities the Electron utility-process lane can broker. It intentionally
 * starts smaller than the Worker lane: the process lane only proxies host HTTP
 * for now; plugin-scoped KV needs the renderer's storage adapter and stays on the
 * Worker unless we add a main-process storage bridge.
 */
export const PLUGIN_SANDBOX_NODE_CAPABILITIES = ['http.request'] as const

export type PluginSandboxRuntime = 'worker' | 'node'

export interface PluginSandboxFetchInit {
    method?: string
    headers?: Record<string, string> | string[][] | { forEach(callback: (value: string, key: string) => void): void }
    body?: string | URLSearchParams | null
    signal?: AbortSignal
}

/** Minimal browser-fetch-compatible response returned by `ctx.fetch`. */
export interface PluginSandboxFetchResponse {
    ok: boolean
    status: number
    statusText: string
    headers: Record<string, string>
    text(): Promise<string>
    json(): Promise<any>
}

/**
 * What a sandboxed task handler receives.
 *
 * The handler's first parameter is whatever the caller passed as `input` (it
 * must be structured-cloneable). The result must be structured-cloneable too.
 */
export interface PluginSandboxContext {
    /** Invoke a host capability the task declared in `permissions`. */
    call(capability: string, params?: unknown): Promise<unknown>
    /** Host-mediated HTTP. On desktop this goes through `http.request` and the network policy. */
    fetch(input: string | URL, init?: PluginSandboxFetchInit): Promise<PluginSandboxFetchResponse>
    /** Plugin-scoped durable KV (host binds the plugin namespace; other plugins' data is unreachable). */
    storage: PluginSandboxStorageApi
    /** Forward a diagnostic line to the host logger. */
    log(...args: unknown[]): void
    /** Aborted when the host cancels/times out the invocation. */
    signal: AbortSignal
}

/** Operations exposed inside a task as `ctx.storage`. */
export interface PluginSandboxStorageApi {
    get(key: string): Promise<unknown>
    set(key: string, value: unknown): Promise<void>
    delete(key: string): Promise<boolean>
}

/**
 * Host adapter behind `ctx.storage`.
 *
 * Every method receives the invoking plugin's key so the host can bind its
 * namespace. The Worker never chooses the namespace, which is what keeps a task
 * inside its own plugin's data even though the operations arrive as messages.
 */
export interface PluginSandboxStorage {
    get(pluginKey: string, key: string): Promise<unknown>
    set(pluginKey: string, key: string, value: unknown): Promise<void>
    delete(pluginKey: string, key: string): Promise<boolean>
}

export type PluginSandboxHandler = (input: any, context: PluginSandboxContext) => unknown | Promise<unknown>

export interface PluginSandboxTask {
    /**
     * Must be self-contained: the host runs `handler.toString()` inside the
     * Worker. Module imports/closures are NOT available in the Worker realm.
     */
    handler: PluginSandboxHandler
    /**
     * Execution lane. `worker` (default) is the in-renderer Web Worker;
     * `node` asks the desktop host for the utility-process lane. Unsupported
     * hosts or capabilities fall back to the Worker lane.
     */
    runtime?: PluginSandboxRuntime
    /** Host capabilities this task may call. Default: none. */
    permissions?: string[]
    /** Per-task timeout (ms). Caller can override within the host maximum. */
    timeoutMs?: number
    description?: string
}

export interface PluginSandboxConfig {
    tasks?: Record<string, PluginSandboxTask>
}

export interface PluginSandboxRunOptions {
    /** Override the task's timeout, capped by the host maximum. */
    timeoutMs?: number
    /** Terminates this plugin's worker when aborted (fault-isolation semantics). */
    signal?: AbortSignal
}

/**
 * Host service exposed to plugins as `resolveOptionalService('pluginSandbox')`.
 *
 * The handler function is both the task identity and the payload: the host looks
 * it up in the currently active plugins' declarations, so a plugin does not need
 * to know (or guess) its own registry key. This only accepts handlers that were
 * declared by an active plugin.
 */
export interface PluginSandboxService {
    run(handler: PluginSandboxHandler, input?: unknown, options?: PluginSandboxRunOptions): Promise<unknown>
}

export interface PluginSandboxRunRequest {
    pluginKey: string
    pluginName?: string
    task: string
    handlerSource: string
    input?: unknown
    permissions?: string[]
    runtime?: PluginSandboxRuntime
    timeoutMs?: number
    signal?: AbortSignal
}

/** Structural subset of a browser Worker used by the host (and tests). */
export interface PluginSandboxWorker {
    postMessage(message: unknown): void
    addEventListener(type: string, listener: (event: any) => void): void
    removeEventListener(type: string, listener: (event: any) => void): void
    terminate(): void
}

/**
 * Desktop-host backend for the process lane. Implemented in @kn/core over the
 * host-internal `sandbox.node.*` channels; tests pass a fake.
 */
export interface PluginSandboxNodeBackend {
    run(request: PluginSandboxRunRequest): Promise<unknown>
    cancel(pluginKey: string): void | Promise<void>
    dispose(pluginKey: string): void | Promise<void>
    disposeAll?(): void | Promise<void>
}

export type PluginSandboxCapabilityInvoker = (capability: string, params: unknown) => Promise<unknown>

export interface PluginSandboxHostOptions {
    health?: PluginRuntimeHealth
    /**
     * Host-side capability implementation. `http.request` is currently the only
     * capability allowed into a Worker. Without it, capability calls fail with a
     * clear error (pure-compute tasks still work).
     */
    invokeCapability?: PluginSandboxCapabilityInvoker
    /** Host-backed plugin KV for `ctx.storage` (scoped by plugin key). */
    storage?: PluginSandboxStorage
    /** Override the allowed capability list (tests / future host profiles). */
    allowedCapabilities?: readonly string[]
    defaultTimeoutMs?: number
    maxTimeoutMs?: number
    /** Tests inject a fake worker; production uses the bundled bootstrap script. */
    createWorker?: () => PluginSandboxWorker
    /** Optional process-isolated desktop lane. */
    node?: PluginSandboxNodeBackend
}

interface PendingRun {
    id: number
    task: string
    allowed: Set<string>
    resolve: (value: unknown) => void
    reject: (error: Error) => void
    timer: ReturnType<typeof setTimeout>
    signal?: AbortSignal
    onAbort?: () => void
    settled: boolean
}

interface WorkerHandle {
    pluginKey: string
    pluginName?: string
    worker: PluginSandboxWorker
    pending: Map<number, PendingRun>
    nextId: number
    onMessage: (event: any) => void
    onError: (event: any) => void
}

const DEFAULT_TIMEOUT_MS = 30_000
const MAX_TIMEOUT_MS = 120_000
/** Bound one host fetch inside a task so a hung request cannot outlive it by much. */
const MAX_FETCH_TIMEOUT_MS = 15_000

const abortError = (): Error => {
    const error = new Error('The plugin sandbox task was aborted')
    error.name = 'AbortError'
    return error
}

const errorFromPayload = (payload: any, fallback: string): Error => {
    const message = payload && typeof payload.message === 'string' && payload.message
        ? payload.message
        : fallback
    const error = new Error(message)
    if (payload && typeof payload.name === 'string' && payload.name) error.name = payload.name
    return error
}

const messageText = (event: any): string => {
    if (event && typeof event.message === 'string' && event.message) return event.message
    if (event && event.error && typeof event.error.message === 'string') return event.error.message
    return 'the plugin worker crashed'
}

/**
 * The bootstrap script that runs *inside* the Worker.
 *
 * It is a real JS program string (not a module import) so the host can create a
 * Worker from a Blob URL in any renderer build. The plugin handler is evaluated
 * per invocation with `new Function` inside this Worker's own realm, with the
 * network globals shadowed. Keep this string free of host imports and of
 * template-literal interpolation.
 */
export const PLUGIN_SANDBOX_WORKER_SOURCE = `(function () {
  'use strict';
  var hostPostMessage = self.postMessage.bind(self);
  var blocked = function () { throw new Error('This API is not available inside a plugin sandbox'); };
  var runs = new Map();
  var pendingCalls = new Map();
  var nextCallId = 1;

  // Direct egress is not allowed. The handler receives a host-backed fetch
  // parameter; this also closes the globalThis.fetch path.
  try { self.fetch = blocked; } catch (e) {}
  try { self.XMLHttpRequest = blocked; } catch (e) {}
  try { self.WebSocket = blocked; } catch (e) {}
  try { self.EventSource = blocked; } catch (e) {}
  try { self.importScripts = blocked; } catch (e) {}
  try { self.postMessage = blocked; } catch (e) {}

  function toText(value) {
    if (typeof value === 'string') return value;
    try { return JSON.stringify(value); } catch (e) { return String(value); }
  }
  function safeError(error) {
    if (error && typeof error === 'object') {
      return {
        name: typeof error.name === 'string' ? error.name : 'Error',
        message: typeof error.message === 'string' ? error.message : toText(error),
        stack: typeof error.stack === 'string' ? error.stack : undefined
      };
    }
    return { name: 'Error', message: toText(error) };
  }
  function decodeBase64(value) {
    var binary = atob(value || '');
    var bytes = new Uint8Array(binary.length);
    for (var i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return new TextDecoder().decode(bytes);
  }
  function normalizeHeaders(headers) {
    var out = {};
    if (!headers) return out;
    if (typeof headers.forEach === 'function') {
      headers.forEach(function (value, key) { out[String(key)] = String(value); });
      return out;
    }
    if (Array.isArray(headers)) {
      headers.forEach(function (pair) {
        if (Array.isArray(pair) && pair.length >= 2) out[String(pair[0])] = String(pair[1]);
      });
      return out;
    }
    if (typeof headers === 'object') {
      Object.keys(headers).forEach(function (key) {
        if (headers[key] !== undefined) out[key] = String(headers[key]);
      });
    }
    return out;
  }
  function makeResponse(raw) {
    var r = raw && typeof raw === 'object' ? raw : {};
    var bodyText = typeof r.bodyText === 'string' ? r.bodyText : '';
    var bodyBase64 = typeof r.bodyBase64 === 'string' ? r.bodyBase64 : '';
    var readText = function () {
      if (bodyText) return bodyText;
      if (bodyBase64 && r.bodyEncoding === 'base64') return decodeBase64(bodyBase64);
      return bodyText;
    };
    return {
      ok: typeof r.status === 'number' ? (r.status >= 200 && r.status < 300) : false,
      status: typeof r.status === 'number' ? r.status : 0,
      statusText: typeof r.statusText === 'string' ? r.statusText : '',
      headers: r.headers && typeof r.headers === 'object' ? r.headers : {},
      text: function () { return Promise.resolve(readText()); },
      json: function () {
        return Promise.resolve().then(function () { return JSON.parse(readText()); });
      }
    };
  }
  function makeAbortError() {
    var error = new Error('The plugin sandbox task was aborted');
    error.name = 'AbortError';
    return error;
  }

  self.onmessage = async function (event) {
    var message = event.data || {};

    if (message.type === 'capability-result') {
      var call = pendingCalls.get(message.callId);
      if (!call) return;
      pendingCalls.delete(message.callId);
      if (call.onAbort) call.signal.removeEventListener('abort', call.onAbort);
      if (message.ok) call.resolve(message.value);
      else {
        var err = new Error(message.error && message.error.message ? message.error.message : 'Capability call failed');
        if (message.error && message.error.name) err.name = message.error.name;
        call.reject(err);
      }
      return;
    }

    if (message.type !== 'run') return;

    var id = message.id;
    var controller = new AbortController();
    var signal = controller.signal;
    runs.set(id, { controller: controller });

    var call = function (capability, params) {
      return new Promise(function (resolve, reject) {
        if (signal.aborted) { reject(makeAbortError()); return; }
        var callId = nextCallId++;
        var onAbort = function () {
          if (!pendingCalls.has(callId)) return;
          pendingCalls.delete(callId);
          reject(makeAbortError());
        };
        pendingCalls.set(callId, { resolve: resolve, signal: signal, onAbort: onAbort });
        signal.addEventListener('abort', onAbort, { once: true });
        hostPostMessage({
          type: 'capability',
          id: id,
          callId: callId,
          capability: capability,
          params: params
        });
      });
    };

    var hostFetch = async function (resource, init) {
      init = init || {};
      var url = typeof resource === 'string'
        ? resource
        : (resource && resource.url ? String(resource.url) : String(resource));
      var headers = normalizeHeaders(init.headers);
      var body = init.body;
      if (body !== undefined && body !== null && typeof body !== 'string') {
        if (typeof URLSearchParams !== 'undefined' && body instanceof URLSearchParams) body = body.toString();
        else throw new TypeError('plugin sandbox fetch only supports string or URLSearchParams bodies');
      }
      if (init.signal && init.signal.aborted) throw makeAbortError();
      var params = {
        url: url,
        method: init.method || 'GET',
        headers: headers,
        responseType: 'auto'
      };
      if (body !== undefined && body !== null) params.body = body;
      if (typeof message.fetchTimeoutMs === 'number' && message.fetchTimeoutMs > 0) {
        params.timeoutMs = message.fetchTimeoutMs;
      }
      var raw = await call('http.request', params);
      if (init.signal && init.signal.aborted) throw makeAbortError();
      return makeResponse(raw);
    };

    var storage = {
      get: function (key) { return call('storage.get', { key: String(key) }); },
      set: function (key, value) { return call('storage.set', { key: String(key), value: value }); },
      delete: function (key) { return call('storage.delete', { key: String(key) }); }
    };

    var context = {
      call: call,
      fetch: hostFetch,
      storage: storage,
      signal: signal,
      log: function () {
        var args = [];
        for (var i = 0; i < arguments.length; i++) args.push(toText(arguments[i]));
        hostPostMessage({ type: 'log', id: id, args: args });
      }
    };

    var handler;
    try {
      var factory = new Function(
        'fetch', 'XMLHttpRequest', 'WebSocket', 'EventSource', 'importScripts', 'postMessage', 'self',
        'return (' + message.handlerSource + '\\n)'
      );
      handler = factory(hostFetch, blocked, blocked, blocked, blocked, blocked, blocked);
      if (typeof handler !== 'function') throw new Error('Sandbox task handler is not a function');
    } catch (error) {
      runs.delete(id);
      hostPostMessage({ type: 'result', id: id, ok: false, error: safeError(error), fault: true });
      return;
    }

    try {
      var value = await handler(message.input, context);
      if (runs.get(id) !== undefined) {
        hostPostMessage({ type: 'result', id: id, ok: true, value: value });
      }
    } catch (error) {
      if (runs.get(id) !== undefined) {
        hostPostMessage({ type: 'result', id: id, ok: false, error: safeError(error), fault: false });
      }
    } finally {
      runs.delete(id);
    }
  };
})();`

let defaultWorkerUrl: string | undefined

/**
 * Default worker factory. The bootstrap blob URL is created once per renderer
 * and reused by every plugin worker; terminating a worker does not invalidate
 * the shared script URL.
 */
const createDefaultWorker = (): PluginSandboxWorker => {
    if (typeof Worker === 'undefined' || typeof Blob === 'undefined' || typeof URL === 'undefined') {
        throw new Error('Web Worker is not available in this host')
    }
    if (!defaultWorkerUrl) {
        defaultWorkerUrl = URL.createObjectURL(new Blob([PLUGIN_SANDBOX_WORKER_SOURCE], { type: 'text/javascript' }))
    }
    return new Worker(defaultWorkerUrl) as unknown as PluginSandboxWorker
}

/**
 * Per-plugin Worker pool with capability brokering and fault isolation.
 */
export class PluginSandboxHost {
    private _health?: PluginRuntimeHealth
    private _invokeCapability?: PluginSandboxCapabilityInvoker
    private _storage?: PluginSandboxStorage
    private _allowedCapabilities: Set<string>
    private _defaultTimeoutMs: number
    private _maxTimeoutMs: number
    private _createWorker: () => PluginSandboxWorker
    private _node?: PluginSandboxNodeBackend
    private _workers = new Map<string, WorkerHandle>()

    constructor(options: PluginSandboxHostOptions = {}) {
        this._health = options.health
        this._invokeCapability = options.invokeCapability
        this._storage = options.storage
        this._allowedCapabilities = new Set(
            options.allowedCapabilities ?? PLUGIN_SANDBOX_ALLOWED_CAPABILITIES,
        )
        const defaultTimeout = options.defaultTimeoutMs
        this._defaultTimeoutMs = typeof defaultTimeout === 'number'
            && Number.isFinite(defaultTimeout)
            && defaultTimeout > 0
            ? Math.max(1, Math.floor(defaultTimeout))
            : DEFAULT_TIMEOUT_MS
        const maxTimeout = options.maxTimeoutMs
        this._maxTimeoutMs = typeof maxTimeout === 'number'
            && Number.isFinite(maxTimeout)
            && maxTimeout > 0
            ? Math.max(this._defaultTimeoutMs, Math.floor(maxTimeout))
            : MAX_TIMEOUT_MS
        this._createWorker = options.createWorker ?? createDefaultWorker
        this._node = options.node
    }

    /**
     * Run one declared task in the plugin's worker.
     *
     * Handler-level exceptions are returned to the caller as rejections and do
     * not count as plugin faults (they may be ordinary domain errors such as an
     * unavailable upstream API). Worker crashes, timeouts and attempts to call an
     * undeclared capability do count.
     */
    run<T = unknown>(request: PluginSandboxRunRequest): Promise<T> {
        if (!request.handlerSource || typeof request.handlerSource !== 'string') {
            return Promise.reject(new Error('Sandbox task handler source is missing'))
        }
        const permissions = Array.isArray(request.permissions) ? request.permissions : []
        const unsupported = permissions.filter(capability => !this._allowedCapabilities.has(capability))
        if (unsupported.length > 0) {
            return Promise.reject(new Error(
                `Sandbox task "${request.task}" requests unsupported capabilities: ${unsupported.join(', ')}`,
            ))
        }
        if (request.signal?.aborted) return Promise.reject(abortError())

        const requestedTimeout = request.timeoutMs
        const timeoutMs = typeof requestedTimeout === 'number'
            && Number.isFinite(requestedTimeout)
            && requestedTimeout > 0
            ? Math.min(Math.max(1, Math.floor(requestedTimeout)), this._maxTimeoutMs)
            : this._defaultTimeoutMs

        const nodeEligible = request.runtime === 'node'
            && Boolean(this._node)
            && permissions.every(capability =>
                (PLUGIN_SANDBOX_NODE_CAPABILITIES as readonly string[]).includes(capability))
        if (nodeEligible) {
            return this._runOnNode(request, permissions, timeoutMs) as Promise<T>
        }

        let handle: WorkerHandle
        try {
            handle = this._workerFor(request.pluginKey, request.pluginName)
        } catch (error) {
            return Promise.reject(error instanceof Error ? error : new Error(String(error)))
        }

        return new Promise<T>((resolve, reject) => {
            const id = handle.nextId++
            const pending: PendingRun = {
                id,
                task: request.task,
                allowed: new Set(permissions),
                resolve: resolve as (value: unknown) => void,
                reject,
                timer: undefined as unknown as ReturnType<typeof setTimeout>,
                ...(request.signal ? { signal: request.signal } : {}),
                settled: false,
            }
            handle.pending.set(id, pending)

            pending.timer = setTimeout(() => {
                if (!this._takePending(handle, pending)) return
                const error = new Error(
                    `Sandbox task "${request.task}" timed out after ${timeoutMs}ms`,
                )
                error.name = 'TimeoutError'
                pending.reject(error)
                // A timed-out task may still be spinning synchronously in the
                // worker; terminating is the only reliable way to stop it.
                this._failWorker(handle, error, {
                    report: true,
                    source: `worker:${request.task}:timeout`,
                })
            }, timeoutMs)

            if (request.signal) {
                pending.onAbort = () => {
                    if (!this._takePending(handle, pending)) return
                    const error = abortError()
                    pending.reject(error)
                    // Cancellation is a deliberate stop, not a plugin fault; no
                    // health report, but the worker must be terminated to stop a
                    // sync loop that ignores the signal.
                    this._failWorker(handle, error, { report: false })
                }
                request.signal.addEventListener('abort', pending.onAbort, { once: true })
            }

            try {
                handle.worker.postMessage({
                    type: 'run',
                    id,
                    handlerSource: request.handlerSource,
                    input: request.input,
                    permissions,
                    fetchTimeoutMs: Math.min(timeoutMs, MAX_FETCH_TIMEOUT_MS),
                })
            } catch (error) {
                if (!this._takePending(handle, pending)) return
                pending.reject(error instanceof Error ? error : new Error(String(error)))
            }
        })
    }

    /**
     * Run on the desktop process lane. Timeouts/termination are owned by the
     * desktop host (it can actually kill the process); the host here only
     * normalizes errors and feeds the health registry.
     */
    private _runOnNode(
        request: PluginSandboxRunRequest,
        permissions: string[],
        timeoutMs: number,
    ): Promise<unknown> {
        const node = this._node
        if (!node) return Promise.reject(new Error('The desktop sandbox process lane is not available'))
        return new Promise((resolve, reject) => {
            let settled = false
            let onAbort: (() => void) | undefined
            const cleanup = (): void => {
                if (request.signal && onAbort) request.signal.removeEventListener('abort', onAbort)
            }
            const resolveOnce = (value: unknown): void => {
                if (settled) return
                settled = true
                cleanup()
                resolve(value)
            }
            const rejectOnce = (error: unknown): void => {
                if (settled) return
                settled = true
                cleanup()
                const normalized = error instanceof Error ? error : new Error(String(error))
                const isFault = (normalized as { sandboxFault?: unknown }).sandboxFault === true
                    || normalized.name === 'ReferenceError'
                    || normalized.name === 'SyntaxError'
                if (isFault) {
                    this._health?.reportFault(request.pluginKey, 'worker', normalized, {
                        ...(request.pluginName ? { pluginName: request.pluginName } : {}),
                        source: `node:${request.task}`,
                    })
                }
                reject(normalized)
            }

            if (request.signal) {
                onAbort = () => {
                    void Promise.resolve(node.cancel(request.pluginKey)).catch(() => {})
                    rejectOnce(abortError())
                }
                request.signal.addEventListener('abort', onAbort, { once: true })
            }

            try {
                node.run({
                    ...request,
                    runtime: 'node',
                    permissions,
                    timeoutMs,
                }).then(resolveOnce, rejectOnce)
            } catch (error) {
                rejectOnce(error)
            }
        })
    }

    /** Terminate one plugin's worker and process lane without a fault report. */
    disposePlugin(pluginKey: string): void {
        try {
            void Promise.resolve(this._node?.dispose(pluginKey)).catch(() => {})
        } catch {
            /* best effort */
        }
        const handle = this._workers.get(pluginKey)
        if (!handle) return
        this._failWorker(handle, new Error('Plugin sandbox worker was stopped'), { report: false })
    }

    /** Terminate every plugin worker and process lane (tests / shutdown). */
    disposeAll(): void {
        for (const pluginKey of [...this._workers.keys()]) this.disposePlugin(pluginKey)
        try {
            void Promise.resolve(this._node?.disposeAll?.()).catch(() => {})
        } catch {
            /* best effort */
        }
    }

    /** Diagnostics/tests: whether a live worker exists for this plugin key. */
    hasWorker(pluginKey: string): boolean {
        return this._workers.has(pluginKey)
    }

    private _workerFor(pluginKey: string, pluginName?: string): WorkerHandle {
        const existing = this._workers.get(pluginKey)
        if (existing) return existing

        let worker: PluginSandboxWorker
        try {
            worker = this._createWorker()
        } catch (error) {
            logger.error(`Could not create sandbox worker for plugin "${pluginName ?? pluginKey}":`, error)
            throw new Error(
                `Could not start the plugin sandbox: ${error instanceof Error ? error.message : String(error)}`,
            )
        }

        const handle: WorkerHandle = {
            pluginKey,
            ...(pluginName ? { pluginName } : {}),
            worker,
            pending: new Map(),
            nextId: 1,
            onMessage: () => {},
            onError: () => {},
        }
        handle.onMessage = (event: any) => this._onWorkerMessage(handle, event)
        handle.onError = (event: any) => {
            const error = new Error(`Plugin worker crashed: ${messageText(event)}`)
            error.name = 'WorkerError'
            this._failWorker(handle, error, { report: true, source: 'worker:crash' })
        }
        worker.addEventListener('message', handle.onMessage)
        worker.addEventListener('error', handle.onError)
        worker.addEventListener('messageerror', handle.onError)
        this._workers.set(pluginKey, handle)
        return handle
    }

    private _takePending(handle: WorkerHandle, pending: PendingRun): boolean {
        if (pending.settled) return false
        pending.settled = true
        handle.pending.delete(pending.id)
        clearTimeout(pending.timer)
        if (pending.signal && pending.onAbort) {
            pending.signal.removeEventListener('abort', pending.onAbort)
        }
        return true
    }

    /**
     * Stop one worker and reject everything it was running.
     *
     * The handle is removed *before* reporting health, so a listener that
     * quarantines the plugin and calls `disposePlugin` re-enters as a no-op.
     */
    private _failWorker(
        handle: WorkerHandle,
        error: Error,
        options: { report: boolean; source?: string },
    ): void {
        if (this._workers.get(handle.pluginKey) !== handle) return
        this._workers.delete(handle.pluginKey)
        try {
            handle.worker.removeEventListener('message', handle.onMessage)
            handle.worker.removeEventListener('error', handle.onError)
            handle.worker.removeEventListener('messageerror', handle.onError)
        } catch {
            /* best effort */
        }
        try {
            handle.worker.terminate()
        } catch {
            /* best effort */
        }
        const pending = [...handle.pending.values()]
        for (const run of pending) {
            if (!this._takePending(handle, run)) continue
            run.reject(error)
        }
        if (options.report) {
            this._health?.reportFault(handle.pluginKey, 'worker', error, {
                ...(handle.pluginName ? { pluginName: handle.pluginName } : {}),
                ...(options.source ? { source: options.source } : {}),
            })
        }
    }

    private _onWorkerMessage(handle: WorkerHandle, event: any): void {
        const message = event?.data
        if (!message || typeof message !== 'object') return
        if (message.type === 'log') {
            const args = Array.isArray(message.args) ? message.args.map(String) : []
            logger.debug(`[plugin-sandbox:${handle.pluginKey}] ${args.join(' ')}`)
            return
        }
        if (message.type === 'capability') {
            void this._handleCapability(handle, message)
            return
        }
        if (message.type !== 'result') return

        const pending = handle.pending.get(message.id)
        if (!pending) return
        if (!this._takePending(handle, pending)) return
        if (message.ok) {
            pending.resolve(message.value)
            return
        }
        const error = errorFromPayload(message.error, `Sandbox task "${pending.task}" failed`)
        pending.reject(error)
        const errorName = message.error && typeof message.error.name === 'string'
            ? message.error.name
            : ''
        // Handler-level business errors are ordinary rejections. A ReferenceError
        // is different: it is the signature of a handler that closed over module
        // state the Worker cannot see, so it should count toward quarantine.
        const isRuntimeFault = Boolean(message.fault)
            || errorName === 'ReferenceError'
            || errorName === 'SyntaxError'
        if (isRuntimeFault) {
            this._health?.reportFault(handle.pluginKey, 'worker', error, {
                ...(handle.pluginName ? { pluginName: handle.pluginName } : {}),
                source: `worker:${pending.task}`,
            })
        }
    }

    private async _handleCapability(handle: WorkerHandle, message: any): Promise<void> {
        const id = message.id
        const pending = handle.pending.get(id)
        const respond = (payload: Record<string, unknown>): void => {
            if (this._workers.get(handle.pluginKey) !== handle) return
            try {
                handle.worker.postMessage({
                    type: 'capability-result',
                    id,
                    callId: message.callId,
                    ...payload,
                })
            } catch {
                /* the worker is gone; the pending invocation is already failing */
            }
        }

        if (!pending) {
            respond({ ok: false, error: { message: 'The sandbox task is no longer running' } })
            return
        }
        const capability = typeof message.capability === 'string' ? message.capability : ''
        if (!capability || !pending.allowed.has(capability) || !this._allowedCapabilities.has(capability)) {
            const error = new Error(
                `Sandbox task "${pending.task}" attempted an undeclared capability "${capability || 'unknown'}"`,
            )
            error.name = 'SandboxPermissionError'
            this._health?.reportFault(handle.pluginKey, 'worker', error, {
                ...(handle.pluginName ? { pluginName: handle.pluginName } : {}),
                source: `worker:${pending.task}:permission`,
            })
            respond({ ok: false, error: { name: error.name, message: error.message } })
            return
        }
        if (capability.startsWith('storage.')) {
            if (!this._storage) {
                respond({
                    ok: false,
                    error: {
                        name: 'CapabilityUnavailable',
                        message: `Host capability "${capability}" is not available in this host`,
                    },
                })
                return
            }
            const key = message.params && typeof message.params.key === 'string'
                ? message.params.key
                : ''
            if (!key) {
                respond({
                    ok: false,
                    error: { name: 'TypeError', message: 'Sandbox storage key must be a non-empty string' },
                })
                return
            }
            try {
                if (capability === 'storage.get') {
                    respond({ ok: true, value: await this._storage.get(handle.pluginKey, key) })
                } else if (capability === 'storage.set') {
                    await this._storage.set(handle.pluginKey, key, message.params.value)
                    respond({ ok: true, value: undefined })
                } else {
                    respond({ ok: true, value: await this._storage.delete(handle.pluginKey, key) })
                }
            } catch (error) {
                respond({
                    ok: false,
                    error: {
                        name: error instanceof Error ? error.name : 'Error',
                        message: error instanceof Error ? error.message : String(error),
                    },
                })
            }
            return
        }
        if (!this._invokeCapability) {
            respond({
                ok: false,
                error: {
                    name: 'CapabilityUnavailable',
                    message: `Host capability "${capability}" is not available in this host`,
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
}
