/**
 * Source of the desktop plugin-process runner.
 *
 * It is embedded in the main bundle and written to a real file under userData
 * at runtime: `utilityProcess.fork` needs a real `modulePath`, and a file inside
 * an asar cannot be executed as a Node module on all platforms. Keeping the
 * source here avoids a packaging-time asset copy and guarantees the runner and
 * the main-process protocol are versioned together.
 *
 * The runner evaluates a task handler inside a fresh `node:vm` context with no
 * `require`/`process`/direct network. That is for fault containment and to keep
 * accidental Node calls from working; `node:vm` is not a hardened security
 * boundary. Process isolation itself (and the capability allowlist enforced by
 * the main manager) is the main protection.
 */
export const PLUGIN_SANDBOX_NODE_RUNNER_SOURCE = `import vm from 'node:vm'

const parentPort = process.parentPort
let postToHost
let subscribeHost
if (parentPort) {
  postToHost = (message) => parentPort.postMessage(message)
  subscribeHost = (listener) => parentPort.on('message', (event) => {
    const data = event && event.data !== undefined ? event.data : event
    listener(data)
  })
} else {
  // Plain Node IPC fallback, used by the runner's own tests (child_process.fork).
  postToHost = (message) => {
    if (typeof process.send === 'function') process.send(message)
  }
  subscribeHost = (listener) => process.on('message', (message) => listener(message))
}

const blocked = function () {
  throw new Error('This API is not available inside a plugin sandbox')
}
const activeRuns = new Map()
const pendingCalls = new Map()
let nextCallId = 1

function toText(value) {
  if (typeof value === 'string') return value
  try { return JSON.stringify(value) } catch (error) { return String(value) }
}

function safeError(error) {
  if (error && typeof error === 'object') {
    return {
      name: typeof error.name === 'string' ? error.name : 'Error',
      message: typeof error.message === 'string' ? error.message : toText(error),
      stack: typeof error.stack === 'string' ? error.stack : undefined,
    }
  }
  return { name: 'Error', message: toText(error) }
}

function makeAbortError() {
  const error = new Error('The plugin sandbox task was aborted')
  error.name = 'AbortError'
  return error
}

function decodeBase64(value) {
  const binary = atob(value || '')
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index)
  return new TextDecoder().decode(bytes)
}

function makeResponse(raw) {
  const response = raw && typeof raw === 'object' ? raw : {}
  const bodyText = typeof response.bodyText === 'string' ? response.bodyText : ''
  const bodyBase64 = typeof response.bodyBase64 === 'string' ? response.bodyBase64 : ''
  const readText = function () {
    if (bodyText) return bodyText
    if (bodyBase64 && response.bodyEncoding === 'base64') return decodeBase64(bodyBase64)
    return bodyText
  }
  return {
    ok: typeof response.status === 'number' ? (response.status >= 200 && response.status < 300) : false,
    status: typeof response.status === 'number' ? response.status : 0,
    statusText: typeof response.statusText === 'string' ? response.statusText : '',
    headers: response.headers && typeof response.headers === 'object' ? response.headers : {},
    text: function () { return Promise.resolve(readText()) },
    json: function () {
      return Promise.resolve().then(function () { return JSON.parse(readText()) })
    },
  }
}

function normalizeHeaders(headers) {
  const out = {}
  if (!headers) return out
  if (typeof headers.forEach === 'function') {
    headers.forEach(function (value, key) { out[String(key)] = String(value) })
    return out
  }
  if (Array.isArray(headers)) {
    headers.forEach(function (pair) {
      if (Array.isArray(pair) && pair.length >= 2) out[String(pair[0])] = String(pair[1])
    })
    return out
  }
  if (typeof headers === 'object') {
    Object.keys(headers).forEach(function (key) {
      if (headers[key] !== undefined) out[key] = String(headers[key])
    })
  }
  return out
}

function makeContext(runId, message) {
  const controller = new AbortController()
  const signal = controller.signal

  const call = function (capability, params) {
    return new Promise(function (resolve, reject) {
      if (signal.aborted) { reject(makeAbortError()); return }
      const callId = nextCallId++
      const onAbort = function () {
        if (!pendingCalls.has(callId)) return
        pendingCalls.delete(callId)
        reject(makeAbortError())
      }
      pendingCalls.set(callId, { resolve: resolve, signal: signal, onAbort: onAbort })
      signal.addEventListener('abort', onAbort, { once: true })
      postToHost({
        type: 'capability',
        runId: runId,
        callId: callId,
        capability: capability,
        params: params,
      })
    })
  }

  const hostFetch = async function (resource, init) {
    init = init || {}
    const url = typeof resource === 'string'
      ? resource
      : (resource && resource.url ? String(resource.url) : String(resource))
    const headers = normalizeHeaders(init.headers)
    let body = init.body
    if (body !== undefined && body !== null && typeof body !== 'string') {
      if (typeof URLSearchParams !== 'undefined' && body instanceof URLSearchParams) body = body.toString()
      else throw new TypeError('plugin sandbox fetch only supports string or URLSearchParams bodies')
    }
    if (init.signal && init.signal.aborted) throw makeAbortError()
    const params = {
      url: url,
      method: init.method || 'GET',
      headers: headers,
      responseType: 'auto',
    }
    if (body !== undefined && body !== null) params.body = body
    if (typeof message.fetchTimeoutMs === 'number' && message.fetchTimeoutMs > 0) {
      params.timeoutMs = message.fetchTimeoutMs
    }
    const raw = await call('http.request', params)
    if (init.signal && init.signal.aborted) throw makeAbortError()
    return makeResponse(raw)
  }

  const log = function () {
    const args = []
    for (let index = 0; index < arguments.length; index += 1) args.push(toText(arguments[index]))
    postToHost({ type: 'log', runId: runId, args: args })
  }

  const storage = {
    get: function (key) { return call('storage.get', { key: String(key) }) },
    set: function (key, value) { return call('storage.set', { key: String(key), value: value }) },
    delete: function (key) { return call('storage.delete', { key: String(key) }) },
  }

  return {
    controller: controller,
    signal: signal,
    call: call,
    fetch: hostFetch,
    storage: storage,
    log: log,
  }
}

subscribeHost(function (message) {
  if (!message || typeof message !== 'object') return

  if (message.type === 'capability-result') {
    const call = pendingCalls.get(message.callId)
    if (!call) return
    pendingCalls.delete(message.callId)
    if (call.onAbort) call.signal.removeEventListener('abort', call.onAbort)
    if (message.ok) {
      call.resolve(message.value)
    } else {
      const error = new Error(
        message.error && message.error.message ? message.error.message : 'Capability call failed',
      )
      if (message.error && message.error.name) error.name = message.error.name
      call.reject(error)
    }
    return
  }

  if (message.type === 'cancel') {
    const run = activeRuns.get(message.runId)
    if (run) run.controller.abort()
    return
  }

  if (message.type !== 'run') return
  const runId = message.id
  const context = makeContext(runId, message)
  activeRuns.set(runId, context)

  void (async function () {
    try {
      const sandbox = {
        console: {
          log: context.log,
          info: context.log,
          warn: context.log,
          error: context.log,
          debug: context.log,
        },
        AbortController: AbortController,
        DOMException: DOMException,
        URL: URL,
        URLSearchParams: URLSearchParams,
        TextEncoder: TextEncoder,
        TextDecoder: TextDecoder,
        atob: atob,
        btoa: btoa,
        setTimeout: setTimeout,
        clearTimeout: clearTimeout,
        setInterval: setInterval,
        clearInterval: clearInterval,
        queueMicrotask: queueMicrotask,
        fetch: context.fetch,
        XMLHttpRequest: blocked,
        WebSocket: blocked,
        EventSource: blocked,
        importScripts: blocked,
        postMessage: blocked,
      }
      sandbox.self = sandbox
      vm.createContext(sandbox)
      const handler = vm.runInContext(
        '(' + message.handlerSource + '\\n)',
        sandbox,
        { filename: 'plugin-sandbox-task.js' },
      )
      if (typeof handler !== 'function') throw new Error('Sandbox task handler is not a function')
      const value = await handler(message.input, {
        call: context.call,
        fetch: context.fetch,
        storage: context.storage,
        log: context.log,
        signal: context.signal,
      })
      try {
        postToHost({ type: 'result', id: runId, ok: true, value: value })
      } catch (error) {
        postToHost({
          type: 'result',
          id: runId,
          ok: false,
          error: safeError(error),
          fault: false,
        })
      }
    } catch (error) {
      const errorName = error && typeof error.name === 'string' ? error.name : ''
      postToHost({
        type: 'result',
        id: runId,
        ok: false,
        error: safeError(error),
        fault: errorName === 'ReferenceError' || errorName === 'SyntaxError',
      })
    } finally {
      activeRuns.delete(runId)
    }
  })()
})
`
