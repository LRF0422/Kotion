/**
 * Electron wiring for the plugin sandbox process lane.
 *
 * The runner is written to userData as a real `.mjs` file (utilityProcess.fork
 * cannot reliably execute a module inside app.asar), then forked lazily per
 * plugin by PluginSandboxNodeManager. The renderer reaches these handlers only
 * through host-internal `sandbox.node.*` channels.
 */
import { app, ipcMain, utilityProcess } from 'electron'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { guardIpcHandler } from '../ipc-guard'
import {
    PluginSandboxNodeManager,
    type SandboxNodeCapabilityInvoker,
    type SandboxNodeChild,
} from './node-manager'
import { PLUGIN_SANDBOX_NODE_RUNNER_SOURCE } from './runner-source'

let runnerPath: string | undefined

const ensureRunnerFile = (): string => {
    if (runnerPath) return runnerPath
    const dir = join(app.getPath('userData'), 'plugin-sandbox')
    mkdirSync(dir, { recursive: true })
    const file = join(dir, 'node-runner.mjs')
    const current = existsSync(file) ? readFileSync(file, 'utf8') : ''
    if (current !== PLUGIN_SANDBOX_NODE_RUNNER_SOURCE) {
        writeFileSync(file, PLUGIN_SANDBOX_NODE_RUNNER_SOURCE, 'utf8')
    }
    runnerPath = file
    return file
}

const forkRunner = (): SandboxNodeChild => {
    const child = utilityProcess.fork(ensureRunnerFile(), [], {
        serviceName: 'Kotion Plugin Sandbox',
        // The runner communicates over parentPort; inherit stdout/stderr so an
        // unexpected child stderr flood can never fill an unread pipe.
        stdio: 'inherit',
    })
    return child as unknown as SandboxNodeChild
}

export interface PluginSandboxNodeIpcOptions {
    invokeCapability: SandboxNodeCapabilityInvoker
}

/**
 * Register host-internal channels and return the manager (for diagnostics/tests).
 * The capability invoker is injected by ipc.ts so the process lane reuses the
 * same main-process `http.request` implementation and network policy.
 */
export const setupPluginSandboxNodeIpc = (
    options: PluginSandboxNodeIpcOptions,
): PluginSandboxNodeManager => {
    const manager = new PluginSandboxNodeManager({
        forkChild: forkRunner,
        invokeCapability: options.invokeCapability,
    })
    ipcMain.handle(
        'desktop:sandbox.node.run',
        guardIpcHandler('sandbox.node.run', async (_event, raw) => manager.ipcRun(raw)),
    )
    ipcMain.handle(
        'desktop:sandbox.node.cancel',
        guardIpcHandler('sandbox.node.cancel', async (_event, raw) => manager.ipcCancel(raw)),
    )
    ipcMain.handle(
        'desktop:sandbox.node.dispose',
        guardIpcHandler('sandbox.node.dispose', async (_event, raw) => manager.ipcDispose(raw)),
    )
    ipcMain.handle(
        'desktop:sandbox.node.disposeAll',
        guardIpcHandler('sandbox.node.disposeAll', async () => manager.ipcDisposeAll()),
    )
    app.on('will-quit', () => manager.disposeAll())
    return manager
}
