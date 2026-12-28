/**
 * Renderer side of the desktop plugin process lane.
 *
 * The main process owns the actual utility processes; this adapter forwards
 * sandbox task runs through the host-internal `sandbox.node.*` channels. It is
 * only available on desktop builds that expose those claimed channels.
 */
import type {
    PluginSandboxNodeBackend,
    PluginSandboxRunRequest,
} from '@kn/common'
import { hasHostChannel, invokeHost } from './host-channel'

interface SandboxNodeEnvelope {
    ok?: boolean
    value?: unknown
    error?: {
        name?: string
        message?: string
        sandboxFault?: boolean
    }
}

type FaultError = Error & { sandboxFault?: boolean }

const taskError = (response: SandboxNodeEnvelope | undefined): FaultError => {
    const error = new Error(
        response?.error?.message || 'Plugin node sandbox task failed',
    ) as FaultError
    if (response?.error?.name) error.name = response.error.name
    error.sandboxFault = response?.error?.sandboxFault === true
    return error
}

export const createNodePluginSandboxBackend = (): PluginSandboxNodeBackend | undefined => {
    if (!hasHostChannel('sandbox.node.run')) return undefined
    return {
        async run(request: PluginSandboxRunRequest): Promise<unknown> {
            const response = await invokeHost<SandboxNodeEnvelope>('sandbox.node.run', request)
            if (response && response.ok === true) return response.value
            throw taskError(response)
        },
        cancel(pluginKey: string): void {
            void invokeHost('sandbox.node.cancel', { pluginKey }).catch(() => {})
        },
        dispose(pluginKey: string): void {
            void invokeHost('sandbox.node.dispose', { pluginKey }).catch(() => {})
        },
        disposeAll(): void {
            void invokeHost('sandbox.node.disposeAll', {}).catch(() => {})
        },
    }
}
