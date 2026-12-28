import { fileManager } from '@kn/file-manager'
import { DefaultPluginInstance } from '@kn/plugin-main'
import { ai } from '@kn/plugin-ai'

/**
 * Host-owned plugins required for the workspace home and core document compatibility.
 * The AI assistant is the homepage, so it must always be available.
 * Optional services and marketplace plugins are loaded later by PluginManager
 * from the user's installed plugins, so production packages only ship these.
 */
export const systemPlugins = [DefaultPluginInstance, fileManager, ai]
