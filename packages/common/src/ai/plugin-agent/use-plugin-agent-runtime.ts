/**
 * React convenience for plugin code: bind the host runtime to this plugin.
 *
 * The hook subscribes to the service registry, so a plugin rendered before the
 * host registers `agentRuntime` (early boot / hot reload) gets the facade as
 * soon as it appears instead of capturing `undefined`.
 *
 * A plugin that does not know its own key (rare) should use the imperative
 * {@link resolvePluginAgentRuntime}; the key is its registry key, not its
 * display name.
 */

import { useMemo } from 'react'
import { useOptionalService } from '../../hooks/use-service'
import type { PluginAgentRuntime } from './runtime'

export function usePluginAgentRuntime(pluginKey: string): PluginAgentRuntime | null {
    const service = useOptionalService('agentRuntime')
    return useMemo(() => {
        if (!service || !pluginKey) return null
        return service.forPlugin(pluginKey)
    }, [service, pluginKey])
}